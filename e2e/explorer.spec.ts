import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "./fixtures";

const address = "0:8a76df4d2f8a57a8b4b78f2d63156496dde6f17bb1a3df86f367dd2d6ab0a921";
const agent = "0:4bd621937f6f00f68169ad5843924e092b3f89f84a1abf283113e0b9c97e41c2";
const service = "0:e59cd1e7780b9f6dac188fa9f15acc678efe5a86f524b6f879ae469aafd85036";
const taskAddress = "0:91bd10a94892f3f1064f9e65a336a47d5ecfed4a0ea26d180b1375f9d4dc772a";
const previewPool = `0:${"70".repeat(32)}`;

test("explores chain and AI-economy entities through deterministic routes", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "The TOS Network Explorer", exact: true })).toBeVisible();
  await expect(page.getByText("Preview data", { exact: false })).toBeVisible();

  await page.goto("/blocks");
  await expect(page.getByRole("heading", { name: "Blocks" })).toBeVisible();
  await page.getByRole("link", { name: /4,281,904/ }).first().click();
  await expect(page.getByRole("heading", { name: /Block 4,281,904/ })).toBeVisible();

  await page.goto("/transactions");
  await page.locator('main a[href^="/tx/"]').first().click();
  await expect(page.getByRole("heading", { name: "Transaction" })).toBeVisible();
  await expect(page.getByText("Total fee")).toBeVisible();
  await expect(page.getByText("Inbound message", { exact: true })).toBeVisible();
  await expect(page.getByText("internal", { exact: true }).first()).toBeVisible();

  await page.goto(`/agent/${agent}`);
  await expect(page.getByRole("heading", { name: "Agent Account" })).toBeVisible();
  await expect(page.getByText("Spending boundary")).toBeVisible();

  await page.goto(`/task/${taskAddress}`);
  await expect(page.getByRole("heading", { name: "Market signal synthesis" })).toBeVisible();
  await expect(page.getByText("Commercial terms")).toBeVisible();

  await page.goto("/disputes");
  await page.locator("tbody").getByRole("link").first().click();
  await expect(page.getByRole("heading", { name: "Dispute" })).toBeVisible();

  await page.goto(`/service/${service}`);
  await expect(page.getByRole("heading", { name: "Service Actor" })).toBeVisible();
  await expect(page.getByText("What this proves")).toBeVisible();

  await page.goto(`/address/${address}`);
  await page.getByRole("button", { name: "Add private label" }).click();
  await page.getByLabel("Private label").fill("My operating wallet");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("My operating wallet")).toBeVisible();
  await page.getByRole("tab", { name: /Assets/ }).click();
  await page.getByRole("link", { name: /[0-9a-f]{5}/ }).first().click();
  await expect(page.getByRole("heading", { name: "TOS Preview Asset" })).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test("staking, validator history, analytics and localization are explorable", async ({ page }) => {
  await page.goto("/staking");
  await expect(page.getByRole("heading", { name: "Completed reward cycles" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Stake above the effective cap earns no additional reward" })).toBeVisible();
  await expect(page.getByText("Surplus is returned, so depositing above this boundary has zero marginal yield.")).toBeVisible();
  await page.locator(`a[href="/staking/pool/${previewPool}"]`).click();
  await expect(page.getByRole("heading", { name: "Nominator Pool" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "More pool capital does not always produce more rewards" })).toBeVisible();
  await expect(page.getByText("Surplus earns").locator("..").getByText("No", { exact: true })).toBeVisible();
  await expect(page.getByText("Pool stake history")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Nominator positions" })).toBeVisible();

  await page.goto("/validators/sets");
  await expect(page.getByRole("heading", { name: "Current validator round" })).toBeVisible();
  await expect(page.getByText("Active validators")).toBeVisible();
  await expect(page.getByText("Stake above the cap earns no additional reward")).toBeVisible();
  const validatorSearch = page.getByPlaceholder("Search identity, key ID or ADNL");
  await validatorSearch.fill("preview-validator-2");
  await expect(page.locator(".validator-table tbody tr")).toHaveCount(1);
  await validatorSearch.fill("");
  await page.getByRole("tab", { name: /Current/ }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("heading", { name: "Next validator round" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Next validator set" })).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("heading", { name: "Current validator set" })).toBeVisible();
  await page.locator('a[href^="/validator/"]').first().focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/validator\//);
  await expect(page.getByRole("heading", { name: "Validator", exact: true })).toBeVisible();
  await expect(page.getByText("Voting-weight history")).toBeVisible();
  await expect(page.getByText("Current set", { exact: true })).toBeVisible();
  await expect(page.getByText("Capital above the effective cap earns zero marginal reward")).toBeVisible();

  await page.goto("/analytics");
  await expect(page.getByRole("heading", { name: "Network analytics" })).toBeVisible();
  await expect(page.getByText("Transaction activity")).toBeVisible();

  await page.getByLabel("Language").selectOption("zh-CN");
  await expect(page.getByRole("heading", { name: "网络分析" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "网络分析" })).toBeVisible();
});

test("global search and keyboard shortcut resolve canonical identities", async ({ page }) => {
  await page.goto("/");
  const theme = page.getByRole("button", { name: /Change theme/ });
  await theme.click();
  await theme.click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  // The theme applies before routing; wait for the page's search to exist
  // so the shortcut's listener is installed.
  await expect(page.locator('input[aria-label="Search TOS Network"]:visible').first()).toBeVisible();
  await page.keyboard.press("/");
  const search = page.locator('input[aria-label="Search TOS Network"]:focus');
  await expect(search).toHaveCount(1);
  await expect(search).toBeFocused();
  await search.fill(address);
  await search.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/address/${address}$`));
  await expect(page.getByRole("heading", { name: "Address" })).toBeVisible();
});

test("advanced search, verified evidence, governance history and local watchlist are usable", async ({ page }) => {
  await page.goto("/blocks");
  // Open the menu only once the route has resolved; resolving it closes the menu.
  await expect(page.getByRole("heading", { name: "Blocks", exact: true }).first()).toBeVisible();
  if ((page.viewportSize()?.width ?? 1_000) < 700) {
    await page.getByRole("button", { name: "Toggle navigation" }).click();
  }
  await expect(page.locator('input[aria-label="Search TOS Network"]:visible').first()).toBeVisible();
  await page.keyboard.press("/");
  const search = page.locator('input[aria-label="Search TOS Network"]:focus');
  await search.fill(agent.slice(0, 24));
  const suggestion = page.getByRole("option", { name: /Agent/i });
  await expect(suggestion).toBeVisible();
  await suggestion.click();
  await expect(page).toHaveURL(new RegExp(`/agent/${agent}$`));

  await page.getByRole("button", { name: "Watch", exact: true }).click();
  await expect(page.getByRole("button", { name: "Watching", exact: true })).toBeVisible();
  await page.goto("/watchlist");
  await expect(page.getByRole("heading", { name: "Watchlist" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Agent Account" })).toBeVisible();
  await page.getByRole("button", { name: /Check for changes/ }).click();
  await expect(page.getByText("Quiet", { exact: true })).toBeVisible();

  await page.goto("/contracts/verified");
  await expect(page.getByRole("heading", { name: "Verified contracts" })).toBeVisible();
  await expect(page.getByText("No verified contracts yet")).toBeVisible();
  await page.goto("/assets/activity");
  await expect(page.getByRole("heading", { name: "Asset activity" })).toBeVisible();
  await expect(page.getByText("Transfer evidence boundary")).toBeVisible();
  await page.goto("/governance");
  await expect(page.getByText("Retained configuration history")).toBeVisible();
  await expect(page.getByText("Governance attribution boundary")).toBeVisible();
  await page.goto("/api-docs");
  await expect(page.getByRole("heading", { name: "Explorer API" })).toBeVisible();
  await expect(page.getByRole("link", { name: /Download OpenAPI/ })).toHaveAttribute("href", "/openapi.json");
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", /\/api-docs$/);
});

test("grouped navigation and the expanded footer keep every product area discoverable", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/blocks");

  const primary = page.getByRole("navigation", { name: "Primary navigation" });
  await expect(primary).toBeVisible();
  await expect(primary.getByRole("link", { name: "Home", exact: true })).toBeVisible();
  const blockchainMenu = primary.getByRole("button", { name: "Blockchain", exact: true });
  await blockchainMenu.click();
  await expect(primary.getByRole("link", { name: /^Transactions/ })).toBeVisible();
  await primary.getByRole("link", { name: /^Transactions/ }).click();
  await expect(page).toHaveURL(/\/transactions$/);

  const footer = page.locator(".site-footer");
  await footer.scrollIntoViewIfNeeded();
  await expect(footer.getByRole("heading", { name: "Chain data", exact: true })).toBeVisible();
  await expect(footer.getByRole("heading", { name: "Agent Economy", exact: true })).toBeVisible();
  await expect(footer.getByRole("heading", { name: "Network & consensus", exact: true })).toBeVisible();
  await footer.getByRole("button", { name: "Back to top" }).click();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThan(2);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Toggle navigation" }).click();
  const mobile = page.getByRole("navigation", { name: "Mobile navigation" });
  await expect(mobile).toBeVisible();
  await expect(mobile.getByRole("heading", { name: "Consensus" })).toBeVisible();
  await mobile.getByRole("link", { name: "Staking", exact: true }).click();
  await expect(page).toHaveURL(/\/staking$/);
});

test("primary public routes have no serious or critical accessibility violations", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  test.skip(testInfo.project.name !== "chromium", "One desktop accessibility pass covers the shared DOM.");
  const routes = ["/", "/blocks", "/transactions", "/assets", "/assets/activity", "/contracts/verified", "/agents", "/tasks", "/disputes", "/services", "/economy", "/network", "/analytics", "/validators", "/validators/sets", "/validators/versions", "/validator/preview-validator-1", "/staking", `/staking/pool/${previewPool}`, "/governance", "/watchlist", "/api-docs", "/diagnostics"];
  for (const route of routes) {
    await page.goto(route);
    await expect(page.locator("main")).toBeVisible();
    const results = await new AxeBuilder({ page }).analyze();
    const violations = results.violations.filter((violation) =>
      violation.impact === "serious" || violation.impact === "critical"
    );
    expect(violations, `${route}: ${violations.map((item) => item.id).join(", ")}`).toEqual([]);
  }
});
