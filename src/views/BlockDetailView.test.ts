import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import { ExplorerFailure, rememberedFailureKind } from "@/api/failure";

const api = vi.hoisted(() => ({ getBlock: vi.fn(), getBlockTransactionsPage: vi.fn() }));
vi.mock("@/api/explorer", () => api);

import BlockDetailView from "./BlockDetailView.vue";

const SHARD = "-9223372036854775808";
let message = 0;

afterEach(() => { api.getBlock.mockReset(); api.getBlockTransactionsPage.mockReset(); });

// Each test uses its own message: the failure memory is shared by the module.
function failure(kind: "not_found" | "invalid" | "unavailable") {
  message += 1;
  return new ExplorerFailure(`Block lookup answer ${message}.`, kind);
}

async function view(path: string) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", component: { template: "<div />" } },
      { path: "/blocks", component: { template: "<div />" } },
      { name: "block", path: "/block/:workchain/:shard/:seqno", component: BlockDetailView },
    ],
  });
  await router.push(path);
  const wrapper = mount(BlockDetailView, {
    global: { plugins: [router], stubs: { PageHeading: { template: "<div><slot /></div>" }, BlockFinality: true, CopyButton: true, PaginationBar: true, TransactionRows: true } },
  });
  await flushPromises();
  return { wrapper, router };
}

function pending() {
  api.getBlockTransactionsPage.mockReturnValue(new Promise(() => undefined));
}

it("offers the basechain block when a masterchain number is not found", async () => {
  api.getBlock.mockRejectedValue(failure("not_found"));
  pending();
  const { wrapper } = await view(`/block/-1/${SHARD}/266492`);
  const hint = wrapper.get("[data-other-chain] a");
  expect(hint.text()).toBe("Looking for basechain block 266,492?");
  expect(hint.attributes("href")).toBe(`/block/0/${SHARD}/266492`);
  wrapper.unmount();
});

it("offers the masterchain block when a basechain number is not found", async () => {
  api.getBlock.mockRejectedValue(failure("not_found"));
  pending();
  const { wrapper } = await view(`/block/0/${SHARD}/266492`);
  expect(wrapper.get("[data-other-chain] a").attributes("href")).toBe(`/block/-1/${SHARD}/266492`);
  wrapper.unmount();
});

it("offers nothing for invalid input, an outage, another workchain, block 0 or an invalid number", async () => {
  for (const [path, kind] of [
    [`/block/-1/${SHARD}/5`, "invalid"],
    [`/block/-1/${SHARD}/5`, "unavailable"],
    [`/block/7/${SHARD}/5`, "not_found"],
    [`/block/-1/${SHARD}/0`, "not_found"],
    [`/block/-1/${SHARD}/2147483648`, "not_found"],
    [`/block/-1/${SHARD}/x`, "not_found"],
  ] as const) {
    api.getBlock.mockRejectedValue(failure(kind));
    pending();
    const { wrapper } = await view(path);
    expect(wrapper.find("[data-other-chain]").exists(), `${path} ${kind}`).toBe(false);
    wrapper.unmount();
  }
});

it("removes the hint when a later failure makes the same message a conflict", async () => {
  const notFound = failure("not_found");
  let rejectTransactions: (reason: unknown) => void = () => undefined;
  api.getBlock.mockRejectedValue(notFound);
  api.getBlockTransactionsPage.mockReturnValue(new Promise((_resolve, reject) => { rejectTransactions = reject; }));
  const { wrapper } = await view(`/block/-1/${SHARD}/266492`);
  expect(wrapper.find("[data-other-chain]").exists()).toBe(true);
  rejectTransactions(new ExplorerFailure(notFound.message, "unavailable"));
  await flushPromises();
  expect(rememberedFailureKind(notFound.message)).toBe("unavailable");
  expect(wrapper.find("[data-other-chain]").exists()).toBe(false);
  wrapper.unmount();
});

it("follows a route change while the hint is shown", async () => {
  api.getBlock.mockRejectedValueOnce(failure("not_found"));
  pending();
  const { wrapper, router } = await view(`/block/-1/${SHARD}/266492`);
  expect(wrapper.find("[data-other-chain]").exists()).toBe(true);
  let answer: (reason: unknown) => void = () => undefined;
  api.getBlock.mockReturnValueOnce(new Promise((_resolve, reject) => { answer = reject; }));
  await router.push(`/block/0/${SHARD}/300000`);
  await flushPromises();
  expect(wrapper.find("[data-other-chain]").exists()).toBe(false);
  answer(failure("not_found"));
  await flushPromises();
  expect(wrapper.get("[data-other-chain] a").attributes("href")).toBe(`/block/-1/${SHARD}/300000`);
  wrapper.unmount();
});
