import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

const api = vi.hoisted(() => ({ getStakingData: vi.fn() }));
vi.mock("@/api/explorer", () => ({ getStakingData: api.getStakingData }));

import StakingView from "./StakingView.vue";

afterEach(() => { api.getStakingData.mockReset(); });

it("headlines the realized APR and bounds a runaway compounded APY", async () => {
  api.getStakingData.mockResolvedValue({
    current_election_available: false, reward_history_available: true, active_election_id: 0, election_closes_at: 0,
    current_election_stake: "0", current_participants: 0, minimum_stake: "0", election_failed: false, election_finished: false,
    total_pool_stake: "0", active_pools: 0, pools: 0, nominators: 0, updated_at: 1796626000, pool_records: [],
    // A six-hour cycle compounded over a year: APR 2,310.63%, APY about 9e11 %.
    cycles: [{ election_id: 1796601600, unfreeze_at: 1796709600, duration_seconds: 21600, total_stake: "200043576430000", rewards: "3163774700000",
      reward_rate: 0.0158, annualized_apr: 23.1063, compounded_apy: 9_045_431_711.3164, validator_count: 20 }],
  });
  const wrapper = mount(StakingView, { global: { stubs: { RouterLink: { template: "<a><slot /></a>" }, LoadState: { template: "<div><slot /></div>" }, TrendChart: true, ExportButton: true, ContractIndexNotice: true } } });
  await flushPromises();
  const headline = wrapper.findAll(".metric-strip > div")[1]!.text();
  expect(headline).toContain("Latest realized network APR");
  expect(headline).toContain("2,310.63%");
  expect(headline).not.toContain("APY");
  const row = wrapper.get(".staking-table tbody tr").text();
  expect(row).toContain("2,310.63%");
  expect(row).toContain("> 10,000%");
  expect(wrapper.text()).not.toMatch(/904,?543|e\+/);
  wrapper.unmount();
});
