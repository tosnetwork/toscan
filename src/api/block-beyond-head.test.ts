import { beforeEach, describe, expect, it, vi } from "vitest";
const { get, call } = vi.hoisted(() => ({ get: vi.fn(), call: vi.fn() }));
vi.mock("./http", () => ({ HttpClient: class { get = get; } }));
vi.mock("./jsonRpc", async (original) => ({ ...await original<typeof import("./jsonRpc")>(), JsonRpcClient: class { call = call; } }));
import { getBlock, getTransaction } from "./explorer";
import { failureKind, failureMessage } from "./failure";
import { RpcError } from "./jsonRpc";

const shard = "-9223372036854775808";
const typed = (reason: string, retryable: boolean) => ({ schema_version: 1, reason, retryable });
const lookupFailure = (workchain: number, seqno: number) => new RpcError(
  `lookupBlock: [Error : 651 : cannot find block (${workchain},8000000000000000) seqno=${seqno}: ltdb: block not found (last known masterchain block: 114270)]`,
  -32603, typed("UPSTREAM_UNAVAILABLE", true),
);

async function failure(promise: Promise<unknown>): Promise<{ message: string; kind: string; shown: string }> {
  const error = await promise.then(() => { throw new Error("expected a failure"); }, (reason: unknown) => reason);
  return { message: (error as Error).message, kind: failureKind(error), shown: failureMessage(error) };
}

function node(masterchainHead: number | null, basechainHead: number | null = null) {
  call.mockImplementation(async (method: string, params: { seqno?: number; workchain?: number }) => {
    if (method === "lookupBlock") throw lookupFailure(params.workchain ?? -1, params.seqno ?? 0);
    if (method === "getMasterchainInfo") {
      if (masterchainHead === null) throw new Error("node unavailable");
      return { last: { workchain: -1, shard, seqno: masterchainHead, root_hash: "r", file_hash: "f" } };
    }
    if (method === "shards") {
      expect(params.seqno).toBe(masterchainHead);
      if (basechainHead === null) throw new Error("shards unavailable");
      return { shards: [{ workchain: 0, shard, seqno: basechainHead - 3 }, { workchain: 0, shard: "1", seqno: basechainHead }] };
    }
    throw new Error(`unexpected ${method}`);
  });
  // The index may trail far behind; it must never stand in for the head.
  get.mockResolvedValue({ result: { checkpoints: [{ shard: `0:${shard}`, seqno: 1 }] } });
}

describe("block lookups", () => {
  beforeEach(() => { call.mockReset(); get.mockReset(); });

  it("calls a block missing only well beyond the known head, or for the zero state", async () => {
    node(114270, 50000);
    expect(await failure(getBlock(-1, shard, 4281904))).toMatchObject({
      kind: "not_found", message: "Block #4,281,904 has not been produced yet. The latest masterchain block is #114,270.",
    });
    expect(await failure(getBlock(0, shard, 99999999))).toMatchObject({
      kind: "not_found", message: "Block #99,999,999 has not been produced yet. The latest basechain block is #50,000.",
    });
    expect(await failure(getBlock(-1, shard, 0))).toMatchObject({ kind: "not_found", message: expect.stringMatching(/masterchain zero state/) });
  });

  it("keeps a lookup failure near or below the head an outage, so it is retried", async () => {
    node(114270, 50000);
    expect((await failure(getBlock(0, shard, 50050))).kind).toBe("unavailable");
    expect(await failure(getBlock(-1, shard, 114300))).toMatchObject({ kind: "unavailable", message: expect.stringMatching(/^Block #114,300 is not available yet/) });
    expect(await failure(getBlock(-1, shard, 100))).toMatchObject({ kind: "unavailable", message: expect.stringMatching(/could not be read from the node right now/) });
    expect(await failure(getBlock(0, shard, 40000))).toMatchObject({ kind: "unavailable" });
  });

  it("keeps a lookup failure an outage when no head is known", async () => {
    node(null, null);
    expect((await failure(getBlock(-1, shard, 4281904))).kind).toBe("unavailable");
    expect((await failure(getBlock(0, shard, 99999999))).kind).toBe("unavailable");
  });

  it("passes other node failures through, with a plain message", async () => {
    const outage = new RpcError("lookupBlock: [Error : 652 : timeout]", -32603, typed("UPSTREAM_UNAVAILABLE", true));
    call.mockRejectedValue(outage);
    const result = await failure(getBlock(-1, shard, 5));
    expect(result.kind).toBe("unavailable");
    expect(result.shown).toBe("The TOS node could not answer this request right now. This page retries automatically.");
  });

  it("accepts the integer spellings the node accepts", async () => {
    call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === "lookupBlock") return { workchain: params.workchain, shard: params.shard, seqno: params.seqno, root_hash: "r", file_hash: "f" };
      if (method === "getBlockHeader") return { gen_utime: 1, is_key_block: false, prev_blocks: [] };
      if (method === "getBlockTransactions") return { transactions: [], incomplete: false };
      throw new Error(`unexpected ${method}`);
    });
    get.mockRejectedValue(new Error("index unavailable"));
    await getBlock("+0", ` ${shard}`, "00000000001");
    expect(call).toHaveBeenCalledWith("lookupBlock", { workchain: 0, shard, seqno: 1 });
  });

  it.each([
    ["x", shard, "1", /workchain/],
    ["99", shard, "1", /workchain/],
    ["-1", "notashard", "1", /shard/],
    ["-1", "0x10", "1", /shard/],
    ["-1", "99999999999999999999", "1", /shard/],
    ["-1", shard, "-1", /block number/],
    ["-1", shard, "1.5", /block number/],
    ["-1", shard, "abc", /block number/],
    ["-1", shard, "2147483648", /block number/],
  ])("rejects block id %s:%s:%s as invalid input without a request", async (workchain, blockShard, seqno, message) => {
    expect(await failure(getBlock(workchain, blockShard, seqno))).toMatchObject({ kind: "invalid", message: expect.stringMatching(message) });
    expect(call).not.toHaveBeenCalled();
  });
});

