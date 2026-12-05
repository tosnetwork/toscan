import { MAX_ELECTION_MEMBERS } from "./validatorLimits.js";
/** Read-only Elector/CP15 projection at the query service's named checkpoint. */
import { Cell, Dictionary, type Slice } from "@ton/core";
import type { TosRpc } from "./rpc.js";
import type { BlockId } from "./types.js";

function cell(text: string): Cell {
  if (typeof text !== "string" || text.length > 16 * 1024 * 1024) throw new Error("Invalid statistics cell");
  const roots = Cell.fromBoc(Buffer.from(text, "base64"));
  if (roots.length !== 1) throw new Error("Statistics cell must have one root");
  return roots[0]!;
}
function end(slice: Slice): void { if (slice.remainingBits || slice.remainingRefs) throw new Error("Trailing Elector data"); }
const leaf = { serialize() { throw new Error("read-only Elector dictionary"); }, parse(s: Slice) { return s.asCell(); } };
function dict(s: Slice, bits: number): Map<string, Cell> {
  const d = s.loadDict(Dictionary.Keys.BigUint(bits), leaf);
  if (d.size > MAX_ELECTION_MEMBERS) throw new Error("Elector dictionary exceeds projection bound");
  return new Map([...d].map(([k, v]) => [k.toString(16).padStart(bits / 4, "0"), v]));
}
export interface FrozenMember { id: string; owner: string; weight: string; stake: string; banned: boolean }
export interface FrozenElection { election_id: number; unfreeze_at: number; stake_held: number; hash: string; total_stake: string; bonuses: string; members: FrozenMember[] }
export interface ElectorState {
  active_id: number; active_hash: string;
  election: { election_id: number; closes_at: number; total_stake: string; failed: boolean; finished: boolean; members: { id: string; stake: string }[] } | null;
  credits: Record<string, string>; past: FrozenElection[];
}
export interface ElectionTiming { elected_for: number; begin_before: number; end_before: number; held_for: number }
export interface ValidatorEconomics { block: BlockId; timing: ElectionTiming; elector: ElectorState; current_set_hash: string }
export function decodeTiming(boc: string): ElectionTiming {
  const s = cell(boc).beginParse();
  const result = { elected_for: s.loadUint(32), begin_before: s.loadUint(32), end_before: s.loadUint(32), held_for: s.loadUint(32) };
  end(s);
  if (result.elected_for === 0 || result.begin_before <= result.end_before) throw new Error("Invalid election timing");
  return result;
}
export function decodeElector(boc: string): ElectorState {
  const s = cell(boc).beginParse();
  const current = s.loadMaybeRef();
  const credits = Object.fromEntries([...dict(s, 256)].map(([id, c]) => { const leaf = c.beginParse(); const value = leaf.loadCoins().toString(); end(leaf); return [id, value]; }));
  const past: FrozenElection[] = [...dict(s, 32)].map(([id, c]) => {
    const p = c.beginParse();
    const unfreeze_at = p.loadUint(32), stake_held = p.loadUint(32), hash = p.loadBuffer(32).toString("hex");
    const members = [...dict(p, 256)].map(([id, c]) => {
      const v = c.beginParse();
      const member = { id, owner: v.loadBuffer(32).toString("hex"), weight: v.loadUintBig(64).toString(), stake: v.loadCoins().toString(), banned: v.loadBoolean() };
      end(v); return member;
    });
    const total_stake = p.loadCoins().toString(), bonuses = p.loadCoins().toString();
    if (p.loadBit()) p.loadRef(); // complaints are not stake or rewards
    end(p);
    if (members.reduce((n, m) => n + BigInt(m.stake), 0n).toString() !== total_stake) throw new Error("Frozen stake total mismatch");
    return { election_id: parseInt(id, 16), unfreeze_at, stake_held, hash, members, total_stake, bonuses };
  });
  s.loadCoins();
  const active_id = s.loadUint(32), active_hash = s.loadBuffer(32).toString("hex");
  end(s);
  let election: ElectorState["election"] = null;
  if (current) {
    const e = current.beginParse();
    const election_id = e.loadUint(32), closes_at = e.loadUint(32);
    e.loadCoins(); const total_stake = e.loadCoins().toString();
    const members = [...dict(e, 256)].map(([id, c]) => {
      const v = c.beginParse(); const stake = v.loadCoins().toString();
      v.loadUint(32); v.loadUint(32); v.loadBuffer(32); v.loadBuffer(32); v.loadUint(16); v.loadRef(); end(v);
      return { id, stake };
    });
    const failed = e.loadBoolean(), finished = e.loadBoolean(); end(e);
    if (members.reduce((n, m) => n + BigInt(m.stake), 0n).toString() !== total_stake) throw new Error("Election stake total mismatch");
    election = { election_id, closes_at, total_stake, members, failed, finished };
  }
  return { active_id, active_hash, election, credits, past };
}
// The validator set the network started with: ConfigParam 34 of the first
// masterchain block. Nodes do not serve the zero state itself, and a node with
// a short archive stops serving block 1, in which case no genesis set is known.
export async function readGenesisSetHash(rpc: TosRpc): Promise<string> {
  const result = await rpc.call<{ config?: { bytes?: string } }>("getConfigParam", { param: 34, seqno: 1 });
  if (!result.config?.bytes) throw new Error("Genesis validator set unavailable");
  return cell(result.config.bytes).hash().toString("hex");
}

