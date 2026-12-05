import { defineConfig, devices } from "@playwright/test";

// Robustness suite against a deployed explorer, for example:
//   TOSCAN_ROBUSTNESS_ORIGIN=https://testnet-explorer.tos.network pnpm test:e2e:robustness
const origin = process.env.TOSCAN_ROBUSTNESS_ORIGIN;
if (!origin) throw new Error("Set TOSCAN_ROBUSTNESS_ORIGIN to the explorer origin under test");

export default defineConfig({
  testDir: "./e2e",
  testMatch: ["robustness.spec.ts"],
  forbidOnly: true,
  retries: 0,
  // A public deployment shares its node budget with real users; stay gentle.
  workers: 2,
  timeout: 120_000,
  reporter: process.env.CI ? [["html", { open: "never" }], ["github"]] : "list",
  use: { baseURL: origin, trace: "retain-on-failure", screenshot: "only-on-failure" },
  projects: [
    { name: "robustness-desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "robustness-mobile", use: { ...devices["Pixel 7"] } },
  ],
});
