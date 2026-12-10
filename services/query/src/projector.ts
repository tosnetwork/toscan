import { Cell } from "@ton/core";
import { locate, type GeoLookup, type NetworkObserver } from "./validatorGeo.js";
import { allocation, reconcileRewards } from "./validatorRewards.js";
import { collectEconomics, readElectorAt, readGenesisSetHash } from "./validatorEconomics.js";
import { statistics, normalizedId, memberId } from "./validatorStatistics.js";
import { NodeTokenResponseError } from "./nodeTokens.js";
import { setTimeout as delay } from "node:timers/promises";
import { ProjectionDb } from "./db.js";
import { Metrics } from "./metrics.js";
import { parseDnsZone, type ContractIndexProgress, type DnsZoneStatus } from "./db.js";
import { pqSignatures, sameBlock } from "./pq.js";
import type { PqSignatures } from "./pq.js";
import { TosRpc, TosRpcError, WalletIndexUnavailable } from "./rpc.js";
import { readSystemLabels } from "./systemLabels.js";
import type { ContractListResponse, DnsDomainHistoryResponse, ExplorerAsset, ExplorerContract, ExplorerStakingResponse, GovernanceSnapshot, TokenData, TokenPosition, BlockId, ValidatorSetSnapshot, ValidatorSetConfig } from "./types.js";

export function unavailablePqSignatures(error: unknown): { signatures: []; signatures_available: false; signature_unavailable_reason: string } {
  if (error instanceof TosRpcError && error.errorInfo) throw error;
  if (!(error instanceof Error) || !error.message.endsWith(": post-quantum block signatures are not supported by JSON-RPC yet")) throw error;
  return { signatures: [], signatures_available: false, signature_unavailable_reason: "PQ signature carrier is not exposed by this node RPC" };
}

const CONTRACT_INDEX_STATUS_TIMEOUT_MS = 5_000;

export const CONTRACT_KINDS = [
  "agent_account",
  "task_escrow",
  "dispute",
  "service_actor",
  "capability_registry",
  "contract.pool.nominator",
] as const;

interface ProjectorOptions {
  sourceUrl: string;
  geo?: GeoLookup;
  networkObserver?: NetworkObserver;
  batchSize: number;
  pollMs: number;
  contractSyncMs: number;
  /** Deadline for the advisory read of the source's progress. */
  contractIndexTimeoutMs?: number;
  assetScanBatch?: number;
}

interface ConfigAtBlock {
  block_id: unknown;
  config?: { bytes?: string | null };
  validator_set?: ValidatorSetConfig;
}

// An absent optional parameter (for example ConfigParam 36 outside an election's
// handover window) uses JSON-RPC code -32004 and reason CONFIG_PARAM_ABSENT.
// The full-block route uses the reason as its message, while the raw route
// includes the parameter number.
// A definitive typed refusal: schema 1, not retryable. A retryable answer or an
// unknown schema is never read as an absence or a missing capability.
function definitive(error: TosRpcError, code: number, reason: string): boolean {
  return error.status === 200 && error.code === code && error.errorInfo?.schema_version === 1
    && error.errorInfo.reason === reason && error.errorInfo.retryable === false;
}

export function isMissingConfigParam(error: unknown, id: number): boolean {
  return error instanceof TosRpcError
    && definitive(error, -32004, "CONFIG_PARAM_ABSENT")
    && (error.message === `getConfigParam failed (200): config param ${id} not found`
      || error.message === "getConfigParam failed (200): CONFIG_PARAM_ABSENT");
}

// Account holdings come from the wallet index, a separate service. A node
// without one answers these methods with -32601 METHOD_NOT_FOUND and this exact
// message; that is a capability gap, not a fault.
export function isWalletIndexDisabled(error: unknown): boolean {
  return error instanceof TosRpcError
    && definitive(error, -32601, "METHOD_NOT_FOUND")
    && /^getAccount(Tokens|Nfts) failed \(200\): wallet index disabled on this node$/.test(error.message);
}
// Wait before asking an unavailable wallet upstream again: doubled after each
// failure in a row, and back to none once an account's holdings are read.
const HOLDINGS_RETRY_MIN_MS = 30_000;
const HOLDINGS_RETRY_MAX_MS = 300_000;

