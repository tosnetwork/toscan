import { afterEach, expect, it, vi } from "vitest";
import fixture from "@/data/uptime/synthetic.json";
import { parseUptime } from "./uptime";
import { verifyStatistics } from "./validatorStatistics";
import { statistics } from "../../services/query/src/validatorStatistics";
const tally=parseUptime(fixture,fixture.generated_at);
export function chainFixture(){
 const set={utime_since:tally.terms[0]!.since,utime_until:tally.terms[0]!.until,total:2,main:2,total_weight:"30",validators:[1,2].map(i=>({validator_id:String(i).repeat(64),public_key:null,adnl_address:String(i).repeat(64),weight:String(i*10),cumulative_weight:String(i===1?10:30)}))};
 const data=statistics({observed_at:fixture.generated_at,observed_mc_seqno:42,validator_set:set,signatures:[]},null,{total:4,attributed:4,members:{["1".repeat(64)]:3,["2".repeat(64)]:1}},fixture.generated_at);
 return {ok:true as const,result:{...data,network:{global_id:2,zero_state:{...tally.network.zero_state,workchain:-1,seqno:0}},checkpoint:{seqno:42,root_hash:"r",file_hash:"f"},indexed_mc_seqno:42,block_time:fixture.generated_at,economics_error:null,block_protocol_versions:[]},history:[]};
}
afterEach(()=>vi.useRealTimers());
it("binds chain figures to the published network and refuses stale observations",()=>{
 const value=chainFixture();
 expect(verifyStatistics(value,tally,fixture.generated_at).result.halting.coefficient).toBe(1);
 expect(verifyStatistics(value,tally,fixture.generated_at).result.control.coefficient).toBe(2);
 value.result.network.global_id=3;
 expect(()=>verifyStatistics(value,tally,fixture.generated_at)).toThrow(/different zero states/);
 const stale=chainFixture();expect(()=>verifyStatistics(stale,tally,fixture.generated_at+301)).toThrow(/stale/);
});
it("does not let a matching global id hide a different zero state",()=>{
 const value=chainFixture();value.result.network.zero_state.root_hash="c".repeat(64);
 expect(()=>verifyStatistics(value,tally,fixture.generated_at)).toThrow(/different zero states/);
});

it("accepts full serving membership above the ordinary display budget",()=>{
 const value=chainFixture();
 const validators=Array.from({length:300},(_,i)=>({validator_id:(10000+i).toString(16).padStart(64,"0"),public_key:null,adnl_address:"a".repeat(64),weight:"1",cumulative_weight:String(i+1)}));
 const set={utime_since:tally.terms[0]!.since,utime_until:tally.terms[0]!.until,total:300,main:300,total_weight:"300",validators};
 value.result={...value.result,...statistics({observed_mc_seqno:42,observed_at:fixture.generated_at,validator_set:set,signatures:[]},null,{total:0,attributed:0,members:{}},fixture.generated_at)};
 expect(()=>verifyStatistics(value,tally,fixture.generated_at)).not.toThrow();
});
