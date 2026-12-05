import { describe, expect, it } from "vitest";
import { beginCell, Dictionary, type Cell } from "@ton/core";
import { collectEconomics, decodeElector, decodeTiming, readGenesisSetHash } from "./validatorEconomics.js";
import { composite, concentration, production, statistics, termProgress, weightedGroups } from "./validatorStatistics.js";
import type { ValidatorSetSnapshot } from "./types.js";
import type { TosRpc } from "./rpc.js";
const id = "1".repeat(64), owner = "2".repeat(64);
const value = {serialize(c:Cell,b:ReturnType<typeof beginCell>) { b.storeSlice(c.beginParse()); },parse() { throw new Error("test encoder only"); }};
function fixture(active: { id?: number; hash?: Buffer; past?: boolean; pastHash?: Buffer } = {}) {
  const currentSet = beginCell().storeUint(0x12,8).endCell();
  const frozen = Dictionary.empty(Dictionary.Keys.BigUint(256),value);
  frozen.set(BigInt(`0x${id}`),beginCell().storeBuffer(Buffer.from(owner,"hex")).storeUint(100,64).storeCoins(1000).storeBit(false).endCell());
  const past = Dictionary.empty(Dictionary.Keys.Uint(32),value);
  if (active.past !== false) past.set(1000,beginCell().storeUint(2000,32).storeUint(1000,32).storeBuffer(active.pastHash ?? currentSet.hash()).storeDict(frozen).storeCoins(1000).storeCoins(50).storeDict(null).endCell());
  const members = Dictionary.empty(Dictionary.Keys.BigUint(256),value);
  members.set(BigInt(`0x${id}`),beginCell().storeCoins(200).storeUint(1200,32).storeUint(65536,32).storeBuffer(Buffer.alloc(32)).storeBuffer(Buffer.alloc(32)).storeUint(1,16).storeRef(beginCell().endCell()).endCell());
  const election = beginCell().storeUint(2000,32).storeUint(1900,32).storeCoins(100).storeCoins(200).storeDict(members).storeBit(false).storeBit(false).endCell();
  const credits = Dictionary.empty(Dictionary.Keys.BigUint(256),value);
  credits.set(BigInt(`0x${owner}`),beginCell().storeCoins(99).endCell());
  const elector = beginCell().storeMaybeRef(election).storeDict(credits).storeDict(past).storeCoins(500).storeUint(active.id ?? 1000,32).storeBuffer(active.hash ?? currentSet.hash()).endCell();
  const timing=beginCell().storeUint(1000,32).storeUint(300,32).storeUint(100,32).storeUint(1000,32).endCell();
  return {currentSet,elector,timing};
}
const boc = (c:Cell)=>c.toBoc().toString("base64");
function snapshot(): ValidatorSetSnapshot {return {observed_at:1500,observed_mc_seqno:10,signatures:[],validator_set:{utime_since:1000,utime_until:2000,total:1,main:1,total_weight:"100",validators:[{validator_id:id,public_key:null,adnl_address:id,key_id:id,weight:"100",cumulative_weight:"100"}]}};}
describe("validator statistics",()=>{
  it("uses strict threshold crossings, including 21 equal validators",()=>{
    const rows=Array.from({length:21},(_,i)=>({id:String(i).padStart(2,"0"),weight:"100"}));
    expect(concentration(rows).coefficient).toBe(8);
    expect(concentration(rows,3n,2n).coefficient).toBe(15);
    expect(concentration([{id:"a",weight:"10"},{id:"b",weight:"20"}]).members).toEqual(["b"]);
    expect(()=>concentration([{id:"a",weight:"0"}])).toThrow(/Nonpositive/);
  });
  it("never rounds weights before threshold decisions",()=>{
    const rows=[{id:"a",weight:"9007199254740993"},{id:"b",weight:"18014398509481986"}];
    expect(concentration(rows,3n,2n).coefficient).toBe(2);
    expect(concentration([{id:"a",weight:"9007199254740995"},{id:"b",weight:"18014398509481991"}],3n,2n).coefficient).toBe(1);
  });
  it("computes production share and marks incomplete creator coverage unknown",()=>{
    expect(production(1,4,2,4)).toMatchObject({expected:2,ratio:50,shortfall_percent:50});
    expect(production(3,4,2,4).ratio).toBe(150);
    expect(production(1,4,2,4,true,0.25)).toMatchObject({expected:1,ratio:100,uniform_reference:2});
    expect(production(1,4,2,4,true,0.75).expected).toBe(3);
    expect(production(1,4,2,4,true,0.75).ratio).toBeCloseTo(100/3,10);
    expect(production(1,4,2,3).ratio).toBeNull();
    expect(production(1,4,2,4,false).ratio).toBeNull();
    expect(()=>production(5,4,2,4)).toThrow();
  });
  it("decodes economic cells, exact allocations, held/active/activating stake and credit separately",()=>{
    const f=fixture(), elector=decodeElector(boc(f.elector));
    expect(elector.credits[owner]).toBe("99");
    expect(elector.election?.members[0]).toEqual({id,stake:"200"});
    const data=statistics(snapshot(),{block:{workchain:-1,shard:"s",seqno:10,root_hash:"r",file_hash:"f"},timing:decodeTiming(boc(f.timing)),elector,current_set_hash:f.currentSet.hash().toString("hex")},{total:10,attributed:10,members:{[id]:10}},1500);
    expect(data.validators[0]).toMatchObject({active_stake:"1000",activating_stake:"200",held_stake:"1200",returned_credit:"99",weight_share:100});
    expect(data.validators[0]?.rewards[0]).toMatchObject({allocated_bonus:"50",realized_reward:null});
    expect(data.total_stake).toBe("1000");
    expect(data.term).toMatchObject({percent:50,election_opens_at:1700,election_closes_at:1900});
    elector.past[0]!.stake_held=31557600;
    const annual=statistics(snapshot(),{block:{workchain:-1,shard:"s",seqno:10,root_hash:"r",file_hash:"f"},timing:decodeTiming(boc(f.timing)),elector,current_set_hash:f.currentSet.hash().toString("hex")},{total:0,attributed:0,members:{}},1500);
    expect(annual.validators[0]!.rewards[0]!.estimated_apy).toBeCloseTo(5,10);
    elector.election!.finished=true;
    elector.past.push({...elector.past[0]!,election_id:2000,members:[{...elector.past[0]!.members[0]!,stake:"150"}],total_stake:"150"});
    elector.past.push({...elector.past[0]!,election_id:500,members:[{...elector.past[0]!.members[0]!,stake:"300"}],total_stake:"300"});
    const settled=statistics(snapshot(),{block:{workchain:-1,shard:"s",seqno:10,root_hash:"r",file_hash:"f"},timing:decodeTiming(boc(f.timing)),elector,current_set_hash:f.currentSet.hash().toString("hex")},{total:0,attributed:0,members:{}},1500);
    expect(settled.validators[0]).toMatchObject({active_stake:"1000",activating_stake:"150",deactivating_stake:"300",held_stake:"1450"});
    elector.past.push({...elector.past[0]!,election_id:400,members:[{...elector.past[0]!.members[0]!,id:"3".repeat(64),owner:"3".repeat(64),stake:"300"}],total_stake:"300"});
    const departed=statistics(snapshot(),{block:{workchain:-1,shard:"s",seqno:10,root_hash:"r",file_hash:"f"},timing:decodeTiming(boc(f.timing)),elector,current_set_hash:f.currentSet.hash().toString("hex")},{total:0,attributed:0,members:{}},1500).validators.find(v=>v.validator_id==="3".repeat(64));
    expect(departed).toMatchObject({elected:false,active_stake:"0",held_stake:"300",deactivating_stake:"300",production:{expected:null,ratio:null}});

  });
  it("refuses trailing or malformed state and mismatched weights",()=>{
    expect(()=>decodeElector(boc(beginCell().endCell()))).toThrow();
    const f=fixture(); expect(()=>decodeTiming(boc(beginCell().storeSlice(f.timing.beginParse()).storeBit(true).endCell()))).toThrow(/Trailing/);
    const s=snapshot();s.validator_set!.total_weight="101";
    expect(()=>statistics(s,null,{total:0,attributed:0,members:{}},1500)).toThrow(/weight/);
  });
  it("reads every economic input at the named block and refuses a changed checkpoint",async()=>{
    const f=fixture(), block={workchain:-1,shard:"s",seqno:10,root_hash:"r",file_hash:"f"};
    const calls:Record<string,unknown>[]=[];let changed=false;
    const rpc={blockId:async()=>({...block,root_hash:changed?"different":"r"}),call:async(method:string,params:Record<string,unknown>)=>{
      calls.push({method,...params});
      if(method==="getAddressInformation")return {data:boc(f.elector)};
      const c=params.param===1?beginCell().storeBuffer(Buffer.alloc(32,3)).endCell():params.param===15?f.timing:f.currentSet;
      return {config:{bytes:boc(c)}};
    }} as unknown as TosRpc;
    expect((await collectEconomics(rpc,block)).elector.active_id).toBe(1000);
    expect(calls.every(c=>c.seqno===10)).toBe(true);
    changed=true;await expect(collectEconomics(rpc,block)).rejects.toThrow(/checkpoint changed/);
  });
  it("accepts the unelected active set only when it is the network's genesis set",async()=>{
    const block={workchain:-1,shard:"s",seqno:10,root_hash:"r",file_hash:"f"};
    const read=(f:ReturnType<typeof fixture>,genesis?:string)=>collectEconomics({blockId:async()=>block,call:async(method:string,params:Record<string,unknown>)=>{
      if(method==="getAddressInformation")return {data:boc(f.elector)};
      const c=params.param===1?beginCell().storeBuffer(Buffer.alloc(32,3)).endCell():params.param===15?f.timing:f.currentSet;
      return {config:{bytes:boc(c)}};
    }} as unknown as TosRpc,block,genesis);
    const other=Buffer.alloc(32,7);
    const genesisHash=fixture().currentSet.hash().toString("hex");
    // Genesis term before any election: active id 0, no frozen record.
    const first=await read(fixture({id:0,past:false}),genesisHash);
    expect(first.elector).toMatchObject({active_id:0,past:[]});
    expect(statistics(snapshot(),first,{total:0,attributed:0,members:{}},1500).validators[0]).toMatchObject({validator_id:id,active_stake:"0"});
    // Genesis term with the first upcoming set already frozen: its stake is activating, not active.
    const upcoming=await read(fixture({id:0,pastHash:other}),genesisHash);
    expect(statistics(snapshot(),upcoming,{total:0,attributed:0,members:{}},1500).validators[0]).toMatchObject({active_stake:"0",activating_stake:"1200"});
    // The Elector writes the same tuple for a set installed after elections by governance;
    // with the genesis set unknown or different it is still rejected.
    await expect(read(fixture({id:0,pastHash:other}),Buffer.alloc(32,8).toString("hex"))).rejects.toThrow(/commitments differ/);
    await expect(read(fixture({id:0,past:false}))).rejects.toThrow(/commitments differ/);
    // Other mismatches are unchanged.
    await expect(read(fixture({id:0,past:false,hash:Buffer.alloc(32,9)}),genesisHash)).rejects.toThrow(/commitments differ/);
    await expect(read(fixture({id:1000,past:false}),genesisHash)).rejects.toThrow(/commitments differ/);
    await expect(read(fixture({id:2000}),genesisHash)).rejects.toThrow(/commitments differ/);
  });
  it("reads the genesis set from the first masterchain block",async()=>{
    const f=fixture();const calls:Record<string,unknown>[]=[];
    const rpc={call:async(method:string,params:Record<string,unknown>)=>{calls.push({method,...params});return {config:{bytes:boc(f.currentSet)}};}} as unknown as TosRpc;
    expect(await readGenesisSetHash(rpc)).toBe(f.currentSet.hash().toString("hex"));
    expect(calls).toEqual([{method:"getConfigParam",param:34,seqno:1}]);
    await expect(readGenesisSetHash({call:async()=>({})} as unknown as TosRpc)).rejects.toThrow(/Genesis validator set unavailable/);
  });
  it("keeps unknown location/version stake in concentration denominators",()=>{
    expect(weightedGroups([{weight:"30",group:"A"},{weight:"70",group:null}])).toContainEqual({group:"Unknown",weight:"70",share:70});
  });
  it("clamps term progress and refuses a score with any unknown component",()=>{
    expect(termProgress(1000,2000,2500,300,100)).toMatchObject({percent:100,remaining_seconds:0});
    expect(composite(100,85,150)).toBe(95);
    expect(composite(100,85,null)).toBeNull();
  });
});

