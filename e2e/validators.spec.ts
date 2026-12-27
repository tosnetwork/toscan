import { expect, test, validatorNodeInfos, validatorPublication } from "./fixtures";

// The uptime route and membership route deliberately exercise different views.
test("validator uptime summary, sample tooltips and role filters are usable", async ({ page }) => {
  const statistics = page.waitForResponse(response => response.url().includes('/explorer/validators/statistics'));
  await page.goto("/validators");
  const statisticsResponse = await statistics;
  expect(statisticsResponse.status()).toBe(200);
  const payload = await statisticsResponse.json();
  expect(payload.result.observed_mc_seqno).toBe(42);
  await expect(page.getByRole("region", { name: "Chain validator statistics" }).getByText(/^Halting coefficient/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Validators", exact: true })).toBeVisible();
  const summary = page.getByRole("region", { name: "Uptime summary" });
  await expect(summary).toBeVisible();
  await expect(summary.getByText("Seats / team", { exact: true }).locator("..").getByText("2", { exact: true })).toBeVisible();
  await expect(summary.getByText("Standby", { exact: true }).locator("..").getByText("1", { exact: true })).toBeVisible();
  const table = page.getByRole("table", { name: "Validator uptime and per-sample outcomes" });
  await expect(table.locator("tbody tr")).toHaveCount(3);
  const sample = table.locator('tbody tr').filter({ hasText: 'ext-01' }).locator('.uptime-cell').first();
  await sample.hover();
  await sample.focus();
  await expect(sample).toBeFocused();
  await expect(sample).toHaveAttribute("data-state", "signed");
  await expect(sample).toHaveAttribute("title", "handover-20261206T000000Z · 2026-12-06 00:00:00 UTC · Signed / available");
  await page.getByLabel("Filter by role", { exact: true }).selectOption("standby");
  await expect(table.locator("tbody tr")).toHaveCount(1);
  await expect(table.locator("tbody tr")).toContainText("sb-03");
  await expect(page.getByRole("heading", { name: "Standby lite servers" })).toBeVisible();
  await page.getByLabel("Filter by role", { exact: true }).selectOption("seat");
  await expect(table.locator("tbody tr")).toHaveCount(2);
  await expect(table).not.toContainText("sb-03");
  await page.getByRole("link", { name: "Chain membership", exact: true }).click();
  await expect(page).toHaveURL(/\/validators\/sets$/);
  await expect(page.getByRole("heading", { name: "Current validator round" })).toBeVisible();
});


for (const kind of ["stale", "invalid"] as const) {
  test(`validator uptime refuses ${kind} publications and recovers from a fresh file`, async ({ page }) => {
    const bad = structuredClone(validatorPublication);
    const now = validatorPublication.generated_at + (kind === "stale" ? 6 * 3600 + 1 : 0);
    if (kind === "stale") await page.clock.setFixedTime(new Date(now * 1000));
    else bad.version = 2;
    const url = "**/data/validators-uptime.v1.json";
    await page.route(url, route => route.fulfill({ json: bad }));
    await page.goto("/validators");
    const alert = page.getByRole("alert").filter({ hasText: kind === "stale" ? "Validator uptime file is stale" : "Invalid validator uptime file" });
    await expect(alert).toBeVisible();
    await expect(page.getByRole("table", { name: "Validator uptime and per-sample outcomes" })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Uptime summary" })).toHaveCount(0);
    await page.unroute(url);
    await page.route(url, route => route.fulfill({ json: { ...validatorPublication, generated_at: now } }));
    await alert.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("region", { name: "Uptime summary" })).toBeVisible();
    await expect(page.getByRole("table", { name: "Validator uptime and per-sample outcomes" }).locator("tbody tr")).toHaveCount(3);
  });
}

test("node versions are reached from the validators page and show builds, protocol support and both sets", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto("/validators");
  // The heading action; the footer repeats the link.
  await page.getByRole("link", { name: "Node versions", exact: true }).first().click();
  await expect(page).toHaveURL(/\/validators\/versions$/);
  await expect(page).toHaveTitle("Node versions — TOSCAN");
  await expect(page.getByRole("heading", { name: "Node versions", exact: true })).toBeVisible();
  await expect(page.getByText("Self-reported, not proven.")).toBeVisible();

  const summary = page.getByRole("region", { name: "Build record summary" });
  await expect(summary.getByText("Seats reporting", { exact: true }).locator("..").getByText("2 / 4", { exact: true })).toBeVisible();
  await expect(summary.getByText("Stake weight reporting", { exact: true }).locator("..").getByText("17.4%", { exact: true })).toBeVisible();
  await expect(summary.getByText("No record", { exact: true }).locator("..").getByText("1", { exact: true })).toBeVisible();
  await expect(summary.getByText("Stale", { exact: true }).locator("..").getByText("1", { exact: true })).toBeVisible();
  await expect(page.getByRole("status", { name: "Partial view" })).toHaveCount(0);

  const versions = page.getByRole("table", { name: "Current set by supported protocol version" });
  await expect(versions.locator("tbody tr")).toHaveCount(2);
  await expect(versions.locator("tbody tr").nth(1)).toContainText("11.6%");

  const commit = validatorNodeInfos.current.validators[0]!.record!.commit;
  const builds = page.getByRole("table", { name: "Current set by reported build" });
  await expect(builds.locator("tbody tr")).toHaveCount(2);
  await expect(builds.locator("tbody tr").first().getByRole("link")).toHaveAttribute("href", `https://github.com/tosnetwork/tos/commit/${commit}`);
  await expect(builds.locator("tbody tr").nth(1)).toContainText("Rust node");
  await expect(builds.locator("tbody tr").nth(1).getByRole("link")).toHaveCount(0);

  const current = page.getByRole("table", { name: "Current validator set: reported builds" });
  await expect(current.locator("tbody tr")).toHaveCount(4);
  // Node names come from the uptime publication of the same network.
  await expect(current.locator("tbody tr").first()).toContainText("ext-01");
  await expect(current.locator("tbody tr").first().locator(".status-badge")).toHaveText("fresh");
  await expect(current.locator("tbody tr").nth(1).locator(".status-badge")).toHaveText("stale");
  await expect(current.locator("tbody tr").nth(2).locator(".status-badge")).toHaveText("no record");
  await expect(page.getByRole("table", { name: "Next validator set: reported builds" }).locator("tbody tr")).toHaveCount(1);

  await current.locator("tbody tr").first().getByRole("link").first().click();
  await expect(page).toHaveURL(new RegExp(`/validator/${validatorNodeInfos.current.validators[0]!.validator_id}$`));
  await page.goBack();
  await page.getByRole("link", { name: "Validators", exact: true }).first().click();
  await expect(page).toHaveURL(/\/validators$/);
  expect(pageErrors).toEqual([]);
});

for (const [name, answer, sentence] of [
  ["a node that does not know the method", { status: 200, json: { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found", data: { schema_version: 1, reason: "METHOD_NOT_FOUND", retryable: false } } } }, "does not know the method"],
  ["a gateway that does not forward the method", { status: 404, body: "Not found" }, "gateway does not forward"],
] as const) {
  test(`node versions explain ${name} and recover once records are offered`, async ({ page }) => {
    const pattern = "**/jsonRPC";
    const withoutRecords = async (route: import("@playwright/test").Route) => {
      if (!(route.request().postData() ?? "").includes("getValidatorNodeInfos")) return route.fallback();
      await route.fulfill(answer);
    };
    await page.route(pattern, withoutRecords);
    await page.goto("/validators/versions");
    const state = page.getByRole("status").filter({ hasText: "The explorer's node does not provide build records yet" });
    await expect(state).toBeVisible();
    await expect(state).toContainText(sentence);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Build record summary" })).toHaveCount(0);
    await page.unroute(pattern, withoutRecords);
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByRole("region", { name: "Build record summary" })).toBeVisible();
    await expect(state).toHaveCount(0);
  });
}
