import * as economicsModule from "./validatorEconomics.js";
import nativeFixture from "../../../src/api/fixtures/pq-native.json";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectionDb } from "./db.js";
import { Metrics } from "./metrics.js";
import { CONTRACT_KINDS, Projector, isMissingConfigParam, isWalletIndexDisabled, unavailablePqSignatures } from "./projector.js";
import { TosRpc as NodeRpc, TosRpcError, WalletIndexUnavailable, type TosRpc } from "./rpc.js";
import type { BlockId, DnsDomainHistoryItem, GovernanceSnapshot, ValidatorSetConfig, ValidatorSetSnapshot } from "./types.js";

// Typed node errors as the TosRpc adapter raises them from a JSON-RPC error object.
const rpcError = (method: string, message: string, code: number, reason: string, status = 200, retryable = false) =>
  new TosRpcError(`${method} failed (${status}): ${message}`, status, code, { schema_version: 1, reason, retryable });
const absentParam = (id: number) => rpcError("getConfigParam", `config param ${id} not found`, -32004, "CONFIG_PARAM_ABSENT");

const projectionBlock = (seqno: number): BlockId => ({ ...nativeFixture.signature.id, seqno });

afterEach(() => vi.unstubAllGlobals());

describe("contract projection", () => {
  it("requests exactly the contract kinds supported by the current node", () => {
    expect(CONTRACT_KINDS).toEqual([
      "agent_account",
      "task_escrow",
      "dispute",
      "service_actor",
      "capability_registry",
      "contract.pool.nominator",
    ]);
  });
});

describe("DNS history projection", () => {
  it("persists only events whose full checkpoint has already been projected", async () => {
    const applied: DnsDomainHistoryItem[][] = [];
    const db = {
      dnsCursor: async () => ({ mcSeqno: 0, address: "" }),
      applyDnsHistory: async (items: DnsDomainHistoryItem[]) => { applied.push(items); },
    } as unknown as ProjectionDb;
    const eligible = { address: `0:${"11".repeat(32)}`, observed_mc_seqno: 7 } as DnsDomainHistoryItem;
    const future = { address: `0:${"22".repeat(32)}`, observed_mc_seqno: 8 } as DnsDomainHistoryItem;
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      requested.push(String(input));
      return new Response(JSON.stringify({ ok: true, result: [eligible, future] }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    });
    const projector = new Projector(db, {} as TosRpc, new Metrics(), {
      sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1,
    });
    await (projector as unknown as { syncDnsHistory(seqno: number): Promise<boolean> }).syncDnsHistory(7);
    expect(applied).toEqual([[eligible]]);
    expect(requested[0]).toContain("after_mc_seqno=0");
  });

  it("tolerates an old source node only before any DNS history has been stored", async () => {
    const projector = new Projector({
      dnsCursor: async () => ({ mcSeqno: 0, address: "" }),
    } as unknown as ProjectionDb, {} as TosRpc, new Metrics(), {
      sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1,
    });
    vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
    await expect((projector as unknown as { syncDnsHistory(seqno: number): Promise<boolean> }).syncDnsHistory(7))
      .resolves.toBe(false);
  });

  it("fails closed when a source drops DNS history after projection began", async () => {
    const projector = new Projector({
      dnsCursor: async () => ({ mcSeqno: 6, address: `0:${"11".repeat(32)}` }),
    } as unknown as ProjectionDb, {} as TosRpc, new Metrics(), {
      sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1,
    });
    vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
    await expect((projector as unknown as { syncDnsHistory(seqno: number): Promise<boolean> }).syncDnsHistory(7))
      .rejects.toThrow("DNS history sync failed (404)");
  });
});

function validatorSet(key: string, start: number): ValidatorSetConfig {
  return {
    utime_since: start,
    utime_until: start + 100,
    total: 1,
    main: 1,
    total_weight: "100",
    validators: [{ public_key: key, validator_id: key.charCodeAt(0).toString(16).padStart(64, "0"), adnl_address: `adnl-${key}`, weight: "100", cumulative_weight: "100" }],
  };
}

describe("validator projection", () => {
  it.each([34, 36])("refuses validator config %i from another block at the same height", async (wrongParam) => {
    const { id, ...proof } = nativeFixture.signature;
    const requested = vi.fn(async (method: string, params: { param?: number; block_id?: BlockId }) => {
      if (method === "getMasterchainBlockSignatures") return { ...proof, id };
      const wrongId = { ...id, file_hash: btoa("x".repeat(32)) };
      return { block_id: params.param === wrongParam ? wrongId : id, validator_set: validatorSet("key", 100) };
    });
    const rpc = { blockId: async () => id, call: requested } as unknown as TosRpc;
    const recordValidatorSet = vi.fn();
    const db = { recordValidatorSet } as unknown as ProjectionDb;
    const projector = new Projector(db, rpc, new Metrics(), {
      sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1,
    });
    const sync = (projector as unknown as { syncValidators(block: BlockId): Promise<void> }).syncValidators.bind(projector);
    await expect(sync(id)).rejects.toThrow("Invalid PQ response evidence");
    expect(recordValidatorSet).not.toHaveBeenCalled();
    expect(requested.mock.calls).toEqual(
      (wrongParam === 34 ? [34] : [34, 36]).map((param) => [
        "getConfigParam", { param, block_id: id, include_decoded: true },
      ]),
    );
  });

  it("retains current and next proved sets beside the latest proof signatures", async () => {
    const snapshots: ValidatorSetSnapshot[] = [];
    const current = validatorSet("current-key", 100);
    const next = validatorSet("next-key", 200);
    const rpc = {
      masterchainInfo: async () => ({last: nativeFixture.signature.id}),
      blockId: async (_wc: number, _shard: string, seqno: number) => ({ ...nativeFixture.signature.id, seqno }),
      call: async (method: string, params: { param?: number; block_id?: BlockId }) => {
        if (method === "getConfigParam") return { block_id: params.block_id, validator_set: params.param === 34 ? current : next };
        return { signatures: [{ node_id_short: "proof-node", signature: "proof-signature" }] };
      },
    } as unknown as TosRpc;
    const db = { productionCounts: async () => [], recordValidatorStatistics: async () => {}, recordValidatorSet: async (snapshot: ValidatorSetSnapshot) => { snapshots.push(snapshot); } } as unknown as ProjectionDb;
    const projector = new Projector(db, rpc, new Metrics(), {
      sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1,
    });

    await (projector as unknown as { syncValidators(block: BlockId): Promise<void> }).syncValidators(projectionBlock(77));

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({
      observed_mc_seqno: 77,
      validator_set: { validators: [{ public_key: "current-key" }] },
      next_validator_set: { validators: [{ public_key: "next-key" }] },
      signatures: [{ node_id_short: "proof-node" }],
    });
  });

  it.each(["config param 36 not found", "CONFIG_PARAM_ABSENT"])("keeps the current set when the chain reports %s", async (reason) => {
    const snapshots: ValidatorSetSnapshot[] = [];
    const current = validatorSet("current-key", 100);
    const rpc = {
      masterchainInfo: async () => ({last: nativeFixture.signature.id}),
      blockId: async (_wc: number, _shard: string, seqno: number) => ({ ...nativeFixture.signature.id, seqno }),
      call: async (method: string, params: { param?: number; block_id?: BlockId }) => {
        if (method === "getConfigParam" && params.param === 36) throw rpcError(method, reason, -32004, "CONFIG_PARAM_ABSENT");
        if (method === "getConfigParam") return { block_id: params.block_id, validator_set: current };
        return { signatures: [] };
      },
    } as unknown as TosRpc;
    const db = { productionCounts: async () => [], recordValidatorStatistics: async () => {}, recordValidatorSet: async (snapshot: ValidatorSetSnapshot) => { snapshots.push(snapshot); } } as unknown as ProjectionDb;
    const projector = new Projector(db, rpc, new Metrics(), {
      sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1,
    });

    await (projector as unknown as { syncValidators(block: BlockId): Promise<void> }).syncValidators(projectionBlock(78));

    expect(snapshots[0]).toMatchObject({ observed_mc_seqno: 78, next_validator_set: null });
  });
});

