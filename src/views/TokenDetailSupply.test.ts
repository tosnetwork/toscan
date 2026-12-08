import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

const api = vi.hoisted(() => ({ getToken: vi.fn() }));
vi.mock("vue-router", () => ({ useRoute: () => ({ params: { address: "0:aa" }, query: {} }) }));
vi.mock("@/api/explorer", () => ({
  getToken: api.getToken,
  getIndexedAsset: vi.fn(async () => null),
  getAssetHoldersPage: vi.fn(async () => ({ items: [], total: 0, offset: 0, limit: 25, complete: true })),
  getCollectionItemsPage: vi.fn(async () => ({ items: [], total: 0, offset: 0, limit: 25, complete: true })),
  getAssetActivityPage: vi.fn(async () => ({ items: [], total: 0, offset: 0, limit: 25, complete: true })),
}));
import TokenDetailView from "./TokenDetailView.vue";

afterEach(() => { api.getToken.mockReset(); });

async function render(fields: Record<string, unknown>) {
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
