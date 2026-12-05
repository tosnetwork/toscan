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
  expect(notice.attributes("role")).toBe("status");
  expect(notice.text()).toContain("catching up");
  expect(notice.text()).toContain(`#${(59379).toLocaleString()} of #${(184370).toLocaleString()}`);
  expect(notice.text()).toContain("may be incomplete");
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