describe("governance projection", () => {
  it.each(["syncValidators", "syncGovernance"] as const)("%s stays within the native verified-view capacity", async (sync) => {
    const block = nativeFixture.signature.id;
    let inflight = 0;
    const call = vi.fn(async (method: string, params: { param?: number; block_id?: BlockId }) => {
      if (inflight === 2) throw rpcError(method, "Server busy: verified-view capacity exhausted", -32005, "RATE_LIMITED", 200, true);
      inflight++;
      try {
        await Promise.resolve();
        expect(params.block_id).toEqual(block);
        if (method === "getMasterchainBlockSignatures") return nativeFixture.signature;
        return { block_id: block, config: { bytes: `cell-${params.param}` } };
      } finally {
        inflight--;
      }
    });
    const rpc = { call } as unknown as TosRpc;
    const recordValidatorSet = vi.fn();
    const recordGovernanceSnapshot = vi.fn();
    const db = { recordValidatorSet, recordGovernanceSnapshot } as unknown as ProjectionDb;
    const projector = new Projector(db, rpc, new Metrics(), {
      sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1,
    }) as unknown as { syncValidators(block: BlockId): Promise<void>; syncGovernance(block: BlockId): Promise<void> };
    await projector[sync](block);
    expect(sync === "syncValidators" ? recordValidatorSet : recordGovernanceSnapshot).toHaveBeenCalledTimes(1);
  });

  it("refuses a bundle when governance includes a CP34 answer for another block", async () => {
    const block = nativeFixture.signature.id;
    const rpc = {
      blockId: async () => block,
      call: async (_method: string, params: { param?: number }) => ({
        block_id: params.param === 34 ? { ...block, root_hash: btoa("z".repeat(32)) } : block,
        config: { bytes: `cell-${params.param}` },
      }),
    } as unknown as TosRpc;
    const recordGovernanceSnapshot = vi.fn();
    const db = { recordGovernanceSnapshot } as unknown as ProjectionDb;
    const projector = new Projector(db, rpc, new Metrics(), {
      sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1,
    });
    const sync = (projector as unknown as { syncGovernance(block: BlockId): Promise<void> }).syncGovernance.bind(projector);
    await expect(sync(block)).rejects.toThrow("Invalid PQ response evidence");
    expect(recordGovernanceSnapshot).not.toHaveBeenCalled();
  });

  it("retains only the raw proof-backed configuration commitments exposed by the node", async () => {
    const snapshots: GovernanceSnapshot[] = [];
    const rpc = {
      call: async (_method: string, params: { param?: number; block_id?: BlockId }) => {
        // The node reports an absent parameter as a typed JSON-RPC error inside HTTP 200.
        if (params.param === 36) throw absentParam(36);
        return { block_id: params.block_id, config: { bytes: `cell-${params.param}` } };
      },
    } as unknown as TosRpc;
    const db = { recordGovernanceSnapshot: async (snapshot: GovernanceSnapshot) => { snapshots.push(snapshot); } } as unknown as ProjectionDb;
    const projector = new Projector(db, rpc, new Metrics(), {
      sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1,
    });

    await (projector as unknown as { syncGovernance(block: BlockId): Promise<void> }).syncGovernance(projectionBlock(79));

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({
      observed_mc_seqno: 79,
      parameters: [
        { id: 0, bytes: "cell-0" },
        { id: 8, bytes: "cell-8" },
        { id: 34, bytes: "cell-34" },
        { id: 36, bytes: null },
        { id: 40, bytes: "cell-40" },
        { id: 43, bytes: "cell-43" },
        { id: 48, bytes: "cell-48" },
      ],
    });
  });

  it("does not persist a partial snapshot when a required configuration cell fails", async () => {
    const snapshots: GovernanceSnapshot[] = [];
    const rpc = {
      call: async (_method: string, params: { param?: number; block_id?: BlockId }) => {
        if (params.param === 8) throw new Error("proof unavailable");
        return { block_id: params.block_id, config: { bytes: `cell-${params.param}` } };
      },
    } as unknown as TosRpc;
    const db = { recordGovernanceSnapshot: async (snapshot: GovernanceSnapshot) => { snapshots.push(snapshot); } } as unknown as ProjectionDb;
    const projector = new Projector(db, rpc, new Metrics(), {
      sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1,
    });

    await expect((projector as unknown as { syncGovernance(block: BlockId): Promise<void> }).syncGovernance(projectionBlock(80)))
      .rejects.toThrow("proof unavailable");
    expect(snapshots).toHaveLength(0);
  });
});

describe("PQ signature projection boundary", () => {
  it("retains an explicit unsupported carrier without swallowing transport failures", () => {
    expect(unavailablePqSignatures(new Error("getMasterchainBlockSignatures failed (500): post-quantum block signatures are not supported by JSON-RPC yet"))).toMatchObject({ signatures_available: false });
    expect(() => unavailablePqSignatures(new Error("RPC timeout"))).toThrow("RPC timeout");
  });
});

describe("PQ signature carrier projection", () => {
  it("continues membership projection for the specific unsupported carrier and fails on RPC loss", async () => {
    const snapshots: ValidatorSetSnapshot[] = [];
    let failure = "getMasterchainBlockSignatures failed (500): post-quantum block signatures are not supported by JSON-RPC yet";
    const member = { public_key: null, validator_id: "a".repeat(64), key_id: "b".repeat(64), algorithm_id: 1, pq_public_key: "bytes", weight: "10" };
    const rpc = { masterchainInfo: async () => ({last:nativeFixture.signature.id}), blockId: async (_wc: number, _shard: string, seqno: number) => ({ ...nativeFixture.signature.id, seqno }), call: async (method: string) => {
      if (method === "getMasterchainBlockSignatures") throw new Error(failure);
      return { block_id: projectionBlock(100), validator_set: { ...validatorSet("old", 100), total_weight: "10", validators: [member] } };
    } } as unknown as TosRpc;
    const db = { productionCounts: async () => [], recordValidatorStatistics: async () => {}, recordValidatorSet: async (snapshot: ValidatorSetSnapshot) => { snapshots.push(snapshot); } } as unknown as ProjectionDb;
    const projector = new Projector(db, rpc, new Metrics(), { sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1 });
    const sync = () => (projector as unknown as { syncValidators(block: BlockId): Promise<void> }).syncValidators(projectionBlock(100));
    await sync();
    expect(snapshots[0]).toMatchObject({ validator_set: { validators: [member] }, signatures_available: false });
    failure = "getMasterchainBlockSignatures failed (503): timeout";
    await expect(sync()).rejects.toThrow("timeout"); expect(snapshots).toHaveLength(1);
  });
});

