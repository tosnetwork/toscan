import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectionDb } from "./db.js";
import { Metrics } from "./metrics.js";
import { Projector } from "./projector.js";
import { buildServer } from "./server.js";
import type { TosRpc } from "./rpc.js";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function projector(metrics: Metrics) {
  return new Projector({} as ProjectionDb, {} as TosRpc, metrics, { sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1 });
}
const observe = (value: Projector) => (value as unknown as { observeContractIndex(): Promise<void> }).observeContractIndex();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("contract index progress", () => {
  it("records the source's scanned and head masterchain blocks", async () => {
    const metrics = new Metrics();
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL) => { requested.push(String(input)); return json({ ok: true, result: { masterchain_indexed: 59379, masterchain_head: 184370 } }); });
    await observe(projector(metrics));
    expect(requested).toEqual(["http://source/explorer/status"]);
    expect(metrics.contractIndex).toMatchObject({ indexed: 59379, head: 184370 });
    expect(metrics.render()).toContain("toscan_contract_index_lag 124991");
  });

  it("clears stale progress rather than failing the cycle when the source cannot say", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const answer of [
      () => json({}, 500),
      () => json({ ok: true, result: { masterchain_indexed: "59379", masterchain_head: 184370 } }),
      () => json({ ok: true, result: { masterchain_indexed: -1, masterchain_head: 184370 } }),
      () => json({ ok: true, result: { masterchain_head: 184370 } }),
      () => { throw new TypeError("fetch failed"); },
    ]) {
      const metrics = new Metrics();
      metrics.contractIndex = { indexed: 1, head: 2, observedAt: 3 };
      vi.stubGlobal("fetch", async () => answer());
      await expect(observe(projector(metrics))).resolves.toBeUndefined();
      expect(metrics.contractIndex).toBeNull();
      expect(metrics.render()).not.toContain("toscan_contract_index_lag");
    }
  });

  it("publishes the progress and its lag in the explorer status", async () => {
    const db = { pool: { query: async (sql: string) => ({ rows: sql.includes("count(*)") ? [{ blocks: 1, transactions: 1, contracts: 0, assets: 0, latest_indexed_at: null }] : [] }) } } as unknown as ProjectionDb;
    const metrics = new Metrics();
    const app = buildServer(db, metrics);
    expect((await app.inject("/explorer/status")).json().result.contract_index).toBeNull();
    metrics.contractIndex = { indexed: 59379, head: 184370, observedAt: 1796512199 };
    expect((await app.inject("/explorer/status")).json().result.contract_index).toEqual({
      masterchain_indexed: 59379, masterchain_head: 184370, masterchain_lag: 124991, observed_at: 1796512199,
    });
    await app.close();
  });
});
