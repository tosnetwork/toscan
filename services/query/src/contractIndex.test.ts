import { afterEach, describe, expect, it, vi } from "vitest";
import { parseContractIndex, type ProjectionDb } from "./db.js";
import { Metrics, type ContractIndexProgress } from "./metrics.js";
import { Projector } from "./projector.js";
import { buildServer } from "./server.js";
import type { TosRpc } from "./rpc.js";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const options = { sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1 };
type Internals = {
  sampleContractIndex(): Promise<ContractIndexProgress | null>;
  projectUnderLease(shard: string, head: number): Promise<void>;
  syncDnsHistory: (height: number) => Promise<void>;
  syncContracts: () => Promise<void>;
  syncStaking: () => Promise<void>;
  syncValidators: () => Promise<void>;
  syncGovernance: () => Promise<void>;
  syncAssets: () => Promise<void>;
};

/** A projector whose projection steps are stubs, over a DB that records committed progress. */
function cycleHarness(checkpoint: number) {
  const committed: Array<ContractIndexProgress | null> = [];
  const db = {
    checkpoint: async () => ({ seqno: checkpoint, rootHash: null }),
    setContractIndex: async (progress: ContractIndexProgress | null) => { committed.push(progress); },
  } as unknown as ProjectionDb;
  const metrics = new Metrics();
  const projector = new Projector(db, {} as TosRpc, metrics, options);
  const internals = projector as unknown as Internals;
  const dnsHeights: number[] = [];
  internals.syncDnsHistory = async (height) => { dnsHeights.push(height); };
  internals.syncContracts = async () => undefined;
  internals.syncStaking = async () => undefined;
  internals.syncValidators = async () => undefined;
  internals.syncGovernance = async () => undefined;
  internals.syncAssets = async () => undefined;
  return { internals, metrics, committed, dnsHeights };
}

describe("sampling the source's progress", () => {
  it("reads the scanned and head masterchain blocks with a deadline", async () => {
    const calls: Array<{ url: string; signal?: AbortSignal | null }> = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      calls.push({ url: String(input), signal: init?.signal });
      return json({ ok: true, result: { masterchain_indexed: 59379, masterchain_head: 184370 } });
    });
    const progress = await (new Projector({} as ProjectionDb, {} as TosRpc, new Metrics(), options) as unknown as Internals).sampleContractIndex();
    expect(progress).toMatchObject({ indexed: 59379, head: 184370 });
    expect(calls[0]?.url).toBe("http://source/explorer/status");
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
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
    const { internals, metrics, committed, dnsHeights } = cycleHarness(101);
    let releaseContracts!: () => void;
    internals.syncContracts = () => new Promise<void>((resolve) => { releaseContracts = resolve; });
    const cycle = internals.projectUnderLease("-9223372036854775808", 101);
    await vi.waitFor(() => expect(releaseContracts).toBeTypeOf("function"));
    // Records are still being written: nothing is published yet.
    expect(committed).toEqual([]);
    expect(metrics.contractIndex).toBeNull();
    releaseContracts();
    await cycle;
    // The source scanned to 200, but DNS history was applied only up to 101.
    expect(dnsHeights).toEqual([101]);
    expect(committed).toEqual([expect.objectContaining({ indexed: 101, head: 200 })]);
    expect(metrics.render()).toContain("toscan_contract_index_lag 99");
  });

  it("keeps the previous progress when a write fails", async () => {
    vi.stubGlobal("fetch", async () => json({ ok: true, result: { masterchain_indexed: 150, masterchain_head: 200 } }));
    const { internals, committed } = cycleHarness(180);
    internals.syncStaking = async () => { throw new Error("staking sync failed (502)"); };
    await expect(internals.projectUnderLease("-9223372036854775808", 180)).rejects.toThrow("staking sync failed");
    expect(committed).toEqual([]);
  });

  it("clears the progress when the source cannot say", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", async () => json({}, 503));
    const { internals, metrics, committed } = cycleHarness(180);
    metrics.contractIndex = { indexed: 1, head: 2, observedAt: 3 };
    await internals.projectUnderLease("-9223372036854775808", 180);
    expect(committed).toEqual([null]);
    expect(metrics.contractIndex).toBeNull();
    expect(metrics.render()).not.toContain("toscan_contract_index_lag");
  });
});

describe("publishing the progress", () => {
  it("serves the committed progress from shared metadata, with its lag", async () => {
    const store: { value?: string } = {};
    const db = { pool: { query: async (sql: string) => ({
      rows: sql.includes("count(*)") ? [{ blocks: 1, transactions: 1, contracts: 0, assets: 0, latest_indexed_at: null }]
        : sql.includes("'contract_index'") ? (store.value === undefined ? [] : [{ value: store.value }]) : [],
    }) } } as unknown as ProjectionDb;
    expect((await buildServer(db, new Metrics()).inject("/explorer/status")).json().result.contract_index).toBeNull();
    store.value = JSON.stringify({ indexed: 59379, head: 184370, observedAt: 1796512199 });
    // A fresh server (the status counts are cached per server) as a replica would see it.
    expect((await buildServer(db, new Metrics()).inject("/explorer/status")).json().result.contract_index).toEqual({
      masterchain_indexed: 59379, masterchain_head: 184370, masterchain_lag: 124991, observed_at: 1796512199,
    });
  });

  it("ignores malformed stored progress", () => {
    for (const value of [undefined, "", "{", "null", "{\"indexed\":1}", "{\"indexed\":-1,\"head\":2,\"observedAt\":3}", "{\"indexed\":\"1\",\"head\":2,\"observedAt\":3}"]) {
      expect(parseContractIndex(value)).toBeNull();
    }
    expect(parseContractIndex("{\"indexed\":1,\"head\":2,\"observedAt\":3}")).toEqual({ indexed: 1, head: 2, observedAt: 3 });
  });
});