describe("versioned native PQ projection", () => {
  it("retains stable identities and historical verification without attributing latest keys", async () => {
    const snapshots: ValidatorSetSnapshot[] = [];
    let proof = nativeFixture.signature;
    const rpc = {
      masterchainInfo: async () => ({last:nativeFixture.signature.id}),
      blockId: async () => nativeFixture.signature.id,
      call: async (method: string) => method === "getMasterchainBlockSignatures" ? proof : { block_id: nativeFixture.signature.id, validator_set: validatorSet("unrelated-latest-key", 100) },
    } as unknown as TosRpc;
    const db = { productionCounts: async () => [], recordValidatorStatistics: async () => {}, recordValidatorSet: async (snapshot: ValidatorSetSnapshot) => snapshots.push(snapshot) } as unknown as ProjectionDb;
    const projector = new Projector(db, rpc, new Metrics(), { sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1 });
    const sync = () => (projector as unknown as { syncValidators(block: BlockId): Promise<void> }).syncValidators(proof.id);
    await sync();
    expect(snapshots[0]!.signature_evidence?.verification).toEqual(proof.verification);
    expect(snapshots[0]!.signatures).toEqual([]);
    expect(snapshots[0]!.signature_count).toBe(proof.signatures.length);
    expect(snapshots[0]!.signature_payloads_retained).toBe(false);
    expect(snapshots[0]!.signature_evidence?.signer_ids).toEqual(proof.signatures.map((s) => s.validator_id));
    expect(JSON.stringify(snapshots[0])).not.toContain(proof.signatures[0]!.signature);
    expect(snapshots[0]!.signature_evidence).not.toHaveProperty("public_key");
    proof = { ...proof, id: { ...proof.id, file_hash: btoa("x".repeat(32)) } };
    await expect(sync()).rejects.toThrow("Invalid PQ");
    expect(snapshots).toHaveLength(1);
  });
});

describe("network observation isolation",()=>{
  it("does not let one rejected peer address stop other validators or import intake metadata",async()=>{
    const current=validatorSet("current-key",100);current.validators[0]!.adnl_address="a".repeat(64);
    const rpc={masterchainInfo:async()=>({last:nativeFixture.signature.id}),blockId:async()=>nativeFixture.signature.id,
      call:async(method:string,params:{block_id?:BlockId})=>method==="getMasterchainBlockSignatures"?{signatures:[]}:{block_id:params.block_id,validator_set:current}} as unknown as TosRpc;
    const saved:Record<string,unknown>[]=[];
    const db={recordValidatorSet:async()=>{},productionCounts:async()=>[],recordValidatorStatistics:async(v:Record<string,unknown>)=>saved.push(v)} as unknown as ProjectionDb;
    const projector=new Projector(db,rpc,new Metrics(),{sourceUrl:"http://source",batchSize:1,pollMs:1,contractSyncMs:1,
      networkObserver:async()=>{throw new Error("untrusted peer content");},geo:{city:()=>null,asn:()=>null}});
    await (projector as unknown as {syncValidators(block: BlockId):Promise<void>}).syncValidators(projectionBlock(1));
    await projector.runOptionalOnce();
    expect(saved).toHaveLength(1);
    const rows=saved[0]!.validators as Record<string,unknown>[];
    expect(rows[0]).toMatchObject({location:null,location_error:"network-observation-unavailable"});
    expect(JSON.stringify(saved)).not.toContain("untrusted peer content");
  });
});

it("bounds DHT work per refresh and rotates through only current validator ADNL ids",async()=>{
 const current=validatorSet("key",100);
 current.total=9;current.main=9;current.total_weight="900";
 current.validators=Array.from({length:9},(_,i)=>({...current.validators[0]!,validator_id:(i+1).toString(16).padStart(64,"0"),adnl_address:(i+20).toString(16).padStart(64,"0")}));
 const observed:string[]=[];
 const rpc={masterchainInfo:async()=>({last:nativeFixture.signature.id}),blockId:async()=>nativeFixture.signature.id,call:async(method:string,params:{param?:number;block_id?:BlockId})=>method==="getConfigParam"?{block_id:params.block_id,validator_set:params.param===34?current:null}:{signatures:[]}} as unknown as TosRpc;
 const db={productionCounts:async()=>[],recordValidatorStatistics:async()=>{},recordValidatorSet:async()=>{}} as unknown as ProjectionDb;
 const projector=new Projector(db,rpc,new Metrics(),{sourceUrl:"http://source",batchSize:1,pollMs:1,contractSyncMs:1,networkObserver:async id=>{observed.push(id);return null;}});
 const sync=(projector as unknown as {syncValidators(block: BlockId):Promise<void>}).syncValidators.bind(projector);
 await sync(projectionBlock(10));await projector.runOptionalOnce();expect(observed).toEqual(current.validators.slice(0,4).map(v=>v.adnl_address));
 await sync(projectionBlock(11));await projector.runOptionalOnce();expect(observed.slice(4)).toEqual(current.validators.slice(4,8).map(v=>v.adnl_address));
});

