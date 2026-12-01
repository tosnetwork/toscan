import { MAX_ELECTION_MEMBERS } from "../../services/query/src/validatorLimits";
import { HttpClient } from "./http";
import { normalizedId, type ValidatorStatistics } from "../../services/query/src/validatorStatistics";
import type { UptimeData } from "./uptime";
interface Statistics extends ValidatorStatistics {
  network: { global_id: number; zero_state: {workchain:number;root_hash:string;file_hash:string} } | null;
  checkpoint: {seqno:number;root_hash:string;file_hash:string};
  indexed_mc_seqno: number;
  block_time: number | null;
  economics_error: string | null;
  rewards_error?: string | null;
  block_protocol_versions: {version:string;blocks:number}[];
}
export interface StatisticsResponse {ok:true;result:Statistics;history:Pick<Statistics,"term"|"observed_at"|"observed_mc_seqno"|"elected_count"|"total_stake"|"total_weight"|"block_protocol_versions">[]}
export function verifyStatistics(value: StatisticsResponse, tally: UptimeData | null, now=Date.now()/1000): StatisticsResponse {
  const data=value.result;
  if (!value.ok || data?.version!==1 || !data.network || data.network.zero_state?.workchain!==-1 || !Array.isArray(data.validators) || data.validators.length>MAX_ELECTION_MEMBERS
    || !Array.isArray(value.history) || value.history.length>64 || !Number.isFinite(data.observed_at) || now-data.observed_at>300 || data.observed_at>now+60) throw new Error("Chain statistics are unavailable, stale or invalid.");
  if(tally && (data.network.global_id!==tally.network.global_id || normalizedId(data.network.zero_state.root_hash)!==normalizedId(tally.network.zero_state.root_hash)
    || normalizedId(data.network.zero_state.file_hash)!==normalizedId(tally.network.zero_state.file_hash))) throw new Error("Chain statistics and tally name different zero states.");
  return value;
}
export async function fetchValidatorStatistics(tally: UptimeData | null): Promise<StatisticsResponse> {
  const client=new HttpClient(import.meta.env.VITE_TOS_SERVICE_API_URL || "/tos-service-api");
  return verifyStatistics(await client.get<StatisticsResponse>("/explorer/validators/statistics"),tally);
}
