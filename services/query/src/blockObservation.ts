/** Decode the canonical block cells, never a signer-list guess. */
import { createHash } from "node:crypto";
import { Cell } from "@ton/core";
import type { BlockId } from "./types.js";
import { normalizedId } from "./validatorStatistics.js";
export class InvalidAttributionEvidence extends Error {}
export interface AttributionResult {
  attribution_status: "available" | "unavailable" | "invalid";
  creator_id: string | null;
  production_set_hash: string | null;
  software_version: number | null;
  software_capabilities: string | null;
  /** Set when the node no longer keeps the state that names the block's validator set. */
  state_not_retained?: true;
}
export function emptyAttribution(status: "unavailable" | "invalid" = "unavailable"): AttributionResult {
  return {attribution_status:status,creator_id:null,production_set_hash:null,software_version:null,software_capabilities:null};
}
export type BlockReader = (id: BlockId) => Promise<Buffer>;
export function decodeBlockObservation(bytes: Buffer, id: BlockId) {
  if (bytes.length > 16 * 1024 * 1024 || createHash("sha256").update(bytes).digest("hex") !== normalizedId(id.file_hash)) throw new Error("Block file hash differs");
  const roots = Cell.fromBoc(bytes);
  if (roots.length !== 1 || roots[0]!.hash().toString("hex") !== normalizedId(id.root_hash)) throw new Error("Block root hash differs");
  const root = roots[0]!.beginParse();
  if (root.loadUint(32) !== 0x11ef55aa) throw new Error("Invalid Block tag");
  const global_id = root.loadInt(32), info = root.loadRef().beginParse();
  root.loadRef(); root.loadRef(); const extra = root.loadRef().beginParse();
  if (root.remainingBits || root.remainingRefs || info.loadUint(32) !== 0x9bc7a987) throw new Error("Invalid BlockInfo");
  info.loadUint(32); const notMaster = info.loadBoolean();
  info.skip(7); const flags = info.loadUint(8);
  if (flags > 1) throw new Error("Invalid BlockInfo flags");
  const seqno = info.loadUint(32); info.loadUint(32);
  if (info.loadUint(2) !== 0) throw new Error("Invalid ShardIdent");
  const depth = info.loadUint(6), workchain = info.loadInt(32), prefix = info.loadUintBig(64);
  if (depth > 60) throw new Error("Invalid shard depth");
  const shard = prefix | (1n << BigInt(63 - depth));
  if (seqno !== id.seqno || workchain !== id.workchain || shard !== BigInt.asUintN(64, BigInt(id.shard)) || notMaster !== (workchain !== -1)) throw new Error("Block coordinates differ");
  const gen_utime = info.loadUint(32); info.skip(128 + 32 + 32 + 32);
  const prev_key_block_seqno = info.loadUint(32);
  let software: {version:number;capabilities:string} | null = null;
  if (flags & 1) {
    if (info.loadUint(8) !== 0xc4) throw new Error("Invalid GlobalVersion");
    software = {version:info.loadUint(32),capabilities:info.loadUintBig(64).toString()};
  }
  if (extra.loadUint(32) !== 0x4a33f6fd) throw new Error("Invalid BlockExtra");
  extra.loadRef(); extra.loadRef(); extra.loadRef(); extra.skip(256);
  const creator = extra.loadBuffer(32).toString("hex");
  return {global_id,gen_utime,prev_key_block_seqno,creator_id:/^0{64}$/.test(creator)?null:creator,software};
}
