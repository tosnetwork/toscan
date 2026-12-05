import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

const home = vi.hoisted(() => ({ getHome: vi.fn() }));
vi.mock("@/api/explorer", () => ({ getHome: home.getHome }));
vi.mock("@/components/GlobalSearch.vue", () => ({ default: { template: "<form />" } }));

import HomeView from "./HomeView.vue";

afterEach(() => { home.getHome.mockReset(); });

function view() {
  return mount(HomeView, { global: { stubs: { RouterLink: { template: "<a><slot /></a>" }, LoadState: { template: "<div><slot /></div>" }, BlockRows: true, TransactionRows: true } } });
}

it("suggests the latest loaded masterchain block, never a fixed number", async () => {
  home.getHome.mockResolvedValue({ blocks: [{ seqno: 179587 }, { seqno: 179586 }], transactions: [], tasks: [], services: [] });
  const wrapper = view();
  await flushPromises();
  expect(wrapper.get("[data-search-hint]").text()).toBe("179587");
  wrapper.unmount();
});

it("keeps the first suggested block while the page refreshes", async () => {
  vi.useFakeTimers();
  home.getHome.mockResolvedValueOnce({ blocks: [{ seqno: 100 }], transactions: [], tasks: [], services: [] })
    .mockResolvedValue({ blocks: [{ seqno: 107 }], transactions: [], tasks: [], services: [] });
  const wrapper = view();
  await flushPromises();
  expect(wrapper.get("[data-search-hint]").text()).toBe("100");
  await vi.advanceTimersByTimeAsync(13_000);
  await flushPromises();
  expect(home.getHome.mock.calls.length).toBeGreaterThan(1);
  expect(wrapper.get("[data-search-hint]").text()).toBe("100");
  wrapper.unmount();
  vi.useRealTimers();
});

it("shows no number until a block has loaded", async () => {
  home.getHome.mockReturnValue(new Promise(() => undefined));
  const wrapper = view();
  await flushPromises();
  expect(wrapper.find("[data-search-hint]").exists()).toBe(false);
  expect(wrapper.text()).toContain("or a TOS address");
  wrapper.unmount();
});
