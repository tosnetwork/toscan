import { Cell } from "@ton/core";
import { decodeBlockObservation, emptyAttribution, InvalidAttributionEvidence, type AttributionResult, type BlockReader } from "./blockObservation.js";
import { memberId } from "./validatorStatistics.js";
import { decodeNodeTokenData, decodeNodeTokenPositions } from "./nodeTokens.js";
import { boundedText } from "./response.js";
import type {
  BlockHeader,
  BlockId,
  BlockTransactionsPage,
  JettonPosition,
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

export class TosRpcError extends Error {
  constructor(message: string, readonly status: number, readonly code?: number, readonly errorInfo?: RpcEnvelope<unknown>["error_info"]) { super(message); this.name = "TosRpcError"; }
}

export interface RpcOptions {
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
  blockReader?: BlockReader;
  requestsPerSecond?: number;
}

export class TosRpc {
  private nextRequestAt = 0;

  constructor(private readonly options: RpcOptions) {}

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
      const response = await fetch(`${this.options.baseUrl.replace(/\/$/, "")}/${method}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.options.apiKey ? { "x-api-key": this.options.apiKey } : {}),
        },
        body: JSON.stringify(params),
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

  accountTokens(address: string): Promise<JettonPosition[]> {
    return this.call<unknown>("getAccountTokens", { address, limit: 256 })
      .then(decodeNodeTokenPositions);
  }

  accountNfts(address: string): Promise<NftPosition[]> {
    return this.call<{ nfts: NftPosition[] }>("getAccountNfts", { address, limit: 256 })
      .then((result) => result.nfts);
  }

  tokenData(address: string): Promise<TokenData> {
    return this.call<unknown>("getTokenData", { address }).then(decodeNodeTokenData);
  }

  blockId(workchain: number, shard: string, seqno: number): Promise<BlockId> {
    return this.call("lookupBlock", { workchain, shard, seqno });
  }

  private async block(workchain: number, shard: string, seqno: number, observedMcSeqno: number): Promise<ProjectedBlock> {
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
    const header = await this.call<BlockHeader>("getBlockHeader", { workchain, shard, seqno });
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
        config=await this.call("getConfigParam",{param:34,seqno:id.seqno-1});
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

  async masterchainBundle(masterShard: string, seqno: number): Promise<MasterchainBundle> {
    const [master, topology] = await Promise.all([
      this.block(-1, masterShard, seqno, seqno),
      this.call<ShardsInfo>("shards", { seqno }),
    ]);
    const shardBlocks = await Promise.all(topology.shards
      .filter((shard) => shard.seqno > 0)
      .map((shard) => this.block(shard.workchain, shard.shard, shard.seqno, seqno)));
    return { seqno, rootHash: master.root_hash, blocks: [master, ...shardBlocks] };
  }
}
