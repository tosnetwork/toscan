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
 const data=statistics({observed_at:fixture.generated_at,observed_mc_seqno:42,signatures:[],validator_set:{utime_since:tally.terms[0]!.since,utime_until:tally.terms[0]!.until,total:2,main:2,total_weight:"30",validators:[1,2].map(i=>({validator_id:String(i).repeat(64),public_key:null,adnl_address:String(i).repeat(64),weight:String(i*10),cumulative_weight:String(i===1?10:30)}))}},null,{total:4,attributed:0,members:{}},fixture.generated_at);
 vi.stubGlobal("fetch",vi.fn().mockResolvedValue({ok:true,json:async()=>({ok:true,result:{...data,network:{global_id:2,zero_state:{...tally.network.zero_state,workchain:-1,seqno:0}},checkpoint:{seqno:42,root_hash:"r",file_hash:"f"},indexed_mc_seqno:42,block_time:fixture.generated_at,economics_error:null,block_protocol_versions:[]},history:[]})}));
 const wrapper=mount(ValidatorAnalytics,{props:{tally}});await flushPromises();
 expect(wrapper.text()).toContain("Halting coefficient");
 expect(wrapper.findAll(".data-table-wrap").every(w=>w.attributes("tabindex")==="0" && Boolean(w.attributes("aria-label")))).toBe(true);
 expect(wrapper.text()).toContain("Unknown: 100.00%");
 expect(wrapper.text()).toContain("Uniform reference");
 expect(wrapper.text()).toContain("Unavailable · 0 attributed");
 expect(wrapper.text()).toContain("Realized rewards need settlement receipts");
 expect(wrapper.text()).toContain("0 known / 2 unknown");
 wrapper.unmount();
});
it("keeps standby probes out of the network signing series",()=>{
 const wrapper=mount(ValidatorTermHistory,{props:{tally}});
 expect(wrapper.get(".data-table-wrap").attributes("tabindex")).toBe("0");
 // The two probes count for S2, but never become signing credits.
 expect(wrapper.text()).toContain("28.57%");
 expect(wrapper.text()).toContain("36.36%");
 wrapper.unmount();
});
