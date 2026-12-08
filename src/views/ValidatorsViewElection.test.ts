import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

const api = vi.hoisted(() => ({ getProjectedValidators: vi.fn() }));
vi.mock("@/api/explorer", () => ({ getProjectedValidators: api.getProjectedValidators }));

import ValidatorsView from "./ValidatorsView.vue";

afterEach(() => { api.getProjectedValidators.mockReset(); });

const cycle = { election_id: 1796688000, total_stake: "170037039965500", annualized_apr: 39.787, validator_count: 17 };
function data(staking: Record<string, unknown>) {
  return {
    observed_mc_seqno: 376000, observed_at: 1796718400, signatures: [], signatures_available: false,
    validator_set: { utime_since: 1796688000, utime_until: 1796774400, total: 17, main: 17, total_weight: "1", validators: [] },
    next_validator_set: null,
    staking: { current_election_available: true, active_election_id: 0, current_election_stake: "0", current_participants: 0, latest_cycle: cycle, ...staking },
  };
}
async function stakeCard(staking: Record<string, unknown>) {
  api.getProjectedValidators.mockResolvedValue(data(staking));
  const wrapper = mount(ValidatorsView, { global: { stubs: { RouterLink: { template: "<a><slot /></a>" }, LoadState: { template: "<div><slot /></div>" }, ExportButton: true, CopyButton: true, PaginationBar: true } } });
  await flushPromises();
  const text = wrapper.findAll(".metric-strip > div")[1]!.text();
  wrapper.unmount();
  return text;
}

it("shows the latest realized cycle between elections, and the open election only while one runs", async () => {
  // Published Elector state with election id 0: no election is open.
  const between = await stakeCard({});
  expect(between).toContain("Latest realized stake");
  expect(between).toContain("170,037.0399");
  expect(between).toContain("Election 1796688000");
  expect(between).not.toContain("participants");

  const open = await stakeCard({ active_election_id: 1796774400, current_election_stake: "30000000000000", current_participants: 3 });
  expect(open).toContain("Current election stake");
  expect(open).toContain("30,000");
  expect(open).toContain("3 election participants");

  const unpublished = await stakeCard({ current_election_available: false });
  expect(unpublished).toContain("Latest realized stake");
});
