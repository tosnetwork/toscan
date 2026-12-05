import { expect, test, type Page } from "@playwright/test";

/**
 * Normal, boundary and extreme inputs for every route of a deployed explorer.
 * Samples are discovered from the deployment's own read API, so the suite runs
 * against any network. Each page must settle into its content, a final answer
 * (invalid input or not found) with no retry and no further requests, or an
 * outage notice; never a raw node error, a script error or a horizontal scroll.
 */

const SHARD = "-9223372036854775808";
const HUGE = "99999999999999999999999999";
const XSS = "<script>alert(1)</script>";
const SQL = "' OR 1=1--";
const LONG = "a".repeat(3000);
const e = encodeURIComponent;
const RAW_ERROR = /\[Error :|lookupBlock:|getTransactions:|ltdb|failed \(\d{3}\)|TypeError|ReferenceError|\bundefined\b|\bNaN\b|\[object Object\]|Cannot read|is not a function/;

// An address with no state is none of the indexed contract kinds on any network.
const NOBODY = `0:${"12".repeat(32)}`;

interface Samples { tx: { account: string; lt: string; hash: string }; slashed: { account: string; lt: string; hash: string } | null; message: string | null; block: number; validator: { validator_id?: string; key_id?: string; adnl_address?: string } | null }

async function samples(page: Page): Promise<Samples> {
  const api = (path: string) => page.request.get(`/tos-service-api/explorer/${path}`).then((response) => response.json());
  const transactions = (await api("transactions?limit=50")).result as Array<{ account: string; lt: string; hash: string; in_msg_hash?: string | null }>;
  const tx = transactions[0];
  if (!tx) throw new Error("the deployment has no indexed transactions to sample");
  // A recent indexed masterchain block is inside the node's retained history.
  const blocks = (await api("blocks?limit=50")).result as Array<{ workchain: number; seqno: number }>;
  const block = blocks.find((item) => item.workchain === -1)?.seqno;
  if (!block) throw new Error("the deployment has no indexed masterchain blocks to sample");
  const validators = await api("validators").catch(() => null) as { result?: { validator_set?: { validators?: Samples["validator"][] } } } | null;
  return {
    tx,
    // Base64 hashes often contain '/', which must survive a direct visit.
    slashed: transactions.find((item) => item.hash.includes("/")) ?? null,
    message: transactions.find((item) => item.in_msg_hash)?.in_msg_hash ?? null,
    block,
    validator: validators?.result?.validator_set?.validators?.[0] ?? null,
  };
}

type Outcome = "content" | "invalid" | "not_found" | "content-or-not_found";

async function visit(page: Page, path: string, expected: Outcome): Promise<void> {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", (dialog) => { errors.push(`dialog: ${dialog.message()}`); void dialog.dismiss(); });
  await page.goto(path);
  const main = page.locator("main");
  await expect(main).not.toContainText("Loading verified network data", { timeout: 25_000 });
  // Headings render before data, so a heading alone does not mean settled.
  // Wait for the reads to finish (pages poll at 10 s or more, so a quiet
  // half-second is reached), then for the notice a final answer must show.
  await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => undefined);
  if (expected === "invalid" || expected === "not_found") {
    await page.locator("main [data-failure]").first().waitFor({ timeout: 15_000 }).catch(() => undefined);
  }
  await expect(page.locator("main h1, main [data-failure]").first()).toBeVisible({ timeout: 10_000 });
  const failure = await page.locator("[data-failure]").first().getAttribute("data-failure", { timeout: 1_000 }).catch(() => null);
  const text = await main.innerText();
  expect(text, `${path} shows raw error text`).not.toMatch(RAW_ERROR);
  expect(errors, `${path} raised script errors`).toEqual([]);
  // A record route must reach its page: the explorer's own "Page not found"
  // is never an answer for a record or for invalid input to one.
  const fellThrough = await page.locator("main [data-not-found]").count();
  expect(fellThrough, `${path} ${path === "/no/such/page" ? "did not reach" : "fell through to"} the not-found page`).toBe(path === "/no/such/page" ? 1 : 0);
  if (expected === "content") expect(failure, `${path} failed to load: ${text.slice(0, 300)}`).toBeNull();
  else if (expected === "content-or-not_found") expect([null, "not_found"]).toContain(failure);
  else expect(failure, `${path}: ${text.slice(0, 300)}`).toBe(expected);
  if (failure === "invalid" || failure === "not_found") {
    await expect(page.getByRole("button", { name: /Try again/ })).toHaveCount(0);
    let requests = 0;
    page.on("request", (request) => { if (/\/(tos-rpc|tos-service-api)\//.test(request.url())) requests += 1; });
    // Validator and pool pages poll every 15 s; watch one full interval there.
    await page.waitForTimeout(/^\/(validator|staking\/pool)\//.test(path) ? 16_000 : 5_000);
    expect(requests, `${path} keeps asking after a final answer`).toBe(0);
  }
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, `${path} scrolls horizontally`).toBeLessThanOrEqual(2);
}

const LISTS = ["/", "/blocks", "/transactions", "/assets", "/assets/activity", "/domains", "/contracts/verified", "/agents", "/tasks", "/disputes", "/services", "/economy", "/staking", "/network", "/validators/sets", "/validators", "/analytics", "/governance", "/watchlist", "/api-docs", "/diagnostics", "/search"];

test.describe("every list page renders", () => {
  for (const path of LISTS) {
    test(`normal ${path}`, async ({ page }) => { await visit(page, path, "content"); });
  }
  for (const path of ["/blocks", "/transactions", "/validators"]) {
    for (const query of ["page=0", "page=-1", `page=${HUGE}`, "page=abc", `cursor=${e("!!not a cursor!!")}`]) {
      test(`boundary ${path}?${query}`, async ({ page }) => { await visit(page, `${path}?${query}`, "content"); });
    }
  }
});

test.describe("detail pages", () => {
  let sample: Samples;
  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage();
    sample = await samples(page);
    await page.close();
  });

  test("normal records", async ({ page }) => {
    await visit(page, `/block/-1/${e(SHARD)}/${sample.block}`, "content");
    await visit(page, `/tx/${e(sample.tx.account)}/${sample.tx.lt}/${e(sample.tx.hash)}`, "content");
    if (sample.slashed) {
      await visit(page, `/tx/${e(sample.slashed.account)}/${sample.slashed.lt}/${e(sample.slashed.hash)}`, "content");
      await expect(page.locator("main")).toContainText(sample.slashed.hash);
    }
    await visit(page, `/address/${e(sample.tx.account)}`, "content");
    if (sample.message) await visit(page, `/message/${e(sample.message)}`, "content");
    for (const key of [sample.validator?.validator_id, sample.validator?.key_id, sample.validator?.adnl_address]) {
      if (key) await visit(page, `/validator/${e(key)}`, "content");
    }
  });

  const cases: Array<[string, (s: Samples) => string, Outcome]> = [
    ["block 0", () => `/block/-1/${e(SHARD)}/0`, "not_found"],
    ["block beyond head", () => `/block/-1/${e(SHARD)}/2147483647`, "not_found"],
    ["basechain block beyond head", () => `/block/0/${e(SHARD)}/2147483647`, "not_found"],
    ["unknown workchain", () => `/block/99/${e(SHARD)}/100`, "invalid"],
    ["negative block", () => `/block/-1/${e(SHARD)}/-1`, "invalid"],
    ["huge block", () => `/block/-1/${e(SHARD)}/${HUGE}`, "invalid"],
    ["text block", () => `/block/-1/${e(SHARD)}/abc`, "invalid"],
    ["fractional block", () => `/block/-1/${e(SHARD)}/1.5`, "invalid"],
    ["bad shard", () => "/block/-1/notashard/100", "invalid"],
    ["wrong transaction hash", (s) => `/tx/${e(s.tx.account)}/${s.tx.lt}/${e(`${"A".repeat(43)}=`)}`, "not_found"],
    ["transaction lt 0", (s) => `/tx/${e(s.tx.account)}/0/${e(s.tx.hash)}`, "not_found"],
    ["transaction lt huge", (s) => `/tx/${e(s.tx.account)}/9223372036854775807/${e(s.tx.hash)}`, "not_found"],
    ["transaction lt overflow", (s) => `/tx/${e(s.tx.account)}/${HUGE}/${e(s.tx.hash)}`, "invalid"],
    ["transaction garbage", () => `/tx/garbage/abc/${e(XSS)}`, "invalid"],
    ["transaction very long", () => `/tx/${LONG}/1/${LONG}`, "invalid"],
    ["message missing", () => `/message/${e(`${"B".repeat(43)}=`)}`, "not_found"],
    ["message garbage", () => `/message/${e(XSS)}`, "invalid"],
    ["unused address", () => `/address/${e(NOBODY)}`, "content"],
    ["double-signed workchain", (s) => `/block/%2B-1/${e(SHARD)}/${String(s.block).padStart(12, "0")}`, "invalid"],
    ["zero-padded block number", (s) => `/block/-1/${e(SHARD)}/${String(s.block).padStart(12, "0")}`, "content"],
    ["uppercase address", (s) => `/address/${e(s.tx.account.toUpperCase())}`, "content"],
    ["short address", () => `/address/${e("-1:abcd")}`, "invalid"],
    ["sql address", () => `/address/${e(SQL)}`, "invalid"],
    ["script address", () => `/address/${e(XSS)}`, "invalid"],
    ["emoji address", () => `/address/${e("😀漢字")}`, "invalid"],
    ["very long address", () => `/address/${LONG}`, "invalid"],
    ["unused address as token", () => `/token/${e(NOBODY)}`, "not_found"],
    ["garbage token", () => `/token/${e(XSS)}`, "invalid"],
    ["missing domain", () => "/domain/nothere-robustness.tos", "not_found"],
    ["unused address as agent", () => `/agent/${e(NOBODY)}`, "not_found"],
    ["unused address as task", () => `/task/${e(NOBODY)}`, "not_found"],
    ["garbage task", () => "/task/garbage", "invalid"],
    ["unused address as service", () => `/service/${e(NOBODY)}`, "not_found"],
    ["unused address as dispute", () => `/dispute/${e(NOBODY)}`, "not_found"],
    ["unused address as pool", () => `/staking/pool/${e(NOBODY)}`, "not_found"],
    ["garbage pool", () => `/staking/pool/${e(XSS)}`, "invalid"],
    ["unknown validator", () => `/validator/${"cd".repeat(32)}`, "not_found"],
    ["unknown verified contract", () => `/contracts/verified/${e(NOBODY)}`, "content-or-not_found"],
    ["unknown page", () => "/no/such/page", "content"],
  ];
  for (const [name, path, expected] of cases) {
    test(name, async ({ page }) => { await visit(page, path(sample), expected); });
  }
});

test.describe("search", () => {
  test("routes identifiers and answers everything else without errors", async ({ page }) => {
    const sample = await samples(page);
    for (const [query, url] of [
      [String(sample.block), /\/block\/-1\//],
      [sample.tx.account, /\/address\//],
      [sample.tx.hash, /\/tx\//],
    ] as const) {
      await page.goto("/");
      const box = page.getByRole("combobox", { name: "Search TOS Network" }).first();
      await box.fill(query);
      await box.press("Enter");
      await expect(page).toHaveURL(url, { timeout: 15_000 });
    }
    for (const query of ["", "   ", HUGE, "-5", XSS, SQL, "😀漢字", "nothere-robustness.tos", LONG]) {
      await visit(page, `/search?q=${e(query)}`, query.length > 256 ? "invalid" : "content");
    }
  });
});

test.describe("outage", () => {
  test("with both the index and the node down, a page shows a retrying notice, then recovers by itself", async ({ page }) => {
    // The block list falls back to the node when only the index is down, so
    // a real outage takes both sources away.
    let failing = true;
    const outage = (route: import("@playwright/test").Route) => failing
      ? route.fulfill({ status: 503, contentType: "text/plain", body: "unavailable" })
      : route.fallback();
    await page.route("**/tos-service-api/explorer/blocks**", outage);
    await page.route("**/tos-rpc/**", outage);
    await page.goto("/blocks");
    const notice = page.locator('[data-failure="unavailable"]');
    await expect(notice).toBeVisible({ timeout: 25_000 });
    await expect(notice).toContainText("temporarily unavailable (HTTP 503)");
    await expect(page.getByRole("button", { name: /Try again/ })).toBeVisible();
    failing = false;
    await expect(notice).toHaveCount(0, { timeout: 15_000 });
    await expect(page.locator('main a[href^="/block/"]').first()).toBeVisible();
  });
});
