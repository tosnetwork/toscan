import { afterEach, describe, expect, it, vi } from "vitest";
import { parseContractIndex, type ContractIndexProgress, type ProjectionDb } from "./db.js";
import { Metrics } from "./metrics.js";
import { Projector } from "./projector.js";
import { buildServer } from "./server.js";
import type { TosRpc } from "./rpc.js";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const options = { sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1 };
type Internals = {
  sampleContractIndex(): Promise<{ progress: ContractIndexProgress; dnsZone: unknown } | null>;
  projectUnderLease(shard: string, head: number): Promise<void>;
  syncDnsHistory: (height: number) => Promise<boolean>;
  syncContracts: () => Promise<void>;
  syncStaking: () => Promise<void>;
  syncValidators: () => Promise<void>;
  syncGovernance: () => Promise<void>;
  syncAssets: () => Promise<void>;
};

/** A projector whose projection steps are stubs, over a DB that records committed progress. */
function cycleHarness(checkpoint: number) {
  const committed: Array<ContractIndexProgress | null> = [];
  const zones: unknown[] = [];
  const db = {
    checkpoint: async () => ({ seqno: checkpoint, rootHash: null }),
    setContractIndex: async (progress: ContractIndexProgress | null) => { committed.push(progress); },
    setDnsZone: async (zone: unknown) => { zones.push(zone); },
  } as unknown as ProjectionDb;
  const metrics = new Metrics();
  const projector = new Projector(db, {} as TosRpc, metrics, options);
  const internals = projector as unknown as Internals;
  const dnsHeights: number[] = [];
  const order: string[] = [];
  const sample = internals.sampleContractIndex.bind(internals);
  internals.sampleContractIndex = async () => { order.push("status"); return sample(); };
  internals.syncDnsHistory = async (height) => { order.push("dns"); dnsHeights.push(height); return true; };
  internals.syncContracts = async () => undefined;
  internals.syncStaking = async () => undefined;
  internals.syncValidators = async () => undefined;
  internals.syncGovernance = async () => undefined;
  internals.syncAssets = async () => undefined;
  return { internals, metrics, committed, zones, dnsHeights, order };
}

describe("sampling the source's progress", () => {
  it("reads the scanned and head masterchain blocks", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL) => {
      calls.push(String(input));
      return json({ ok: true, result: { masterchain_indexed: 59379, masterchain_head: 184370 } });
    });
    const sampled = await (new Projector({} as ProjectionDb, {} as TosRpc, new Metrics(), options) as unknown as Internals).sampleContractIndex();
    expect(sampled).toMatchObject({ progress: { indexed: 59379, head: 184370 }, dnsZone: null });
    expect(calls).toEqual(["http://source/explorer/status"]);
  });

  it("carries the source's .tos zone status, and records it with the progress", async () => {
    const zone = { state: "unavailable", code: "dns_root_not_configured", reason: "ConfigParam 4 is absent", root: null, collection: null, mc_seqno: 59379 };
    vi.stubGlobal("fetch", async () => json({ ok: true, result: { masterchain_indexed: 59379, masterchain_head: 184370, dns_zone: zone } }));
    const { internals, zones } = cycleHarness(59379);
    const sampled = await internals.sampleContractIndex();
    expect(sampled).toMatchObject({ dnsZone: { ...zone, observed_at: expect.any(Number) } });
    await internals.projectUnderLease("-9223372036854775808", 59379);
    expect(zones).toEqual([expect.objectContaining({ state: "unavailable", code: "dns_root_not_configured", mc_seqno: 59379 })]);
    // A source that stops reporting it has it forgotten, not kept stale.
    vi.stubGlobal("fetch", async () => json({ ok: true, result: { masterchain_indexed: 59379, masterchain_head: 184370 } }));
    (internals as unknown as { lastContractSync: number }).lastContractSync = 0;
    await internals.projectUnderLease("-9223372036854775808", 59379);
    expect(zones).toHaveLength(2);
    expect(zones.at(-1)).toBeNull();
  });

  it("gives up on a source that does not answer in time", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    // A source that never answers unless the request is aborted.
    vi.stubGlobal("fetch", (_input: string | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    }));
    const projector = new Projector({} as ProjectionDb, {} as TosRpc, new Metrics(), { ...options, contractIndexTimeoutMs: 20 }) as unknown as Internals;
    await expect(projector.sampleContractIndex()).resolves.toBeNull();
  });

  it("answers unknown, without throwing, when the source cannot say", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const answer of [
      () => json({}, 500),
      () => json({ ok: true, result: { masterchain_indexed: "59379", masterchain_head: 184370 } }),
      () => json({ ok: true, result: { masterchain_indexed: -1, masterchain_head: 184370 } }),
      () => json({ ok: true, result: { masterchain_head: 184370 } }),
      () => { throw new DOMException("The operation timed out.", "TimeoutError"); },
    ]) {
      vi.stubGlobal("fetch", async () => answer());
      const projector = new Projector({} as ProjectionDb, {} as TosRpc, new Metrics(), options) as unknown as Internals;
      await expect(projector.sampleContractIndex()).resolves.toBeNull();
    }
  });
});

