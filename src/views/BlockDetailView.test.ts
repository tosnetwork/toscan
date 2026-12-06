import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { ExplorerFailure } from "@/api/failure";

const api = vi.hoisted(() => ({ getBlock: vi.fn(), getBlockTransactionsPage: vi.fn() }));
const route = vi.hoisted(() => ({ params: { workchain: "-1", shard: "-9223372036854775808", seqno: "266492" } as Record<string, string> }));
vi.mock("@/api/explorer", () => api);
vi.mock("vue-router", async (importOriginal) => ({ ...(await importOriginal<typeof import("vue-router")>()), useRoute: () => route, RouterLink: { props: ["to"], template: "<a :data-to=\"JSON.stringify(to)\"><slot /></a>" } }));

import BlockDetailView from "./BlockDetailView.vue";

afterEach(() => { api.getBlock.mockReset(); api.getBlockTransactionsPage.mockReset(); });

// RouterLink renders its target so the test can read where the hint points.
const RouterLink = { props: ["to"], template: "<a :data-to=\"JSON.stringify(to)\"><slot /></a>" };

async function view(workchain: string, failure: ExplorerFailure | null) {
  route.params = { workchain, shard: "-9223372036854775808", seqno: "266492" };
  if (failure) api.getBlock.mockRejectedValue(failure);
  else api.getBlock.mockResolvedValue(null);
  api.getBlockTransactionsPage.mockReturnValue(new Promise(() => undefined));
  const wrapper = mount(BlockDetailView, { global: { stubs: { RouterLink, PageHeading: { template: "<div><slot /></div>" }, BlockFinality: true, CopyButton: true, PaginationBar: true, TransactionRows: true } } });
  await flushPromises();
  return wrapper;
}

it("offers the basechain block when a masterchain number is not found", async () => {
  const wrapper = await view("-1", new ExplorerFailure("Block was not found.", "not_found"));
  const hint = wrapper.get("[data-other-chain] a");
  expect(hint.text()).toBe("Looking for basechain block 266,492?");
  expect(JSON.parse(hint.attributes("data-to")!)).toEqual({ name: "block", params: { workchain: "0", shard: "-9223372036854775808", seqno: "266492" } });
  wrapper.unmount();
});

it("offers the masterchain block when a basechain number is not found", async () => {
  const wrapper = await view("0", new ExplorerFailure("Block was not found.", "not_found"));
  expect(JSON.parse(wrapper.get("[data-other-chain] a").attributes("data-to")!).params.workchain).toBe("-1");
  wrapper.unmount();
});

it("offers nothing for invalid input, an outage or another workchain", async () => {
  for (const [workchain, failure] of [["-1", new ExplorerFailure("Bad block.", "invalid")], ["-1", new ExplorerFailure("Node is down.", "unavailable")], ["7", new ExplorerFailure("Gone.", "not_found")]] as const) {
    const wrapper = await view(workchain, failure);
    expect(wrapper.find("[data-other-chain]").exists()).toBe(false);
    wrapper.unmount();
  }
});
