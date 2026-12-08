import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

const api = vi.hoisted(() => ({ getToken: vi.fn(), holders: vi.fn() }));
vi.mock("vue-router", () => ({ useRoute: () => ({ params: { address: "0:aa" }, query: {} }) }));
vi.mock("@/api/explorer", () => ({
  getToken: api.getToken,
  getIndexedAsset: vi.fn(async () => null),
  getAssetHoldersPage: api.holders,
  getCollectionItemsPage: vi.fn(async () => ({ items: [], total: 0, offset: 0, limit: 25, complete: true })),
  getAssetActivityPage: vi.fn(async () => ({ items: [], total: 0, offset: 0, limit: 25, complete: true })),
}));
import TokenDetailView from "./TokenDetailView.vue";

const empty = { items: [], total: 0, offset: 0, limit: 25, complete: true, balanceTotal: null, balanceUnknown: 0 };
afterEach(() => { api.getToken.mockReset(); api.holders.mockReset(); });

async function render(fields: Record<string, unknown>, holders: unknown = empty) {
  api.holders.mockResolvedValue(holders);
  api.getToken.mockResolvedValue({ "@type": "ext.tokens.tokenMasterData", mintable: true, admin_address: null, token_name: "T", ...fields });
  const wrapper = mount(TokenDetailView, { global: { stubs: { RouterLink: { template: "<a><slot /></a>" }, LoadState: { template: "<div><slot /></div>" }, PageHeading: true, CopyButton: true, WatchButton: true, PaginationBar: true, AppIcon: true } } });
  await flushPromises();
  const text = wrapper.text();
  wrapper.unmount();
  return text;
}

it("shows the supply in token units beside the raw value", async () => {
  const xta = await render({ token_symbol: "XTA", token_decimals: "9", total_supply: "1242500000001" });
  expect(xta).toContain("Total supply1,242.500000001 XTA");
  expect(xta).toContain("Total supply (raw)1242500000001");
  expect(await render({ token_symbol: "XTC", token_decimals: "0", total_supply: "1083" })).toContain("Total supply1,083 XTC");
  // Without committed decimals the unit is unknown: only the raw value.
  const unknown = await render({ token_symbol: "X", token_decimals: "", total_supply: "1083" });
  expect(unknown).not.toMatch(/Total supply[^ (]/);
  expect(unknown).toContain("Total supply (raw)1083");
});

const holder = (owner: string, balance: string | null) => ({ owner_address: owner, position_address: `${owner}-wallet`, kind: "token", last_lt: "1", balance });
const XTA = { token_symbol: "XTA", token_decimals: "9", total_supply: "1000000000000" };

it("shows each holder's balance and share, and checks the sum against the supply", async () => {
  const text = await render(XTA, { ...empty, total: 2, balanceTotal: "1000000000000", balanceUnknown: 0,
    items: [holder("0:a1", "850000000000"), holder("0:a2", "150000000000")] });
  expect(text).toContain("Balance · 85.00% of supply850 XTA");
  expect(text).toContain("Balance · 15.00% of supply150 XTA");
  expect(text).toContain("Recorded balances total 1,000 XTA, equal to the total supply.");
});

it("says when the recorded balances differ from the supply or are not all read", async () => {
  const differ = await render(XTA, { ...empty, total: 1, balanceTotal: "900000000000", balanceUnknown: 0, items: [holder("0:a1", "900000000000")] });
  expect(differ).toContain("Recorded balances total 900 XTA; the master reports 1,000 XTA.");
  const partial = await render(XTA, { ...empty, total: 2, balanceTotal: "850000000000", balanceUnknown: 1,
    items: [holder("0:a1", "850000000000"), holder("0:a2", null)] });
  expect(partial).toContain("Not read yet");
  expect(partial).toContain("1 holder balance is not read yet.");
  expect(partial).not.toContain("Recorded balances total");
  // Without committed decimals a balance is shown in raw units; a share below
  // one basis point reads 0.00%.
  const raw = await render({ ...XTA, token_decimals: "" }, { ...empty, total: 1, balanceTotal: "7", balanceUnknown: 0, items: [holder("0:a1", "7")] });
  expect(raw).toContain("Balance · 0.00% of supply7 (raw)");
  expect(raw).toContain("Recorded balances total 7 (raw); the master reports 1000000000000 (raw).");
});
