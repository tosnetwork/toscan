import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import fixture from "@/data/uptime/synthetic.json";
import ValidatorUptimeView from "./ValidatorUptimeView.vue";
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
function setup(file: typeof fixture = fixture) {
  vi.useFakeTimers(); vi.setSystemTime(new Date(file.generated_at * 1000));
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, text: async () => JSON.stringify(file) }));
  return mount(ValidatorUptimeView, { global: { stubs: { RouterLink: { template: "<a><slot /></a>" } } } });
}
it("renders sample cells, accessible labels, standby probes and filters", async () => {
  const wrapper = setup(); await flushPromises();
  expect(wrapper.text()).toContain("Projection, not chain authority");
  expect(wrapper.findAll(".uptime-table tbody tr")).toHaveLength(3);
  expect(wrapper.findAll(".uptime-cells [data-state='signed']")).toHaveLength(4);
  expect(wrapper.find(".uptime-cells span").attributes("title")).toContain("handover-");
  expect(wrapper.find("meter").attributes("low")).toBe("85");
  for (const state of ["signed", "missed", "excused", "pending", "not-elected"]) {
    expect(wrapper.find(`.uptime-cells [data-state='${state}']`).exists()).toBe(true);
  }
  await wrapper.find("select[aria-label='Filter by role']").setValue("standby");
  expect(wrapper.findAll(".uptime-table tbody tr")).toHaveLength(1);
  expect(wrapper.find(".uptime-table tbody").text()).toContain("sb-03");
  wrapper.unmount();
});
it.each([80, 85])("shows the published %i percent threshold in the heading, column and meters", async (threshold) => {
  const wrapper = setup({ ...structuredClone(fixture), threshold_percent: threshold }); await flushPromises();
  const other = threshold === 80 ? 85 : 80;
  const availability = wrapper.findAll(".section-heading").find((h) => h.text().includes("Availability"));
  expect(availability?.text()).toContain(`${threshold}% of assessed samples`);
  expect(wrapper.find(".uptime-table thead").text()).toContain(`Uptime / ${threshold}% threshold`);
  expect(wrapper.find(".uptime-table thead").text()).not.toContain(`${other}%`);
  const meters = wrapper.findAll(".uptime-table meter");
  expect(meters.length).toBeGreaterThan(0);
  for (const meter of meters) {
    expect(meter.attributes("low")).toBe(String(threshold));
    expect(meter.attributes("aria-label")).toContain(`threshold ${threshold} percent`);
  }
  wrapper.unmount();
});
it("shows a clear missing-file state and never invents uptime", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }));
  const wrapper = mount(ValidatorUptimeView); await flushPromises();
  expect(wrapper.find("[role='alert']").text()).toContain("404");
  expect(wrapper.find(".uptime-table tbody").exists()).toBe(false);
  wrapper.unmount();
});

it("keeps the table mounted, identities expanded and focus during background refresh",async()=>{
 const wrapper=setup();await flushPromises();
 // Attach the mounted tree so focus is tracked by the DOM implementation.
 document.body.append(wrapper.element);
 const table=wrapper.get(".uptime-table").element;
 const details=wrapper.get(".uptime-table details").element as HTMLDetailsElement;details.open=true;
 const cell=wrapper.get(".uptime-cells span").element as HTMLElement;cell.focus();
 let finish!:(value:Response)=>void;
 vi.mocked(fetch).mockReturnValueOnce(new Promise(resolve=>{finish=resolve;}) as Promise<Response>);
 await vi.advanceTimersByTimeAsync(60000);await flushPromises();
 expect(wrapper.get(".uptime-table").element).toBe(table);
 expect(document.activeElement).toBe(cell);expect(details.open).toBe(true);
 finish(new Response(JSON.stringify(fixture)));await flushPromises();
 expect(wrapper.get(".uptime-table").element).toBe(table);
 expect(document.activeElement).toBe(cell);expect(details.open).toBe(true);
 wrapper.unmount();
});

it("drops expired coordinator metrics while retaining fresh independent chain figures",async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date((fixture.generated_at+6*3600-30)*1000));
 const {statistics}=await import("../../services/query/src/validatorStatistics");
 const id="1".repeat(64);
 vi.stubGlobal("fetch",vi.fn(async(input:string|URL|Request)=>{
  if(String(input).includes("validators-uptime"))return {ok:true,text:async()=>JSON.stringify(fixture)};
  const now=Math.floor(Date.now()/1000);
  const data=statistics({observed_at:now,observed_mc_seqno:42,signatures:[],validator_set:{utime_since:fixture.terms[0]!.since,utime_until:fixture.terms[0]!.until,total:1,main:1,total_weight:"100",validators:[{validator_id:id,public_key:null,adnl_address:id,weight:"100",cumulative_weight:"100"}]}},null,{total:1,attributed:1,set_bound:true,members:{[id]:1}},now);
  return {ok:true,json:async()=>({ok:true,result:{...data,network:{global_id:2,zero_state:{...fixture.network.zero_state,workchain:-1}},checkpoint:{seqno:42,root_hash:"r",file_hash:"f"},indexed_mc_seqno:42,block_time:now,economics_error:null,block_protocol_versions:[]},history:[]})};
 }));
 const wrapper=mount(ValidatorUptimeView,{global:{stubs:{RouterLink:{template:"<a><slot /></a>"}}}});await flushPromises();
 const row=()=>wrapper.get(".analytics-panel .data-table tbody tr");
 expect(row().findAll("td")[3]!.text()).toContain("2 sample credits");
 expect(row().findAll("td")[7]!.text()).not.toBe("Unavailable");
 await vi.advanceTimersByTimeAsync(60000);await flushPromises();
 expect(wrapper.find(".uptime-table").exists()).toBe(false);
 expect(wrapper.text()).toContain("stale");
 expect(wrapper.find(".analytics-panel table").exists()).toBe(true);
 expect(row().findAll("td")[3]!.text()).toContain("Unavailable sample credits");
 expect(row().findAll("td")[3]!.text()).toContain("Last signed Unavailable");
 expect(row().findAll("td")[7]!.text()).toBe("Unavailable");
 expect(wrapper.get(".analytics-panel").text()).toContain("0 known / 1 unknown");
 wrapper.unmount();
});