describe("committing the progress in a projection cycle", () => {
  it("commits only after contracts and staking are written, bounded by the DNS height", async () => {
    vi.stubGlobal("fetch", async () => json({ ok: true, result: { masterchain_indexed: 200, masterchain_head: 200 } }));
    const { internals, committed, dnsHeights, order } = cycleHarness(101);
    let releaseContracts!: () => void;
    internals.syncContracts = () => new Promise<void>((resolve) => { releaseContracts = resolve; });
    const cycle = internals.projectUnderLease("-9223372036854775808", 101);
    await vi.waitFor(() => expect(releaseContracts).toBeTypeOf("function"));
    // Records are still being written: nothing is published yet.
    expect(committed).toEqual([]);
    releaseContracts();
    await cycle;
    // Progress was sampled before anything was read from the source.
    expect(order).toEqual(["status", "dns"]);
    // The source scanned to 200, but DNS history was applied only up to 101.
    expect(dnsHeights).toEqual([101]);
    expect(committed).toEqual([expect.objectContaining({ indexed: 101, head: 200 })]);
  });

  it("keeps the previous progress when a write fails", async () => {
    vi.stubGlobal("fetch", async () => json({ ok: true, result: { masterchain_indexed: 150, masterchain_head: 200 } }));
    const { internals, committed } = cycleHarness(180);
    internals.syncStaking = async () => { throw new Error("staking sync failed (502)"); };
    await expect(internals.projectUnderLease("-9223372036854775808", 180)).rejects.toThrow("staking sync failed");
    expect(committed).toEqual([]);
  });

  it("finishes the cycle when recording the progress fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", async () => json({ ok: true, result: { masterchain_indexed: 150, masterchain_head: 200 } }));
    const { internals } = cycleHarness(180);
    const later: string[] = [];
    (internals as unknown as { db: { setContractIndex: () => Promise<void> } }).db.setContractIndex = async () => { throw new Error("connection terminated"); };
    internals.syncValidators = async () => { later.push("validators"); };
    internals.syncAssets = async () => { later.push("assets"); };
    await expect(internals.projectUnderLease("-9223372036854775808", 180)).resolves.toBeUndefined();
    expect(later).toEqual(["validators", "assets"]);
  });

  it("keeps the previous progress when the source cannot say", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", async () => json({}, 503));
    const { internals, committed } = cycleHarness(180);
    await internals.projectUnderLease("-9223372036854775808", 180);
    expect(committed).toEqual([]);
  });

  it("refreshes every other stream when DNS history cannot be applied, then fails the cycle", async () => {
    vi.stubGlobal("fetch", async () => json({ ok: true, result: { masterchain_indexed: 200, masterchain_head: 200 } }));
    const { internals, committed, metrics } = cycleHarness(200);
    const refreshed: string[] = [];
    internals.syncDnsHistory = async () => { throw new Error("DNS history item violates the TIP-1 projection shape"); };
    internals.syncContracts = async () => { refreshed.push("contracts"); };
    internals.syncStaking = async () => { refreshed.push("staking"); };
    internals.syncValidators = async () => { refreshed.push("validators"); };
    internals.syncGovernance = async () => { refreshed.push("governance"); };
    internals.syncAssets = async () => { refreshed.push("assets"); };
    const cycles = metrics.projectionCycles;
    await expect(internals.projectUnderLease("-9223372036854775808", 200)).rejects.toThrow("TIP-1 projection shape");
    expect(refreshed).toEqual(["contracts", "staking", "validators", "governance", "assets"]);
    // Not a successful cycle, and no progress past the DNS history that was not applied.
    expect(metrics.projectionCycles).toBe(cycles);
    expect(committed).toEqual([]);
  });

  it("does not hide a failure of another stream behind a DNS failure", async () => {
    vi.stubGlobal("fetch", async () => json({ ok: true, result: { masterchain_indexed: 200, masterchain_head: 200 } }));
    const { internals } = cycleHarness(200);
    internals.syncDnsHistory = async () => { throw new Error("DNS history sync failed (502)"); };
    internals.syncStaking = async () => { throw new Error("staking sync failed (502)"); };
    await expect(internals.projectUnderLease("-9223372036854775808", 200)).rejects.toThrow("staking sync failed");
  });

  it("keeps the previous progress when the source has no DNS history to sync", async () => {
    vi.stubGlobal("fetch", async () => json({ ok: true, result: { masterchain_indexed: 200, masterchain_head: 200 } }));
    const { internals, committed } = cycleHarness(200);
    internals.syncDnsHistory = async () => false;
    await internals.projectUnderLease("-9223372036854775808", 200);
    expect(committed).toEqual([]);
  });
});

