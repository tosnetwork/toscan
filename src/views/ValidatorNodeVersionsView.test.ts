import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import recorded from "@/api/fixtures/validator-node-infos.json";
import synthetic from "@/api/fixtures/validator-node-infos-three-states.json";
import uptime from "@/data/uptime/synthetic.json";
import { parseValidatorNodeInfos, type NodeInfosAnswer } from "@/api/validatorNodeInfos";

const api = vi.hoisted(() => ({ getValidatorNodeInfos: vi.fn() }));
vi.mock("@/api/explorer", () => api);

import ValidatorNodeVersionsView from "./ValidatorNodeVersionsView.vue";

const COMMIT = "68fd7a20b78e04cfbdbc01c657b53f4cb23d5945";
const available = (result: unknown): NodeInfosAnswer => ({ available: true, infos: parseValidatorNodeInfos(result) });

afterEach(() => { api.getValidatorNodeInfos.mockReset(); vi.useRealTimers(); vi.unstubAllGlobals(); });

async function view(answer: NodeInfosAnswer | Error, options: { tally?: boolean } = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(uptime.generated_at * 1000));
  if (answer instanceof Error) api.getValidatorNodeInfos.mockRejectedValue(answer);
  else api.getValidatorNodeInfos.mockResolvedValue(answer);
  // The uptime publication only lends node names; by default it is absent.
  vi.stubGlobal("fetch", vi.fn(async () => options.tally ? { ok: true, text: async () => JSON.stringify(uptime) } : { ok: false, status: 404 }));
  const Page = { template: "<div />" };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/validators/versions", component: ValidatorNodeVersionsView },
      { path: "/validators", component: Page },
      { path: "/validators/sets", component: Page },
      { path: "/validator/:publicKey", name: "validator", component: Page },
    ],
  });
  await router.push("/validators/versions");
  const wrapper = mount(ValidatorNodeVersionsView, { global: { plugins: [router], stubs: { CopyButton: true } } });
  await flushPromises();
  return wrapper;
}

const tile = (wrapper: Awaited<ReturnType<typeof view>>, label: string) =>
  wrapper.findAll(".metric-strip > div").find((item) => item.find("small").text() === label)!.find("strong").text();

it("summarizes the recorded testnet answer and lists every seat", async () => {
  const wrapper = await view(available(recorded.result));
  expect(tile(wrapper, "Seats reporting")).toBe("15 / 16");
  expect(tile(wrapper, "Stake weight reporting")).toBe("93.7%");
  expect(tile(wrapper, "No record")).toBe("1");
  expect(tile(wrapper, "Stale")).toBe("0");
  expect(wrapper.find("[aria-label='Partial view']").exists()).toBe(false);

  const versions = wrapper.findAll(".versions-by-version tbody tr");
  expect(versions).toHaveLength(1);
  expect(versions[0]!.findAll("td").map((cell) => cell.text())).toEqual(["17", "15", "93.7%"]);

  const builds = wrapper.findAll(".versions-by-build tbody tr");
  expect(builds).toHaveLength(1);
  expect(builds[0]!.text()).toContain("C++ node");
  const link = builds[0]!.get("a");
  expect(link.text()).toBe(COMMIT.slice(0, 10));
  expect(link.attributes("href")).toBe(`https://github.com/tosnetwork/tos/commit/${COMMIT}`);
  expect(link.attributes("title")).toBe(COMMIT);
  expect(link.attributes("rel")).toBe("noopener noreferrer");

  expect(wrapper.findAll("[data-set]")).toHaveLength(1);
  const rows = wrapper.findAll("[data-set='current'] tbody tr");
  expect(rows).toHaveLength(16);
  const first = recorded.result.current.validators[0]!;
  expect(rows[0]!.get("a.validator-table-link").attributes("href")).toBe(`/validator/${first.validator_id}`);
  expect(rows[0]!.get("a.validator-table-link").attributes("title")).toBe(first.validator_id);
  expect(rows[0]!.findAll("td")[1]!.text()).toBe("6.2%");
  expect(rows[0]!.get(".status-badge").attributes("data-tone")).toBe("positive");
  // 450 seconds between the record's issue time and the node's clock.
  expect(rows[0]!.findAll("td")[6]!.text()).toBe("7m");
  const absent = rows.find((row) => row.get(".status-badge").attributes("data-state") === "none")!;
  expect(absent.get(".status-badge").text()).toBe("no record");
  expect(absent.findAll("td").slice(3).map((cell) => cell.text())).toEqual(["—", "—", "—", "—"]);

  expect(wrapper.text()).toContain("Self-reported, not proven.");
  expect(wrapper.text()).toContain("does not prove the binary");
  expect(wrapper.text()).toContain("\"No record\" is not \"offline\".");
  expect(wrapper.text()).toContain("One node's view.");
  wrapper.unmount();
});

