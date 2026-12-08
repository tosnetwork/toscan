import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import type { DnsDomainDetail } from "@/api/types";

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
const bidder = `0:${"ef".repeat(32)}`;
// The query service's lease length and lifecycle rules (services/query/src/db.ts):
// a record is only valid when status, deadline and safe_to_resolve agree with them.
const LEASE = 31_622_400;
const NOW = 1796600500;

function domain(kind: "leased" | "releasable" | "auction" | "auction-ended-unfinalized"): DnsDomainDetail {
  const auction = kind.startsWith("auction");
  const last_fill_up_time = kind === "releasable" ? NOW - LEASE - 86_400 : NOW - 86_400;
  const auction_end_time = kind === "auction" ? NOW + 3_600 : kind === "auction-ended-unfinalized" ? NOW - 3_600 : 0;
  const renewal_deadline = auction ? null : last_fill_up_time + LEASE;
  const status = auction_end_time !== 0
    ? (NOW > auction_end_time ? "auction-ended-unfinalized" : "auction")
    : (renewal_deadline !== null && NOW > renewal_deadline ? "releasable" : "leased");
  expect(status).toBe(kind);
  const data = {
    name: "alice.tos", label: "alice", index: "1", collection: "0:cec242160fa821bc402586947649f25d4a0c1b02808d1dce93c893e98061bb8a",
    owner: auction ? null : owner, max_bid_address: auction ? bidder : null, max_bid_amount: auction ? "12500000000" : "0",
    auction_end_time, last_fill_up_time, renewal_deadline, safe_to_resolve: status === "leased",
    content_boc_base64: "te6cckEBAQEAAgAAAEysuc0=", content_hash: "11".repeat(32),
  };
  const checkpoint = { address: `0:${"12".repeat(32)}`, observed_mc_seqno: 300000, observed_at: NOW, root_hash: "r".repeat(44), file_hash: "f".repeat(44), data };
  return {
    current: { ...checkpoint, name: "alice.tos", status, owner: data.owner, renewal_deadline, safe_to_resolve: data.safe_to_resolve },
    history: [{ ...checkpoint, account_seqno: 2 }],
  };
}

/** The text of the definition whose term is `label`. */
const field = (wrapper: ReturnType<typeof mount>, label: string) =>
  wrapper.findAll(".detail-list > div").find((row) => row.find("dt").text() === label)?.find("dd").text();

afterEach(() => { vi.clearAllMocks(); });

it("renders every domain lifecycle state from a record the query service would accept", async () => {
  route.params = { name: "alice.tos" };
  for (const kind of ["leased", "releasable", "auction", "auction-ended-unfinalized"] as const) {
    const record = domain(kind);
    api.getDnsDomain.mockResolvedValue(record);
    const wrapper = mount(DomainDetailView, { global: { stubs } });
    await flushPromises();
    const text = wrapper.text();
    const hit = text.match(new RegExp(`.{0,80}(${BROKEN.source}).{0,80}`));
    expect(hit?.[0] ?? null, kind).toBeNull();
    // The record body, not just the route heading.
    expect(field(wrapper, "Masterchain"), kind).toBe("#300,000");
    expect(text, kind).toContain("1 observed transitions");
    expect(text, kind).toContain(record.current.address);
    if (kind.startsWith("auction")) {
      expect(field(wrapper, "Owner"), kind).toBe("Unassigned");
      expect(field(wrapper, "Renewal deadline"), kind).toBe("Set when the auction is finalized");
    } else {
      expect(field(wrapper, "Owner"), kind).toBe(owner);
      expect(field(wrapper, "Renewal deadline"), kind).toMatch(/\d{4}/);
      expect(field(wrapper, "Renewal deadline"), kind).not.toContain("auction");
    }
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
