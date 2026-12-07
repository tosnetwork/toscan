import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { parseUptime } from "@/api/uptime";
import fixture from "@/data/uptime/synthetic.json";
import ValidatorAnalytics from "./ValidatorAnalytics.vue";
import ValidatorTermHistory from "./ValidatorTermHistory.vue";
import { statistics } from "../../services/query/src/validatorStatistics";
const tally=parseUptime(fixture,fixture.generated_at);
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});
it("renders real chain figures with sources, unknown coverage and no fabricated realized payments",async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date(fixture.generated_at*1000));
 const historical=Array.from({length:300},(_,i)=>({validator_id:(10000+i).toString(16).padStart(64,"0"),owner:(20000+i).toString(16).padStart(64,"0"),election_id:1+Math.floor(i/5),stake:"100",allocated_bonus:"1",realized_reward:null,credited_amount:null,unfreeze_at:100,banned:false,estimated_apy:null,credit_block:null,source:"Elector allocation"}));
 const data=statistics({observed_at:fixture.generated_at,observed_mc_seqno:42,signatures:[],validator_set:{utime_since:tally.terms[0]!.since,utime_until:tally.terms[0]!.until,total:2,main:2,total_weight:"30",validators:[1,2].map(i=>({validator_id:String(i).repeat(64),public_key:null,adnl_address:String(i).repeat(64),weight:String(i*10),cumulative_weight:String(i===1?10:30)}))}},null,{total:4,attributed:0,members:{}},fixture.generated_at,historical);
 vi.stubGlobal("fetch",vi.fn().mockResolvedValue({ok:true,json:async()=>({ok:true,result:{...data,network:{global_id:2,zero_state:{...tally.network.zero_state,workchain:-1,seqno:0}},checkpoint:{seqno:42,root_hash:"r",file_hash:"f"},indexed_mc_seqno:42,block_time:fixture.generated_at,economics_error:null,block_protocol_versions:[]},history:[]})}));
 const wrapper=mount(ValidatorAnalytics,{props:{tally}});await flushPromises();
 expect(wrapper.text()).toContain("Halting coefficient");
 expect(wrapper.text()).toContain("History truncated: showing 254 newest non-serving identities; 46 older identities omitted");
 expect(wrapper.findAll(".data-table-wrap").every(w=>w.attributes("tabindex")==="0" && Boolean(w.attributes("aria-label")))).toBe(true);
 expect(wrapper.text()).toContain("Unknown: 100.00%");
 // While the term is being attributed, show progress, never a bare "Unavailable" production figure.
 expect(wrapper.text()).toContain("Attributing term blocks: 0 of 4 (0%)");
 expect(wrapper.text()).toContain("After attribution");
 expect(wrapper.text()).not.toMatch(/not provided|Physical data centre|actual skipped slots|Client release: not broadcast|Unavailable · \d+ attributed/);
 expect(wrapper.text()).toContain("Realized reward means the Elector credited");
 expect(wrapper.text()).toContain("Awaiting sample");
 // No election open is a known state; only a failed Elector read is unavailable.
 expect(wrapper.text()).toContain("Open election none open now");
 wrapper.unmount();
 const failed=await fetch("").then(r=>r.json());
 vi.stubGlobal("fetch",vi.fn().mockResolvedValue({ok:true,json:async()=>({...failed,result:{...failed.result,economics_error:"RPC unavailable at the named checkpoint"}})}));
 const unreadable=mount(ValidatorAnalytics,{props:{tally}});await flushPromises();
 expect(unreadable.text()).toContain("Open election Unavailable");
 expect(unreadable.text()).not.toContain("none open now");
 unreadable.unmount();
});
it("keeps standby probes out of the network signing series",()=>{
 const wrapper=mount(ValidatorTermHistory,{props:{tally}});
 expect(wrapper.get(".data-table-wrap").attributes("tabindex")).toBe("0");
 // The two probes count for S2, but never become signing credits.
 expect(wrapper.text()).toContain("28.57%");
 expect(wrapper.text()).toContain("36.36%");
 wrapper.unmount();
});
it("revalidates cached figures against the current tally before refresh completes and hides them on failure",async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date(fixture.generated_at*1000));
 const id="1".repeat(64);
 const data=statistics({observed_at:fixture.generated_at,observed_mc_seqno:42,signatures:[],validator_set:{utime_since:tally.terms[0]!.since,utime_until:tally.terms[0]!.until,total:1,main:1,total_weight:"100",validators:[{validator_id:id,public_key:null,adnl_address:id,weight:"100",cumulative_weight:"100"}]}},null,{total:1,attributed:1,set_bound:true,members:{[id]:1}},fixture.generated_at);
 const otherZero={...tally.network.zero_state,root_hash:"f".repeat(64)};
 const payload={ok:true,result:{...data,network:{global_id:2,zero_state:{...otherZero,workchain:-1}},checkpoint:{seqno:42,root_hash:"r",file_hash:"f"},indexed_mc_seqno:42,block_time:fixture.generated_at,economics_error:null,block_protocol_versions:[]},history:[]};
 const response=()=>({ok:true,json:async()=>payload});
 let complete!:(value:ReturnType<typeof response>)=>void;
 const fetcher=vi.fn().mockResolvedValueOnce(response()).mockReturnValueOnce(new Promise(resolve=>{complete=resolve;}));
 vi.stubGlobal("fetch",fetcher);
 const wrapper=mount(ValidatorAnalytics,{props:{tally:null}});await flushPromises();
 expect(wrapper.find("table").exists()).toBe(true); // Chain request won the initial race.
 await wrapper.setProps({tally});
 expect(wrapper.find("table").exists()).toBe(false); // Hide even while refresh is pending.
 expect(wrapper.text()).toContain("different zero states");
 complete(response());await flushPromises();
 expect(wrapper.find("table").exists()).toBe(false);
 expect(wrapper.text()).not.toContain("Score =");
 fetcher.mockResolvedValueOnce(response());
 await wrapper.setProps({tally:{...tally,network:{...tally.network,zero_state:otherZero}}});await flushPromises();
 expect(wrapper.find("table").exists()).toBe(true); // Fresh verification permits recovery.
 expect(wrapper.text()).toContain("Score =");
 fetcher.mockRejectedValueOnce(new Error("offline"));
 await wrapper.get("button").trigger("click");await flushPromises();
 expect(wrapper.find("table").exists()).toBe(false);
 expect(wrapper.text()).toContain("The explorer data service is unreachable");
 wrapper.unmount();
});
