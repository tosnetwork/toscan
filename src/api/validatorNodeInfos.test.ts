import { describe, expect, it, vi } from "vitest";
import recorded from "./fixtures/validator-node-infos.json";
import synthetic from "./fixtures/validator-node-infos-three-states.json";
import uptime from "@/data/uptime/synthetic.json";
import { JsonRpcClient, RpcError, TransportError } from "./jsonRpc";
import { parseUptime } from "./uptime";
import {
  clientLabel,
  commitUrl,
  fetchValidatorNodeInfos,
  nodeInfosUnavailable,
  parseValidatorNodeInfos,
  recordAge,
  reportingTally,
  seatLabels,
  weightShare,
} from "./validatorNodeInfos";

const COMMIT = "68fd7a20b78e04cfbdbc01c657b53f4cb23d5945";
// Synthetic: one seat in each state, a second client and a decided next set,
// on the network of the synthetic uptime publication.
const threeStates = () => structuredClone(synthetic);

describe("reading a getValidatorNodeInfos answer", () => {
  it("reads the answer recorded from the public testnet", () => {
    const infos = parseValidatorNodeInfos(recorded.result);
    expect(infos.cache_warm).toBe(true);
    expect(infos.incomplete).toBe(false);
    expect(infos.next).toBeNull();
    expect(infos.key_block_seqno).toBe(989_979);
    const current = infos.current!;
    expect(current.validators).toHaveLength(16);
    expect(current.validators.filter((seat) => seat.state === "fresh")).toHaveLength(15);
    const absent = current.validators.filter((seat) => seat.state === "none");
    expect(absent).toHaveLength(1);
    expect(absent[0]!.record).toBeNull();
    expect(current.validators[0]!.record).toMatchObject({ client: 1, commit: COMMIT, supported_version: 17 });
    expect(reportingTally(current.summary)).toEqual({ seats: 15, weight: "1080863910568919040" });
    // 15 of 16 equal weights is 93.75%: one decimal, rounded down.
    expect(weightShare(reportingTally(current.summary).weight, current.summary.total.weight)).toBe("93.7%");
    expect(current.summary.by_build).toEqual([{ client: 1, commit: COMMIT, seats: 15, weight: "1080863910568919040" }]);
  });

  it("keeps the stale and absent seats, the next set and an unknown state as they are", () => {
    const answer = threeStates();
    answer.current.validators[3]!.state = "quarantined";
    const infos = parseValidatorNodeInfos(answer);
    expect(infos.current!.validators.map((seat) => seat.state)).toEqual(["fresh", "stale", "none", "quarantined"]);
    expect(infos.current!.validators[1]!.record!.issued_at).toBe(answer.now - 1_801);
    expect(infos.current!.validators[2]!.record).toBeNull();
    expect(infos.next!.validators).toHaveLength(1);
    expect(infos.next!.summary.total).toEqual({ seats: 1, weight: "3" });
    expect(reportingTally(infos.current!.summary)).toEqual({ seats: 2, weight: "15" });
  });

  it("carries weights beyond 64 bits exactly", () => {
    const answer = threeStates();
    answer.current.validators[0]!.weight = "18446744073709551615";
    answer.current.summary.total.weight = "36893488147419103230";
    const infos = parseValidatorNodeInfos(answer);
    expect(infos.current!.summary.total.weight).toBe("36893488147419103230");
    expect(weightShare(infos.current!.validators[0]!.weight, infos.current!.summary.total.weight)).toBe("50.0%");
    // Floating point would call this 100.0%.
    expect(weightShare("999999999999999999999", "1000000000000000000000")).toBe("99.9%");
    expect(weightShare("1", "0")).toBe("—");
    expect(weightShare("not a number", "5")).toBe("—");
  });

  it("ignores unknown members and reads a missing completeness flag as the cautious value", () => {
    const answer: Record<string, unknown> = { ...threeStates(), future_member: { anything: true } };
    delete answer.cache_warm;
    delete answer.incomplete;
    delete answer.next;
    const infos = parseValidatorNodeInfos(answer);
    expect(infos.cache_warm).toBe(false);
    expect(infos.incomplete).toBe(true);
    expect(infos.next).toBeNull();
    expect(parseValidatorNodeInfos({ ...threeStates(), unlisted: 2 }).incomplete).toBe(true);
  });

  it("reads an answer of a node that has not loaded the validator sets", () => {
    const infos = parseValidatorNodeInfos({ zero_state_file_hash: "x", now: 1_798_400_000, key_block_seqno: null, cache_warm: false, incomplete: false, left_out: 0, unlisted: 0, current: null, next: null });
    expect(infos.current).toBeNull();
    expect(infos.key_block_seqno).toBeNull();
  });

  it("reads an unknown commit and a client number outside the registered ones", () => {
    const answer = threeStates();
    Object.assign(answer.current.validators[0]!.record!, { client: -7, commit: null });
    Object.assign(answer.current.summary.by_build[0]!, { client: -7, commit: null });
    const infos = parseValidatorNodeInfos(answer);
    expect(infos.current!.validators[0]!.record).toMatchObject({ client: -7, commit: null });
    expect(infos.current!.summary.by_build[0]).toMatchObject({ client: -7, commit: null });
  });

  it.each([
    ["no object", () => null],
    ["an array", () => []],
    ["no clock", () => ({ ...threeStates(), now: undefined })],
    ["a set that is not an object", () => ({ ...threeStates(), current: "all" })],
    ["seats that are not a list", () => { const a = threeStates(); return { ...a, current: { ...a.current, validators: {} } }; }],
    ["no summary", () => { const a = threeStates(); return { ...a, current: { validators: a.current.validators } }; }],
    ["a weight given as a number", () => { const a = threeStates(); Object.assign(a.current.validators[0]!, { weight: 5 }); return a; }],
    ["a negative weight", () => { const a = threeStates(); a.current.summary.total.weight = "-1"; return a; }],
    ["a short validator id", () => { const a = threeStates(); a.current.validators[0]!.validator_id = "abcd"; return a; }],
    ["a state that is not a name", () => { const a = threeStates(); Object.assign(a.current.validators[0]!, { state: 3 }); return a; }],
    ["a commit that is not a commit id", () => { const a = threeStates(); a.current.validators[0]!.record!.commit = "main"; return a; }],
    ["a record without an issue time", () => { const a = threeStates(); Object.assign(a.current.validators[0]!.record!, { issued_at: "soon" }); return a; }],
    ["a fractional seat count", () => { const a = threeStates(); a.current.summary.none.seats = 0.5; return a; }],
  ])("refuses %s with a sentence that names the fault", (_name, make) => {
    expect(() => parseValidatorNodeInfos(make())).toThrow(/^The node's build-record answer is malformed: .+\.$/);
  });
});

describe("telling a node without build records from an outage", () => {
  const typed = (reason: string, retryable: boolean) => ({ schema_version: 1, reason, retryable });

  it("names the three ways the method can be missing", () => {
    expect(nodeInfosUnavailable(new RpcError("Method not found", -32601))).toBe("method");
    expect(nodeInfosUnavailable(new RpcError("no such method", -32000, typed("METHOD_NOT_FOUND", false)))).toBe("method");
    expect(nodeInfosUnavailable(new RpcError("Unknown constructor found", -32603, typed("INTERNAL_ERROR", false)))).toBe("backend");
    expect(nodeInfosUnavailable(new TransportError("HTTP 404", undefined, 404))).toBe("gateway");
  });

  it("leaves every other failure a failure", () => {
    expect(nodeInfosUnavailable(new RpcError("node not synced", -32603, typed("UPSTREAM_UNAVAILABLE", true)))).toBeNull();
    expect(nodeInfosUnavailable(new RpcError("busy", -32005, typed("RATE_LIMITED", true)))).toBeNull();
    expect(nodeInfosUnavailable(new RpcError("untyped failure", -32603))).toBeNull();
    expect(nodeInfosUnavailable(new TransportError("HTTP 502", undefined, 502))).toBeNull();
    expect(nodeInfosUnavailable(new TransportError("TOS RPC is unavailable"))).toBeNull();
    expect(nodeInfosUnavailable(new Error("anything"))).toBeNull();
  });

  it("answers unavailable for a missing method and rethrows an outage", async () => {
    await expect(fetchValidatorNodeInfos(async () => { throw new RpcError("Method not found", -32601); })).resolves.toEqual({ available: false, reason: "method" });
    const outage = new TransportError("TOS RPC is unavailable");
    await expect(fetchValidatorNodeInfos(async () => { throw outage; })).rejects.toBe(outage);
    await expect(fetchValidatorNodeInfos(async () => ({ now: "never" }))).rejects.toThrow(/malformed/);
  });

  it("asks for the method without parameters and reads the answer", async () => {
    const call = vi.fn(async () => recorded.result);
    const answer = await fetchValidatorNodeInfos(call);
    expect(call).toHaveBeenCalledWith("getValidatorNodeInfos", {}, { maxResponseBytes: 1024 * 1024 });
    expect(answer.available && answer.infos.current?.validators).toHaveLength(16);
  });

  it.each([
    ["a gateway's own 404 page", new Response("<html>404 Not Found</html>", { status: 404 }), "gateway"],
    ["an edge that answers 404 with an empty object", new Response("{}", { status: 404 }), "gateway"],
    ["a node whose REST adapter does not know the path", new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32601, message: "Method not found", data: { schema_version: 1, reason: "METHOD_NOT_FOUND", retryable: false } } }), { status: 404 }), "method"],
  ])("recognises %s through the REST client", async (_name, response, reason) => {
    const client = new JsonRpcClient({ endpoint: "/tos-rpc", transport: "rest", fetch: vi.fn<typeof fetch>().mockResolvedValue(response) });
    await expect(fetchValidatorNodeInfos((method, params, options) => client.call(method, params, options))).resolves.toEqual({ available: false, reason });
  });

  it("keeps a gateway outage an outage through the REST client", async () => {
    const client = new JsonRpcClient({ endpoint: "/tos-rpc", transport: "rest", fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response("Bad gateway", { status: 502 })) });
    await expect(fetchValidatorNodeInfos((method, params, options) => client.call(method, params, options))).rejects.toMatchObject({ name: "TransportError", httpStatus: 502 });
  });
});