it("starts from the last published locations after a restart, keeping only current, matching ones",async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date(1700000000000));
 try {
  const now=1700000000;
  const current=validatorSet("key",100);
  current.total=6;current.main=6;current.total_weight="600";
  current.validators=Array.from({length:6},(_,i)=>({...current.validators[0]!,validator_id:(i+1).toString(16).padStart(64,"0"),adnl_address:(i+20).toString(16).padStart(64,"0")}));
  const id=(i:number)=>(i+1).toString(16).padStart(64,"0"), adnl=(i:number)=>(i+20).toString(16).padStart(64,"0");
  const geo=(i:number,adnl_id:string,expires_at=now+600)=>({adnl_id,public_address:`10.0.0.${i}`,public_port:null,country:"FI",city:null,asn:null,provider:null,data_center:null,observed_at:now-60,expires_at,database:"db",license:"l"});
  // 4 and 5 are outside the rotation's first four. 5's cached address belongs to another ADNL id.
  const published=new Map([[id(4),geo(4,adnl(4))],[id(5),geo(5,"f".repeat(64))],["9".repeat(64),geo(9,"9".repeat(64))]]);
  const rpc={masterchainInfo:async()=>({last:nativeFixture.signature.id}),blockId:async()=>nativeFixture.signature.id,call:async(method:string,params:{param?:number;block_id?:BlockId})=>method==="getConfigParam"?{block_id:params.block_id,validator_set:params.param===34?current:null}:{signatures:[]}} as unknown as TosRpc;
  const saved:Record<string,unknown>[]=[];let loads=0;
  const db={productionCounts:async()=>[],recordValidatorSet:async()=>{},recordValidatorStatistics:async(v:Record<string,unknown>)=>saved.push(v),
   publishedValidatorLocations:async()=>{loads++;return published;}} as unknown as ProjectionDb;
  const projector=new Projector(db,rpc,new Metrics(),{sourceUrl:"http://source",batchSize:1,pollMs:1,contractSyncMs:1,networkObserver:async()=>null});
  const sync=(projector as unknown as {syncValidators(block: BlockId):Promise<void>}).syncValidators.bind(projector);
  await sync(projectionBlock(10));await projector.runOptionalOnce();
  const rows=saved[0]!.validators as {validator_id:string;location:{public_address:string}|null}[];
  expect(rows.find(r=>r.validator_id===id(4))?.location?.public_address).toBe("10.0.0.4");
  expect(rows.find(r=>r.validator_id===id(5))?.location).toBeNull();
  expect(rows.some(r=>r.validator_id==="9".repeat(64))).toBe(false);
  await sync(projectionBlock(11));await projector.runOptionalOnce();
  expect(loads).toBe(1);
 }finally{vi.useRealTimers();}
});

it("projects validator statistics when the published locations cannot be read",async()=>{
 const current=validatorSet("key",100);
 const rpc={masterchainInfo:async()=>({last:nativeFixture.signature.id}),blockId:async()=>nativeFixture.signature.id,call:async(method:string,params:{param?:number;block_id?:BlockId})=>method==="getConfigParam"?{block_id:params.block_id,validator_set:params.param===34?current:null}:{signatures:[]}} as unknown as TosRpc;
 const saved:unknown[]=[];
 const db={productionCounts:async()=>[],recordValidatorSet:async()=>{},recordValidatorStatistics:async(v:unknown)=>saved.push(v),publishedValidatorLocations:async()=>{throw new Error("db down");}} as unknown as ProjectionDb;
 const warn=vi.spyOn(console,"warn").mockImplementation(()=>{});
 const projector=new Projector(db,rpc,new Metrics(),{sourceUrl:"http://source",batchSize:1,pollMs:1,contractSyncMs:1,networkObserver:async()=>null});
 await (projector as unknown as {syncValidators(block: BlockId):Promise<void>}).syncValidators(projectionBlock(10));await projector.runOptionalOnce();
 expect(saved).toHaveLength(1);
 expect(warn).toHaveBeenCalledWith("published validator locations not loaded","db down");
 warn.mockRestore();
});

it("keeps valid DHT locations when serialized lookups start after the chain snapshot",async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date(1700000000000));
 try {
  const current=validatorSet("key",100);
  current.total=4;current.main=4;current.total_weight="400";
  current.validators=Array.from({length:4},(_,i)=>({...current.validators[0]!,validator_id:(i+1).toString(16).padStart(64,"0"),adnl_address:(i+20).toString(16).padStart(64,"0")}));
  const rpc={masterchainInfo:async()=>({last:nativeFixture.signature.id}),blockId:async()=>nativeFixture.signature.id,call:async(method:string,params:{param?:number;block_id?:BlockId})=>method==="getConfigParam"?{block_id:params.block_id,validator_set:params.param===34?current:null}:{signatures:[]}} as unknown as TosRpc;
  const saved:Record<string,unknown>[]=[];
  const db={productionCounts:async()=>[],recordValidatorSet:async()=>{},recordValidatorStatistics:async(v:Record<string,unknown>)=>saved.push(v)} as unknown as ProjectionDb;
  const projector=new Projector(db,rpc,new Metrics(),{sourceUrl:"http://source",batchSize:1,pollMs:1,contractSyncMs:1,networkObserver:async adnl_id=>{
   await Promise.resolve();
   vi.setSystemTime(Date.now()+2000); // The serialized resolver reaches the next peer.
   const observed_at=Math.floor(Date.now()/1000);
   return {adnl_id,address:[8,8,4,4].join("."),observed_at,expires_at:observed_at+300,source:"verified-dht"};
  }});
  await (projector as unknown as {syncValidators(block: BlockId):Promise<void>}).syncValidators(projectionBlock(10));
  await projector.runOptionalOnce();
  const rows=saved[0]!.validators as {location:{observed_at:number}|null;location_error:string|null}[];
  expect(rows).toHaveLength(4);
  expect(rows.every(r=>r.location!==null && r.location_error===null)).toBe(true);
  expect(rows.map(r=>r.location!.observed_at)).toEqual([1700000002,1700000004,1700000006,1700000008]);
 }finally{vi.useRealTimers();}
});

it("continues governance and assets when optional validator statistics cannot be projected",async()=>{
 const current=validatorSet("key",100);
 const block={...nativeFixture.signature.id,seqno:10};
 const rpc={masterchainInfo:async()=>({last:block}),blockId:async()=>block,call:async(method:string,params:{param?:number;block_id?:BlockId})=>method==="getConfigParam"?{block_id:params.block_id,validator_set:params.param===34?current:null}:{signatures:[]}} as unknown as TosRpc;
 const db={setContractIndex:async()=>{}, setDnsZone: async () => {},checkpoint:async()=>({seqno:10,rootHash:null}),acquireProjectionLease:async()=>async()=>{},recordValidatorSet:async()=>{},productionCounts:async()=>{throw new Error("optional statistics unavailable");}} as unknown as ProjectionDb;
 const projector=new Projector(db,rpc,new Metrics(),{sourceUrl:"http://source",batchSize:1,pollMs:1,contractSyncMs:1});
 const stages=projector as unknown as {syncDnsHistory(n:number):Promise<void>;syncContracts():Promise<void>;syncStaking():Promise<void>;syncGovernance(block: BlockId):Promise<void>;syncAssets():Promise<void>};
 const spies=[vi.spyOn(stages,"syncDnsHistory").mockResolvedValue(),vi.spyOn(stages,"syncContracts").mockResolvedValue(),vi.spyOn(stages,"syncStaking").mockResolvedValue(),vi.spyOn(stages,"syncGovernance").mockResolvedValue(),vi.spyOn(stages,"syncAssets").mockResolvedValue(),vi.spyOn(console,"warn").mockImplementation(()=>{})];
 try {
  await expect(projector.cycle()).resolves.toBeUndefined();
  await projector.runOptionalOnce();
  expect(spies[5]).toHaveBeenCalled();
  expect(spies[3]).toHaveBeenCalledWith(block);expect(spies[4]).toHaveBeenCalledTimes(1);
 }finally{for(const spy of spies)spy.mockRestore();}
});

