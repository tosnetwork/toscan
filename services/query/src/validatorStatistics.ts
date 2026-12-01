import { MAX_ELECTION_MEMBERS, VALIDATOR_ROW_BUDGET } from "./validatorLimits.js";
import { allocation, type RewardRecord } from "./validatorRewards.js";
import { Buffer } from "buffer";
import type { GeoRecord } from "./validatorGeo.js";
import type { ValidatorMember, ValidatorSetConfig, ValidatorSetSnapshot } from "./types.js";
import type { ValidatorEconomics } from "./validatorEconomics.js";

export function percent(n: bigint, d: bigint): number | null {
  if (n < 0n || d < 0n) throw new Error("Negative statistics amount");
  return d ? Number((n * 10000n + d / 2n) / d) / 100 : null;
}
export function normalizedId(id: string): string {
  const stripped = id.replace(/^-1:/, "");
  if (/^[0-9a-fA-F]{64}$/.test(stripped)) return stripped.toLowerCase();
  const bytes = Buffer.from(stripped, "base64");
  if (bytes.length !== 32 || bytes.toString("base64") !== stripped) throw new Error("Invalid validator identity");
  return bytes.toString("hex");
}
export function memberId(member: ValidatorMember): string { return normalizedId(member.validator_id ?? member.public_key ?? ""); }
export function concentration(members: { id: string; weight: string }[], denominator = 3n, numerator = 1n) {
  if (members.length > MAX_ELECTION_MEMBERS || new Set(members.map((m) => m.id)).size !== members.length) throw new Error("Invalid concentration members");
  const ordered = members.map((m) => ({ ...m, amount: BigInt(m.weight) })).sort((a, b) => a.amount === b.amount ? a.id.localeCompare(b.id) : a.amount > b.amount ? -1 : 1);
  if (ordered.some((m) => m.amount <= 0n)) throw new Error("Nonpositive validator weight");
  const total = ordered.reduce((n, m) => n + m.amount, 0n);
  const set: string[] = []; let weight = 0n;
  for (const row of ordered) { if (weight * denominator > total * numerator) break; weight += row.amount; set.push(row.id); }
  return { coefficient: total ? set.length : null, members: set, weight: weight.toString(), total_weight: total.toString() };
}
export function production(produced: number, total: number, leaders: number, attributed: number, setBound = true, weightShare?: number) {
  if (![produced, total, attributed].every((v) => Number.isSafeInteger(v) && v >= 0) || produced > attributed || attributed > total) throw new Error("Invalid production counts");
  if (!Number.isSafeInteger(leaders) || leaders < 1) throw new Error("Invalid leader count");
  // Simplex rotates uniform leader windows, not stake-weighted slots. This is
  // a distribution reference, not a reconstruction of scheduled/empty slots.
  const uniformReference = total / leaders;
  if(weightShare!==undefined&&(!Number.isFinite(weightShare)||weightShare<0||weightShare>1))throw new Error("Invalid production weight share");
  const expected = weightShare===undefined ? uniformReference : total*weightShare;
  const ratio = setBound && attributed === total && expected && total ? produced / expected * 100 : null;
  return { uniform_reference:uniformReference, set_bound: setBound, leader_slots: null, skipped_slots: null, skip_rate: null, produced, expected, ratio, shortfall_percent: ratio === null ? null : Math.max(0, 100 - ratio), attributed, observed_blocks: total };
}
export function termProgress(since: number, until: number, now: number, beginBefore: number | null, endBefore: number | null) {
  if (![since, until, now].every(Number.isSafeInteger) || until <= since) throw new Error("Invalid term interval");
  return { since, until, percent: Math.max(0, Math.min(100, 100 * (now - since) / (until - since))), remaining_seconds: Math.max(0, until - now),
    election_opens_at: beginBefore === null ? null : until - beginBefore, election_closes_at: endBefore === null ? null : until - endBefore };
}
export interface ProductionCounts { total: number; attributed: number; members: Record<string, number>; set_bound?: boolean; software?: Record<string,{version:number;capabilities:string;blocks:number}[]> }
export function statistics(snapshot: ValidatorSetSnapshot, economics: ValidatorEconomics | null, counts: ProductionCounts, now: number, rewards?: RewardRecord[]) {
  const set = snapshot.validator_set;
  if (!set) throw new Error("Current validator set unavailable");
  const members = set.validators.map((m) => ({ id: memberId(m), weight: m.weight }));
  const halt = concentration(members), control = concentration(members, 3n, 2n);
  if (halt.total_weight !== set.total_weight || set.total !== members.length) throw new Error("Validator set weight/count mismatch");
  const active = economics?.elector.past.find((p) => p.election_id === economics.elector.active_id);
  if (active && (active.members.length !== members.length || active.members.some((m) => !members.some((v) => v.id === m.id && v.weight === m.weight)))) throw new Error("Frozen members differ from elected weights");
  const candidates = new Map(set.validators.map(m => [memberId(m), m]));
  const historical = new Map<string,number>();
  const remember=(id:string,election:number)=>{
    if(!candidates.has(id))historical.set(id,Math.max(election,historical.get(id)??-1));
  };
  const bound=(size:number)=>{if(size>MAX_ELECTION_MEMBERS)throw new Error("Election exceeds the per-election projection bound");};
  for(const past of economics?.elector.past??[]){bound(past.members.length);for(const m of past.members)remember(m.id,past.election_id);}
  const open=economics?.elector.election;
  if(open){bound(open.members.length);for(const m of open.members)remember(m.id,open.election_id);}
  const rewardMembers=new Map<number,Set<string>>();
  for(const r of rewards??[]){
    const ids=rewardMembers.get(r.election_id)??new Set<string>();ids.add(r.validator_id);bound(ids.size);rewardMembers.set(r.election_id,ids);
    remember(r.validator_id,r.election_id);
  }
  // Current membership is never evicted by retained history. Fill only the
  // remaining ordinary response budget with the newest non-serving identities.
  const limit=Math.max(0,VALIDATOR_ROW_BUDGET-candidates.size);
  const selected=[...historical].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,limit);
  for(const [id] of selected)candidates.set(id,{validator_id:id,public_key:null,adnl_address:"",weight:"0",cumulative_weight:"0"});
  const history_rows={total:historical.size,returned:selected.length,omitted:historical.size-selected.length,limit,truncated:historical.size>selected.length};
  const rows = [...candidates.values()].map((m) => {
    const id = memberId(m), frozen = active?.members.find((v) => v.id === id);
    const creditOwner = frozen?.owner ?? [...(economics?.elector.past ?? [])].sort((a,b)=>b.election_id-a.election_id).map(p=>p.members.find(v=>v.id===id)?.owner).find(v=>v!==undefined)
      ?? [...(rewards??[])].filter(r=>r.validator_id===id).sort((a,b)=>b.election_id-a.election_id)[0]?.owner;
    const frozenHeld = economics?.elector.past.reduce((n, p) => n + BigInt(p.members.find((m) => m.id === id)?.stake ?? "0"), 0n);
    const future = economics?.elector.past.filter(p=>p.election_id>economics.elector.active_id) ?? [];
    const futureStake = future.reduce((n,p)=>n+BigInt(p.members.find(m=>m.id===id)?.stake??"0"),0n);
    const election = economics?.elector.election;
    const unresolvedFinished = election?.finished && !future.some(p=>p.election_id===election.election_id);
    const pending = election && !election.finished && !future.some(p=>p.election_id===election.election_id)
      ? BigInt(election.members.find(m=>m.id===id)?.stake??"0") : 0n;
    const activating = economics && !unresolvedFinished ? (futureStake + pending).toString() : null;
    const held = frozenHeld === undefined || unresolvedFinished ? null : (frozenHeld + pending).toString();
    const deactivating = economics ? economics.elector.past.filter(p=>p.election_id<economics.elector.active_id).reduce((n,p)=>n+BigInt(p.members.find(m=>m.id===id)?.stake??"0"),0n).toString() : null;
    const rewardHistory = rewards ? rewards.filter(r=>r.validator_id===id) : (economics?.elector.past.flatMap(p=>allocation(p).filter(r=>r.validator_id===id)) ?? []);
    return { elected: set.validators.some(v => memberId(v) === id), validator_id: id, pool: `-1:${id}`, weight: m.weight, weight_share: percent(BigInt(m.weight), BigInt(set.total_weight)),
      active_stake: frozen?.stake ?? (economics ? "0" : null), activating_stake: activating,
      held_stake: held, deactivating_stake: deactivating,
      returned_credit: economics && creditOwner!==undefined ? economics.elector.credits[creditOwner] ?? "0" : null,
      delegator_count: null, commission_percent: null, rewards: rewardHistory,
      production: set.validators.some(v=>memberId(v)===id) ? production(counts.members[id] ?? 0, counts.total, members.length, counts.attributed, counts.set_bound === true, Number(BigInt(m.weight))/Number(BigInt(set.total_weight))) : {...production(0,0,members.length,0,false),expected:null,observed_blocks:counts.total},
      client_version: null, protocol_version: counts.software?.[id]?.[0]?.version ?? null, protocol_reports:counts.software?.[id] ?? [], location: null as GeoRecord | null };
  });
  return { history_rows, version: 1 as const, observed_mc_seqno: snapshot.observed_mc_seqno, observed_at: snapshot.observed_at,
    sources: { weight: "chain: CP34", stake: economics ? "chain: Elector at named checkpoint" : "unavailable: Elector snapshot",
      production: counts.attributed ? "chain: attributed masterchain blocks" : "unavailable: block attribution pending or refused",
      software: "chain: protocol version/capabilities from produced blocks; client release not broadcast", location: "network: signed DHT address list plus optional offline databases" },
    term: termProgress(set.utime_since, set.utime_until, now, economics?.timing.begin_before ?? null, economics?.timing.end_before ?? null),
    elected_count: members.length, total_weight: set.total_weight, total_stake: active?.total_stake ?? null,
    total_effective_stake: active?.total_stake ?? null, open_election_stake: economics?.elector.election?.total_stake ?? null,
    halting: halt, control, validators: rows };
}
export type ValidatorStatistics = ReturnType<typeof statistics>;
export function composite(signingRatio: number | null, uptime: number | null, productionRatio: number | null): number | null {
  const values = [signingRatio, uptime, productionRatio];
  if (values.some((v) => v === null || !Number.isFinite(v) || v < 0)) return null;
  return Math.round(values.reduce<number>((sum, v) => sum + Math.min(100, v ?? 0), 0) / 3 * 100) / 100;
}
export function weightedGroups(members: { weight: string; group: string | null }[]) {
  const groups = new Map<string, bigint>();
  for (const m of members) { const w = BigInt(m.weight); if (w < 0n) throw new Error("Negative concentration weight"); const key = m.group ?? "Unknown"; groups.set(key, (groups.get(key) ?? 0n) + w); }
  const total = [...groups.values()].reduce((n, w) => n + w, 0n);
  return [...groups].map(([group, weight]) => ({ group, weight: weight.toString(), share: percent(weight, total) })).sort((a,b) => a.group.localeCompare(b.group));
}
export function validateSet(set: ValidatorSetConfig) { return statistics({ observed_mc_seqno: 0, observed_at: 0, validator_set: set, signatures: [] }, null, {total:0,attributed:0,members:{}}, set.utime_since); }
