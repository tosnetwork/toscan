import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

// Testnet has no domains or verified contracts yet, so these pages are
// rendered here with realistic records instead.
const api = vi.hoisted(() => ({ getDnsDomain: vi.fn(), getContractVerification: vi.fn() }));
const route = vi.hoisted(() => ({ params: {} as Record<string, string> }));
vi.mock("@/api/explorer", () => api);
vi.mock("vue-router", () => ({ useRoute: () => route, RouterLink: { template: "<a><slot /></a>" } }));

import DomainDetailView from "./DomainDetailView.vue";
import VerificationDetailView from "./VerificationDetailView.vue";

const stubs = { RouterLink: { template: "<a><slot /></a>" }, WatchButton: true, CopyButton: true };
const BROKEN = /undefined|NaN|\bnull\b|Invalid Date|\[object|Unknown|Unavailable/;
const owner = `0:${"ab".repeat(32)}`;

function domain(status: "leased" | "auction", hasOwner: boolean) {
  const data = {
    name: "alice.tos", label: "alice", index: "1", collection: `0:${"cd".repeat(32)}`,
    owner: hasOwner ? owner : null, max_bid_address: hasOwner ? null : `0:${"ef".repeat(32)}`, max_bid_amount: hasOwner ? "0" : "12500000000",
    auction_end_time: 1796600000, last_fill_up_time: 1796500000, renewal_deadline: hasOwner ? 1828036000 : null,
    safe_to_resolve: hasOwner, content_boc_base64: "te6cckEBAQEAAgAAAEysuc0=", content_hash: "11".repeat(32),
  };
  return {
    current: { address: `0:${"12".repeat(32)}`, name: "alice.tos", status, owner: data.owner, renewal_deadline: data.renewal_deadline,
      safe_to_resolve: data.safe_to_resolve, observed_mc_seqno: 300000, observed_at: 1796600500, root_hash: "r".repeat(44), file_hash: "f".repeat(44), data },
    history: [{ address: `0:${"12".repeat(32)}`, account_seqno: 2, observed_mc_seqno: 299000, observed_at: 1796590000, root_hash: "r".repeat(44), file_hash: "f".repeat(44), data }],
  };
}

afterEach(() => { vi.clearAllMocks(); });

it("renders a leased and an auctioned domain without placeholder or broken values", async () => {
  route.params = { name: "alice.tos" };
  for (const [status, hasOwner] of [["leased", true], ["auction", false]] as const) {
    api.getDnsDomain.mockResolvedValue(domain(status, hasOwner));
    const wrapper = mount(DomainDetailView, { global: { stubs } });
    await flushPromises();
    const text = wrapper.text();
    expect(text, status).toContain("alice.tos");
    // An auction has no renewal deadline yet; that is a state, not missing data.
    if (status === "auction") expect(text).toContain("Set when the auction is finalized");
    const hit = text.match(new RegExp(`.{0,80}(${BROKEN.source}).{0,80}`));
    expect(hit?.[0] ?? null, status).toBeNull();
    wrapper.unmount();
  }
});

it("renders a verified contract's build evidence without placeholder or broken values", async () => {
  route.params = { address: `0:${"34".repeat(32)}` };
  api.getContractVerification.mockResolvedValue({
    address: `0:${"34".repeat(32)}`, compiler: "func", compiler_version: "0.4.6", repository_url: "https://example.com/contract",
    source_commit: "a".repeat(40), source_digest: "b".repeat(64), build_command: "func -o contract.fif contract.fc",
    verified_at: 1796600000, observed_mc_seqno: 300000, manifest: { files: ["contract.fc"] },
  });
  const wrapper = mount(VerificationDetailView, { global: { stubs } });
  await flushPromises();
  const text = wrapper.text();
  expect(text).toContain("func");
  expect(text).toContain("0.4.6");
  expect(text).toContain("300,000");
  expect(text).not.toMatch(BROKEN);
  wrapper.unmount();
});
