import { MAX_ELECTION_MEMBERS } from "./validatorLimits.js";
/** Elector state-transition rewards: no wallet receipt or history scan required. */
import type { ElectorState, FrozenElection } from "./validatorEconomics.js";
import type { BlockId } from "./types.js";
export interface RewardRecord { validator_id:string; owner:string; election_id:number; stake:string; allocated_bonus:string; realized_reward:string|null; credited_amount:string|null; unfreeze_at:number; banned:boolean; estimated_apy:number|null; credit_block:BlockId|null; source:string }
export interface RewardState {seqno:number;elector:ElectorState;records:RewardRecord[]}
export function allocation(p:FrozenElection):RewardRecord[]{
 if(p.members.length>MAX_ELECTION_MEMBERS)throw new Error("Reward member bound exceeded");
 return p.members.map(m=>{
  const bonus=m.banned?0n:BigInt(p.total_stake)?BigInt(p.bonuses)*BigInt(m.stake)/BigInt(p.total_stake):0n;
  const apy=m.banned||!p.stake_held||!BigInt(m.stake)?null:(Math.pow(1+Number(bonus)/Number(m.stake),31557600/p.stake_held)-1)*100;
  return {validator_id:m.id,owner:m.owner,election_id:p.election_id,stake:m.stake,allocated_bonus:bonus.toString(),realized_reward:null,credited_amount:null,unfreeze_at:p.unfreeze_at,banned:m.banned,estimated_apy:apy!==null&&Number.isFinite(apy)?apy:null,credit_block:null,source:"Elector frozen stake and bonuses"};
 });
}
export type ElectorReader=(seqno:number)=>Promise<{block:BlockId;elector:ElectorState}>;
export async function reconcileRewards(previous:RewardState|null,current:ElectorState,seqno:number,read:ElectorReader):Promise<RewardState>{
 if(previous&&seqno<previous.seqno)throw new Error("Reward checkpoint moved backwards");
 const records=new Map((previous?.records??[]).map(r=>[`${r.election_id}/${r.validator_id}`,r]));
 for(const p of current.past)for(const r of allocation(p))records.set(`${r.election_id}/${r.validator_id}`,r);
 const vanished=(previous?.elector.past??[]).filter(p=>!current.past.some(c=>c.election_id===p.election_id));
 if(vanished.length>64)throw new Error("Reward transition bound exceeded");
 for(const p of vanished){
  let lo=previous!.seqno,hi=seqno;
  // Find the exact finalized unfreeze transition, even if sync skipped blocks.
  while(hi-lo>1){const mid=lo+Math.floor((hi-lo)/2),s=await read(mid);if(s.elector.past.some(x=>x.election_id===p.election_id))lo=mid;else hi=mid;}
  const before=await read(lo),after=await read(hi),final=before.elector.past.find(x=>x.election_id===p.election_id);
  if(!final||after.elector.past.some(x=>x.election_id===p.election_id))throw new Error("Unfreeze transition unavailable");
  // The contract removes the frozen entry and credits stake+bonus atomically.
  // Use its FINAL frozen dictionary, including any intervening ban/complaint.
  const removed=before.elector.past.filter(p=>!after.elector.past.some(x=>x.election_id===p.election_id));
  const credits=new Map<string,bigint>();
  for(const p of removed)for(const r of allocation(p))if(!r.banned)credits.set(r.owner,(credits.get(r.owner)??0n)+BigInt(r.stake)+BigInt(r.allocated_bonus));
  for(const r of allocation(final)){
   const credit=r.banned?0n:BigInt(r.stake)+BigInt(r.allocated_bonus);
   const delta=BigInt(after.elector.credits[r.owner]??"0")-BigInt(before.elector.credits[r.owner]??"0");
   const verified=r.banned || delta===credits.get(r.owner);
   records.set(`${r.election_id}/${r.validator_id}`,{...r,credited_amount:verified?credit.toString():null,realized_reward:verified?(r.banned?"0":(credit-BigInt(r.stake)).toString()):null,credit_block:after.block,source:verified?"Elector unfreeze: credit minus stake (not a wallet payment receipt)":"Unfreeze observed; net credit obscured by other same-block effects"});
  }
 }
 const retained=[...new Set([...records.values()].map(r=>r.election_id))].sort((a,b)=>b-a).slice(0,64);
 return {seqno,elector:current,records:[...records.values()].filter(r=>retained.includes(r.election_id)).sort((a,b)=>a.election_id-b.election_id||a.validator_id.localeCompare(b.validator_id))};
}
