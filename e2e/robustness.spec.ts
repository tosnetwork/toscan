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

interface Samples { tx: { account: string; lt: string; hash: string }; message: string | null; block: number; validator: { validator_id?: string; key_id?: string; adnl_address?: string } | null }

async function samples(page: Page): Promise<Samples> {
  const api = (path: string) => page.request.get(`/tos-service-api/explorer/${path}`).then((response) => response.json());
  const transactions = (await api("transactions?limit=50")).result as Array<{ account: string; lt: string; hash: string; in_msg_hash?: string | null }>;
  const tx = transactions[0];
  if (!tx) throw new Error("the deployment has no indexed transactions to sample");
  const status = (await api("status")).result as { masterchain_indexed: number };
  const validators = await api("validators").catch(() => null) as { result?: { validator_set?: { validators?: Samples["validator"][] } } } | null;
  return {
    tx,
    message: transactions.find((item) => item.in_msg_hash)?.in_msg_hash ?? null,
    block: Math.max(1, Math.floor(status.masterchain_indexed / 2)),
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
  const failure = await page.locator("[data-failure]").first().getAttribute("data-failure", { timeout: 1_000 }).catch(() => null);
  const text = await main.innerText();
  expect(text, `${path} shows raw error text`).not.toMatch(RAW_ERROR);
  expect(errors, `${path} raised script errors`).toEqual([]);
  if (expected === "content") expect(failure, `${path} failed to load: ${text.slice(0, 300)}`).toBeNull();
  else if (expected === "content-or-not_found") expect([null, "not_found"]).toContain(failure);
  else expect(failure, `${path}: ${text.slice(0, 300)}`).toBe(expected);
  if (failure === "invalid" || failure === "not_found") {
    await expect(page.getByRole("button", { name: /Try again/ })).toHaveCount(0);
    let requests = 0;
    page.on("request", (request) => { if (/\/(tos-rpc|tos-service-api)\//.test(request.url())) requests += 1; });
    await page.waitForTimeout(5_000);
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
    ["unknown workchain", () => `/block/99/${e(SHARD)}/100`, "not_found"],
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
    ["unused address", () => `/address/${e(`0:${"12".repeat(32)}`)}`, "content"],
    ["uppercase address", (s) => `/address/${e(s.tx.account.toUpperCase())}`, "content"],
    ["short address", () => `/address/${e("-1:abcd")}`, "invalid"],
    ["sql address", () => `/address/${e(SQL)}`, "invalid"],
    ["script address", () => `/address/${e(XSS)}`, "invalid"],
    ["emoji address", () => `/address/${e("😀漢字")}`, "invalid"],
    ["very long address", () => `/address/${LONG}`, "invalid"],
    ["wallet as token", (s) => `/token/${e(s.tx.account)}`, "not_found"],
    ["garbage token", () => `/token/${e(XSS)}`, "invalid"],
    ["missing domain", () => "/domain/nothere-robustness.tos", "not_found"],
    ["wallet as agent", (s) => `/agent/${e(s.tx.account)}`, "not_found"],
    ["wallet as task", (s) => `/task/${e(s.tx.account)}`, "not_found"],
    ["garbage task", () => "/task/garbage", "invalid"],
    ["wallet as service", (s) => `/service/${e(s.tx.account)}`, "not_found"],
    ["wallet as dispute", (s) => `/dispute/${e(s.tx.account)}`, "not_found"],
    ["wallet as pool", (s) => `/staking/pool/${e(s.tx.account)}`, "not_found"],
    ["garbage pool", () => `/staking/pool/${e(XSS)}`, "invalid"],
    ["unknown validator", () => `/validator/${"cd".repeat(32)}`, "not_found"],
    ["unknown verified contract", (s) => `/contracts/verified/${e(s.tx.account)}`, "content-or-not_found"],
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