describe("publishing the progress", () => {
  it("serves the committed progress with the status counts, its lag against the live checkpoint", async () => {
    const status = async (meta: { contract_index?: string; master_seqno?: string }, head = 0) => {
      const db = { pool: { query: async (sql: string) => ({
        rows: sql.includes("count(*)")
          ? [{ blocks: 1, transactions: 1, contracts: 0, assets: 0, latest_indexed_at: null, contract_index: meta.contract_index ?? null, master_seqno: meta.master_seqno ?? null }]
          : [],
      }) } } as unknown as ProjectionDb;
      const metrics = new Metrics();
      metrics.head = head;
      const app = buildServer(db, metrics);
      const result = (await app.inject("/explorer/status")).json().result.contract_index;
      await app.close();
      return result;
    };
    const committed = JSON.stringify({ indexed: 59379, head: 184370, observedAt: 1796512199 });
    // None committed, or deleted by a chain reset.
    expect(await status({})).toBeNull();
    expect(await status({ contract_index: committed, master_seqno: "184370" }))
      .toEqual({ masterchain_indexed: 59379, masterchain_head: 184370, masterchain_lag: 124991, observed_at: 1796512199 });
    // No newer progress committed (say a write keeps failing) while the chain moves on: the lag grows.
    expect(await status({ contract_index: committed, master_seqno: "184500" })).toMatchObject({ masterchain_head: 184500, masterchain_lag: 125121 });
    // Block projection stalls too (the checkpoint stops), but the node's head moves on.
    expect(await status({ contract_index: committed, master_seqno: "184370" }, 184600)).toMatchObject({ masterchain_head: 184600, masterchain_lag: 125221 });
  });

  it("ignores malformed stored progress", () => {
    for (const value of [undefined, "", "{", "null", "{\"indexed\":1}", "{\"indexed\":-1,\"head\":2,\"observedAt\":3}", "{\"indexed\":\"1\",\"head\":2,\"observedAt\":3}"]) {
      expect(parseContractIndex(value)).toBeNull();
    }
    expect(parseContractIndex("{\"indexed\":1,\"head\":2,\"observedAt\":3}")).toEqual({ indexed: 1, head: 2, observedAt: 3 });
  });
});
