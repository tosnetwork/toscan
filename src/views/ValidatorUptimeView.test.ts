import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import fixture from "@/data/uptime/synthetic.json";
import ValidatorUptimeView from "./ValidatorUptimeView.vue";
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
function setup() {
  vi.useFakeTimers(); vi.setSystemTime(new Date(fixture.generated_at * 1000));
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, text: async () => JSON.stringify(fixture) }));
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
it("shows a clear missing-file state and never invents uptime", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }));
  const wrapper = mount(ValidatorUptimeView); await flushPromises();
  expect(wrapper.find("[role='alert']").text()).toContain("404");
  expect(wrapper.find(".uptime-table tbody").exists()).toBe(false);
  wrapper.unmount();
});
