// External check of the public explorer, run on a schedule from outside the
// host. It answers one question: can a visitor use the explorer, and is what
// it shows current? A failing run is the alert.
//
// Each check is retried, because the tunnel to the origin drops for a few
// seconds at a time and a single miss is not an outage. Freshness compares
// the explorer's own timestamps with the probe's clock, so a stalled chain
// or indexer fails the check just like an unreachable site.

export const DEFAULTS = {
  attempts: 3,
  retryDelayMs: 10_000,
  timeoutMs: 20_000,
  // Query projection: newest indexed block time and masterchain lag.
  maxIndexAgeSeconds: 300,
  maxProjectionLag: 300,
  // Contract index (source): last observation time and masterchain lag.
  maxContractObservedAgeSeconds: 600,
  maxContractLag: 3_000,
  // The host writes its health summary every two minutes.
  maxHostHealthAgeSeconds: 600,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `probe` until it returns no problem, up to `attempts` times. */
async function withRetries(name, probe, options, log) {
  let problem;
  for (let attempt = 1; attempt <= options.attempts; attempt++) {
    try {
      problem = await probe();
    } catch (error) {
      problem = `request failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (!problem) return undefined;
    log(`${name}: attempt ${attempt}/${options.attempts}: ${problem}`);
    if (attempt < options.attempts) await options.sleep(options.retryDelayMs);
  }
  return `${name}: ${problem}`;
}

/**
 * Checks the explorer at `origin`. Returns the failures (empty when healthy)
 * and the figures read, for the run log.
 */
export const EDGE_TOKEN_HEADER = "X-Toscan-Monitor";

/** A token that is safe to send as a header value: one line of visible ASCII. */
export function validEdgeToken(token) {
  return typeof token === "string" && /^[\x21-\x7e]{16,512}$/.test(token);
}

export async function checkExplorer(origin, overrides = {}) {
  const options = { ...DEFAULTS, fetch: globalThis.fetch, sleep, now: () => Date.now(), log: () => {}, ...overrides };
  // Never let the token reach a diagnostic: the run log becomes an issue body.
  if (options.edgeToken !== undefined && !validEdgeToken(options.edgeToken))
    return { failures: ["edge token: not a single line of 16-512 visible ASCII characters (value not shown)"], figures: {} };
  const redact = (text) => (options.edgeToken ? String(text).replaceAll(options.edgeToken, "[edge token]") : String(text));
  const log = options.log;
  options.log = (line) => log(redact(line));
  const base = origin.replace(/\/$/, "");
  // The edge token lets these requests past the CDN's bot challenge, which
  // otherwise meets every request from a cloud runner's address range.
  const extra = options.edgeToken ? { [EDGE_TOKEN_HEADER]: options.edgeToken } : {};
  const get = (path, init = {}) =>
    options.fetch(`${base}${path}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs),
      ...init,
      headers: { ...init.headers, ...extra },
    });
  const figures = {};
  const failures = [];
  const check = async (name, probe) => {
    const failure = await withRetries(name, probe, options, options.log);
    if (failure) failures.push(failure);
  };

  await check("home page", async () => {
    const response = await get("/");
    if (response.status !== 200) return describeStatus(response);
    if (!(await response.text()).includes("TOSCAN")) return "does not contain the TOSCAN shell";
    return undefined;
  });

  // The same freshness and host checks serve the primary and, through the
  // gateway's standby paths, the standby origin.
  const statusProblems = async (prefix, into) => {
    const response = await get(`${prefix}/tos-service-api/explorer/status`);
    if (response.status !== 200) return describeStatus(response);
    const body = await response.json();
    const status = body?.result;
    if (!status || typeof status !== "object") return "no result in the answer";
    const now = Math.floor(options.now() / 1000);
    const problems = [];
    const indexedAt = Number(status.latest_indexed_at);
    into.indexAgeSeconds = Number.isFinite(indexedAt) ? now - indexedAt : undefined;
    into.projectionLag = status.masterchain_lag;
    if (!Number.isFinite(indexedAt)) problems.push("latest_indexed_at missing");
    else if (now - indexedAt > options.maxIndexAgeSeconds)
      problems.push(`newest indexed block is ${now - indexedAt} s old (limit ${options.maxIndexAgeSeconds} s)`);
    if (!(Number(status.masterchain_lag) <= options.maxProjectionLag))
      problems.push(`projection lag ${status.masterchain_lag} (limit ${options.maxProjectionLag})`);
    const contract = status.contract_index;
    if (!contract || typeof contract !== "object") problems.push("contract index status missing");
    else {
      const observedAt = Number(contract.observed_at);
      into.contractLag = contract.masterchain_lag;
      into.contractObservedAgeSeconds = Number.isFinite(observedAt) ? now - observedAt : undefined;
      if (!Number.isFinite(observedAt)) problems.push("contract index observed_at missing");
      else if (now - observedAt > options.maxContractObservedAgeSeconds)
        problems.push(`contract index last observed ${now - observedAt} s ago (limit ${options.maxContractObservedAgeSeconds} s)`);
      if (!(Number(contract.masterchain_lag) <= options.maxContractLag))
        problems.push(`contract index lag ${contract.masterchain_lag} (limit ${options.maxContractLag})`);
    }
    return problems.length ? problems.join("; ") : undefined;
  };
  const hostHealthProblems = async (prefix, into) => {
    const response = await get(`${prefix}/data/host-health.v1.json`);
    if (response.status !== 200) return describeStatus(response);
    const health = await response.json();
    const generatedAt = Number(health?.generated_at);
    const now = Math.floor(options.now() / 1000);
    into.hostHealthAgeSeconds = Number.isFinite(generatedAt) ? now - generatedAt : undefined;
    if (!Number.isFinite(generatedAt)) return "generated_at missing";
    if (now - generatedAt > options.maxHostHealthAgeSeconds)
      return `summary is ${now - generatedAt} s old (limit ${options.maxHostHealthAgeSeconds} s): the host timer is not running`;
    if (health.ok === true) return undefined;
    // Problems are short host-written strings; keep a bounded, plain list.
    const problems = Array.isArray(health.problems)
      ? health.problems.slice(0, 10).map((problem) => String(problem).replace(/[^\x20-\x7e]/g, "?").slice(0, 160))
      : [];
    return problems.length ? problems.join("; ") : "reported not ok";
  };

  await check("explorer status", () => statusProblems("", figures));
  await check("host health", () => hostHealthProblems("", figures));
  if (options.standby) {
    const standby = {};
    await check("standby explorer status", () => statusProblems("/standby", standby));
    await check("standby host health", () => hostHealthProblems("/standby", standby));
    for (const [key, value] of Object.entries(standby)) figures[`standby${key[0].toUpperCase()}${key.slice(1)}`] = value;
  }

  await check("node RPC", async () => {
    const response = await get("/tos-rpc/getMasterchainInfo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    if (response.status !== 200) return describeStatus(response);
    const seqno = (await response.json())?.result?.last?.seqno;
    if (!Number.isInteger(seqno)) return "no masterchain seqno in the answer";
    figures.chainHead = seqno;
    return undefined;
  });

  // Figures are numbers only: a remote string never reaches the run log.
  const numeric = Object.fromEntries(
    Object.entries(figures).map(([key, value]) => [key, Number.isFinite(value) ? value : null]),
  );
  return { failures: failures.map(redact), figures: numeric };
}

/** An HTTP failure, naming a CDN challenge so it is not mistaken for an outage. */
function describeStatus(response) {
  const mitigated = response.headers?.get?.("cf-mitigated");
  return mitigated ? `HTTP ${response.status} (CDN ${mitigated}: the monitor's requests were stopped at the edge, not by the site)` : `HTTP ${response.status}`;
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const origin = process.env.TOSCAN_MONITOR_ORIGIN ?? "";
  if (!/^https:\/\/[^/]+\/?$/.test(origin)) {
    console.error("TOSCAN_MONITOR_ORIGIN must be an https origin");
    process.exit(2);
  }
  const edgeToken = process.env.TOSCAN_MONITOR_EDGE_TOKEN || undefined;
  // Set where a standby origin is deployed: its health is then checked too.
  const standby = process.env.TOSCAN_MONITOR_STANDBY === "1";
  const { failures, figures } = await checkExplorer(origin, { edgeToken, standby, log: (line) => console.log(line) });
  // Everything printed goes through one last redaction: the log becomes an issue body.
  const safe = (text) => (edgeToken && validEdgeToken(edgeToken) ? text.replaceAll(edgeToken, "[edge token]") : text);
  console.log(safe(`figures: ${JSON.stringify(figures)}`));
  if (failures.length) {
    console.error(safe(`Explorer monitor: FAIL\n- ${failures.join("\n- ")}`));
    process.exit(1);
  }
  console.log("Explorer monitor: PASS");
}