it("publishes a fresh serving-set snapshot with over 256 retained historical identities",async()=>{
 const current=validatorSet("key",100),serving=current.validators[0]!.validator_id!;
 const block={...nativeFixture.signature.id,seqno:10};
 const elector={active_id:100,active_hash:"hash",election:null,credits:{},past:[{election_id:100,unfreeze_at:300,stake_held:100,hash:"hash",total_stake:"100",bonuses:"1",members:[{id:serving,owner:serving,weight:"100",stake:"100",banned:false}]}]};
 const records=Array.from({length:300},(_,i)=>({validator_id:(10000+i).toString(16).padStart(64,"0"),owner:(20000+i).toString(16).padStart(64,"0"),election_id:1+Math.floor(i/5),stake:"100",allocated_bonus:"1",realized_reward:"1",credited_amount:"101",unfreeze_at:50,banned:false,estimated_apy:1,credit_block:null,source:"Elector unfreeze"}));
 const economy=vi.spyOn(economicsModule,"collectEconomics").mockResolvedValue({block,timing:{elected_for:100,begin_before:40,end_before:10,held_for:100},elector,current_set_hash:"hash"});
 const saved:Record<string,unknown>[]=[];
 const rpc={masterchainInfo:async()=>({last:block}),blockId:async()=>block,call:async(method:string,params:{param?:number;block_id?:BlockId})=>method==="getConfigParam"?{block_id:params.block_id,validator_set:params.param===34?current:null}:method==="getBlockHeader"?{global_id:2,gen_utime:150}:{signatures:[]}} as unknown as TosRpc;
 const db={recordValidatorSet:async()=>{},productionCounts:async()=>[],validatorRewardState:async()=>({seqno:9,elector,records}),recordValidatorRewardState:async()=>{},recordValidatorStatistics:async(v:Record<string,unknown>)=>saved.push(v)} as unknown as ProjectionDb;
 try{
  const projector=new Projector(db,rpc,new Metrics(),{sourceUrl:"http://source",batchSize:1,pollMs:1,contractSyncMs:1});
  await (projector as unknown as {syncValidators(block: BlockId):Promise<void>}).syncValidators(projectionBlock(10));
  await projector.runOptionalOnce();
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({observed_mc_seqno:10,elected_count:1,history_rows:{total:300,returned:255,omitted:45,truncated:true}});
  expect((saved[0]!.validators as Record<string,unknown>[])[0]).toMatchObject({validator_id:serving,elected:true,active_stake:"100"});
 }finally{economy.mockRestore();}
});

for(const failure of ["missing binary","timeout","repeated network error","invalid evidence"]){
 it(`indexes past each checkpoint despite optional native ${failure}`,async()=>{
  const {TosRpc:Rpc}=await import("./rpc.js");
  const {nativeBlockReader}=await import("./nativeObservers.js");
  let head=1,checkpoint={seqno:0,rootHash:null as string|null};
  const id=(seqno:number)=>({workchain:-1,shard:"-9223372036854775808",seqno,root_hash:seqno.toString(16).padStart(64,"0"),file_hash:(seqno+100).toString(16).padStart(64,"0")});
  const reader=vi.fn(failure==="missing binary"?nativeBlockReader("missing-observation-client-for-test","global-config.json"):failure==="invalid evidence"?async()=>Buffer.from("invalid block"):async()=>{throw Object.assign(new Error(failure),{code:failure==="timeout"?"ETIMEDOUT":"ECONNRESET"});});
  vi.stubGlobal("fetch",vi.fn(async(input:string|URL|Request,init?:RequestInit)=>{
   const method=new URL(String(input)).pathname.slice(1),body=JSON.parse(String(init?.body??"{}"));
   const result=method==="getMasterchainInfo"?{last:id(head)}:method==="lookupBlock"?id(body.seqno):method==="shards"?{shards:[]}:method==="getBlockHeader"?{id:id(body.seqno),gen_utime:1700000000+body.seqno}:{id:id(body.seqno),incomplete:false,transactions:[{account:"a".repeat(64),lt:String(body.seqno),hash:`tx-${body.seqno}`} ]};
   return new Response(JSON.stringify({ok:true,result}),{status:200});
  }));
  const indexed:number[]=[];
  const db={setContractIndex:async()=>{}, setDnsZone: async () => {},checkpoint:async()=>checkpoint,acquireProjectionLease:async()=>async()=>{},applyBundles:async(bundles:import("./types.js").MasterchainBundle[])=>{
   for(const b of bundles){indexed.push(b.seqno);expect(b.blocks[0]!.transactions).toHaveLength(1);expect(b.blocks[0]!.attribution_status).toBe("unavailable");checkpoint={seqno:b.seqno,rootHash:b.rootHash};}
  }} as unknown as ProjectionDb;
  const rpc=new Rpc({baseUrl:"http://node",blockReader:reader});
  const projector=new Projector(db,rpc,new Metrics(),{sourceUrl:"http://source",batchSize:1,pollMs:1,contractSyncMs:1});
  const stages=projector as unknown as {syncDnsHistory(n:number):Promise<void>;syncContracts():Promise<void>;syncStaking():Promise<void>;syncValidators(block: BlockId):Promise<void>;syncGovernance(block: BlockId):Promise<void>;syncAssets():Promise<void>};
  const spies=[vi.spyOn(stages,"syncDnsHistory").mockResolvedValue(),vi.spyOn(stages,"syncContracts").mockResolvedValue(),vi.spyOn(stages,"syncStaking").mockResolvedValue(),vi.spyOn(stages,"syncValidators").mockResolvedValue(),vi.spyOn(stages,"syncGovernance").mockResolvedValue(),vi.spyOn(stages,"syncAssets").mockResolvedValue()];
  try{
   for(head=1;head<=3;head++)await expect(projector.cycle()).resolves.toBeUndefined();
   expect(indexed).toEqual([1,2,3]);expect(checkpoint.seqno).toBe(3);expect(reader).not.toHaveBeenCalled();
   expect(spies[4]).toHaveBeenCalledTimes(3);expect(spies[5]).toHaveBeenCalledTimes(3);
  }finally{for(const spy of spies)spy.mockRestore();}
 });
}

