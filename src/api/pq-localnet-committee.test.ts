import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { readConsensusCommittee, requireConsensusSuites } from "../../scripts/pq-localnet-committee.js";
import type { ValidatorMember } from "../../services/query/src/types.js";

function member(algorithmId: number, length: number, id = algorithmId): ValidatorMember {
  return {
    public_key: null,
    validator_id: Buffer.alloc(32, id).toString("base64"),
    key_id: Buffer.alloc(32, id + 20).toString("base64"),
    algorithm_id: algorithmId,
    pq_public_key: Buffer.alloc(length).toString("base64"),
    adnl_address: Buffer.alloc(32, id + 40).toString("base64"),
    weight: "1",
    cumulative_weight: "0",
  };
}

describe("native RPC committee acceptance", () => {
  const mldsa44 = member(1, 1312);
  const mixed = [mldsa44, member(5, 1952), member(6, 2592)];

  it("keeps the original default and accepts an explicitly configured mixed set", () => {
    expect(requireConsensusSuites([mldsa44])).toEqual([1]);
    expect(requireConsensusSuites(mixed, "mldsa44,mldsa65,mldsa87")).toEqual([1, 5, 6]);
  });

  it("rejects a declared suite that is missing from the chain", () => {
    expect(() => requireConsensusSuites([mldsa44], "mldsa44,mldsa65")).toThrow(/suite set/);
  });

  it("rejects an unsupported expected suite", () => {
    expect(() => requireConsensusSuites([mldsa44], "mldsa44,mldsa56")).toThrow(/Unknown suite/);
  });

  it.each([[5, 1952, "mldsa65"], [6, 2592, "mldsa87"]] as const)(
    "binds suite %i to the expected standalone committee and key length",
    (id, length, name) => {
      expect(requireConsensusSuites([member(id, length)], name)).toEqual([id]);
    },
  );

  it.each([[1, 1952], [6, 1952], [5, 2592]])(
    "rejects suite %i with a public key of %i bytes",
    (id, length) => {
      expect(() => requireConsensusSuites([member(id, length)]))
        .toThrow(/public key/);
    },
  );

  it("loads the RPC client through the standalone TypeScript runtime", () => {
    expect(() => execFileSync(process.execPath, [
      "--import", "tsx", "--input-type=module", "--eval", "await import('./src/api/pqExplorer.ts')",
    ])).not.toThrow();
  });

  it("uses the native full-block ConfigParam route and refuses a different hash", async () => {
    const block = {
      workchain: -1, shard: "-9223372036854775808", seqno: 20,
      root_hash: Buffer.alloc(32, 1).toString("base64"), file_hash: Buffer.alloc(32, 2).toString("base64"),
    };
    const committee = { validators: mixed };
    const rpc = { call: vi.fn().mockResolvedValue({ block_id: block, validator_set: committee }) };
    await expect(readConsensusCommittee(rpc, block)).resolves.toBe(committee);
    expect(rpc.call).toHaveBeenCalledWith("getConfigParam", { param: 34, block_id: block, include_decoded: true });
    rpc.call.mockResolvedValue({ block_id: { ...block, root_hash: block.file_hash }, validator_set: committee });
    await expect(readConsensusCommittee(rpc, block)).rejects.toThrow("Invalid PQ response evidence");
  });
});
