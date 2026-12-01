import { Cell } from "@ton/core";
import { decodeBlockObservation, type BlockReader } from "./blockObservation.js";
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

interface RpcEnvelope<T> {
  ok?: boolean;
  result?: T;
  error?: string | { message?: string };
  code?: number;
  error_info?: { schema_version: number; reason: string; retryable: boolean };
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
        const detail = typeof payload.error === "string" ? payload.error : payload.error?.message;
        throw new TosRpcError(`${method} failed (${response.status}): ${detail ?? "invalid response"}`, response.status, payload.code, payload.error_info);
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
    const creator = header.created_by;
    if (creator !== undefined && !/^[0-9a-f]{64}$/.test(creator)) throw new Error("Invalid block creator");
    const software = header.gen_software;
    if (software && (!Number.isSafeInteger(software.version) || software.version < 0 || !/^[0-9]+$/.test(software.capabilities))) throw new Error("Invalid block software");
    let observation: ReturnType<typeof decodeBlockObservation> | null = null;
    let setHash: string | null = null;
    if (this.options.blockReader) {
      observation = decodeBlockObservation(await this.options.blockReader(id), id);
      // A switching block is produced by the PRE-state set, not its new CP34.
      if (workchain === -1) {
        const previous = await this.blockId(-1, shard, seqno - 1);
        const config = await this.call<{ config: { bytes: string }; validator_set: import("./types.js").ValidatorSetConfig }>("getConfigParam", {param:34,seqno:seqno-1});
        const after = await this.blockId(-1, shard, seqno - 1);
        if (previous.root_hash !== after.root_hash || previous.file_hash !== after.file_hash) throw new Error("Production set checkpoint changed");
        const roots = Cell.fromBoc(Buffer.from(config.config.bytes,"base64"));
        if (roots.length !== 1 || !config.validator_set?.validators.length) throw new Error("Production set unavailable");
        setHash = roots[0]!.hash().toString("hex");
        if (observation.creator_id && !config.validator_set.validators.some(m=>memberId(m)===observation!.creator_id)) throw new Error("Creator is not in the producing validator set");
      }
    }
    return {
      workchain,
      shard,
      seqno,
      root_hash: id.root_hash,
      file_hash: id.file_hash,
      gen_utime: observation?.gen_utime ?? genUtime,
      production_set_hash: setHash,
      creator_id: observation ? observation.creator_id : header.id && creator && !/^0{64}$/.test(creator) ? creator : null,
      software_version: observation ? observation.software?.version ?? null : header.id ? software?.version ?? null : null,
      software_capabilities: observation ? observation.software?.capabilities ?? null : header.id ? software?.capabilities ?? null : null,
      observed_mc_seqno: observedMcSeqno,
      transactions,
    };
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
