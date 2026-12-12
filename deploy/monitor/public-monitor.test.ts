// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { checkExplorer, DEFAULTS } from "./public-monitor.mjs";

const NOW = 1_800_000_000_000;
const seconds = NOW / 1000;

function status(overrides: Record<string, unknown> = {}, contract: Record<string, unknown> | null = {}) {
  return {
    result: {
      latest_indexed_at: seconds - 5,
      masterchain_head: 1000,
      masterchain_indexed: 1000,
      masterchain_lag: 0,
      contract_index:
        contract === null
          ? undefined
          : { masterchain_indexed: 990, masterchain_head: 1000, masterchain_lag: 10, observed_at: seconds - 20, ...contract },
      ...overrides,
    },
  };
}

/** A fake site: each path answers from its queue, the last answer repeating. */
function site(answers: Record<string, Array<Response | Error>>) {
  const calls: string[] = [];
  const fetch = vi.fn(async (url: string) => {
    const path = new URL(url).pathname;
    calls.push(path);
    const queue = answers[path];
    if (!queue) return new Response("not found", { status: 404 });
    const next = queue.length > 1 ? queue.shift()! : queue[0]!;
    if (next instanceof Error) throw next;
    return next.clone();
  });
  return { fetch, calls };
}

const healthy = () => ({
  "/": [new Response("<title>TOSCAN</title>")],
  "/tos-service-api/explorer/status": [Response.json(status())],
  "/tos-rpc/getMasterchainInfo": [Response.json({ result: { last: { seqno: 1000 } } })],
  "/data/host-health.v1.json": [Response.json({ schema: 1, generated_at: seconds - 60, ok: true, problems: [] })],
});

const run = (fetch: unknown, extra: Record<string, unknown> = {}) =>
  checkExplorer("https://scan.example/", { fetch, sleep: async () => {}, now: () => NOW, ...extra });