it("does not let a pending DHT/statistics lookup delay subsequent core indexing",async()=>{
 const current=validatorSet("key",100);current.validators[0]!.adnl_address="a".repeat(64);
 let head=1,checkpoint={seqno:0,rootHash:null as string|null};
 let finish!:(value:null)=>void;
 const observer=vi.fn(()=>new Promise<null>(resolve=>{finish=resolve;}));
 const id=(seqno:number)=>({...nativeFixture.signature.id,seqno});
 const rpc={masterchainInfo:async()=>({last:id(head)}),blockId:async(_w:number,_s:string,n:number)=>id(n),masterchainBundle:async(_s:string,n:number)=>({seqno:n,rootHash:id(n).root_hash,blocks:[]}),call:async(method:string,params:{param?:number;block_id?:BlockId})=>method==="getConfigParam"?{block_id:params.block_id,validator_set:params.param===34?current:null}:{signatures:[]}} as unknown as TosRpc;
 const db={setContractIndex:async()=>{}, setDnsZone: async () => {},checkpoint:async()=>checkpoint,acquireProjectionLease:async()=>async()=>{},applyBundles:async(bundles:import("./types.js").MasterchainBundle[])=>{const last=bundles.at(-1)!;checkpoint={seqno:last.seqno,rootHash:last.rootHash};},recordValidatorSet:async()=>{},productionCounts:async()=>[],recordValidatorStatistics:async()=>{}} as unknown as ProjectionDb;
 const projector=new Projector(db,rpc,new Metrics(),{sourceUrl:"http://source",batchSize:1,pollMs:1,contractSyncMs:1,networkObserver:observer});
 const stages=projector as unknown as {syncDnsHistory(n:number):Promise<void>;syncContracts():Promise<void>;syncStaking():Promise<void>;syncGovernance(block: BlockId):Promise<void>;syncAssets():Promise<void>};
 const spies=[vi.spyOn(stages,"syncDnsHistory").mockResolvedValue(),vi.spyOn(stages,"syncContracts").mockResolvedValue(),vi.spyOn(stages,"syncStaking").mockResolvedValue(),vi.spyOn(stages,"syncGovernance").mockResolvedValue(),vi.spyOn(stages,"syncAssets").mockResolvedValue()];
 let optional:Promise<void>|undefined;
 try{
  await projector.cycle();optional=projector.runOptionalOnce();
  await vi.waitFor(()=>expect(observer).toHaveBeenCalledTimes(1));
  for(head=2;head<=3;head++)await projector.cycle();
  expect(checkpoint.seqno).toBe(3);expect(spies[4]).toHaveBeenCalledTimes(3);
  finish(null);await optional;
 }finally{if(finish)finish(null);await optional;for(const spy of spies)spy.mockRestore();}
});

describe("missing configuration parameters", () => {
  it("treats only the typed absence of the requested parameter as missing", () => {
    expect(isMissingConfigParam(absentParam(36), 36)).toBe(true);
    expect(isMissingConfigParam(absentParam(36), 43)).toBe(false);
    expect(isMissingConfigParam(absentParam(360), 36)).toBe(false);
    // Matching text with another code, reason or status is a failure, not an absence.
    expect(isMissingConfigParam(rpcError("getConfigParam", "config param 36 not found", -32603, "UPSTREAM_UNAVAILABLE", 200, true), 36)).toBe(false);
    expect(isMissingConfigParam(rpcError("getConfigParam", "config param 36 not found", -32004, "NOT_FOUND"), 36)).toBe(false);
    expect(isMissingConfigParam(rpcError("getConfigParam", "config param 36 not found", -32004, "CONFIG_PARAM_ABSENT", 500), 36)).toBe(false);
    expect(isMissingConfigParam(new TosRpcError("getConfigParam failed (500): config param 36 not found", 500, -32603), 36)).toBe(false);
    expect(isMissingConfigParam(new Error("getConfigParam failed (200): config param 36 not found"), 36)).toBe(false);
    expect(isMissingConfigParam(new TosRpcError("getConfigParam failed (429): rate limited", 429), 36)).toBe(false);
    // A matching code and reason that is retryable, or of an unknown schema, is not definitive.
    expect(isMissingConfigParam(rpcError("getConfigParam", "config param 36 not found", -32004, "CONFIG_PARAM_ABSENT", 200, true), 36)).toBe(false);
    expect(isMissingConfigParam(new TosRpcError("getConfigParam failed (200): config param 36 not found", 200, -32004, { schema_version: 2, reason: "CONFIG_PARAM_ABSENT", retryable: false }), 36)).toBe(false);
  });
});

describe("asset projection without a wallet index", () => {
  const disabled = (method: string) => rpcError(method, "wallet index disabled on this node", -32601, "METHOD_NOT_FOUND");
  const setup = (rpcMethods: { accountTokens?: () => Promise<unknown>; accountNfts?: () => Promise<unknown> }) => {
    const replaceAssetSnapshot = vi.fn();
    const pendingAssetAccounts = vi.fn(async () => ["-1:aa", "-1:bb"]);
    const rpc = {
      accountTokens: vi.fn(rpcMethods.accountTokens ?? (async () => [])),
      accountNfts: vi.fn(rpcMethods.accountNfts ?? (async () => [])),
      tokenData: async () => { throw rpcError("getTokenData", "not a token", -32004, "NOT_FOUND"); },
    };
    const db = { pendingAssetAccounts, unreadBalances: async () => [], replaceAssetSnapshot } as unknown as ProjectionDb;
    const projector = new Projector(db, rpc as unknown as TosRpc, new Metrics(), { sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1 });
    return { rpc, replaceAssetSnapshot, pendingAssetAccounts, run: () => (projector as unknown as { syncAssets(): Promise<void> }).syncAssets() };
  };

  it("pauses without recording empty holdings, warns once and retries the same accounts", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { replaceAssetSnapshot, pendingAssetAccounts, run } = setup({ accountTokens: async () => { throw disabled("getAccountTokens"); } });
    await expect(run()).resolves.toBeUndefined();
    await expect(run()).resolves.toBeUndefined();
    expect(replaceAssetSnapshot).not.toHaveBeenCalled();
    expect(pendingAssetAccounts).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("pauses when only the NFT listing is refused", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { replaceAssetSnapshot, run } = setup({ accountNfts: async () => { throw disabled("getAccountNfts"); } });
    await expect(run()).resolves.toBeUndefined();
    expect(replaceAssetSnapshot).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("records holdings once the wallet index answers", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let indexed = false;
    const { replaceAssetSnapshot, run } = setup({ accountTokens: async () => { if (!indexed) throw disabled("getAccountTokens"); return []; } });
    await run();
    expect(replaceAssetSnapshot).not.toHaveBeenCalled();
    indexed = true;
    await run();
    expect(replaceAssetSnapshot.mock.calls.map((call) => call[0])).toEqual(["-1:aa", "-1:bb"]);
    warn.mockRestore();
  });

  it("still fails the cycle on any other error", async () => {
    const { run } = setup({ accountTokens: async () => { throw new TosRpcError("getAccountTokens failed (502): upstream unavailable", 502); } });
    await expect(run()).rejects.toThrow("upstream unavailable");
  });

  it("fails the cycle when a genuine failure settles after a refusal", async () => {
    const { replaceAssetSnapshot, run } = setup({
      accountTokens: async () => { throw disabled("getAccountTokens"); },
      accountNfts: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); throw new TosRpcError("getAccountNfts failed (502): upstream unavailable", 502); },
    });
    await expect(run()).rejects.toThrow("getAccountNfts failed (502)");
    expect(replaceAssetSnapshot).not.toHaveBeenCalled();
  });

  it("recognises only the typed wallet index refusal of the holdings methods", () => {
    expect(isWalletIndexDisabled(disabled("getAccountTokens"))).toBe(true);
    expect(isWalletIndexDisabled(disabled("getAccountNfts"))).toBe(true);
    expect(isWalletIndexDisabled(disabled("getTokenData"))).toBe(false);
    expect(isWalletIndexDisabled(rpcError("getAccountTokens", "wallet index disabled on this node", -32603, "UPSTREAM_UNAVAILABLE", 200, true))).toBe(false);
    expect(isWalletIndexDisabled(rpcError("getAccountTokens", "wallet index disabled on this node", -32601, "METHOD_NOT_FOUND", 500))).toBe(false);
    expect(isWalletIndexDisabled(new Error("getAccountTokens failed (200): wallet index disabled on this node"))).toBe(false);
    expect(isWalletIndexDisabled(rpcError("getAccountTokens", "wallet index disabled on this node", -32601, "METHOD_NOT_FOUND", 200, true))).toBe(false);
    expect(isWalletIndexDisabled(rpcError("getAccountTokens", "node not synced", -32603, "UPSTREAM_UNAVAILABLE", 200, true))).toBe(false);
  });
});