describe("transaction lookups", () => {
  const account = `-1:${"81".repeat(32)}`;
  const hash = "iuCAHpN8Ta8abrIPqXVzIDsfCliUmf2v4Y4aTs9TqWk=";
  const notFound = "No transaction with this account, logical time and hash exists on the chain.";
  beforeEach(() => { call.mockReset(); get.mockReset(); get.mockRejectedValue(new Error("not indexed")); });

  function node(failure: RpcError, latestLt: string | null) {
    call.mockImplementation(async (method: string) => {
      if (method === "getTransactions") throw failure;
      if (method === "getAddressInformation") {
        if (latestLt === null) throw new Error("node unavailable");
        return { last_transaction_id: { lt: latestLt, hash: "h" } };
      }
      throw new Error(`unexpected ${method}`);
    });
  }
  const nodeError = (detail: string) => new RpcError(`getTransactions: [Error : -400 : ${detail}]`, -32603, typed("INTERNAL_ERROR", false));

  it.each([["transaction hash mismatch"], ["cannot locate transaction in block with specified logical time"]])("treats %s as a final not-found answer", async (detail) => {
    node(nodeError(detail), "1");
    expect(await failure(getTransaction(account, "107711000001", hash))).toMatchObject({ kind: "not_found", message: notFound });
  });

  it("calls an unresolved block missing only beyond the account's latest transaction", async () => {
    const unresolved = nodeError("cannot compute block with specified transaction: cannot find block (-1,8187e8bb14cd5417) lt=9223372036854775807: ltdb: block not found");
    node(unresolved, "107711000001");
    expect(await failure(getTransaction(account, "9223372036854775807", hash))).toMatchObject({ kind: "not_found", message: notFound });
    const below = await failure(getTransaction(account, "100", hash));
    expect(below.kind).toBe("unavailable");
    expect(below.shown).not.toMatch(/\[Error/);
    node(unresolved, null);
    expect((await failure(getTransaction(account, "9223372036854775807", hash))).kind).toBe("unavailable");
  });

  it("settles a same-time different-hash request from the account state, in any hash spelling", async () => {
    const unresolved = nodeError("cannot compute block with specified transaction: cannot find block (-1,8187e8bb14cd5417) lt=107711000001: ltdb: block not found");
    call.mockImplementation(async (method: string) => {
      if (method === "getTransactions") throw unresolved;
      if (method === "getAddressInformation") return { last_transaction_id: { lt: "107711000001", hash } };
      throw new Error(`unexpected ${method}`);
    });
    const other = "ab".repeat(32);
    expect((await failure(getTransaction(account, "107711000001", other))).kind).toBe("not_found");
    const sameInHex = Array.from(atob(hash), (c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
    expect((await failure(getTransaction(account, "107711000001", sameInHex))).kind).toBe("unavailable");
  });

  it("does not call a transaction missing for an account with no transactions left, or once it is indexed", async () => {
    const unresolved = nodeError("cannot compute block with specified transaction: cannot find block (-1,8187e8bb14cd5417) lt=5: ltdb: block not found");
    node(unresolved, "0");
    expect((await failure(getTransaction(account, "5", hash))).kind).toBe("unavailable");
    node(nodeError("transaction hash mismatch"), "1");
    get.mockResolvedValue({ ok: true, result: { account, lt: "5", hash, workchain: -1, shard: "-9223372036854775808", seqno: 1 } });
    call.mockImplementation(async (method: string) => {
      if (method === "getTransactions") throw nodeError("transaction hash mismatch");
      if (method === "getBlockHeader") return { gen_utime: 1 };
      throw new Error(`unexpected ${method}`);
    });
    expect((await failure(getTransaction(account, "5", hash))).kind).toBe("unavailable");
  });

  it("normalizes a padded logical time and a hash with surrounding spaces", async () => {
    call.mockResolvedValue([{ utime: 1, fee: "0" }]);
    await getTransaction(` ${account} `, "+000107711000001", ` ${hash} `);
    expect(call).toHaveBeenCalledWith("getTransactions", { address: account, limit: 1, lt: "107711000001", hash });
  });

  it.each([
    ["garbage", "1", hash],
    [account, "abc", hash],
    [account, "99999999999999999999", hash],
    [account, "-1", hash],
    [account, "1", "<script>"],
    [account, "1", "A".repeat(5000)],
  ])("rejects %s / %s / %s as invalid input without a request", async (txAccount, lt, txHash) => {
    expect((await failure(getTransaction(txAccount, lt, txHash))).kind).toBe("invalid");
    expect(call).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });
});