export async function collectEconomics(rpc: TosRpc, block: BlockId, genesisSetHash?: string): Promise<ValidatorEconomics> {
  const read = async (param: number) => {
    const result = await rpc.call<{ config?: { bytes?: string } }>("getConfigParam", { param, seqno: block.seqno });
    if (!result.config?.bytes) throw new Error("Statistics config cell unavailable");
    return result.config.bytes;
  };
  const [addressCell, timingCell, currentCell] = await Promise.all([read(1), read(15), read(34)]);
  const a = cell(addressCell).beginParse(); const address = `-1:${a.loadBuffer(32).toString("hex")}`; end(a);
  const info = await rpc.call<{ data?: string }>("getAddressInformation", { address, seqno: block.seqno });
  if (!info.data) throw new Error("Elector account data unavailable");
  const elector = decodeElector(info.data), current_set_hash = cell(currentCell).hash().toString("hex");
  // The genesis set is installed with the zero state, not by an election: until
  // the first elected set takes office the Elector commits to it with active
  // election id 0 and holds no frozen record for it. The Elector writes the same
  // tuple for any set it did not elect (for example one installed by governance),
  // so accept it only for the network's own genesis set. Every elected set must
  // match its own frozen record.
  const genesisSet = genesisSetHash !== undefined && current_set_hash === genesisSetHash
    && elector.active_id === 0 && !elector.past.some((p) => p.election_id === 0);
  if (elector.active_hash !== current_set_hash || (!genesisSet && !elector.past.some((p) => p.election_id === elector.active_id && p.hash === current_set_hash))) throw new Error("Elector and current set commitments differ");
  const after = await rpc.blockId(block.workchain, block.shard, block.seqno);
  if (after.root_hash !== block.root_hash || after.file_hash !== block.file_hash) throw new Error("Statistics checkpoint changed");
  return { block, timing: decodeTiming(timingCell), elector, current_set_hash };
}

export async function readElectorAt(rpc:TosRpc,seqno:number):Promise<{block:BlockId;elector:ElectorState}> {
 const block=await rpc.blockId(-1,"-9223372036854775808",seqno);
 const conf=await rpc.call<{config:{bytes:string}}>("getConfigParam",{param:1,seqno});
 const a=cell(conf.config.bytes).beginParse(),address=`-1:${a.loadBuffer(32).toString("hex")}`;end(a);
 const info=await rpc.call<{data:string}>("getAddressInformation",{address,seqno});
 const after=await rpc.blockId(-1,block.shard,seqno);
 if(after.root_hash!==block.root_hash||after.file_hash!==block.file_hash)throw new Error("Reward state checkpoint changed");
 return {block,elector:decodeElector(info.data)};
}
