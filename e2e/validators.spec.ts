import { expect, test, validatorPublication } from "./fixtures";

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