describe("presenting a record", () => {
  it("names the registered clients and links only the commits of the client whose repository is known", () => {
    expect(clientLabel(1)).toBe("C++ node");
    expect(clientLabel(2)).toBe("Rust node");
    expect(clientLabel(9)).toBe("client 9");
    expect(clientLabel(-7)).toBe("client -7");
    expect(commitUrl(1, COMMIT)).toBe(`https://github.com/tosnetwork/tos/commit/${COMMIT}`);
    expect(commitUrl(2, COMMIT)).toBeNull();
    expect(commitUrl(9, COMMIT)).toBeNull();
    expect(commitUrl(1, null)).toBeNull();
  });

  it("gives a record's age at the node's clock", () => {
    expect(recordAge(1_000, 990)).toBe("10s");
    expect(recordAge(1_000, 1_030)).toBe("0s");
    expect(recordAge(10_000, 10_000 - 450)).toBe("7m");
    expect(recordAge(10_000, 10_000 - 1_801)).toBe("30m");
    expect(recordAge(100_000, 100_000 - 3_700)).toBe("1h 1m");
  });

  it("takes node names from the uptime publication only when it names the same network", () => {
    const tally = parseUptime(structuredClone(uptime), uptime.generated_at);
    const infos = parseValidatorNodeInfos(threeStates());
    const labels = seatLabels(tally, infos);
    expect(labels.get("1".repeat(64))).toBe("ext-01");
    expect(labels.size).toBe(tally.validators.length);
    expect(seatLabels(tally, { ...infos, zero_state_file_hash: recorded.result.zero_state_file_hash }).size).toBe(0);
    expect(seatLabels(tally, { ...infos, zero_state_file_hash: "not a hash" }).size).toBe(0);
    expect(seatLabels(tally, { ...infos, zero_state_file_hash: null }).size).toBe(0);
    expect(seatLabels(null, infos).size).toBe(0);
  });
});