describe("public explorer monitor", () => {
  it("passes a healthy explorer and reports its figures", async () => {
    const { fetch, calls } = site(healthy());
    const { failures, figures } = await run(fetch);
    expect(failures).toEqual([]);
    expect(figures).toEqual({ indexAgeSeconds: 5, projectionLag: 0, contractLag: 10, contractObservedAgeSeconds: 20, hostHealthAgeSeconds: 60, chainHead: 1000 });
    expect(calls).toEqual(["/", "/tos-service-api/explorer/status", "/data/host-health.v1.json", "/tos-rpc/getMasterchainInfo"]);
  });

  it("checks the standby's freshness and host health only when asked, and names its failures as the standby's", async () => {
    const standby = {
      "/standby/tos-service-api/explorer/status": [Response.json(status({ latest_indexed_at: seconds - 7, masterchain_lag: 2 }))],
      "/standby/data/host-health.v1.json": [Response.json({ schema: 1, generated_at: seconds - 30, ok: true, problems: [] })],
    };
    const off = site({ ...healthy(), ...standby });
    expect((await run(off.fetch)).failures).toEqual([]);
    expect(off.calls.some((path) => path.startsWith("/standby/"))).toBe(false);

    const on = site({ ...healthy(), ...standby });
    const healthyRun = await run(on.fetch, { standby: true });
    expect(healthyRun.failures).toEqual([]);
    expect(healthyRun.figures).toMatchObject({ indexAgeSeconds: 5, standbyIndexAgeSeconds: 7, standbyProjectionLag: 2, standbyHostHealthAgeSeconds: 30, hostHealthAgeSeconds: 60 });

    // A stalled standby, or one whose host reports a problem, fails the run.
    const broken = site({
      ...healthy(),
      "/standby/tos-service-api/explorer/status": [Response.json(status({ latest_indexed_at: seconds - 900 }))],
      "/standby/data/host-health.v1.json": [Response.json({ schema: 1, generated_at: seconds - 30, ok: false, problems: ["toscan-query: failed"] })],
    });
    const failed = await run(broken.fetch, { standby: true });
    expect(failed.failures).toEqual([
      "standby explorer status: newest indexed block is 900 s old (limit 300 s)",
      "standby host health: toscan-query: failed",
    ]);
    // An unreachable standby (no binding, or its tunnel down) fails as well.
    const missing = site(healthy());
    expect((await run(missing.fetch, { standby: true })).failures).toEqual([
      "standby explorer status: HTTP 404",
      "standby host health: HTTP 404",
    ]);
  });

  it("rides out a short outage but reports one that lasts", async () => {
    const blip = site({ ...healthy(), "/": [new TypeError("fetch failed"), new Response("", { status: 502 }), new Response("TOSCAN")] });
    expect((await run(blip.fetch)).failures).toEqual([]);

    const down = site({ ...healthy(), "/": [new Response("Explorer origin unavailable", { status: 502 })] });
    const log = vi.fn();
    const { failures } = await run(down.fetch, { log });
    expect(failures).toEqual(["home page: HTTP 502"]);
    expect(down.calls.filter((path) => path === "/")).toHaveLength(3);
    expect(log).toHaveBeenCalledWith("home page: attempt 1/3: HTTP 502");
  });

  it("fails when the data stops moving, even though every page answers", async () => {
    const stale = site({
      ...healthy(),
      "/tos-service-api/explorer/status": [Response.json(status({ latest_indexed_at: seconds - 900, masterchain_lag: 400 }, { observed_at: seconds - 3600, masterchain_lag: 72_804 }))],
    });
    const [failure] = (await run(stale.fetch)).failures;
    expect(failure).toContain("newest indexed block is 900 s old (limit 300 s)");
    expect(failure).toContain("projection lag 400 (limit 300)");
    expect(failure).toContain("contract index last observed 3600 s ago (limit 600 s)");
    expect(failure).toContain("contract index lag 72804 (limit 3000)");
  });

  it("treats missing fields as failures rather than as healthy", async () => {
    const missing = site({
      ...healthy(),
      "/tos-service-api/explorer/status": [Response.json(status({ latest_indexed_at: undefined, masterchain_lag: undefined }, null))],
      "/tos-rpc/getMasterchainInfo": [Response.json({ error: { code: -32000 } })],
    });
    const { failures } = await run(missing.fetch);
    expect(failures).toEqual([
      "explorer status: latest_indexed_at missing; projection lag undefined (limit 300); contract index status missing",
      "node RPC: no masterchain seqno in the answer",
    ]);
  });

  it("fails a page that answers without the explorer shell", async () => {
    const wrong = site({ ...healthy(), "/": [new Response("<title>Parked domain</title>")] });
    expect((await run(wrong.fetch)).failures).toEqual(["home page: does not contain the TOSCAN shell"]);
  });

  it("sends the edge token on every request only when one is configured", async () => {
    for (const edgeToken of ["t0ken-abcdefghijklmnop", undefined]) {
      const fake = site(healthy());
      const result = await run(fake.fetch, { edgeToken });
      expect(result.failures).toEqual([]);
      expect(fake.fetch).toHaveBeenCalledTimes(4);
      for (const [, init] of fake.fetch.mock.calls as unknown as Array<[string, RequestInit]>) {
        const headers = init.headers as Record<string, string>;
        expect(headers["X-Toscan-Monitor"]).toBe(edgeToken);
      }
      // The RPC read keeps its own content type.
      const rpcInit = (fake.fetch.mock.calls as unknown as Array<[string, RequestInit]>).find(([url]) => url.includes("/tos-rpc/"))![1];
      expect((rpcInit.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    }
  });

  it("names a CDN challenge instead of reporting a plain outage", async () => {
    const challenged = () => [new Response("Just a moment...", { status: 403, headers: { "cf-mitigated": "challenge" } })];
    const fake = site({ "/": challenged(), "/tos-service-api/explorer/status": challenged(), "/tos-rpc/getMasterchainInfo": challenged(), "/data/host-health.v1.json": challenged() });
    const result = await run(fake.fetch);
    expect(result.failures).toHaveLength(4);
    for (const failure of result.failures) expect(failure).toContain("CDN challenge");
  });

  it("never shows the edge token, even when it is malformed or echoed back", async () => {
    const canary = "canary-0123456789abcdef";
    // Malformed: refused before any request, without the value.
    const fake = site(healthy());
    const lines: string[] = [];
    const bad = await run(fake.fetch, { edgeToken: `${canary}\nwrapped`, log: (line: string) => lines.push(line) });
    expect(fake.fetch).not.toHaveBeenCalled();
    expect(bad.failures).toHaveLength(1);
    expect(JSON.stringify(bad) + lines.join("\n")).not.toContain(canary);
    // Well formed, but an error message repeats it: redacted from log and failures.
    const echo = vi.fn(async () => { throw new Error(`refused header ${canary}`); });
    const seen: string[] = [];
    const result = await run(echo, { edgeToken: canary, log: (line: string) => seen.push(line) });
    expect(result.failures.length).toBe(4);
    expect(JSON.stringify(result) + seen.join("\n")).not.toContain(canary);
    expect(seen.join("\n")).toContain("[edge token]");
  });

  it("keeps remote strings out of the figures, so an echoed token cannot be printed", async () => {
    const canary = "canary-0123456789abcdef";
    const fake = site({
      ...healthy(),
      "/tos-service-api/explorer/status": [Response.json(status({ masterchain_lag: canary }, { masterchain_lag: canary }))],
    });
    const result = await run(fake.fetch, { edgeToken: canary });
    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.figures.projectionLag).toBeNull();
    expect(result.figures.contractLag).toBeNull();
    expect(JSON.stringify(result)).not.toContain(canary);
  });

  it("alerts on a stale or unhealthy host summary", async () => {
    const stale = site({ ...healthy(), "/data/host-health.v1.json": [Response.json({ generated_at: seconds - 900, ok: true })] });
    expect((await run(stale.fetch)).failures).toEqual([expect.stringContaining("host health: summary is 900 s old")]);
    const sick = site({
      ...healthy(),
      "/data/host-health.v1.json": [Response.json({ generated_at: seconds - 30, ok: false, problems: ["disk /: 4% / 3 GiB free", "toscan-query: failed\u0007"] })],
    });
    const failures = (await run(sick.fetch)).failures;
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("disk /: 4% / 3 GiB free; toscan-query: failed?");
    const missing = site({ ...healthy(), "/data/host-health.v1.json": [new Response("{}", { status: 404 })] });
    expect((await run(missing.fetch)).failures).toEqual(["host health: HTTP 404"]);
  });

  it("finishes within the workflow's time limit even when every request hangs", async () => {
    // A logical clock: each request uses its full timeout, each retry its delay.
    let elapsedMs = 0;
    const hang = vi.fn(async () => {
      elapsedMs += DEFAULTS.timeoutMs;
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    });
    const result = await checkExplorer("https://scan.example/", {
      fetch: hang,
      now: () => NOW,
      sleep: async (ms: number) => { elapsedMs += ms; },
    });
    expect(result.failures.length).toBe(4);
    const workflow = readFileSync(new URL("../../.github/workflows/monitor.yml", import.meta.url), "utf8");
    const minutes = Number(/timeout-minutes:\s*(\d+)/.exec(workflow)?.[1]);
    // Two minutes are left for checkout, Node setup and the incident step.
    expect(elapsedMs / 1000 + 120).toBeLessThanOrEqual(minutes * 60);
  });
});
