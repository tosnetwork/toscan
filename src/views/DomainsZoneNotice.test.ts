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
  expect(text).toContain("recognises no .tos zone at this checkpoint");
  expect(text).toContain("names no .tos root");
  // Scoped to what the indexer established, never a claim about the chain.
  expect(text).not.toMatch(/cannot exist|no domains can/i);
  expect(text).toContain("Domains indexed earlier stay listed");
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

it("keeps already indexed domains listed beside the notice", async () => {
  const { getDnsDomainsPage } = await import("@/api/explorer");
  vi.mocked(getDnsDomainsPage).mockResolvedValueOnce({ items: [{ address: `0:${"c".repeat(64)}`, name: "alice.tos", status: "leased", owner: null, renewal_deadline: null, observed_mc_seqno: 100 }], total: 1, offset: 0, limit: 50, complete: true } as never);
  api.zone.mockResolvedValue({ state: "unavailable", code: "dns_root_not_configured", reason: null, root: null, collection: null, mc_seqno: 101, observed_at: 1 });
  const wrapper = mount(DomainsView, { global: { stubs: { RouterLink: { template: "<a><slot /></a>" }, ContractIndexNotice: true, PageHeading: true, PaginationBar: true, StatusBadge: true } } });
  await flushPromises();
  expect(wrapper.text()).toContain("alice.tos");
  expect(wrapper.find("[data-dns-zone]").text()).not.toMatch(/cannot exist|no domains can/i);
  wrapper.unmount();
});

it("names where an undeployed root was set", async () => {
  const base = { state: "unavailable", code: "dns_root_not_deployed", reason: null, root: `-1:${"a".repeat(64)}`, collection: null, mc_seqno: 9, observed_at: 1 };
  api.zone.mockResolvedValue({ ...base, root_source: "configured" });
  const configured = await render();
  expect(configured).toContain("set in this explorer's indexer configuration is not deployed");
  expect(configured).not.toContain("network configuration");
  api.zone.mockResolvedValue({ ...base, root_source: "config_param_4" });
  expect(await render()).toContain("named in the network configuration is not deployed");
  // A status that does not say where the root came from claims neither.
  api.zone.mockResolvedValue({ ...base, root_source: null });
  const unknown = await render();
  expect(unknown).toContain("the indexer uses is not deployed");
  expect(unknown).not.toMatch(/network configuration|indexer configuration/);
});
