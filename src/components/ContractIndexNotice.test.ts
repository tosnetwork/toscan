import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

const api = vi.hoisted(() => ({ getExplorerStatus: vi.fn() }));
vi.mock("@/api/explorer", () => ({ getExplorerStatus: api.getExplorerStatus }));

import ContractIndexNotice from "./ContractIndexNotice.vue";

afterEach(() => { api.getExplorerStatus.mockReset(); });

const status = (contract_index: unknown) => ({ blocks: 1, transactions: 1, contracts: 0, assets: 0, latest_indexed_at: null, masterchain_head: 184370, masterchain_indexed: 184370, masterchain_lag: 0, checkpoints: [], contract_index });

it("says how far the contract index has scanned when it is catching up", async () => {
  api.getExplorerStatus.mockResolvedValue(status({ masterchain_indexed: 59379, masterchain_head: 184370, masterchain_lag: 124991, observed_at: 1 }));
  const wrapper = mount(ContractIndexNotice);
  await flushPromises();
  const notice = wrapper.get("[data-contract-index-lag]");
  // Inside a live region that was already mounted, so it is announced.
  expect(notice.element.parentElement?.getAttribute("role")).toBe("status");
  expect(notice.text()).toContain("catching up");
  expect(notice.text()).toContain(`block #${(59379).toLocaleString()}; the chain is at #${(184370).toLocaleString()}`);
  expect(notice.text()).toContain("lists and counts below may be incomplete");
  wrapper.unmount();
});

it("mounts the live region empty before the status arrives", async () => {
  api.getExplorerStatus.mockReturnValue(new Promise(() => undefined));
  const wrapper = mount(ContractIndexNotice);
  await flushPromises();
  expect(wrapper.get("[role='status']").text()).toBe("");
  wrapper.unmount();
});

it("scopes the staking warning to pool records and totals", async () => {
  api.getExplorerStatus.mockResolvedValue(status({ masterchain_indexed: 59379, masterchain_head: 184370, masterchain_lag: 124991, observed_at: 1 }));
  const wrapper = mount(ContractIndexNotice, { props: { scope: "staking" } });
  await flushPromises();
  expect(wrapper.get("[data-contract-index-lag]").text()).toContain("pool records and totals below may be incomplete");
  wrapper.unmount();
});

it("stays quiet at the index's normal rhythm, when progress is unknown, and when status fails", async () => {
  for (const answer of [
    () => Promise.resolve(status({ masterchain_indexed: 184310, masterchain_head: 184370, masterchain_lag: 60, observed_at: 1 })),
    () => Promise.resolve(status(null)),
    () => Promise.resolve(status(undefined)),
    () => Promise.reject(new Error("offline")),
  ]) {
    api.getExplorerStatus.mockImplementation(answer);
    const wrapper = mount(ContractIndexNotice);
    await flushPromises();
    expect(wrapper.find("[data-contract-index-lag]").exists()).toBe(false);
    wrapper.unmount();
  }
});

it("keeps the notice for the page view once shown, with the latest figures", async () => {
  vi.useFakeTimers();
  api.getExplorerStatus
    .mockResolvedValueOnce(status({ masterchain_indexed: 59379, masterchain_head: 184370, masterchain_lag: 124991, observed_at: 1 }))
    .mockResolvedValue(status({ masterchain_indexed: 184400, masterchain_head: 184410, masterchain_lag: 10, observed_at: 2 }));
  const wrapper = mount(ContractIndexNotice);
  await flushPromises();
  expect(wrapper.find("[data-contract-index-lag]").exists()).toBe(true);
  await vi.advanceTimersByTimeAsync(31_000);
  await flushPromises();
  expect(api.getExplorerStatus.mock.calls.length).toBeGreaterThan(1);
  // Caught up, but the lists on this page were loaded while it was behind.
  expect(wrapper.get("[data-contract-index-lag]").text()).toContain(`#${(184400).toLocaleString()}`);
  wrapper.unmount();
  vi.useRealTimers();
});
