import type { PqSignature, PqSignatures } from "./pq.js";
export interface BlockId {
  workchain: number;
  shard: string;
  seqno: number;
  root_hash: string;
  file_hash: string;
}

export interface MasterchainInfo {
  last: BlockId;
  init?: Pick<BlockId, "workchain" | "root_hash" | "file_hash">;
}

export interface ShardsInfo {
  shards: BlockId[];
}

export interface BlockHeader {
  gen_utime: number;
  id?: BlockId;
  global_id?: number;
  created_by?: string;
  gen_software?: { version: number; capabilities: string };
  prev_blocks?: BlockId[];
}

export interface BlockTransaction {
  account: string;
  lt: string;
  hash: string;
  utime?: number;
  fee?: string;
  in_msg_hash?: string;
  in_msg?: TransactionMessage | null;
  out_msgs?: TransactionMessage[];
  transaction_type?: string;
  aborted?: boolean | null;
  destroyed?: boolean | null;
  compute?: TransactionCompute | null;
  action?: TransactionAction | null;
}

export interface TransactionMessage {
  hash?: string;
  kind: string;
  source?: string;
  destination?: string;
  value?: string;
  bounced?: boolean;
  created_lt?: string;
  created_at?: number;
}

export interface TransactionCompute {
  skipped: boolean;
  success?: boolean;
  exit_code?: number;
  vm_steps?: number;
  account_activated?: boolean;
  skip_reason?: number;
}

export interface TransactionAction {
  success: boolean;
  valid: boolean;
  no_funds: boolean;
  result_code: number;
  total_actions: number;
  skipped_actions: number;
  messages_created: number;
}

export interface BlockTransactionsPage {
  id?: BlockId;
  incomplete: boolean;
  transactions: BlockTransaction[];
}

export interface ProjectedTransaction {
  hash: string;
  account: string;
  lt: string;
  workchain: number;
  shard: string;
  seqno: number;
  fee: string | null;
  in_msg_hash: string | null;
  details?: Record<string, unknown>;
}

export interface ProjectedBlock {
  workchain: number;
  shard: string;
  seqno: number;
  root_hash: string;
  file_hash: string;
  gen_utime: number;
  observed_mc_seqno: number;
  transactions: ProjectedTransaction[];
  attribution_status?: "available" | "unavailable" | "invalid";
  creator_id?: string | null;
  production_set_hash?: string | null;
  software_version?: number | null;
  software_capabilities?: string | null;
}

export interface MasterchainBundle {
  seqno: number;
  rootHash: string;
  blocks: ProjectedBlock[];
}

export interface ExplorerContract {
  address: string;
  kind: string;
  creator: string | null;
  counterparty: string | null;
  status: string | null;
  deadline: number | null;
  last_seqno: number;
  updated_at: number;
  data: Record<string, unknown>;
}

export interface ContractListResponse {
  ok: boolean;
  total: number;
  offset: number;
  limit: number;
  result: ExplorerContract[];
}

export interface ExplorerStakingCycle {
  election_id: number;
  unfreeze_at: number;
  duration_seconds: number;
  total_stake: string;
  rewards: string;
  reward_rate: number;
  annualized_apr: number | null;
  compounded_apy: number | null;
  validator_count: number;
  vset_hash: string;
}

export interface ExplorerStakingOverview {
  current_election_available?: boolean;
  reward_history_available?: boolean;
  active_election_id: number;
  election_closes_at: number;
  current_election_stake: string;
  current_participants: number;
  minimum_stake: string;
  election_failed: boolean;
  election_finished: boolean;
  pools: number;
  active_pools: number;
  nominators: number;
  total_pool_stake: string;
  effective_stake?: {
    max_stake_factor_raw: number | null;
    max_stake_factor: number | null;
    smallest_elected_stake: string | null;
    effective_stake_cap: string | null;
    surplus_earns: boolean | null;
  };
  updated_at: number;
}

export interface ExplorerStakingResponse {
  ok: boolean;
  result: ExplorerStakingOverview;
  cycles: ExplorerStakingCycle[];
}

export interface ValidatorMember {
  public_key: string | null;
  validator_id?: string;
  key_id?: string;
  algorithm_id?: number;
  pq_public_key?: string | null;
  adnl_address: string;
  weight: string;
  cumulative_weight: string;
}

export interface ValidatorSetConfig {
  utime_since: number;
  utime_until: number;
  total: number;
  main: number;
  total_weight: string;
  validators: ValidatorMember[];
}

export interface ValidatorSetSnapshot {
  signature_count?: number;
  signature_payloads_retained?: boolean;
  signature_evidence?: Pick<PqSignatures, "id" | "session_id" | "slot" | "verification" | "signature_context"> & { signer_ids: string[] };
  signatures_available?: boolean;
  signature_unavailable_reason?: string;
  observed_mc_seqno: number;
  observed_at: number;
  validator_set: ValidatorSetConfig | null;
  next_validator_set?: ValidatorSetConfig | null;
  signatures: Array<{ node_id_short: string; signature: string } | PqSignature>;
}

export interface GovernanceSnapshot {
  observed_mc_seqno: number;
  observed_at: number;
  parameters: Array<{
    id: number;
    bytes: string | null;
  }>;
}

// Stable explorer positions; node token_* fields are normalized at the RPC boundary.
export type TokenPosition = import("./nodeTokens.js").ExplorerTokenPosition;

export interface NftPosition {
  nft_item: string;
  collection: string | null;
  last_lt: string;
}

export type TokenData = Record<string, unknown> & { "@type": string };

export interface ExplorerAsset {
  address: string;
  kind: "token" | "nft_item" | "nft_collection";
  updated_at: number;
  data: TokenData | Record<string, never>;
}

export interface DnsDomainData {
  name: string;
  label: string;
  index: string;
  collection: string;
  owner: string | null;
  max_bid_address: string | null;
  max_bid_amount: string;
  auction_end_time: number;
  last_fill_up_time: number;
  renewal_deadline: number | null;
  safe_to_resolve: boolean;
  content_boc_base64: string;
  content_hash: string;
}

export interface DnsDomainHistoryItem {
  address: string;
  account_seqno: number;
  observed_mc_seqno: number;
  observed_at: number;
  root_hash: string;
  file_hash: string;
  data: DnsDomainData;
}

export interface DnsDomainHistoryResponse {
  ok: boolean;
  result: DnsDomainHistoryItem[];
}
