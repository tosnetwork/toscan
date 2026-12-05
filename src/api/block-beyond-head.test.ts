import { beforeEach, describe, expect, it, vi } from "vitest";
const { get, call } = vi.hoisted(() => ({ get: vi.fn(), call: vi.fn() }));
vi.mock("./http", () => ({ HttpClient: class { get = get; } }));
vi.mock("./jsonRpc", async (original) => ({ ...await original<typeof import("./jsonRpc")>(), JsonRpcClient: class { call = call; } }));
import { getBlock, getTransaction } from "./explorer";
import { failureKind } from "./failure";
import { RpcError } from "./jsonRpc";

const shard = "-9223372036854775808";
const typed = (retryable: boolean, reason: string) => ({ schema_version: 1, reason, retryable });
const missing = (workchain: number, seqno: number) => new RpcError(
  `lookupBlock: [Error : 651 : cannot find block (${workchain},8000000000000000) seqno=${seqno}: ltdb: block not found (last known masterchain block: 114270)]`,
  -32603, typed(true, "UPSTREAM_UNAVAILABLE"),
);
const head = { last: { workchain: -1, shard, seqno: 114270, root_hash: "r", file_hash: "f" } };

async function failure(promise: Promise<unknown>): Promise<{ message: string; kind: string }> {
  const error = await promise.then(() => { throw new Error("expected a failure"); }, (reason: unknown) => reason);
  return { message: (error as Error).message, kind: failureKind(error) };
}

describe("block lookups", () => {
  beforeEach(() => { call.mockReset(); get.mockReset(); });

  it("says a masterchain block beyond the head has not been produced yet, as a final answer", async () => {
    call.mockImplementation(async (method: string, params: { seqno?: number; workchain?: number }) => {
      if (method === "lookupBlock") throw missing(params.workchain ?? -1, params.seqno ?? 0);
      if (method === "getMasterchainInfo") return head;
      throw new Error(`unexpected ${method}`);
    });
    expect(await failure(getBlock(-1, shard, 4281904))).toEqual({
      message: "Block #4,281,904 has not been produced yet. The latest masterchain block is #114,270.",
      kind: "not_found",
    });
    expect((await failure(getBlock(-1, shard, 0))).message).toMatch(/zero state/);
    expect(await failure(getBlock(-1, shard, 100))).toMatchObject({ kind: "not_found", message: "Masterchain block #100 is not available from this node." });
    expect(await failure(getBlock(0, shard, 99999999))).toMatchObject({ kind: "not_found", message: expect.stringMatching(/^Basechain block #99,999,999 was not found/) });
    expect(await failure(getBlock(99, shard, 5))).toMatchObject({ kind: "not_found", message: expect.stringMatching(/^Workchain 99 has no block #5/) });
  });

  it("keeps an outage an outage", async () => {
    const outage = new RpcError("lookupBlock: upstream timeout", -32603, typed(true, "UPSTREAM_UNAVAILABLE"));
    call.mockImplementation(async (method: string) => {
      if (method === "lookupBlock") throw outage;
      throw new Error(`unexpected ${method}`);
    });
    await expect(getBlock(-1, shard, 4281904)).rejects.toBe(outage);
    expect(failureKind(outage)).toBe("unavailable");
  });

  it("keeps the original error when the head cannot be read", async () => {
    const lookup = missing(-1, 4281904);
    call.mockImplementation(async (method: string) => {
      if (method === "lookupBlock") throw lookup;
      throw new Error("node unavailable");
    });
    expect(await failure(getBlock(-1, shard, 4281904))).toMatchObject({ kind: "not_found", message: "Masterchain block #4,281,904 is not available from this node." });
  });

  it.each([
    [Number.NaN, shard, 1, /workchain/],
    [-1, "notashard", 1, /shard/],
    [-1, "0x10", 1, /shard/],
    [-1, "99999999999999999999", 1, /shard/],
    [-1, shard, -1, /block number/],
    [-1, shard, 1.5, /block number/],
    [-1, shard, Number.NaN, /block number/],
    [-1, shard, 2 ** 31, /block number/],
  ])("rejects block id %s:%s:%s as invalid input without a request", async (workchain, blockShard, seqno, message) => {
    expect(await failure(getBlock(workchain, blockShard, seqno))).toMatchObject({ kind: "invalid", message: expect.stringMatching(message) });
    expect(call).not.toHaveBeenCalled();
  });
});

describe("transaction lookups", () => {
  const account = `-1:${"81".repeat(32)}`;
  const hash = "iuCAHpN8Ta8abrIPqXVzIDsfCliUmf2v4Y4aTs9TqWk=";
  beforeEach(() => { call.mockReset(); get.mockReset(); get.mockRejectedValue(new Error("not indexed")); });

  it.each([
    ["transaction hash mismatch"],
    ["cannot compute block with specified transaction: cannot find block (-1,8187e8bb14cd5417) lt=9223372036854775807: ltdb: block not found"],
  ])("reports a missing transaction (%s) as not found", async (detail) => {
    call.mockRejectedValue(new RpcError(`getTransactions: [Error : -400 : ${detail}]`, -32603, typed(false, "INTERNAL_ERROR")));
    expect(await failure(getTransaction(account, "107711000001", hash))).toEqual({
      message: "No transaction with this account, logical time and hash exists on the chain.", kind: "not_found",
    });
  });

  it.each([
    ["garbage", "1", hash],
    [account, "abc", hash],
    [account, "99999999999999999999", hash],
    [account, "1", "<script>"],
    [account, "1", "A".repeat(5000)],
  ])("rejects %s / %s / %s as invalid input without a request", async (txAccount, lt, txHash) => {
    expect((await failure(getTransaction(txAccount, lt, txHash))).kind).toBe("invalid");
    expect(call).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });
});