describe("asset projection with a separate wallet upstream", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const settled = { complete: true, pending: 0, lost: 0, unverifiable: 0, unfinished_block: false, needs_rebuild: false, parked: 0,
    replay: { masterchain_seqno: 7, source_seqno: 7, caught_up: true, replay_ceiling: null, settled: true, initialized: true } };
  const MASTER = `0:${"1A".repeat(32)}`, WALLET = `0:${"2B".repeat(32)}`;
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  const notToken = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32004, message: "not a token", data: { schema_version: 1, reason: "NOT_FOUND", retryable: false } } }), { status: 200 });
  // The real client against two origins: the node answers getTokenData, and
  // `wallet` decides what the wallet upstream does with a holdings read.
  const setup = (wallet: (method: string) => Response | Promise<Response>, walletIndex: { baseUrl: string } | null = { baseUrl: "http://wallet" }) => {
    const walletCalls: string[] = [], nodeCalls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input)), method = url.pathname.slice(1);
      if (url.origin === "http://wallet") { walletCalls.push(method); return wallet(method); }
      nodeCalls.push(method);
      return method === "getTokenData" ? notToken() : wallet(method);
    }));
    const replaceAssetSnapshot = vi.fn();
    const pendingAssetAccounts = vi.fn(async () => ["0:aa", "0:bb"]);
    const db = { pendingAssetAccounts, unreadBalances: async () => [], replaceAssetSnapshot } as unknown as ProjectionDb;
    const projector = new Projector(db, new NodeRpc({ baseUrl: "http://node", walletIndex: walletIndex ?? undefined }), new Metrics(), { sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1 });
    return { walletCalls, nodeCalls, replaceAssetSnapshot, pendingAssetAccounts, run: () => (projector as unknown as { syncAssets(): Promise<void> }).syncAssets() };
  };
  const holdings = (index_state: unknown, held = true) => (method: string) => ok(method === "getAccountTokens"
    ? { "@type": "wallet.accountTokens", index_state, tokens: held ? [{ token_master: MASTER, token_wallet: WALLET, last_lt: "5" }] : [] }
    : { "@type": "wallet.accountNfts", index_state, nfts: [] });

  it("records holdings read from the wallet upstream, with lower-case addresses", async () => {
    const { walletCalls, nodeCalls, replaceAssetSnapshot, run } = setup(holdings(settled));
    await run();
    expect(replaceAssetSnapshot.mock.calls.map((call) => call[0])).toEqual(["0:aa", "0:bb"]);
    // The wallet's balance is read from the node; an answer that is not a
    // wallet-data stack leaves the balance unknown without failing the scan.
    expect(replaceAssetSnapshot.mock.calls[0]?.slice(1, 3)).toEqual([[{ token_master: MASTER.toLowerCase(), token_wallet: WALLET.toLowerCase(), last_lt: "5", balance: null }], []]);
    expect(replaceAssetSnapshot.mock.calls[0]?.[3]).toEqual([expect.objectContaining({ address: MASTER.toLowerCase(), kind: "token" })]);
    expect(new Set(walletCalls)).toEqual(new Set(["getAccountTokens", "getAccountNfts"]));
    expect(new Set(nodeCalls)).toEqual(new Set(["getTokenData", "runGetMethod"]));
  });

  it("pauses when the wallet upstream is down: no empty holdings, one warning, a growing wait, then recovery", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let clock = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    let down = true;
    const { walletCalls, replaceAssetSnapshot, pendingAssetAccounts, run } = setup((method) => {
      if (down) throw new TypeError("fetch failed");
      return holdings(settled)(method);
    });
    await expect(run()).resolves.toBeUndefined();
    expect(replaceAssetSnapshot).not.toHaveBeenCalled();
    expect(walletCalls).toHaveLength(2);
    // Inside the wait the upstream is not asked again, so a hanging upstream
    // cannot cost every cycle a request timeout.
    clock += 29_999;
    await run();
    expect(walletCalls).toHaveLength(2);
    expect(pendingAssetAccounts).toHaveBeenCalledTimes(1);
    clock += 1;
    await run();
    expect(walletCalls).toHaveLength(4);
    // The second failure in a row doubles the wait.
    clock += 59_999;
    await run();
    expect(walletCalls).toHaveLength(4);
    clock += 1;
    await run();
    expect(walletCalls).toHaveLength(6);
    expect(replaceAssetSnapshot).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe("asset projection paused: getAccountTokens: the wallet upstream is unavailable (fetch failed)");
    down = false;
    clock += 120_000;
    await run();
    expect(replaceAssetSnapshot.mock.calls.map((call) => call[0])).toEqual(["0:aa", "0:bb"]);
    // After a success the wait starts again from its minimum.
    down = true;
    await run();
    clock += 30_000;
    const before = walletCalls.length;
    await run();
    expect(walletCalls.length).toBe(before + 2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("never waits longer than five minutes between attempts", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const { walletCalls, run } = setup(() => new Response("bad gateway", { status: 502 }));
    for (let attempt = 0; attempt < 12; attempt++) { await run(); clock += 300_000; }
    expect(walletCalls).toHaveLength(24);
  });

  it("leaves accounts pending while the index is incomplete, and records them once it is complete", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let index: unknown = { ...settled, complete: false, pending: 4 };
    const { walletCalls, replaceAssetSnapshot, run } = setup((method) => holdings(index, false)(method));
    await run();
    // An incomplete answer is quick, so it is asked again on the next cycle.
    await run();
    expect(walletCalls).toHaveLength(4);
    expect(replaceAssetSnapshot).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("the wallet index is incomplete (complete is not true, pending=4)");
    index = { ...settled, replay: { ...settled.replay, caught_up: false } };
    await run();
    expect(replaceAssetSnapshot).not.toHaveBeenCalled();
    index = settled;
    await run();
    expect(replaceAssetSnapshot.mock.calls.map((call) => call.slice(0, 3))).toEqual([["0:aa", [], []], ["0:bb", [], []]]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("leaves accounts pending on an incomplete answer from the node itself", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { walletCalls, nodeCalls, replaceAssetSnapshot, run } = setup(holdings({ ...settled, complete: false, parked: 1 }, false), null);
    await expect(run()).resolves.toBeUndefined();
    expect(walletCalls).toEqual([]);
    expect(nodeCalls).toContain("getAccountTokens");
    expect(replaceAssetSnapshot).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("without a wallet upstream a node failure still fails the cycle", async () => {
    const { run, replaceAssetSnapshot } = setup(() => new Response("bad gateway", { status: 502 }), null);
    const error = await run().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(WalletIndexUnavailable);
    expect(replaceAssetSnapshot).not.toHaveBeenCalled();
  });

  it("still fails the cycle on a node fault while the wallet upstream is down", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      if (new URL(String(input)).origin === "http://wallet") throw new TypeError("fetch failed");
      return ok({ "@type": "ext.tokens.unknownData" });
    }));
    const replaceAssetSnapshot = vi.fn();
    const db = { pendingAssetAccounts: async () => ["0:aa"], unreadBalances: async () => [], replaceAssetSnapshot } as unknown as ProjectionDb;
    const projector = new Projector(db, new NodeRpc({ baseUrl: "http://node", walletIndex: { baseUrl: "http://wallet" } }), new Metrics(), { sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 1 });
    await expect((projector as unknown as { syncAssets(): Promise<void> }).syncAssets()).rejects.toThrow("discriminator");
    expect(replaceAssetSnapshot).not.toHaveBeenCalled();
  });

  it("keeps projecting blocks and stays healthy while the wallet upstream is down", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const MC = "-9223372036854775808";
    const mc = (seqno: number) => ({ workchain: -1, shard: MC, seqno, root_hash: `m${seqno}`, file_hash: `mf${seqno}` });
    const walletCalls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input)), method = url.pathname.slice(1), body = JSON.parse(String(init?.body ?? "{}"));
      if (url.origin === "http://wallet") { walletCalls.push(method); throw new TypeError("fetch failed"); }
      if (method === "getAccountTokens" || method === "getAccountNfts") throw new Error("holdings must not be read from the node");
      if (method === "getTokenData") return notToken();
      const result = method === "getMasterchainInfo" ? { last: mc(10) }
        : method === "lookupBlock" ? mc(body.seqno)
        : method === "shards" ? { shards: [] }
        : method === "getBlockHeader" ? { id: mc(body.seqno), gen_utime: 1_700_000_000 + body.seqno }
        : { id: mc(body.seqno), incomplete: false, transactions: [] };
      return ok(result);
    }));
    let checkpoint = { seqno: 9, rootHash: "m9" as string | null };
    const replaceAssetSnapshot = vi.fn();
    const db = { setContractIndex: async () => {}, setDnsZone: async () => {}, checkpoint: async () => checkpoint, acquireProjectionLease: async () => async () => {},
      applyBundles: async (bundles: import("./types.js").MasterchainBundle[]) => { for (const b of bundles) checkpoint = { seqno: b.seqno, rootHash: b.rootHash }; },
      pendingAssetAccounts: async () => ["0:aa"], unreadBalances: async () => [], replaceAssetSnapshot } as unknown as ProjectionDb;
    const metrics = new Metrics();
    const projector = new Projector(db, new NodeRpc({ baseUrl: "http://node", walletIndex: { baseUrl: "http://wallet" } }), metrics, { sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 60_000 });
    const stages = projector as unknown as Record<string, () => Promise<void>>;
    for (const name of ["syncDnsHistory", "syncContracts", "syncStaking", "syncValidators", "syncGovernance"]) vi.spyOn(stages, name).mockResolvedValue();
    await projector.cycle();
    expect(checkpoint.seqno).toBe(10);
    expect(metrics.sourceHealthy).toBe(true);
    expect(walletCalls).toEqual(expect.arrayContaining(["getAccountTokens", "getAccountNfts"]));
    expect(replaceAssetSnapshot).not.toHaveBeenCalled();
    expect(warn.mock.calls.filter((call) => String(call[0]).startsWith("asset projection paused"))).toHaveLength(1);
  });
});