/** Seconds before an unread token balance is tried again. */
export const BALANCE_RETRY_SECONDS = 300;

export class Projector {
  private lastContractSync = 0;
  private pendingStatistics?: {snapshot:ValidatorSetSnapshot;target:BlockId;config:ConfigAtBlock};
  private statisticsBusy=false;
  private readonly holdingsPauseWarned = new Set<string>();
  private holdingsRetryAt = 0;
  private holdingsBackoffMs = 0;
  private genesisSetHash?: string;
  private networkCursor = 0;
  private networkLocations = new Map<string,import("./validatorGeo.js").GeoRecord>();
  private networkLocationsSeeded = false;

  constructor(
    private readonly db: ProjectionDb,
    private readonly rpc: TosRpc,
    private readonly metrics: Metrics,
    private readonly options: ProjectorOptions,
  ) {}

  async cycle(): Promise<void> {
    const info = await this.rpc.masterchainInfo();
    this.metrics.head = info.last.seqno;
    const release = await this.db.acquireProjectionLease();
    if (!release) {
      const checkpoint = await this.db.checkpoint();
      this.metrics.indexed = checkpoint.seqno;
      this.metrics.projectionCycles += 1;
      this.metrics.lastProjectionSuccess = Math.floor(Date.now() / 1000);
      this.metrics.sourceHealthy = true;
      return;
    }
    try {
      await this.projectUnderLease(info.last);
    } finally {
      await release();
    }
  }

