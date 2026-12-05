import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

const api = vi.hoisted(() => ({ getContractIndexProgress: vi.fn() }));
vi.mock("@/api/explorer", () => ({ getContractIndexProgress: api.getContractIndexProgress }));

import ContractIndexNotice from "./ContractIndexNotice.vue";
import { runtime } from "@/stores/runtime";

afterEach(() => { api.getContractIndexProgress.mockReset(); vi.useRealTimers(); runtime.useLive(); });

const index = (indexed: number, head: number) => ({ masterchain_indexed: indexed, masterchain_head: head, masterchain_lag: head - indexed, observed_at: 1 });

it("says how far the contract index has scanned when it is catching up", async () => {
  api.getContractIndexProgress.mockResolvedValue(index(59379, 184370));
  const wrapper = mount(ContractIndexNotice);
  await flushPromises();
  const notice = wrapper.get("[data-contract-index-lag]");
  // Inside a live region that was already mounted, so it is announced.
  expect(notice.element.parentElement?.getAttribute("role")).toBe("status");
  expect(notice.text()).toContain("is catching up");
  expect(notice.text()).toContain(`block #${(59379).toLocaleString()}; the chain is at #${(184370).toLocaleString()}`);
  expect(notice.text()).toContain("lists and counts below may be incomplete");
  wrapper.unmount();
});

it("mounts the live region empty before the status arrives", async () => {
  api.getContractIndexProgress.mockReturnValue(new Promise(() => undefined));
  const wrapper = mount(ContractIndexNotice);
  await flushPromises();
  expect(wrapper.get("[role='status']").text()).toBe("");
  wrapper.unmount();
});

it("scopes the staking warning to pool records and totals", async () => {
  api.getContractIndexProgress.mockResolvedValue(index(59379, 184370));
  const wrapper = mount(ContractIndexNotice, { props: { scope: "staking" } });
  await flushPromises();
  expect(wrapper.get("[data-contract-index-lag]").text()).toContain("pool records and totals below may be incomplete");
  wrapper.unmount();
});

it("stays quiet within the healthy lag between copies, when progress is unknown, and when status fails", async () => {
  for (const answer of [
    // Query copies every 60 s: about 150 blocks behind between copies is healthy.
    () => Promise.resolve(index(184070, 184370)),
    () => Promise.resolve(null),
    () => Promise.reject(new Error("offline")),
  ]) {
    api.getContractIndexProgress.mockImplementation(answer);
    const wrapper = mount(ContractIndexNotice);
    await flushPromises();
    expect(wrapper.find("[data-contract-index-lag]").exists()).toBe(false);
    wrapper.unmount();
  }
});

it("on a page that refreshes its records, clears once the index has caught up", async () => {
  vi.useFakeTimers();
  api.getContractIndexProgress
    .mockResolvedValueOnce(index(59379, 184370))
    .mockResolvedValue(index(184400, 184410));
  const wrapper = mount(ContractIndexNotice);
  await flushPromises();
  expect(wrapper.find("[data-contract-index-lag]").exists()).toBe(true);
  await vi.advanceTimersByTimeAsync(31_000);
  await flushPromises();
  expect(wrapper.find("[data-contract-index-lag]").exists()).toBe(false);
  wrapper.unmount();
});

it("on a page that refreshes, keeps the notice when an answer carries no progress", async () => {
  vi.useFakeTimers();
  api.getContractIndexProgress
    .mockResolvedValueOnce(index(59379, 184370))
    .mockResolvedValue(null);
  const wrapper = mount(ContractIndexNotice);
  await flushPromises();
  await vi.advanceTimersByTimeAsync(31_000);
  await flushPromises();
  expect(api.getContractIndexProgress.mock.calls.length).toBeGreaterThan(1);
  expect(wrapper.find("[data-contract-index-lag]").exists()).toBe(true);
  wrapper.unmount();
});

it("hides when the explorer switches to preview data, even with a live answer", async () => {
  api.getContractIndexProgress.mockResolvedValue(index(59379, 184370));
  const wrapper = mount(ContractIndexNotice, { props: { sticky: true } });
  await flushPromises();
  expect(wrapper.find("[data-contract-index-lag]").exists()).toBe(true);
  runtime.usePreview("node unreachable");
  await flushPromises();
  expect(wrapper.find("[data-contract-index-lag]").exists()).toBe(false);
  wrapper.unmount();
});

it("on a page that does not reload, stays for the page view and says when the index has caught up", async () => {
  vi.useFakeTimers();
  api.getContractIndexProgress
    .mockResolvedValueOnce(index(59379, 184370))
    .mockResolvedValue(index(184400, 184410));
  const wrapper = mount(ContractIndexNotice, { props: { sticky: true } });
  await flushPromises();
  expect(wrapper.get("[data-contract-index-lag]").text()).toContain("is catching up");
  await vi.advanceTimersByTimeAsync(31_000);
  await flushPromises();
  expect(api.getContractIndexProgress.mock.calls.length).toBeGreaterThan(1);
  const notice = wrapper.get("[data-contract-index-lag]").text();
  expect(notice).toContain("has caught up");
  expect(notice).not.toContain("is catching up");
  expect(notice).toContain("reload to see the latest records");
  wrapper.unmount();
});