it("exposes per-validator block protocol reports and keeps realized reward history after departure",()=>{
 const s=snapshot();
 const record={validator_id:"3".repeat(64),owner:"4".repeat(64),election_id:900,stake:"100",allocated_bonus:"7",realized_reward:"7",credited_amount:"107",unfreeze_at:1200,banned:false,estimated_apy:1,credit_block:{workchain:-1,shard:"s",seqno:5,root_hash:"r",file_hash:"f"},source:"Elector unfreeze"};
 const data=statistics(s,null,{total:2,attributed:2,members:{[id]:2},set_bound:true,software:{[id]:[{version:16,capabilities:"9223372036854775808",blocks:2}]}},1500,[record]);
 expect(data.validators.find(v=>v.validator_id===id)).toMatchObject({protocol_version:16,protocol_reports:[{version:16,capabilities:"9223372036854775808",blocks:2}],client_version:null});
 expect(data.validators.find(v=>v.validator_id===record.validator_id)?.rewards).toEqual([record]);
});
it("resolves departed credit owners from retained rewards and never guesses an unknown owner",()=>{
 const f=fixture(),elector=decodeElector(boc(f.elector)),departed="3".repeat(64),oldOwner="4".repeat(64);
 const record={validator_id:departed,owner:oldOwner,election_id:900,stake:"100",allocated_bonus:"7",realized_reward:"7",credited_amount:"107",unfreeze_at:1200,banned:false,estimated_apy:1,credit_block:{workchain:-1,shard:"s",seqno:5,root_hash:"r",file_hash:"f"},source:"Elector unfreeze"};
 elector.credits[oldOwner]="107";
 elector.credits[departed]="999"; // A validator id is never an owner fallback.
 const economics={block:{workchain:-1,shard:"s",seqno:10,root_hash:"r",file_hash:"f"},timing:decodeTiming(boc(f.timing)),elector,current_set_hash:f.currentSet.hash().toString("hex")};
 const counts={total:0,attributed:0,members:{}};
 expect(statistics(snapshot(),economics,counts,1500,[record]).validators.find(v=>v.validator_id===departed)?.returned_credit).toBe("107");
 delete elector.credits[oldOwner];
 expect(statistics(snapshot(),economics,counts,1500,[record]).validators.find(v=>v.validator_id===departed)?.returned_credit).toBe("0"); // Known owner, absent credit.
 elector.past=[];
 elector.credits[id]="999";
 expect(statistics(snapshot(),economics,counts,1500).validators.find(v=>v.validator_id===id)?.returned_credit).toBeNull();
});