  private async projectUnderLease(head: BlockId): Promise<void> {
    const { shard: masterShard, seqno: headSeqno } = head;
    let checkpoint = await this.db.checkpoint();
    if (checkpoint.seqno > headSeqno) {
      await this.db.resetChain();
      checkpoint = { seqno: 0, rootHash: null };
    } else if (checkpoint.seqno > 0 && checkpoint.rootHash) {
      const canonical = await this.rpc.blockId(-1, masterShard, checkpoint.seqno);
      if (canonical.root_hash !== checkpoint.rootHash) {
        await this.db.resetChain();
          checkpoint = { seqno: 0, rootHash: null };
      }
    }

    const first = checkpoint.seqno + 1;
    const last = Math.min(headSeqno, first + this.options.batchSize - 1);
    if (first <= last) {
      const bundles = await Promise.all(
        Array.from({ length: last - first + 1 }, (_, index) => first + index)
          .map((seqno) => this.rpc.masterchainBundle(masterShard, seqno)),
      );
      await this.db.applyBundles(bundles);
      this.metrics.indexed = last;
    } else {
      this.metrics.indexed = checkpoint.seqno;
    }

    const contractSyncDue = Date.now() - this.lastContractSync >= this.options.contractSyncMs;
    // Sample the source's progress before reading anything from it (DNS
    // history, contracts, staking), so every record read afterwards is at
    // least that far along; commit it only once all of them were synced. The
    // published height is therefore never ahead of the projected data.
    // Otherwise (a failed write, an unanswered status, a source without DNS
    // history) the previous, lower height stays, and as the lag is measured
    // against the live head when served, it keeps growing.
    const scanned = contractSyncDue ? await this.sampleContractIndex() : null;
    const dnsHeight = this.metrics.indexed;
    // DNS history is one record stream among several. A row it cannot apply
    // stops that stream (its cursor stays where it was) and fails the cycle
    // below, but only after contracts, staking, validators, governance and
    // assets were refreshed: they do not depend on it.
    let dnsSynced = false;
    let dnsFailure: { error: unknown } | null = null;
    try {
      dnsSynced = await this.syncDnsHistory(dnsHeight);
    } catch (error) {
      dnsFailure = { error };
    }

    if (contractSyncDue) {
      await this.syncContracts();
      await this.syncStaking();
      // DNS history is applied only up to Query's own checkpoint.
      if (scanned !== null && dnsSynced) {
        // Advisory: failing to record it must not fail the projection.
        await this.db.setContractIndex({ ...scanned.progress, indexed: Math.min(scanned.progress.indexed, dnsHeight) })
          .catch((error: unknown) => console.error("contract index progress not recorded", error));
        // Why there are (or are no) domains: advisory like the progress, and
        // forgotten when the source stops reporting it.
        await this.db.setDnsZone(scanned.dnsZone)
          .catch((error: unknown) => console.error("DNS zone status not recorded", error));
      }
      await this.syncValidators(head);
      await this.syncGovernance(head);
      // Advisory: names for system contracts must not fail the projection.
      await readSystemLabels(this.rpc, headSeqno).then((labels) => this.db.replaceSystemLabels(labels))
        .catch((error: unknown) => console.warn("system contract labels not refreshed", error instanceof Error ? error.message : error));
      this.lastContractSync = Date.now();
    }
    await this.syncAssets();
    if (dnsFailure) throw dnsFailure.error;
    this.metrics.projectionCycles += 1;
    this.metrics.lastProjectionSuccess = Math.floor(Date.now() / 1000);
    this.metrics.sourceHealthy = true;
  }

  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const started = performance.now();
      try {
        await this.cycle();
      } catch (error) {
        this.metrics.projectionErrors += 1;
        this.metrics.lastProjectionError = Math.floor(Date.now() / 1000);
        this.metrics.sourceHealthy = false;
        console.error("projection cycle failed", error);
      } finally {
        this.metrics.observeProjection((performance.now() - started) / 1_000);
      }
      await delay(this.options.pollMs, undefined, { signal }).catch(() => undefined);
    }
  }

  private async sampleContractIndex(): Promise<{ progress: ContractIndexProgress; dnsZone: DnsZoneStatus | null } | null> {
    try {
      // Advisory and under the writer lease: never let it hold up projection.
      const response = await fetch(new URL("/explorer/status", this.options.sourceUrl), {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(this.options.contractIndexTimeoutMs ?? CONTRACT_INDEX_STATUS_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`source status failed (${response.status})`);
      const body = await response.json() as { result?: { masterchain_indexed?: unknown; masterchain_head?: unknown; dns_zone?: unknown } };
      const indexed = body.result?.masterchain_indexed;
      const head = body.result?.masterchain_head;
      if (!Number.isSafeInteger(indexed) || !Number.isSafeInteger(head) || (indexed as number) < 0 || (head as number) < 0) {
        throw new Error("source status lacks its masterchain progress");
      }
      const observedAt = Math.floor(Date.now() / 1000);
      return {
        progress: { indexed: indexed as number, head: head as number, observedAt },
        dnsZone: parseDnsZone(body.result?.dns_zone, observedAt),
      };
    } catch (error) {
      // Without progress the pages show no notice; the records themselves
      // are still synced, and fail the cycle on error.
      console.error("contract index progress unavailable", error);
      return null;
    }
  }

  private async syncContracts(): Promise<void> {
    for (const kind of CONTRACT_KINDS) {
      const records: ExplorerContract[] = [];
      for (let offset = 0; ; offset += 200) {
        const url = new URL(`/explorer/contracts/${kind}`, this.options.sourceUrl);
        url.searchParams.set("offset", String(offset));
        url.searchParams.set("limit", "200");
        const response = await fetch(url, { headers: { accept: "application/json" } });
        if (!response.ok) throw new Error(`contract sync ${kind} failed (${response.status})`);
        const page = await response.json() as ContractListResponse;
        records.push(...page.result);
        if (records.length >= page.total || page.result.length === 0) break;
      }
      await this.db.replaceContracts(kind, records);
    }
  }

  /** Returns false when the source predates DNS history and nothing was synced. */
  private async syncDnsHistory(indexedMcSeqno: number): Promise<boolean> {
    let cursor = await this.db.dnsCursor();
    for (;;) {
      const url = new URL("/explorer/dns/history", this.options.sourceUrl);
      url.searchParams.set("after_mc_seqno", String(cursor.mcSeqno));
      if (cursor.address) url.searchParams.set("after_address", cursor.address);
      url.searchParams.set("limit", "200");
      const response = await fetch(url, { headers: { accept: "application/json" } });
      // During a rolling deployment the explorer node may briefly predate the
      // DNS history endpoint. An empty projection can safely retry next cycle;
      // once DNS data exists, fail closed rather than silently serving it stale.
      if ((response.status === 404 || response.status === 501) && cursor.mcSeqno === 0 && cursor.address === "") return false;
      if (!response.ok) throw new Error(`DNS history sync failed (${response.status})`);
      const page = await response.json() as DnsDomainHistoryResponse;
      if (!page.ok || !Array.isArray(page.result)) throw new Error("DNS history source returned an invalid page");
      const eligible = page.result.filter((item) => item.observed_mc_seqno <= indexedMcSeqno);
      if (eligible.length > 0) {
        for (const item of eligible) {
          if (item.observed_mc_seqno < cursor.mcSeqno ||
              item.observed_mc_seqno === cursor.mcSeqno && item.address <= cursor.address) {
            throw new Error("DNS history source did not advance its cursor");
          }
          cursor = { mcSeqno: item.observed_mc_seqno, address: item.address };
        }
        await this.db.applyDnsHistory(eligible);
      }
      if (page.result.length < 200 || eligible.length !== page.result.length) return true;
    }
  }

  private async syncStaking(): Promise<void> {
    const response = await fetch(new URL("/explorer/staking", this.options.sourceUrl), {
      headers: { accept: "application/json" },
    });
    if (!response.ok) throw new Error(`staking sync failed (${response.status})`);
    await this.db.replaceStaking(await response.json() as ExplorerStakingResponse);
  }

  private async readConfigAtBlock(param: number, target: BlockId): Promise<ConfigAtBlock> {
    const config = await this.rpc.call<ConfigAtBlock>(
      "getConfigParam", { param, block_id: target, include_decoded: true },
    );
    sameBlock(config.block_id, target);
    return config;
  }

  private async syncValidators(target: BlockId): Promise<void> {
    const headSeqno = target.seqno;
    // Full-block config reads and finality share the node's verified-view permits.
    const config = await this.readConfigAtBlock(34, target);
    const nextConfig = await this.readConfigAtBlock(36, target).catch((error: unknown) => {
      if (isMissingConfigParam(error, 36)) return null;
      throw error;
    });
    const proof = await this.rpc.call<{ "@type"?: string; signatures?: ValidatorSetSnapshot["signatures"]; signatures_available?: boolean; signature_unavailable_reason?: string }>(
      "getMasterchainBlockSignatures",
      { block_id: target, with_proof: false },
    ).catch(unavailablePqSignatures);
    let evidence: PqSignatures | undefined;
    if ("@type" in proof && proof["@type"] === "blocks.blockSignatures.simplexPq") evidence = pqSignatures(proof, target);
    const snapshot: ValidatorSetSnapshot = {
      observed_mc_seqno: headSeqno,
      observed_at: Math.floor(Date.now() / 1000),
      validator_set: config.validator_set ?? null,
      next_validator_set: nextConfig?.validator_set ?? null,
      signatures: evidence ? [] : proof.signatures ?? [],
      signature_count: proof.signatures_available === false ? undefined : proof.signatures?.length ?? 0,
      signature_payloads_retained: !evidence,
      ...(evidence ? { signature_evidence: { id: evidence.id, session_id: evidence.session_id, slot: evidence.slot, verification: evidence.verification, signature_context: evidence.signature_context, signer_ids: evidence.signatures.map((signature) => signature.validator_id) } } : {}),
      signatures_available: proof.signatures_available ?? true,
      signature_unavailable_reason: proof.signature_unavailable_reason,
    };
    await this.db.recordValidatorSet(snapshot);
    // Latest-wins, one pending snapshot. Optional network work never runs under
    // the core projection lease or holds up the next transaction batch.
    if(snapshot.validator_set)this.pendingStatistics={snapshot,target,config};
  }

  async runOptionalOnce():Promise<void>{
    if(this.statisticsBusy || !this.pendingStatistics)return;
    const job=this.pendingStatistics;this.pendingStatistics=undefined;this.statisticsBusy=true;
    try{await this.syncStatistics(job.snapshot,job.target,job.config);}
    catch{console.warn("Optional validator statistics unavailable");}
    finally{this.statisticsBusy=false;}
  }

  async runOptional(signal:AbortSignal):Promise<void>{
    while(!signal.aborted){
      await this.runOptionalOnce();
      await delay(1000,undefined,{signal}).catch(()=>undefined);
    }
  }

  private async syncStatistics(snapshot:ValidatorSetSnapshot,target:BlockId,config:ConfigAtBlock):Promise<void>{
    const headSeqno=snapshot.observed_mc_seqno;
    if (snapshot.validator_set) {
     try {
      let economics = null, economicsError: string | null = null;
      // Immutable once read; unknown when the node no longer serves block 1.
      if (this.genesisSetHash === undefined) this.genesisSetHash = await readGenesisSetHash(this.rpc).catch(() => undefined);
      try { economics = await collectEconomics(this.rpc, target, this.genesisSetHash); }
      catch (error) { economicsError = error instanceof TosRpcError ? "RPC unavailable at the named checkpoint" : "Elector/config evidence rejected at the named checkpoint"; }
      const setHash=config.config?.bytes ? Cell.fromBoc(Buffer.from(config.config.bytes,"base64"))[0]!.hash().toString("hex") : economics?.current_set_hash;
      const raw = await this.db.productionCounts(snapshot.validator_set.utime_since, Math.max(snapshot.validator_set.utime_until,snapshot.observed_at+1),setHash,headSeqno);
      const counts = { total: 0, attributed: 0, members: {} as Record<string, number>,set_bound:true,software:{} as Record<string,{version:number;capabilities:string;blocks:number}[]> };
      const versions = new Map<string, number>();
      for (const row of raw) {
        counts.total += row.count;
        if (row.software_version !== null) versions.set(String(row.software_version), (versions.get(String(row.software_version)) ?? 0) + row.count);
        const member = row.creator_id ? snapshot.validator_set.validators.find((m) => memberId(m) === row.creator_id) : undefined;
        if (member) { const id = memberId(member); counts.attributed += row.count; counts.members[id] = (counts.members[id] ?? 0) + row.count;
          if(row.software_version!==null && row.software_capabilities!==null)(counts.software[id]??=[]).push({version:row.software_version,capabilities:row.software_capabilities,blocks:row.count});
        }
      }
      const info = await this.rpc.masterchainInfo();
      const header = await this.rpc.call<{global_id?: number;gen_utime?: number}>("getBlockHeader", {workchain:-1,shard:target.shard,seqno:headSeqno});
      const finalAnchor = await this.rpc.blockId(target.workchain,target.shard,target.seqno);
      if (finalAnchor.root_hash !== target.root_hash || finalAnchor.file_hash !== target.file_hash) throw new Error("Validator statistics checkpoint changed");
      let rewards: import("./validatorRewards.js").RewardRecord[] | undefined;
      let rewardsError: string | null = null;
      if(economics){
        let previous:import("./validatorRewards.js").RewardState|null=null;
        try {
          previous=await this.db.validatorRewardState();
          const state=await reconcileRewards(previous,economics.elector,headSeqno,seqno=>readElectorAt(this.rpc,seqno));
          const rewardAnchor=await this.rpc.blockId(target.workchain,target.shard,target.seqno);
          if(rewardAnchor.root_hash!==target.root_hash||rewardAnchor.file_hash!==target.file_hash)throw new Error("Reward checkpoint changed");
          await this.db.recordValidatorRewardState(state);rewards=state.records;
        }catch{rewards=previous?[...previous.records.filter(r=>!economics.elector.past.some(p=>p.election_id===r.election_id)),...economics.elector.past.flatMap(allocation)]:undefined;rewardsError="Historical Elector state unavailable; unfreeze evidence not advanced";}
      }
      const data = statistics(snapshot, economics, counts, snapshot.observed_at,rewards);
      const currentMembers=snapshot.validator_set.validators;
      const selected=new Set(Array.from({length:Math.min(4,currentMembers.length)},(_,i)=>memberId(currentMembers[(this.networkCursor+i)%currentMembers.length]!)));
      this.networkCursor=currentMembers.length ? (this.networkCursor+selected.size)%currentMembers.length : 0;
      const currentIds=new Set(currentMembers.map(memberId));
      // After a restart, start from the last published locations rather than an
      // empty cache that refills only a few validators per cycle. Entries are
      // still dropped below if expired, out of the set or for another ADNL id.
      if(!this.networkLocationsSeeded){
        this.networkLocationsSeeded=true;
        try{for(const [id,location] of await this.db.publishedValidatorLocations())if(!this.networkLocations.has(id))this.networkLocations.set(id,location);}
        catch(error){console.warn("published validator locations not loaded",error instanceof Error?error.message:error);}
      }
      for(const [id,location] of this.networkLocations)if(!currentIds.has(id)||location.expires_at<=Math.floor(Date.now()/1000))this.networkLocations.delete(id);
      const located = await Promise.all(data.validators.map(async (row) => {
        const member = snapshot.validator_set!.validators.find((m) => memberId(m) === row.validator_id);
        try {
          let location=this.networkLocations.get(row.validator_id)??null;
          if(location&&(!member || location.adnl_id!==normalizedId(member.adnl_address))){location=null;this.networkLocations.delete(row.validator_id);}
          if(member && selected.has(row.validator_id) && this.options.networkObserver){
            location=await locate(normalizedId(member.adnl_address),this.options.networkObserver,this.options.geo);
            if(location)this.networkLocations.set(row.validator_id,location);else this.networkLocations.delete(row.validator_id);
          }
          return {...row,location,location_error:null};
        } catch {
          // An invalid peer observation cannot stop unrelated chain indexing.
          this.networkLocations.delete(row.validator_id);
          return {...row,location:null,location_error:"network-observation-unavailable"};
        }
      }));
      const publicationAnchor=await this.rpc.blockId(target.workchain,target.shard,target.seqno);
      if(publicationAnchor.root_hash!==target.root_hash||publicationAnchor.file_hash!==target.file_hash)throw new Error("Statistics publication checkpoint changed");
      // Earlier peers/cache entries can expire while the rest of the batch resolves.
      for(const row of located)if(row.location && row.location.expires_at<=Math.floor(Date.now()/1000)){
        row.location=null;this.networkLocations.delete(row.validator_id);
      }
      await this.db.recordValidatorStatistics({...data, validators:located, rewards_error:rewardsError, economics_error: economicsError,
        block_time: Number.isSafeInteger(header.gen_utime) ? header.gen_utime : null, checkpoint: target, network: info.init && Number.isSafeInteger(header.global_id) ? {global_id:header.global_id,zero_state:info.init} : null,
        indexed_mc_seqno: this.metrics.indexed,
        block_protocol_versions: [...versions].map(([version, blocks]) => ({version,blocks})),
      });
     } catch {
      // Optional enrichment cannot starve governance/assets or relabel old data
      // as fresh. The public reader still enforces the last snapshot's age.
      console.warn("Validator statistics unavailable; retaining the last published checkpoint");
     }
    }

  }

  private async syncGovernance(target: BlockId): Promise<void> {
    const ids = [0, 8, 34, 36, 40, 43, 48];
    const parameters: GovernanceSnapshot["parameters"] = [];
    for (const id of ids) {
      const result = await this.readConfigAtBlock(id, target).catch((error: unknown) => {
        if ([36, 43, 48].includes(id) && isMissingConfigParam(error, id)) return null;
        throw error;
      });
      parameters.push({ id, bytes: result?.config?.bytes ?? null });
    }
    const snapshot: GovernanceSnapshot = {
      observed_mc_seqno: target.seqno,
      observed_at: Math.floor(Date.now() / 1000),
      parameters,
    };
    await this.db.recordGovernanceSnapshot(snapshot);
  }

  private assetKind(data: TokenData): ExplorerAsset["kind"] | null {
    if (data["@type"] === "ext.tokens.tokenMasterData") return "token";
    if (data["@type"] === "ext.tokens.nftItemData") return "nft_item";
    if (data["@type"] === "ext.tokens.nftCollectionData") return "nft_collection";
    return null;
  }

  private async optionalToken(address: string): Promise<ExplorerAsset | null> {
    try {
      const data = await this.rpc.tokenData(address);
      const kind = this.assetKind(data);
      return kind ? { address, kind, updated_at: Math.floor(Date.now() / 1000), data } : null;
    } catch (error) {
      if (error instanceof NodeTokenResponseError) throw error;
      return null;
    }
  }

  /**
   * Holdings cannot be read now. The accounts stay pending (no empty snapshot
   * is recorded as if they held nothing) and the rest of the projection keeps
   * serving. Each cause is logged once.
   */
  private pauseAssets(failure: unknown): void {
    const [cause, detail] = !(failure instanceof WalletIndexUnavailable) ? ["absent", "the upstream node has no wallet index"]
      : failure.kind === "incomplete" ? ["incomplete", failure.message]
      : ["unreachable", failure.message];
    if (cause === "unreachable") {
      // A wallet upstream that does not answer costs a full request timeout.
      // Asking it again every cycle would slow block projection, so the next
      // attempt waits, longer after each failure in a row.
      this.holdingsBackoffMs = Math.min(Math.max(this.holdingsBackoffMs * 2, HOLDINGS_RETRY_MIN_MS), HOLDINGS_RETRY_MAX_MS);
      this.holdingsRetryAt = Date.now() + this.holdingsBackoffMs;
    }
    if (this.holdingsPauseWarned.has(cause)) return;
    this.holdingsPauseWarned.add(cause);
    console.warn(`asset projection paused: ${detail}`);
  }

  /**
   * Retries token balances that could not be read, a bounded batch per cycle,
   * each at most once per BALANCE_RETRY_SECONDS. The node answers these, so
   * a paused wallet index does not hold them back.
   */
  private async retryUnreadBalances(): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const unread = await this.db.unreadBalances(this.options.assetScanBatch ?? 16, now - BALANCE_RETRY_SECONDS);
    for (let index = 0; index < unread.length; index += 8) {
      await Promise.all(unread.slice(index, index + 8).map(async (position) => {
        const balance = await this.rpc.tokenWalletBalance(position.position_address, position.owner_address, position.asset_address).catch(() => null);
        await this.db.recordBalance(position.owner_address, position.asset_address, position.position_address, balance, now);
      }));
    }
  }

  private async syncAssets(): Promise<void> {
    await this.retryUnreadBalances();
    if (Date.now() < this.holdingsRetryAt) return;
    const accounts = await this.db.pendingAssetAccounts(this.options.assetScanBatch ?? 16);
    for (const owner of accounts) {
      const settled = await Promise.allSettled([
        this.rpc.accountTokens(owner),
        this.rpc.accountNfts(owner),
        this.optionalToken(owner),
      ]);
      const failures = settled.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      // Any failure other than holdings being unreadable fails the cycle, even
      // when such a pause settled first.
      const fault = failures.findIndex((reason) => !isWalletIndexDisabled(reason) && !(reason instanceof WalletIndexUnavailable));
      if (fault >= 0) throw failures[fault];
      const [tokenList, items, token] = settled;
      if (tokenList.status === "rejected" || items.status === "rejected" || token.status === "rejected") {
        // An upstream that is down decides the wait before the next attempt.
        this.pauseAssets(failures.find((reason) => reason instanceof WalletIndexUnavailable && reason.kind === "unreachable")
          ?? failures.find((reason) => reason instanceof WalletIndexUnavailable) ?? failures[0]);
        return;
      }
      this.holdingsBackoffMs = 0;
      const nfts = items.value, direct = token.value;
      // Each token position carries the balance its wallet reports now. A
      // wallet that cannot be read keeps the position with an unknown balance
      // rather than holding back the owner's other holdings.
      const tokens: TokenPosition[] = [];
      for (let index = 0; index < tokenList.value.length; index += 8) {
        tokens.push(...await Promise.all(tokenList.value.slice(index, index + 8).map(async (position) => ({
          ...position,
          balance: await this.rpc.tokenWalletBalance(position.token_wallet, owner, position.token_master).catch(() => null),
        }))));
      }
      const candidates = new Map<string, ExplorerAsset>();
      if (direct) candidates.set(direct.address, direct);
      const referenced = new Map<string, ExplorerAsset["kind"]>();
      for (const position of tokens) referenced.set(position.token_master, "token");
      for (const position of nfts) {
        referenced.set(position.nft_item, "nft_item");
        if (position.collection) referenced.set(position.collection, "nft_collection");
      }
      const entries = [...referenced];
      for (let index = 0; index < entries.length; index += 8) {
        await Promise.all(entries.slice(index, index + 8).map(async ([address, kind]) => {
          const resolved = await this.optionalToken(address);
          candidates.set(address, resolved ?? {
            address, kind, updated_at: Math.floor(Date.now() / 1000), data: {},
          });
        }));
      }
      await this.db.replaceAssetSnapshot(owner, tokens, nfts, [...candidates.values()]);
    }
  }
}
