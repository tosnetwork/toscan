import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

const api = vi.hoisted(() => ({ zone: vi.fn() }));
vi.mock("@/api/explorer", () => ({
  getDnsDomainsPage: vi.fn(async () => ({ items: [], total: 0, offset: 0, limit: 50, complete: true })),
  getDnsZoneStatus: api.zone,
}));
import DomainsView from "./DomainsView.vue";

afterEach(() => { vi.clearAllMocks(); });

async function render() {
  const wrapper = mount(DomainsView, { global: { stubs: { RouterLink: true, ContractIndexNotice: true, PageHeading: true, PaginationBar: true, StatusBadge: true } } });
  await flushPromises();
  const notice = wrapper.find("[data-dns-zone]");
  const text = notice.exists() ? notice.text() : null;
  wrapper.unmount();
  return text;
}

it("says why there are no domains when the network has no .tos zone", async () => {
  api.zone.mockResolvedValue({ state: "unavailable", code: "dns_root_not_configured", reason: "r", root: null, collection: null, mc_seqno: 401234, observed_at: 1 });
  const text = await render();
  expect(text).toContain("No .tos zone on this network");
  expect(text).toContain("names no .tos root yet");
  expect(text).toContain("dns_root_not_configured · checkpoint #401,234");
});

it("calls a failed read temporary, and names an unknown code without inventing a reason", async () => {
  api.zone.mockResolvedValue({ state: "unavailable", code: "dns_zone_read_failed", reason: null, root: null, collection: null, mc_seqno: 5, observed_at: 1 });
  expect(await render()).toContain("could not be read");
  api.zone.mockResolvedValue({ state: "unavailable", code: "dns_something_new", reason: null, root: null, collection: null, mc_seqno: 5, observed_at: 1 });
  const unknown = await render();
  expect(unknown).toContain("unavailable to the indexer");
  expect(unknown).toContain("dns_something_new");
});

it("shows no notice when the zone resolves, the status is missing, or it cannot be read", async () => {
  api.zone.mockResolvedValue({ state: "resolved", code: null, reason: null, root: `-1:${"a".repeat(64)}`, collection: `0:${"b".repeat(64)}`, mc_seqno: 5, observed_at: 1 });
  expect(await render()).toBeNull();
  api.zone.mockResolvedValue(null);
  expect(await render()).toBeNull();
  api.zone.mockRejectedValue(new Error("down"));
  expect(await render()).toBeNull();
});
