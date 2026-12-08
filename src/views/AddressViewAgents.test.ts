import { expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import live from "@/api/fixtures/account-agents-multisig.json";

const address = "0:a42381f14ff866b8a9bfa6caf9f6d8464f3ccb44c96f6a86a59324d47ace7a0d";
vi.mock("vue-router", () => ({ useRoute: () => ({ params: { address }, query: {} }), useRouter: () => ({ replace: vi.fn() }) }));
vi.mock("@/api/explorer", () => ({
  getAccount: vi.fn(async () => ({
    address,
    info: { balance: "49995939", state: "active", last_transaction_id: { lt: "1", hash: "h" } },
    capability: { account_model: "advanced.wallet.multisig", supports_agents: true },
    agents: live.result, events: [], tokens: [], nfts: [],
    indexedTransactions: { items: [], total: 0, offset: 0, limit: 50, complete: true },
  })),
  getAccountTransactionsPage: vi.fn(async () => ({ items: [], total: 0, offset: 0, limit: 50, complete: true })),
  getAddressLabel: vi.fn(async () => null),
  getContractVerification: vi.fn(async () => null),
}));
import AddressView from "./AddressView.vue";

it("renders a multisig's agent capabilities instead of crashing", async () => {
  const errors: unknown[] = [];
  const wrapper = mount(AddressView, { global: {
    stubs: { RouterLink: { template: "<a><slot /></a>" }, AccountCryptography: true, AddressLabelEditor: true, WatchButton: true, CopyButton: true, TransactionRows: true, PaginationBar: true, PageHeading: true },
    config: { errorHandler: (error) => { errors.push(error); } },
  } });
  await flushPromises();
  expect(errors).toEqual([]);
  expect(wrapper.text()).toContain("Agent authorities3");
  const tab = wrapper.findAll("button").find((button) => button.text() === "Authority");
  await tab!.trigger("click");
  const text = wrapper.text();
  expect(text).toContain("Agent authority 3");
  expect(text).toContain("agent_execution · 2 of 3 principals required");
  expect(text).toContain("ed25519:7fb156");
  wrapper.unmount();
});
