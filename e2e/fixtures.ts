import { test as base, expect } from "@playwright/test";
import uptime from "../src/data/uptime/synthetic.json" with { type: "json" };
import nodeInfos from "../src/api/fixtures/validator-node-infos-three-states.json" with { type: "json" };
import { statistics } from "../services/query/src/validatorStatistics";

// The publication is the existing synthetic coordinator-publisher output.
// Keep its clock fixed at capture time rather than silently renewing its dates.
export const validatorPublication = uptime;
export function validatorStatisticsFixture() {
  const term = uptime.terms[0]!;
  const members = uptime.validators.filter(row => row.role === "seat").map((row, i) => ({
    validator_id: row.validator_id, public_key: null, adnl_address: row.adnl_ids[0]!,
    weight: String((i + 1) * 10), cumulative_weight: String(i === 0 ? 10 : 30),
  }));
  const result = statistics({
    observed_at: uptime.generated_at, observed_mc_seqno: 42, signatures: [],
    validator_set: { utime_since: term.since, utime_until: term.until, total: 2, main: 2, total_weight: "30", validators: members },
  }, null, { total: 4, attributed: 4, members: { [members[0]!.validator_id]: 3, [members[1]!.validator_id]: 1 } }, uptime.generated_at);
  return {
    ok: true,
    result: {
      ...result,
      network: { ...uptime.network, zero_state: { ...uptime.network.zero_state, workchain: -1, seqno: 0 } },
      checkpoint: { seqno: 42, root_hash: "a".repeat(64), file_hash: "b".repeat(64) },
      indexed_mc_seqno: 42, block_time: uptime.generated_at,
      economics_error: null, block_protocol_versions: [],
    },
    history: [],
  };
}

// A synthetic node answer on the network of the synthetic publication: one
// seat in each state, a second client and a decided next set.
export const validatorNodeInfos = nodeInfos;
function rpcMethod(body: string | null): string | null {
  try { return (JSON.parse(body ?? "") as { method?: string }).method ?? null; } catch { return null; }
}

// Shared by every preview browser journey. Existing explorer APIs use the
// application's forced-preview fixtures; these two HTTP feeds and the node's
// build records intentionally have no production preview fallback, so
// intercept them only in the harness.
export const test = base.extend({
  page: async ({ page, baseURL }, use) => {
    const unmocked: string[] = [];
    await page.clock.install({ time: new Date(uptime.generated_at * 1000) });
    if (!baseURL) throw new Error("Preview browser tests require a local baseURL");
    const origin = new URL(baseURL).origin;
    await page.route("**/*", async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) {
        unmocked.push(`${request.method()} ${url.origin}${url.pathname}`);
        await route.abort("blockedbyclient");
      } else if (url.pathname === "/tos-service-api/explorer/validators/statistics" && request.method() === "GET") {
        await route.fulfill({ json: validatorStatisticsFixture() });
      } else if (url.pathname === "/data/validators-uptime.v1.json" && request.method() === "GET") {
        await route.fulfill({ json: uptime, headers: { "Cache-Control": "no-store" } });
      } else if (url.pathname === "/jsonRPC" && request.method() === "POST" && rpcMethod(request.postData()) === "getValidatorNodeInfos") {
        await route.fulfill({ json: { jsonrpc: "2.0", id: 1, result: nodeInfos } });
      } else if (url.pathname.startsWith("/tos-service-api/")) {
        unmocked.push(`${request.method()} ${url.pathname}`);
        await route.fulfill({ status: 503, json: { error: { message: "Unmocked explorer request" } } });
      } else {
        await route.continue();
      }
    });
    await use(page);
    expect(unmocked, "Browser journeys must never fall through to a local explorer backend").toEqual([]);
  },
});
export { expect };
