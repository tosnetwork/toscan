import { expect,it } from "vitest";
import { allocation,reconcileRewards } from "./validatorRewards.js";
import type { ElectorState,FrozenElection } from "./validatorEconomics.js";
const election:FrozenElection={election_id:1,unfreeze_at:100,stake_held:1000,hash:"h",total_stake:"3",bonuses:"5",members:[{id:"a",owner:"o",weight:"9",stake:"1",banned:false},{id:"b",owner:"p",weight:"1",stake:"2",banned:false}]};
const state=(past:FrozenElection[]):ElectorState=>({active_id:2,active_hash:"h",credits:{},election:null,past});
it("allocates by integer stake, not voting weight, and realizes at the exact unfreeze without receipts",async()=>{
 expect(allocation(election).map(r=>r.allocated_bonus)).toEqual(["1","3"]);
 const previous={seqno:10,elector:state([election]),records:allocation(election)};
 const calls:number[]=[];
 const result=await reconcileRewards(previous,state([]),20,async seqno=>{calls.push(seqno);return {block:{workchain:-1,shard:"s",seqno,root_hash:"r",file_hash:"f"},elector:{...state(seqno<17?[{...election,bonuses:"8"}]:[]),credits:seqno<17?{}:{o:"3",p:"7"}}};});
 expect(result.records[0]).toMatchObject({allocated_bonus:"2",credited_amount:"3",realized_reward:"2",credit_block:{seqno:17}});
 expect(result.records[1]).toMatchObject({credited_amount:"7",realized_reward:"5"});
 expect(calls).toContain(16);expect(calls).toContain(17);expect(calls.length).toBeLessThanOrEqual(6);
 expect((await reconcileRewards(result,state([]),21,async()=>{throw new Error("must not reread");})).records).toEqual(result.records);
});
it("uses the last ban state and fails closed when historical state is pruned",async()=>{
 const previous={seqno:10,elector:state([election]),records:allocation(election)};
 await expect(reconcileRewards(previous,state([]),20,async()=>{throw new Error("pruned");})).rejects.toThrow(/pruned/);
 const banned={...election,members:election.members.map(m=>({...m,banned:true}))};
 const result=await reconcileRewards(previous,state([]),11,async seqno=>({block:{workchain:-1,shard:"s",seqno,root_hash:"r",file_hash:"f"},elector:state(seqno===10?[banned]:[])}));
 expect(result.records.every(r=>r.realized_reward==="0"&&r.credited_amount==="0")).toBe(true);
});

it("does not invent a credit delta when recovery or other effects share the unfreeze block",async()=>{
 const previous={seqno:10,elector:state([election]),records:allocation(election)};
 const result=await reconcileRewards(previous,state([]),11,async seqno=>({block:{workchain:-1,shard:"s",seqno,root_hash:"r",file_hash:"f"},elector:state(seqno===10?[election]:[])}));
 expect(result.records.every(r=>r.realized_reward===null && r.source.includes("obscured"))).toBe(true);
});

it("refuses unbounded per-election reward projections",()=>{
 const members=Array.from({length:4096},(_,i)=>({...election.members[0]!,id:String(i),stake:"1"}));
 expect(allocation({...election,total_stake:"4096",members})).toHaveLength(4096);
 expect(()=>allocation({...election,members:Array.from({length:4097},()=>election.members[0]!)})).toThrow(/bound/);
});