it("keeps its checkpoint when a shard walk is refused, and indexes every block once the node answers", async () => {
  const { TosRpc: Rpc } = await import("./rpc.js");
  const MC = "-9223372036854775808";
  const mc = (seqno: number) => ({ workchain: -1, shard: MC, seqno, root_hash: `m${seqno}`, file_hash: `mf${seqno}` });
  const bc = (seqno: number) => ({ workchain: 0, shard: MC, seqno, root_hash: `b${seqno}`, file_hash: `bf${seqno}` });
  let ancestry = false;
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const method = new URL(String(input)).pathname.slice(1), body = JSON.parse(String(init?.body ?? "{}"));
    const id = body.workchain === 0 ? bc(body.seqno) : mc(body.seqno);
    const result = method === "getMasterchainInfo" ? { last: mc(10) }
      : method === "lookupBlock" ? id
      : method === "shards" ? { shards: [bc(body.seqno === 9 ? 2 : 5)] }
      : method === "getBlockHeader" ? { id, gen_utime: 1_700_000_000 + body.seqno, ...(body.workchain === 0 && ancestry ? { prev_blocks: [bc(body.seqno - 1)] } : {}) }
      : { id, incomplete: false, transactions: [] };
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  }));
  let checkpoint = { seqno: 9, rootHash: "m9" as string | null };
  const applied: number[][] = [];
  const db = { setContractIndex: async () => {}, setDnsZone: async () => {}, checkpoint: async () => checkpoint, acquireProjectionLease: async () => async () => {},
    applyBundles: async (bundles: import("./types.js").MasterchainBundle[]) => {
      for (const b of bundles) { applied.push(b.blocks.filter((x) => x.workchain === 0).map((x) => x.seqno)); checkpoint = { seqno: b.seqno, rootHash: b.rootHash }; }
    } } as unknown as ProjectionDb;
  const projector = new Projector(db, new Rpc({ baseUrl: "http://node" }), new Metrics(), { sourceUrl: "http://source", batchSize: 1, pollMs: 1, contractSyncMs: 60_000 });
  const stages = projector as unknown as Record<string, () => Promise<void>>;
  const spies = ["syncDnsHistory", "syncContracts", "syncStaking", "syncValidators", "syncGovernance", "syncAssets"].map((name) => vi.spyOn(stages, name).mockResolvedValue());
  try {
    await expect(projector.cycle()).rejects.toThrow(/lacks its previous blocks/);
    expect(applied).toEqual([]);
    expect(checkpoint.seqno).toBe(9);
    ancestry = true;
    await projector.cycle();
    expect(applied).toEqual([[5, 4, 3]]);
    expect(checkpoint.seqno).toBe(10);
  } finally {
    for (const spy of spies) spy.mockRestore();
    vi.unstubAllGlobals();
  }
});