it("shows stale, absent and unknown states, a second client and the next set apart", async () => {
  const answer = structuredClone(synthetic);
  answer.current.validators[3]!.state = "quarantined";
  answer.current.validators[3]!.record!.client = 9;
  const wrapper = await view(available(answer));
  expect(tile(wrapper, "Seats reporting")).toBe("2 / 4");
  // Weight 15 of 86.
  expect(tile(wrapper, "Stake weight reporting")).toBe("17.4%");
  expect(tile(wrapper, "Stale")).toBe("1");

  const rows = wrapper.findAll("[data-set='current'] tbody tr");
  expect(rows.map((row) => row.get(".status-badge").text())).toEqual(["fresh", "stale", "no record", "quarantined"]);
  expect(rows.map((row) => row.get(".status-badge").attributes("data-tone"))).toEqual(["positive", "warning", "neutral", "neutral"]);
  expect(rows[1]!.findAll("td")[6]!.text()).toBe("30m");
  // An unregistered client number is shown as a number and its commit is not linked.
  expect(rows[3]!.findAll("td")[3]!.text()).toBe("client 9");
  expect(rows[3]!.find("td a.detail-link").exists()).toBe(false);
  expect(rows[3]!.findAll("td")[4]!.text()).toBe(COMMIT.slice(0, 10));

  const builds = wrapper.findAll(".versions-by-build tbody tr");
  expect(builds.map((row) => row.findAll("td")[0]!.text())).toEqual(["C++ node", "Rust node"]);
  expect(builds[0]!.find("a").exists()).toBe(true);
  expect(builds[1]!.find("a").exists()).toBe(false);
  expect(wrapper.findAll(".versions-by-version tbody tr").map((row) => row.findAll("td").map((cell) => cell.text()))).toEqual([["17", "1", "5.8%"], ["18", "1", "11.6%"]]);

  const next = wrapper.get("[data-set='next']");
  expect(next.get("h2").text()).toBe("Next validator set");
  expect(next.findAll("tbody tr")).toHaveLength(1);
  expect(next.findAll("tbody td")[1]!.text()).toBe("100.0%");
  wrapper.unmount();
});

it("labels seats with the node names of the uptime publication of the same network", async () => {
  const wrapper = await view(available(synthetic), { tally: true });
  const rows = wrapper.findAll("[data-set='current'] tbody tr");
  expect(rows[0]!.get("td strong").text()).toBe("ext-01");
  expect(rows[1]!.get("td strong").text()).toBe("ext-02");
  expect(rows[2]!.find("td strong").exists()).toBe(false);
  wrapper.unmount();

  const other = await view(available({ ...synthetic, zero_state_file_hash: recorded.result.zero_state_file_hash }), { tally: true });
  expect(other.find("[data-set='current'] tbody td strong").exists()).toBe(false);
  other.unmount();
});

it("says when the view is partial and stops calling shares shares of the set", async () => {
  const wrapper = await view(available({ ...synthetic, cache_warm: false, incomplete: true, left_out: 1, unlisted: 2 }));
  const notice = wrapper.get("[aria-label='Partial view']");
  expect(notice.text()).toContain("still collecting records");
  expect(notice.text()).toContain("1 left out");
  expect(notice.text()).toContain("2 unlisted");
  expect(wrapper.get(".versions-seats thead").text()).toContain("Weight share of listed seats");
  expect(wrapper.get(".metric-strip").text()).toContain("Of the listed seats");
  wrapper.unmount();
});

it("says so when the node has not loaded the validator sets", async () => {
  const wrapper = await view(available({ ...synthetic, cache_warm: false, key_block_seqno: null, current: null, next: null }));
  expect(wrapper.text()).toContain("The node has not loaded the validator sets yet");
  expect(wrapper.find(".metric-strip").exists()).toBe(false);
  expect(wrapper.find("table").exists()).toBe(false);
  wrapper.unmount();
});

it.each([
  ["gateway", "gateway does not forward"],
  ["method", "does not know the method"],
  ["backend", "the node behind it runs a revision from before build records"],
] as const)("explains a node without build records (%s) instead of showing an error", async (reason, sentence) => {
  const wrapper = await view({ available: false, reason });
  const state = wrapper.get(`[data-unavailable='${reason}']`);
  expect(state.get("h2").text()).toBe("The explorer's node does not provide build records yet");
  expect(state.text()).toContain(sentence);
  expect(wrapper.find("[role='alert']").exists()).toBe(false);
  expect(wrapper.find("table").exists()).toBe(false);
  expect(wrapper.find(".metric-strip").exists()).toBe(false);
  // It keeps asking, and shows the records once the node offers them.
  api.getValidatorNodeInfos.mockResolvedValue(available(recorded.result));
  await vi.advanceTimersByTimeAsync(60_000);
  await flushPromises();
  expect(wrapper.find("[data-unavailable]").exists()).toBe(false);
  expect(wrapper.findAll("[data-set='current'] tbody tr")).toHaveLength(16);
  wrapper.unmount();
});

it("shows a malformed answer as an error and no figures", async () => {
  const wrapper = await view(new Error("The node's build-record answer is malformed: now is not an integer in range."));
  expect(wrapper.get("[role='alert']").text()).toContain("build-record answer is malformed");
  expect(wrapper.find(".metric-strip").exists()).toBe(false);
  expect(wrapper.find("table").exists()).toBe(false);
  wrapper.unmount();
});

it("asks again once a minute, and not while the page is hidden", async () => {
  const wrapper = await view(available(recorded.result));
  expect(api.getValidatorNodeInfos).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(59_000);
  expect(api.getValidatorNodeInfos).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1_000);
  await flushPromises();
  expect(api.getValidatorNodeInfos).toHaveBeenCalledTimes(2);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await vi.advanceTimersByTimeAsync(180_000);
  expect(api.getValidatorNodeInfos).toHaveBeenCalledTimes(2);
  visibility.mockRestore();
  wrapper.unmount();
});