it("keeps the serving set fresh when valid elections contain over 256 distinct historical ids",()=>{
 const f=fixture(),elector=decodeElector(boc(f.elector));
 const pending="2".repeat(64),held="3".repeat(64);
 elector.election!.members.push({id:pending,stake:"200"});elector.election!.total_stake="400";
 elector.past.push({...elector.past[0]!,election_id:500,members:[{...elector.past[0]!.members[0]!,id:held,owner:held}]});
 const rewards=Array.from({length:300},(_,i)=>({validator_id:(10000+i).toString(16).padStart(64,"0"),owner:(20000+i).toString(16).padStart(64,"0"),election_id:100+Math.floor(i/5),stake:"100",allocated_bonus:"7",realized_reward:"7",credited_amount:"107",unfreeze_at:200,banned:false,estimated_apy:1,credit_block:null,source:"Elector unfreeze"}));
 const economics={block:{workchain:-1,shard:"s",seqno:10,root_hash:"r",file_hash:"f"},timing:decodeTiming(boc(f.timing)),elector,current_set_hash:f.currentSet.hash().toString("hex")};
 const project=()=>statistics(snapshot(),economics,{total:0,attributed:0,members:{}},1500,rewards);
 expect(project).not.toThrow();
 const result=project();
 expect(result.validators).toHaveLength(256);
 expect(result.validators[0]).toMatchObject({validator_id:id,elected:true,weight:"100",active_stake:"1000",returned_credit:"99"});
 expect(result).toMatchObject({elected_count:1,total_weight:"100",history_rows:{total:302,returned:255,omitted:47,truncated:true,limit:255}});
 expect(result.validators.some(v=>v.validator_id===pending)).toBe(true);
 expect(result.validators.some(v=>v.validator_id===held)).toBe(true);
 expect(result.validators.some(v=>v.validator_id===rewards.at(-1)!.validator_id)).toBe(true);
 expect(result.validators.some(v=>v.validator_id===rewards[0]!.validator_id)).toBe(false);
 expect(project().validators.map(v=>v.validator_id)).toEqual(statistics(snapshot(),economics,{total:0,attributed:0,members:{}},1500,[...rewards].reverse()).validators.map(v=>v.validator_id));
});

it("keeps a valid serving set larger than the ordinary row budget intact",()=>{
 const s=snapshot();
 s.validator_set!.validators=Array.from({length:300},(_,i)=>({validator_id:(10000+i).toString(16).padStart(64,"0"),public_key:null,adnl_address:id,weight:"1",cumulative_weight:String(i+1)}));
 s.validator_set!.total=300;s.validator_set!.main=300;s.validator_set!.total_weight="300";
 const result=statistics(s,null,{total:0,attributed:0,members:{}},1500);
 expect(result.validators).toHaveLength(300);expect(result.validators.every(v=>v.elected)).toBe(true);
 expect(result.history_rows).toMatchObject({limit:0,truncated:false,omitted:0});
});
