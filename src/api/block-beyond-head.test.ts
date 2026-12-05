import { beforeEach, describe, expect, it, vi } from "vitest";
const { get, call } = vi.hoisted(() => ({ get: vi.fn(), call: vi.fn() }));
vi.mock("./http", () => ({ HttpClient: class { get = get; } }));
vi.mock("./jsonRpc", async (original) => ({ ...await original<typeof import("./jsonRpc")>(), JsonRpcClient: class { call = call; } }));
import { getBlock } from "./explorer";

const shard = "-9223372036854775808";
const lookupFailure = new Error("lookupBlock: [Error : 651 : cannot find block (-1,8000000000000000) seqno=4281904: ltdb: block not found (last known masterchain block: 114270)]");

describe("block numbers beyond the chain head", () => {
  beforeEach(() => { call.mockReset(); get.mockReset(); });

  it("says a masterchain block beyond the head has not been produced yet", async () => {
    call.mockImplementation(async (method: string) => {
      if (method === "lookupBlock") throw lookupFailure;
      if (method === "getMasterchainInfo") return { last: { workchain: -1, shard, seqno: 114270, root_hash: "r", file_hash: "f" } };
      throw new Error(`unexpected ${method}`);
    });
    await expect(getBlock(-1, shard, 4281904)).rejects.toThrow(
      "Block #4,281,904 has not been produced yet. The latest masterchain block is #114,270.",
    );
  });

  it("keeps the original error for an existing height, another workchain or an unknown head", async () => {
    call.mockImplementation(async (method: string) => {
      if (method === "lookupBlock") throw lookupFailure;
      if (method === "getMasterchainInfo") return { last: { workchain: -1, shard, seqno: 114270, root_hash: "r", file_hash: "f" } };
      throw new Error(`unexpected ${method}`);
    });
    await expect(getBlock(-1, shard, 100)).rejects.toBe(lookupFailure);
    await expect(getBlock(0, shard, 4281904)).rejects.toBe(lookupFailure);
    call.mockImplementation(async (method: string) => {
      if (method === "lookupBlock") throw lookupFailure;
      throw new Error("node unavailable");
    });
    await expect(getBlock(-1, shard, 4281904)).rejects.toBe(lookupFailure);
  });
});
