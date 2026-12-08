import { Cell } from "@ton/core";
import { decodeBlockObservation, emptyAttribution, InvalidAttributionEvidence, type AttributionResult, type BlockReader } from "./blockObservation.js";
import { memberId } from "./validatorStatistics.js";
import { decodeNodeNftPositions, decodeNodeTokenData, decodeNodeTokenPositions, holdingsIndexGap } from "./nodeTokens.js";
import { boundedText } from "./response.js";
import type {
  BlockHeader,
  BlockId,
  BlockTransactionsPage,
  TokenPosition,
  MasterchainBundle,
  MasterchainInfo,
  ProjectedBlock,
  ProjectedTransaction,
  NftPosition,
  ShardsInfo,
  TokenData,
} from "./types.js";

interface RpcErrorInfo { schema_version: number; reason: string; retryable: boolean }

interface RpcEnvelope<T> {
  ok?: boolean;
  result?: T;
  // A JSON-RPC error object carries its typed reason in `data`; older envelopes
  // put the code and reason beside a string error instead.
  error?: string | { message?: string; code?: number; data?: RpcErrorInfo };
  code?: number;
  error_info?: RpcErrorInfo;
}

// A block older than this whose pre-state cannot be loaded is taken to be
// past the node's state retention. A newer one may only be not ready yet.
const STATE_RETENTION_SUSPECT_SECONDS = 12 * 3600;
const CANNOT_LOAD_STATE = /\[Error : 602 : cannot load state\b/;

export class TosRpcError extends Error {
  constructor(message: string, readonly status: number, readonly code?: number, readonly errorInfo?: RpcEnvelope<unknown>["error_info"]) { super(message); this.name = "TosRpcError"; }
}

/** Where the wallet index methods are read when the node itself does not serve them. */
export interface WalletIndexUpstream {
  baseUrl: string;
  apiKey?: string;
}

// The only methods read from the wallet upstream: the wallet index's account
// listings. It refuses validator reads, so everything else, token data
// included, stays on the node.
export const WALLET_INDEX_METHODS: ReadonlySet<string> = new Set(["getAccountTokens", "getAccountNfts", "getAccountEvents"]);

/**
 * Holdings cannot be read now: the wallet upstream failed, or the index says
 * its answer is not everything the account holds. It is never a statement that
 * the account holds nothing.
 */
export class WalletIndexUnavailable extends Error {
  constructor(message: string, readonly kind: "unreachable" | "incomplete", options?: ErrorOptions) {
    super(message, options);
    this.name = "WalletIndexUnavailable";
  }
}

/**
 * The optional wallet upstream from the environment. Unset or empty means the
 * wallet index methods are read from the node like every other method. The
 * node's key is never sent to the wallet upstream; it has its own optional key.
 * Only a bare origin (scheme://host[:port], one trailing slash allowed) is
 * accepted, the one form every gateway can also proxy to.
 */
// scheme://host[:port] with at most one trailing slash; the host may be a
// bracketed IPv6 literal. Nothing after the authority, and no user info.
const WALLET_ORIGIN = /^https?:\/\/[A-Za-z0-9.:_[\]-]+\/?$/;

export function walletIndexFromEnv(env: Record<string, string | undefined>): WalletIndexUpstream | undefined {
  const baseUrl = env.TOS_WALLET_RPC_UPSTREAM?.trim();
  if (!baseUrl) return undefined;
  let parsed: URL;
  try { parsed = new URL(baseUrl); }
  catch { throw new Error("TOS_WALLET_RPC_UPSTREAM must be an absolute URL"); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("TOS_WALLET_RPC_UPSTREAM must use http or https");
  if (!WALLET_ORIGIN.test(baseUrl)) throw new Error("TOS_WALLET_RPC_UPSTREAM must be a bare origin (scheme://host[:port]) without a path, query or credentials");
  const apiKey = env.TOS_WALLET_RPC_API_KEY?.trim();
  return { baseUrl: baseUrl.replace(/\/$/, ""), ...(apiKey ? { apiKey } : {}) };
}

export interface RpcOptions {
  baseUrl: string;
  apiKey?: string;
  /** When set, only the wallet index methods are sent here; see WALLET_INDEX_METHODS. */
  walletIndex?: WalletIndexUpstream;
  timeoutMs?: number;
  blockReader?: BlockReader;
  requestsPerSecond?: number;
  /** Unix seconds; injectable for tests. */
  clock?: () => number;
}

// Bounds the blocks one walk reads, summed over every shard. A node accepts
// only a few new blocks per shard under one masterchain block, so on the
// present topology a longer walk means the previous tops were not reached.
// The refusal is retried and never checkpoints a partial set; a topology that
// can legitimately exceed it needs a larger bound, not a cut.
const MAX_SHARD_BLOCKS_PER_MASTERCHAIN_BLOCK = 256;

function isBlockId(value: unknown): value is BlockId {
  if (!value || typeof value !== "object") return false;
  const id = value as Record<string, unknown>;
  return Number.isSafeInteger(id.workchain) && typeof id.shard === "string" && Number.isSafeInteger(id.seqno) && (id.seqno as number) >= 0
    && typeof id.root_hash === "string" && id.root_hash.length > 0 && typeof id.file_hash === "string" && id.file_hash.length > 0;
}

function stackAddress(entry: unknown): string | null {
  if (!Array.isArray(entry) || entry[0] !== "slice" && entry[0] !== "cell") return null;
  const bytes = (entry[1] as { bytes?: unknown } | undefined)?.bytes;
  if (typeof bytes !== "string") return null;
  try { return Cell.fromBoc(Buffer.from(bytes, "base64"))[0]!.beginParse().loadAddress()?.toRawString().toLowerCase() ?? null; }
  catch { return null; }
}

function stackInteger(entry: unknown): bigint | null {
  if (!Array.isArray(entry) || entry[0] !== "num") return null;
  const value = entry[1];
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value !== "string" || !/^(-?\d+|-?0x[0-9a-f]+)$/i.test(value)) return null;
  return value.startsWith("-") ? -BigInt(value.slice(1)) : BigInt(value);
}

/** Decodes a `get_wallet_data` result for the expected owner and master. */
export function decodeWalletData(result: { exit_code?: number; stack?: unknown }, owner: string, master: string): string | null {
  if (result.exit_code !== undefined && result.exit_code !== 0 && result.exit_code !== 1) return null;
  const stack = result.stack;
  if (!Array.isArray(stack) || stack.length !== 4) return null;
  if (stackAddress(stack[1]) !== master.toLowerCase() || stackAddress(stack[2]) !== owner.toLowerCase()) return null;
  const balance = stackInteger(stack[3]);
  return balance === null || balance < 0n ? null : balance.toString();
}

export class TosRpc {
  private nextRequestAt = 0;

  constructor(private readonly options: RpcOptions) {}

  private now(): number { return this.options.clock?.() ?? Math.floor(Date.now() / 1000); }

  private async reserveSlot(): Promise<void> {
    const rate = this.options.requestsPerSecond ?? 40;
    if (!Number.isFinite(rate) || rate < 1 || rate > 100) throw new Error("RPC request rate must be between 1 and 100");
    const now = Date.now();
    const scheduled = Math.max(now, this.nextRequestAt);
    this.nextRequestAt = scheduled + 1000 / rate;
    if (scheduled > now) await new Promise((resolve) => setTimeout(resolve, scheduled - now));
  }

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    await this.reserveSlot();
    for (let attempt = 0; ; attempt++) {
      try { return await this.request<T>(method, params); }
      catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith(`${method} failed (429):`) || attempt >= 3) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
        await this.reserveSlot();
      }
    }
  }

  private async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 15_000);
    try {
      const upstream = this.options.walletIndex && WALLET_INDEX_METHODS.has(method) ? this.options.walletIndex : this.options;
      const response = await fetch(`${upstream.baseUrl.replace(/\/$/, "")}/${method}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(upstream.apiKey ? { "x-api-key": upstream.apiKey } : {}),
        },
        body: JSON.stringify(params),
        // A redirect is never followed: it could carry this upstream's key to
        // another service, or answer a wallet read from somewhere else.
        redirect: "error",
        signal: controller.signal,
      });
      if (response.status === 429) { await response.body?.cancel(); throw new TosRpcError(`${method} failed (429): rate limited`, 429); }
      const payload = JSON.parse(await boundedText(response, 16 * 1024 * 1024)) as RpcEnvelope<T>;
      if (!response.ok || payload.error || payload.result === undefined) {
        const structured = typeof payload.error === "object" && payload.error !== null ? payload.error : undefined;
        const detail = typeof payload.error === "string" ? payload.error : structured?.message;
        throw new TosRpcError(
          `${method} failed (${response.status}): ${detail ?? "invalid response"}`,
          response.status,
          structured?.code ?? payload.code,
          structured?.data ?? payload.error_info,
        );
      }
      return payload.result;
    } finally {
      clearTimeout(timeout);
    }
  }

  masterchainInfo(): Promise<MasterchainInfo> {
    return this.call("getMasterchainInfo");
  }

  private async holdings<T>(method: "getAccountTokens" | "getAccountNfts", address: string, decode: (value: unknown) => T): Promise<T> {
    try {
      const result = await this.call<unknown>(method, { address, limit: 256 });
      // An index that has not settled may omit holdings; its list is not
      // recorded, whichever upstream it came from.
      const gap = holdingsIndexGap(result);
      if (gap) throw new WalletIndexUnavailable(`${method}: the wallet index is incomplete (${gap})`, "incomplete");
      return decode(result);
    } catch (error) {
      // Read from the node, a failure keeps its own type and meaning. A
      // separate wallet upstream serves nothing else, so any failure of it
      // only means holdings cannot be read now.
      if (error instanceof WalletIndexUnavailable || !this.options.walletIndex) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new WalletIndexUnavailable(`${method}: the wallet upstream is unavailable (${detail})`, "unreachable", { cause: error });
    }
  }

  accountTokens(address: string): Promise<TokenPosition[]> {
    return this.holdings("getAccountTokens", address, decodeNodeTokenPositions);
  }

  accountNfts(address: string): Promise<NftPosition[]> {
    return this.holdings("getAccountNfts", address, decodeNodeNftPositions);
  }

  /**
   * The balance a token wallet reports through `get_wallet_data`, in base
   * units. The stack comes back top first: wallet code, master, owner,
   * balance. The answer counts only when the wallet names the expected owner
   * and master; otherwise it is not this position's balance and null is
   * returned.
   */
  async tokenWalletBalance(wallet: string, owner: string, master: string): Promise<string | null> {
    const result = await this.call<{ exit_code?: number; stack?: unknown }>("runGetMethod", { address: wallet, method: "get_wallet_data", stack: [] });
    return decodeWalletData(result, owner, master);
  }

  tokenData(address: string): Promise<TokenData> {
    return this.call<unknown>("getTokenData", { address }).then(decodeNodeTokenData);
  }

  blockId(workchain: number, shard: string, seqno: number): Promise<BlockId> {
    return this.call("lookupBlock", { workchain, shard, seqno });
  }

  private async block(workchain: number, shard: string, seqno: number, observedMcSeqno: number, knownHeader?: BlockHeader): Promise<ProjectedBlock> {
    const transactions: ProjectedTransaction[] = [];
    let afterLt: string | undefined;
    let afterAccount: string | undefined;
    let id: BlockId | undefined;
    let incomplete = true;
    let genUtime = 0;

    while (incomplete) {
      const page = await this.call<BlockTransactionsPage>("getBlockTransactionsExt", {
        workchain,
        shard,
        seqno,
        count: 256,
        ...(afterLt ? { after_lt: afterLt, after_account: afterAccount } : {}),
      });
      id ??= page.id;
      for (const transaction of page.transactions) {
        genUtime ||= transaction.utime ?? 0;
        transactions.push({
          hash: transaction.hash,
          account: `${workchain}:${transaction.account.toLowerCase()}`,
          lt: transaction.lt,
          workchain,
          shard,
          seqno,
          fee: transaction.fee ?? null,
          in_msg_hash: transaction.in_msg_hash ?? null,
          details: {
            transaction_type: transaction.transaction_type ?? "unknown",
            aborted: transaction.aborted ?? null,
            destroyed: transaction.destroyed ?? null,
            compute: transaction.compute ?? null,
            action: transaction.action ?? null,
            in_msg: transaction.in_msg ?? null,
            out_msgs: transaction.out_msgs ?? [],
          },
        });
      }
      incomplete = page.incomplete;
      if (!incomplete) break;
      const last = page.transactions.at(-1);
      if (!last) throw new Error(`incomplete transaction page has no cursor for ${workchain}:${shard}:${seqno}`);
      afterLt = last.lt;
      afterAccount = last.account;
    }

    id ??= await this.blockId(workchain, shard, seqno);
    const header = knownHeader ?? await this.call<BlockHeader>("getBlockHeader", { workchain, shard, seqno });
    genUtime = header.gen_utime;
    if (!Number.isSafeInteger(genUtime) || genUtime < 0) throw new Error("Invalid block timestamp");
    if (header.id && (header.id.root_hash !== id.root_hash || header.id.file_hash !== id.file_hash)) throw new Error("Block header identity differs");
    // Header extras are optional too: malformed enrichment cannot reject RPC transactions.
    const creator = header.created_by, software = header.gen_software;
    const invalid = (creator !== undefined && (typeof creator!=="string" || !/^[0-9a-f]{64}$/.test(creator)))
      || (software!=null && (typeof software!=="object" || !Number.isSafeInteger(software.version) || software.version < 0 || typeof software.capabilities!=="string" || !/^[0-9]+$/.test(software.capabilities)));
    const attribution = emptyAttribution(invalid ? "invalid" : "unavailable");
    if (!invalid && header.id) {
      attribution.creator_id = creator && !/^0{64}$/.test(creator) ? creator : null;
      attribution.software_version = software?.version ?? null;
      attribution.software_capabilities = software?.capabilities ?? null;
    }
    return {
      workchain,
      shard,
      seqno,
      root_hash: id.root_hash,
      file_hash: id.file_hash,
      gen_utime: genUtime,
      ...attribution,
      observed_mc_seqno: observedMcSeqno,
      transactions,
    };
  }

  get attributionEnabled(): boolean { return !!this.options.blockReader; }

  /** Only the background worker calls this. Core indexing never waits on it. */
  async attributeBlock(id: BlockId & {gen_utime?:number}): Promise<AttributionResult> {
    if (!this.options.blockReader) return emptyAttribution();
    let bytes: Buffer;
    try { bytes = await this.options.blockReader(id); }
    catch (error) { return emptyAttribution(error instanceof InvalidAttributionEvidence ? "invalid" : "unavailable"); }
    let observation: ReturnType<typeof decodeBlockObservation>;
    try {
      observation=decodeBlockObservation(bytes,id);
      if(id.gen_utime!==undefined && id.gen_utime!==observation.gen_utime) return emptyAttribution("invalid");
    } catch { return emptyAttribution("invalid"); }
    let setHash: string | null = null;
    if(id.workchain===-1){
      let previous:BlockId,after:BlockId,canonical:BlockId;
      let config:{config?:{bytes?:string};validator_set?:import("./types.js").ValidatorSetConfig};
      try {
        previous=await this.blockId(-1,id.shard,id.seqno-1);
      } catch { return emptyAttribution(); }
      try {
        config=await this.call("getConfigParam",{param:34,seqno:id.seqno-1});
      } catch (error) {
        // Only this read, failing to load the state of an old block, marks
        // the state as past retention, so the caller retries it rarely. Any
        // other failure, or a recent block, may be a node not ready yet.
        const old=id.gen_utime!==undefined && this.now()-id.gen_utime>STATE_RETENTION_SUSPECT_SECONDS;
        return old && error instanceof TosRpcError && CANNOT_LOAD_STATE.test(error.message) ? {...emptyAttribution(),state_not_retained:true} : emptyAttribution();
      }
      try {
        after=await this.blockId(-1,id.shard,id.seqno-1);
        canonical=await this.blockId(id.workchain,id.shard,id.seqno);
      } catch { return emptyAttribution(); }
      if(previous.root_hash!==after.root_hash || previous.file_hash!==after.file_hash || canonical.root_hash!==id.root_hash || canonical.file_hash!==id.file_hash) return emptyAttribution("invalid");
      if(!config.config?.bytes || !config.validator_set?.validators.length) return emptyAttribution();
      try {
        const roots=Cell.fromBoc(Buffer.from(config.config.bytes,"base64"));
        if(roots.length!==1 || (observation.creator_id && !config.validator_set.validators.some(m=>memberId(m)===observation.creator_id))) return emptyAttribution("invalid");
        setHash=roots[0]!.hash().toString("hex");
      } catch { return emptyAttribution("invalid"); }
    }
    return {attribution_status:"available",creator_id:observation.creator_id,production_set_hash:setHash,software_version:observation.software?.version??null,software_capabilities:observation.software?.capabilities??null};
  }

  /**
   * A masterchain block records only the newest block of each shard. Shards can
   * produce several blocks between two masterchain blocks, so every shard block
   * this masterchain block commits is found by walking back from its shard tops
   * to the tops the previous masterchain block recorded.
   */
  async masterchainBundle(masterShard: string, seqno: number): Promise<MasterchainBundle> {
    const [master, topology, previous] = await Promise.all([
      this.block(-1, masterShard, seqno, seqno),
      this.call<ShardsInfo>("shards", { seqno }),
      // The node answers shards only for masterchain blocks, not the zerostate;
      // under the first block every shard walks back to its first block.
      seqno > 1 ? this.call<ShardsInfo>("shards", { seqno: seqno - 1 }) : Promise.resolve({ shards: [] }),
    ]);
    const committed = await this.committedShardBlocks(topology.shards, previous.shards);
    const shardBlocks = await Promise.all(committed
      .map(({ id, header }) => this.block(id.workchain, id.shard, id.seqno, seqno, header)));
    return { seqno, rootHash: master.root_hash, blocks: [master, ...shardBlocks] };
  }

  private async committedShardBlocks(tops: BlockId[], previousTops: BlockId[]): Promise<Array<{ id: BlockId; header: BlockHeader }>> {
    const key = (id: BlockId) => `${id.root_hash}:${id.file_hash}`;
    const known = new Set(previousTops.map(key));
    const seen = new Set<string>();
    const found: Array<{ id: BlockId; header: BlockHeader }> = [];
    let frontier = tops.filter((id) => id.seqno > 0);
    while (frontier.length > 0) {
      const next: BlockId[] = [];
      for (const id of frontier) {
        if (!isBlockId(id)) throw new Error("Invalid shard block id");
        const k = key(id);
        if (known.has(k) || seen.has(k)) continue;
        seen.add(k);
        if (found.length >= MAX_SHARD_BLOCKS_PER_MASTERCHAIN_BLOCK) {
          throw new Error(`more than ${MAX_SHARD_BLOCKS_PER_MASTERCHAIN_BLOCK} new shard blocks under one masterchain block`);
        }
        const header = await this.call<BlockHeader>("getBlockHeader", { workchain: id.workchain, shard: id.shard, seqno: id.seqno });
        // The header must be the block the topology or its successor named.
        if (!header.id || header.id.root_hash !== id.root_hash || header.id.file_hash !== id.file_hash) throw new Error("Shard block header identity differs");
        // Without its predecessors the walk cannot tell where the new blocks
        // end; refuse rather than index only this block.
        if (!Array.isArray(header.prev_blocks) || header.prev_blocks.length === 0 || header.prev_blocks.length > 2) {
          throw new Error("Shard block header lacks its previous blocks");
        }
        found.push({ id, header });
        for (const prev of header.prev_blocks) {
          if (!isBlockId(prev) || prev.workchain !== id.workchain || prev.seqno >= id.seqno) throw new Error("Invalid previous shard block");
          if (prev.seqno > 0) next.push(prev);
        }
      }
      frontier = next;
    }
    return found.sort((a, b) => a.id.workchain - b.id.workchain || a.id.shard.localeCompare(b.id.shard) || b.id.seqno - a.id.seqno);
  }
}
