import { decodeNodeNftPositions, decodeNodeTokenData, decodeNodeTokenPositions } from "../../services/query/src/nodeTokens";
import { HttpClient } from "./http";
import { PqExplorer } from "./pqExplorer";
import type { DecodedConfig } from "./pq";
import { JsonRpcClient, RpcError, TransportError } from "./jsonRpc";
import { ExplorerFailure, isBlockLookupFailure, orNotFound } from "./failure";
import { fetchValidatorNodeInfos, type NodeInfosAnswer } from "./validatorNodeInfos";
import { requireAddress, requireBlockId, requireHash, requireLogicalTime } from "./identifiers";
import type {
  AccountAgent,
  AccountCapability,
  AccountDetail,
  AccountInfo,
  AddressLabel,
  Agent,
  BlockDetail,
  BlockHeader,
  BlockId,
  BlockSummary,
  BlockSignatures,
  BlockTransactions,
  ContractVerification,
  Dispute,
  DnsDomain,
  DnsDomainDetail,
  ExplorerBlock,
  ExplorerAsset,
  ExplorerAssetDetail,
  ExplorerAssetHolder,
  DnsZoneStatus,
  HolderPage,
  ExplorerAssetPositionEvent,
  ExplorerContract,
  ExplorerIndexStatus,
  ExplorerMessage,
  ExplorerSearchHit,
  ExplorerSearchSuggestion,
  ExplorerTransaction,
  EconomyStats,
  HomeData,
  GovernanceConfigProof,
  GovernanceSnapshot,
  ListResponse,
  MasterchainInfo,
  NetworkAnalytics,
  NominatorPoolData,
  NominatorPoolDetail,
  Page,
  RawTransaction,
  Service,
  StakingData,
  StakingCycle,
  Task,
  TransactionDetail,
  TransactionSummary,
  TokenData,
  ValidatorOverview,
  ValidatorDashboard,
  ValidatorDetail,
  WalletEvent,
} from "./types";
import {
  getPreviewAccount,
  getPreviewBlock,
  getPreviewTransaction,
  getPreviewToken,
  previewAgents,
  previewAddress,
  previewBlocks,
  previewDisputes,
  previewHome,
  previewServices,
  previewTasks,
  previewTransactions,
} from "@/data/preview";
import { type AuthPolicy } from "@/utils/protocol";
import { runtime } from "@/stores/runtime";

const rpc = new JsonRpcClient({
  endpoint: import.meta.env.VITE_TOS_RPC_URL || (import.meta.env.PROD ? "/tos-rpc" : "/jsonRPC"),
  transport: import.meta.env.VITE_TOS_RPC_TRANSPORT || (import.meta.env.PROD ? "rest" : "json-rpc"),
  timeout: Number(import.meta.env.VITE_TOS_RPC_TIMEOUT_MS) || (import.meta.env.DEV ? 2_500 : 12_000),
});
export const pqExplorer = new PqExplorer(rpc);
const serviceApi = new HttpClient(import.meta.env.VITE_TOS_SERVICE_API_URL || "/tos-service-api");
const TRANSACTION_NOT_FOUND = "No transaction with this account, logical time and hash exists on the chain.";
const CONTRACT_LABELS: Record<string, string> = {
  agent_account: "Agent Account",
  task_escrow: "Task",
  service_actor: "Service",
  dispute: "Dispute",
  capability_registry: "capability registry",
};
const previewEnabled =import.meta.env.VITE_ENABLE_PREVIEW === "true" || (import.meta.env.DEV && import.meta.env.VITE_ENABLE_PREVIEW !== "false");

async function withPreview<T>(live: () => Promise<T>, preview: () => T | Promise<T>): Promise<T> {
  if (runtime.mode.value === "preview") return preview();
  try {
    const result = await live();
    runtime.useLive();
    return result;
  } catch (error) {
    if (!(error instanceof TransportError) || !previewEnabled) throw error;
    runtime.usePreview(error.message);
    return preview();
  }
}

/**
 * Account lists come in endpoint-specific shapes: getAccountAgents returns a
 * bare array, getAccountEvents and getAccountNfts wrap theirs as { key: [...] }.
 * Either is read; anything else is no list.
 */
export function listResult<T>(value: unknown, key: string): T[] {
  const list = Array.isArray(value) ? value
    : value && typeof value === "object" && Array.isArray((value as Record<string, unknown>)[key]) ? (value as Record<string, unknown[]>)[key]!
    : [];
  return list.filter((item): item is T => Boolean(item) && typeof item === "object");
}

async function optional<T>(promise: Promise<T>, fallback: T): Promise<T> {
  try {
    return await promise;
  } catch {
    return fallback;
  }
}

async function prefer<T>(primary: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
  try {
    return await primary();
  } catch (error) {
    if (!(error instanceof TransportError)) throw error;
    return fallback();
  }
}

function page<T>(response: ListResponse<T>, complete = true): Page<T> {
  return {
    items: response.result,
    total: response.total,
    offset: response.offset,
    limit: response.limit,
    complete,
    nextCursor: response.next_cursor,
    totalIsLowerBound: response.total_is_lower_bound === true,
  };
}

function indexedTransactionSummary(transaction: ExplorerTransaction): TransactionSummary {
  return {
    hash: transaction.hash,
    lt: transaction.lt,
    account: transaction.account,
    fee: transaction.fee ?? undefined,
    time: transaction.gen_utime || transaction.indexed_at,
    block: {
      workchain: transaction.workchain,
      shard: transaction.shard,
      seqno: transaction.seqno,
    },
  };
}

function indexedBlockSummary(block: ExplorerBlock): BlockSummary {
  return {
    workchain: block.workchain,
    shard: block.shard,
    seqno: block.seqno,
    root_hash: block.root_hash,
    file_hash: block.file_hash,
    time: block.gen_utime || block.indexed_at,
    txCount: block.tx_count,
    incomplete: false,
    keyBlock: false,
  };
}

async function listIndexedBlocks(offset: number, limit: number, cursor?: string): Promise<Page<BlockSummary>> {
  const response = await serviceApi.get<ListResponse<ExplorerBlock>>("/explorer/blocks", {
    offset,
    limit,
    cursor,
  });
  const result = page(response);
  return { ...result, items: result.items.map(indexedBlockSummary) };
}

async function listIndexedTransactions(
  offset: number,
  limit: number,
  account?: string,
  cursor?: string,
): Promise<Page<TransactionSummary>> {
  const response = await serviceApi.get<ListResponse<ExplorerTransaction>>("/explorer/transactions", {
    account,
    offset,
    limit,
    cursor,
  });
  const result = page(response);
  return { ...result, items: result.items.map(indexedTransactionSummary) };
}

async function listIndexedBlockTransactions(
  workchain: number,
  shard: string,
  seqno: number,
  offset: number,
  limit: number,
  cursor?: string,
): Promise<Page<TransactionSummary>> {
  const response = await serviceApi.get<ListResponse<ExplorerTransaction>>("/explorer/transactions", {
    workchain,
    shard,
    seqno,
    offset,
    limit,
    cursor,
  });
  const result = page(response);
  return { ...result, items: result.items.map(indexedTransactionSummary) };
}

async function listIndexedContracts<T extends object>(
  kind: string,
  offset: number,
  limit: number,
  params: Record<string, string | number | undefined> = {},
  cursor?: string,
): Promise<Page<ExplorerContract<T>>> {
  const response = await serviceApi.get<ListResponse<ExplorerContract<T>>>(
    `/explorer/contracts/${encodeURIComponent(kind)}`,
    { ...params, offset, limit, cursor },
  );
  return page(response);
}

export async function getIndexedContract<T extends object>(
  kind: string,
  address: string,
): Promise<ExplorerContract<T>> {
  address = requireAddress(address);
  return withPreview(async () => {
    const response = await orNotFound(serviceApi.get<{ ok: boolean; result: ExplorerContract<T> }>(
      `/explorer/contracts/${encodeURIComponent(kind)}/${encodeURIComponent(address)}`,
    ), `No ${CONTRACT_LABELS[kind] ?? "contract of this kind"} is indexed at this address. Open it as an address to see its account state.`);
    return response.result;
  }, () => {
    const fallback = kind === "agent_account"
      ? previewAgents.find((agent) => agent.address === address)
      : kind === "task_escrow"
        ? previewTasks.find((task) => task.address === address)
        : kind === "service_actor"
          ? previewServices.find((service) => service.address === address)
          : kind === "dispute"
            ? previewDisputes.find((dispute) => dispute.address === address)
          : undefined;
    if (!fallback) throw new Error("Contract not found");
    return {
      address,
      kind,
      creator: "owner" in fallback ? String(fallback.owner) : "creator" in fallback ? String(fallback.creator) : null,
      counterparty: null,
      status: "status" in fallback ? String(fallback.status) : "active",
      deadline: "deadline" in fallback ? Number(fallback.deadline) : null,
      last_seqno: previewBlocks[0]?.seqno ?? 0,
      updated_at: Math.floor(Date.now() / 1000),
      data: fallback as T,
    };
  });
}

function mapBlock(id: BlockId, header: BlockHeader, transactions: BlockTransactions): BlockSummary {
  return {
    ...id,
    time: header.gen_utime,
    txCount: transactions.transactions.length,
    incomplete: transactions.incomplete,
    keyBlock: header.is_key_block,
    startLt: header.start_lt,
    endLt: header.end_lt,
  };
}

// The newest block the node has for a chain: its masterchain head, or the
// highest basechain shard top that head references (the index can trail the
// node, so it is never used as the head). Null when the node cannot say.
async function knownHead(workchain: number): Promise<number | null> {
  try {
    const info = await rpc.call<MasterchainInfo>("getMasterchainInfo");
    if (workchain === -1) return info.last.seqno;
    const tops = await rpc.call<{ shards?: Array<{ workchain: number; seqno: number }> }>("shards", { seqno: info.last.seqno });
    const seqnos = (tops.shards ?? []).filter((top) => top.workchain === workchain).map((top) => top.seqno);
    return seqnos.length ? Math.max(...seqnos) : null;
  } catch {
    return null;
  }
}

// A failed lookup is not proof that a block does not exist: the node gives the
// same answer for a block it has not applied yet or cannot read right now. Call
// a block missing only when it is the zero state or lies well beyond the known
// head; anything else stays an outage and is retried, with a growing delay.
// (After a shard merge a seqno below the head may never have existed on one
// side; such a page keeps retrying slowly rather than guessing.)
const HEAD_MARGIN = 100;
async function lookupLiveBlock(workchain: number, shard: string, seqno: number): Promise<BlockId> {
  try {
    return await rpc.call<BlockId>("lookupBlock", { workchain, shard, seqno });
  } catch (error) {
    if (!isBlockLookupFailure(error)) throw error;
    const chain = workchain === -1 ? "masterchain" : "basechain";
    const number = seqno.toLocaleString("en-US");
    if (seqno === 0) throw new ExplorerFailure(`Block #0 is the ${chain} zero state. It is not a produced block, so it has no block page.`, "not_found");
    const head = await knownHead(workchain);
    if (head !== null && seqno > head + HEAD_MARGIN) {
      throw new ExplorerFailure(`Block #${number} has not been produced yet. The latest ${chain} block is #${head.toLocaleString("en-US")}.`, "not_found");
    }
    if (head !== null && seqno > head) {
      throw new ExplorerFailure(`Block #${number} is not available yet. The latest ${chain} block is #${head.toLocaleString("en-US")}; this page loads the block once it is produced.`, "unavailable");
    }
    throw new ExplorerFailure(`The ${chain} block #${number} could not be read from the node right now. This page retries automatically.`, "unavailable");
  }
}

// Final answers from the node about a transaction: another transaction holds
// that logical time, or the account has none there. When the node cannot
// resolve the block, the account's latest transaction still settles two cases:
// a logical time beyond it, or that same logical time with another hash. An
// account with no transactions left (deleted, or never active) settles
// nothing, and neither does anything once the index has the transaction.
const TRANSACTION_ABSENT = /\b(transaction hash mismatch|cannot locate transaction in block with specified logical time)\b/;
async function transactionLookupFailure(error: unknown, account: string, lt: string, hash: string, indexed: boolean): Promise<never> {
  if (indexed) throw error;
  if (error instanceof RpcError && TRANSACTION_ABSENT.test(error.message)) throw new ExplorerFailure(TRANSACTION_NOT_FOUND, "not_found");
  if (error instanceof RpcError && /cannot compute block with specified transaction/.test(error.message)) {
    const latest = await rpc.call<AccountInfo>("getAddressInformation", { address: account })
      .then((info) => info.last_transaction_id ?? null, () => null);
    const latestLt = latest && /^\d+$/.test(latest.lt) ? BigInt(latest.lt) : 0n;
    if (latestLt > 0n) {
      if (BigInt(lt) > latestLt) throw new ExplorerFailure(TRANSACTION_NOT_FOUND, "not_found");
      if (BigInt(lt) === latestLt && latest?.hash && hashBytes(latest.hash) !== hashBytes(hash)) throw new ExplorerFailure(TRANSACTION_NOT_FOUND, "not_found");
    }
  }
  throw error;
}

// Hex form of a hash given as hex or base64, for comparing spellings.
function hashBytes(value: string): string {
  if (/^[0-9a-fA-F]{64}$/.test(value)) return value.toLowerCase();
  try {
    const text = atob(value.replace(/-/g, "+").replace(/_/g, "/").padEnd(44, "="));
    return Array.from(text, (char) => char.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  } catch {
    return value;
  }
}

async function getLiveBlock(workchain: number, shard: string, seqno: number): Promise<BlockDetail> {
  const id = await lookupLiveBlock(workchain, shard, seqno);
  const [header, transactionResponse, indexedTransactions] = await Promise.all([
    rpc.call<BlockHeader>("getBlockHeader", { workchain, shard, seqno }),
    rpc.call<BlockTransactions>("getBlockTransactions", { workchain, shard, seqno, count: 100 }),
    optional(listIndexedBlockTransactions(workchain, shard, seqno, 0, 100), null),
  ]);
  const summary = mapBlock(id, header, transactionResponse);
  if (indexedTransactions) {
    summary.txCount = indexedTransactions.total;
    summary.incomplete = false;
  }
  const transactions = indexedTransactions?.items ?? transactionResponse.transactions.map((transaction) => ({
      hash: transaction.hash ?? "",
      lt: transaction.lt ?? "",
      account: transaction.account ?? "",
      time: header.gen_utime,
      block: { workchain, shard, seqno },
    }));
  return { summary, header, transactions };
}

async function getLiveRecentBlocks(limit: number): Promise<BlockSummary[]> {
  const info = await rpc.call<MasterchainInfo>("getMasterchainInfo");
  const seqnos = Array.from({ length: limit }, (_, index) => info.last.seqno - index).filter((seqno) => seqno >= 0);
  const blocks = await Promise.all(seqnos.map(async (seqno) => {
    const detail = await getLiveBlock(info.last.workchain, info.last.shard, seqno);
    return detail.summary;
  }));
  return blocks;
}

async function getLiveTransactions(blocks: BlockSummary[], limit: number): Promise<TransactionSummary[]> {
  const results = await Promise.all(blocks.slice(0, 4).map(async (block) => {
    const response = await rpc.call<BlockTransactions>("getBlockTransactions", {
      workchain: block.workchain,
      shard: block.shard,
      seqno: block.seqno,
      count: Math.max(10, limit),
    });
    return response.transactions.map((transaction) => ({
      hash: transaction.hash ?? "",
      lt: transaction.lt ?? "",
      account: transaction.account ?? "",
      time: block.time,
      block: { workchain: block.workchain, shard: block.shard, seqno: block.seqno },
    }));
  }));
  return results.flat().slice(0, limit);
}

async function listLiveTasks(limit = 100): Promise<Task[]> {
  const response = await serviceApi.get<ListResponse<Task | { task?: Task | null }>>("/tasks", { limit });
  const tasks: Task[] = [];
  for (const entry of response.result) {
    if (isTaskWrapper(entry)) {
      if (entry.task) tasks.push(entry.task);
    } else {
      tasks.push(entry);
    }
  }
  return tasks;
}

function isTaskWrapper(entry: Task | { task?: Task | null }): entry is { task?: Task | null } {
  return "task" in entry;
}

async function listLiveServices(limit = 100): Promise<Service[]> {
  return (await serviceApi.get<ListResponse<Service>>("/services", { limit })).result;
}

export async function getObservedSignatureCount(): Promise<{ signature_count: number | null; observed_mc_seqno: number }> {
  const response = await serviceApi.get<{ result: { signature_count: number | null; observed_mc_seqno: number; signatures_available: boolean } }>("/explorer/validators/signature-summary");
  const value = response.result;
  if (!Number.isInteger(value.observed_mc_seqno) || value.observed_mc_seqno < 0 || value.observed_mc_seqno > 2147483647) throw new Error("Invalid indexed signature observation");
  if (value.signatures_available === false) return { signature_count: null, observed_mc_seqno: value.observed_mc_seqno };
  if (value.signature_count === null || !Number.isInteger(value.signature_count) || value.signature_count < 0 || value.signature_count > 400) throw new Error("Invalid indexed signature count");
  return value;
}

export async function getHome(): Promise<HomeData> {
  return withPreview(async () => {
    const blocks = await getLiveRecentBlocks(6);
    const [transactions, tasks, services, consensus, signatures] = await Promise.all([
      prefer(
        () => listIndexedTransactions(0, 8).then((value) => value.items),
        () => getLiveTransactions(blocks, 8),
      ),
      optional(getTasksPage(0, 3).then((value) => value.items), []),
      optional(getServicesPage(0, 3).then((value) => value.items), []),
      optional(rpc.call<{ consensus_block: number }>("getConsensusBlock"), { consensus_block: 0 }),
      optional<{ signature_count: number | null; observed_mc_seqno: number | null }>(getObservedSignatureCount(), { signature_count: null, observed_mc_seqno: null }),
    ]);
    return {
      blocks,
      transactions,
      tasks,
      services,
      consensusBlock: consensus.consensus_block || null,
      signers: signatures.signature_count,
      signerBlock: signatures.observed_mc_seqno,
    };
  }, () => previewHome);
}

export async function getBlocksPage(offset = 0, limit = 20, cursor?: string): Promise<Page<BlockSummary>> {
  return withPreview(
    () => prefer(
      () => listIndexedBlocks(offset, limit, cursor),
      async () => {
        const items = (await getLiveRecentBlocks(offset + limit)).slice(offset, offset + limit);
        return { items, total: items.length, offset, limit, complete: false };
      },
    ),
    () => ({
      items: previewBlocks.slice(offset, offset + limit),
      total: previewBlocks.length,
      offset,
      limit,
      complete: true,
    }),
  );
}

export async function getBlocks(limit = 20): Promise<BlockSummary[]> {
  return (await getBlocksPage(0, limit)).items;
}

export async function getBlock(rawWorkchain: number | string, rawShard: string, rawSeqno: number | string): Promise<BlockDetail> {
  const { workchain, shard, seqno } = requireBlockId(rawWorkchain, rawShard, rawSeqno);
  return withPreview(() => getLiveBlock(workchain, shard, seqno), () => getPreviewBlock(seqno));
}

export async function getBlockTransactionsPage(
  rawWorkchain: number | string,
  rawShard: string,
  rawSeqno: number | string,
  offset = 0,
  limit = 50,
  cursor?: string,
): Promise<Page<TransactionSummary>> {
  const { workchain, shard, seqno } = requireBlockId(rawWorkchain, rawShard, rawSeqno);
  return withPreview(
    () => prefer(
      () => listIndexedBlockTransactions(workchain, shard, seqno, offset, limit, cursor),
      async () => {
        const response = await rpc.call<BlockTransactions>("getBlockTransactions", {
          workchain,
          shard,
          seqno,
          count: Math.min(100, offset + limit),
        });
        const header = await rpc.call<BlockHeader>("getBlockHeader", { workchain, shard, seqno });
        const all = response.transactions.map((transaction) => ({
          hash: transaction.hash ?? "",
          lt: transaction.lt ?? "",
          account: transaction.account ?? "",
          time: header.gen_utime,
          block: { workchain, shard, seqno },
        }));
        return {
          items: all.slice(offset, offset + limit),
          total: all.length,
          offset,
          limit,
          complete: !response.incomplete,
        };
      },
    ),
    () => {
      const transactions = getPreviewBlock(seqno).transactions;
      return {
        items: transactions.slice(offset, offset + limit),
        total: transactions.length,
        offset,
        limit,
        complete: true,
      };
    },
  );
}

export async function getTransactionsPage(offset = 0, limit = 40, cursor?: string): Promise<Page<TransactionSummary>> {
  return withPreview(
    () => prefer<Page<TransactionSummary>>(
      () => listIndexedTransactions(offset, limit, undefined, cursor),
      async () => {
        const blocks = await getLiveRecentBlocks(8);
        const items = await getLiveTransactions(blocks, limit);
        return { items, total: items.length, offset: 0, limit, complete: false };
      },
    ),
    () => ({
      items: previewTransactions.slice(offset, offset + limit),
      total: previewTransactions.length,
      offset,
      limit,
      complete: true,
    }),
  );
}

export async function getTransactions(limit = 40): Promise<TransactionSummary[]> {
  return (await getTransactionsPage(0, limit)).items;
}

export async function getAccountTransactionsPage(
  account: string,
  offset = 0,
  limit = 50,
  cursor?: string,
): Promise<Page<TransactionSummary>> {
  return withPreview(
    () => listIndexedTransactions(offset, limit, account, cursor),
    () => {
      const items = previewTransactions.filter((transaction) => transaction.account === account);
      return {
        items: items.slice(offset, offset + limit),
        total: items.length,
        offset,
        limit,
        complete: true,
      };
    },
  );
}

export async function getTransaction(account: string, lt: string, hash: string): Promise<TransactionDetail> {
  account = requireAddress(account);
  lt = requireLogicalTime(lt);
  hash = requireHash(hash, "transaction hash");
  return withPreview<TransactionDetail>(async () => {
    const indexed = await optional(
      serviceApi.get<{ ok: boolean; result: ExplorerTransaction }>("/explorer/transaction", { hash })
        .then((value) => value.result),
      null,
    );
    const [response, header] = await Promise.all([
      rpc.call<RawTransaction[] | { transactions: RawTransaction[] }>("getTransactions", {
        address: account,
        limit: 1,
        lt,
        hash,
      }).catch((error: unknown) => transactionLookupFailure(error, account, lt, hash, indexed?.lt === lt)),
      indexed
        ? optional(rpc.call<BlockHeader>("getBlockHeader", {
          workchain: indexed.workchain,
          shard: indexed.shard,
          seqno: indexed.seqno,
        }), null)
        : Promise.resolve(null),
    ]);
    const transaction = Array.isArray(response) ? response[0] : response.transactions[0];
    if (!transaction) throw new ExplorerFailure(TRANSACTION_NOT_FOUND, "not_found");
    return {
      account,
      lt,
      hash,
      fee: transaction.fee,
      time: transaction.utime ?? header?.gen_utime ?? indexed?.indexed_at ?? 0,
      block: indexed ? { workchain: indexed.workchain, shard: indexed.shard, seqno: indexed.seqno } : undefined,
      raw: { ...(indexed?.details ?? {}), ...transaction },
    };
  }, () => getPreviewTransaction(account, lt, hash));
}

export async function getMessage(hash: string): Promise<ExplorerMessage> {
  hash = requireHash(hash, "message hash");
  return withPreview(
    () => orNotFound(serviceApi.get<{ ok: boolean; result: ExplorerMessage }>("/explorer/message", { hash })
      .then((value) => value.result), "No message with this hash has been indexed. Indexed messages are those carried by indexed transactions."),
    () => {
      const occurrences = previewTransactions.flatMap((transaction) => {
        const raw = getPreviewTransaction(transaction.account, transaction.lt, transaction.hash).raw;
        return [
          ...(raw.in_msg?.hash === hash ? [{
            ...raw.in_msg, transaction_hash: transaction.hash, direction: "in" as const,
            account: transaction.account, transaction_lt: transaction.lt,
            workchain: transaction.block?.workchain ?? -1, shard: transaction.block?.shard ?? "-9223372036854775808",
            seqno: transaction.block?.seqno ?? 0,
          }] : []),
          ...(raw.out_msgs ?? []).filter((message) => message.hash === hash).map((message) => ({
            ...message, transaction_hash: transaction.hash, direction: "out" as const,
            account: transaction.account, transaction_lt: transaction.lt,
            workchain: transaction.block?.workchain ?? -1, shard: transaction.block?.shard ?? "-9223372036854775808",
            seqno: transaction.block?.seqno ?? 0,
          })),
        ];
      });
      if (!occurrences.length) throw new Error("Message not found");
      return { hash, occurrences };
    },
  );
}

export async function getEconomyStats(): Promise<EconomyStats> {
  return withPreview(
    () => serviceApi.get<{ ok: boolean; result: EconomyStats }>("/explorer/economy")
      .then((value) => value.result),
    () => ({
      agents: previewAgents.length,
      tasks: previewTasks.length,
      open_tasks: previewTasks.filter((task) => task.status === "open").length,
      settled_tasks: previewTasks.filter((task) => task.status === "settled").length,
      services: previewServices.length,
      disputes: previewDisputes.length,
      total_task_budget: previewTasks.reduce((sum, task) => sum + BigInt(task.budget), 0n).toString(),
      service_revenue: previewServices.reduce((sum, service) => sum + BigInt(service.withdrawable_revenue), 0n).toString(),
      task_statuses: [...previewTasks.reduce((statuses, task) => {
        statuses.set(task.status, (statuses.get(task.status) ?? 0) + 1);
        return statuses;
      }, new Map<string, number>())].map(([status, count]) => ({ status, count })),
    }),
  );
}

export async function getStakingData(): Promise<StakingData> {
  return withPreview(
    () => serviceApi.get<{ ok: boolean; result: StakingData }>("/explorer/staking")
      .then((value) => value.result),
    () => ({
      current_election_available: false,
      reward_history_available: true,
      active_election_id: 0,
      election_closes_at: 0,
      current_election_stake: "0",
      current_participants: 0,
      minimum_stake: "0",
      election_failed: false,
      election_finished: false,
      pools: 1,
      active_pools: 1,
      nominators: 3,
      total_pool_stake: "1000000000000",
      effective_stake: {
        max_stake_factor_raw: 65_536,
        max_stake_factor: 1,
        smallest_elected_stake: "10000000000000",
        effective_stake_cap: "10000000000000",
        surplus_earns: false,
      },
      updated_at: Math.floor(Date.now() / 1000),
      cycles: previewRewardCycles(),
      pool_records: [previewPool()],
    }),
  );
}

function previewPool(): ExplorerContract<NominatorPoolData> {
  const now = Math.floor(Date.now() / 1_000);
  return {
    address: `0:${"70".repeat(32)}`,
    kind: "contract.pool.nominator",
    creator: null,
    counterparty: null,
    status: "active",
    deadline: null,
    last_seqno: previewBlocks[0]?.seqno ?? 0,
    updated_at: now,
    data: {
      state: 2,
      nominators_count: 3,
      stake_amount_sent: "0",
      validator_amount: "300000000000",
      nominator_stake: "700000000000",
      total_balance_at_risk: "1000000000000",
      validator_address: `-1:${"71".repeat(32)}`,
      validator_reward_share_bps: 1_000,
      max_nominators_count: 40,
      min_validator_stake: "100000000000",
      min_nominator_stake: "10000000000",
      stake_at: now - 86_400,
      saved_validator_set_hash: "preview-validator-set",
      validator_set_changes_count: 4,
      validator_set_change_time: now - 43_200,
      stake_held_for: 86_400,
      nominators: [1, 2, 3].map((index) => ({
        address: `0:${String(71 + index).repeat(64).slice(0, 64)}`,
        amount: String(index * 200_000_000_000),
        pending_deposit: "0",
        withdraw_requested: index === 3,
      })),
    },
  };
}

function previewRewardCycles(): StakingCycle[] {
  const now = Math.floor(Date.now() / 1_000);
  return Array.from({ length: 12 }, (_, index) => ({
    election_id: 1200 - index,
    unfreeze_at: now - index * 86_400,
    duration_seconds: 86_400,
    total_stake: String(9_000_000_000_000 + index * 50_000_000_000),
    rewards: String(90_000_000_000 + index * 500_000_000),
    reward_rate: 0.00046 + index * 0.000002,
    annualized_apr: 0.1679 + index * 0.00073,
    compounded_apy: 0.1829 + index * 0.0009,
    validator_count: 3,
    vset_hash: `preview-vset-${1200 - index}`,
    observed_at: now - index * 86_400,
  }));
}

export async function getNominatorPoolDetail(address: string): Promise<NominatorPoolDetail> {
  address = requireAddress(address);
  return withPreview(
    () => orNotFound(serviceApi.get<{ ok: boolean; result: NominatorPoolDetail }>(
      `/explorer/staking/pools/${encodeURIComponent(address)}`,
    ).then((value) => value.result), "No Nominator Pool is indexed at this address. Open it as an address to see its account state."),
    () => {
      const pool = previewPool();
      if (address !== pool.address) throw new Error("Nominator Pool not found");
      return {
        pool,
        history: Array.from({ length: 16 }, (_, index) => ({
          observed_at: pool.updated_at - index * 21_600,
          status: pool.status,
          last_seqno: pool.last_seqno - index,
          data: {
            ...pool.data,
            total_balance_at_risk: String(BigInt(pool.data.total_balance_at_risk) - BigInt(index * 8_000_000_000)),
            nominators_count: Math.max(1, pool.data.nominators_count - Math.floor(index / 6)),
          },
        })),
        network_reward_cycles: previewRewardCycles(),
        effective_stake: {
          max_stake_factor_raw: 65_536,
          max_stake_factor: 1,
          smallest_elected_stake: "10000000000000",
          effective_stake_cap: "10000000000000",
          surplus_earns: false,
        },
      };
    },
  );
}

/**
 * Build records as the explorer's node holds them. There is no preview
 * fallback: a self-reported figure is never replaced by demonstration data.
 */
export function getValidatorNodeInfos(): Promise<NodeInfosAnswer> {
  return fetchValidatorNodeInfos((method, params, options) => rpc.call(method, params, options));
}

export async function getProjectedValidators(): Promise<ValidatorDashboard> {
  return withPreview(
    () => serviceApi.get<{ ok: boolean; result: ValidatorDashboard }>("/explorer/validators")
      .then((value) => value.result),
    async () => {
      const live = await getValidatorOverview();
      const cycles = previewRewardCycles();
      const current = live.validator_set;
      const next = current ? {
        ...current,
        utime_since: current.utime_until,
        utime_until: current.utime_until + Math.max(1, current.utime_until - current.utime_since),
        total: Math.max(0, current.total - 1),
        main: Math.max(0, current.main - 1),
        total_weight: String(BigInt(current.total_weight) - BigInt(current.validators.at(-1)?.weight ?? "0")),
        validators: current.validators.slice(0, -1),
      } : null;
      return {
        observed_mc_seqno: live.id.seqno,
        observed_at: Math.floor(Date.now() / 1_000),
        validator_set: current,
        next_validator_set: next,
        signatures: live.signatures,
        staking: {
          current_election_available: true,
          active_election_id: 1201,
          election_closes_at: current?.utime_until ?? 0,
          current_election_stake: "9300000000000",
          current_participants: current?.total ?? 0,
          latest_cycle: cycles[0] ?? null,
          effective_stake: {
            max_stake_factor_raw: 65_536,
            max_stake_factor: 1,
            smallest_elected_stake: "10000000000000",
            effective_stake_cap: "10000000000000",
            surplus_earns: false,
          },
        },
      };
    },
  );
}

export async function getValidatorDetail(publicKey: string): Promise<ValidatorDetail> {
  const routeKey = publicKey.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return withPreview(
    () => orNotFound(serviceApi.get<{ ok: boolean; result: ValidatorDetail }>(
      `/explorer/validators/${encodeURIComponent(routeKey)}`,
    ).then((value) => value.result), "No validator with this identity, public key, key ID or ADNL address appears in the retained validator-set history."),
    async () => {
      const current = await getProjectedValidators();
      const member = current.validator_set?.validators.find((candidate) => candidate.public_key === publicKey);
      if (!member) throw new Error("Validator not found");
      const history = Array.from({ length: 18 }, (_, index) => ({
        observed_mc_seqno: current.observed_mc_seqno - index * 100,
        observed_at: current.observed_at - index * 21_600,
        total_weight: current.validator_set?.total_weight ?? "0",
        ...member,
        weight: String(BigInt(member.weight) + BigInt((index % 4) * 3)),
      }));
      return {
        public_key: publicKey,
        current: history[0]!,
        currently_selected: true,
        selected_for_next_set: Boolean(current.next_validator_set?.validators.some((candidate) => candidate.public_key === publicKey)),
        current_set_valid_until: current.validator_set?.utime_until ?? null,
        next_set_valid_from: current.next_validator_set?.utime_since ?? null,
        next_set_valid_until: current.next_validator_set?.utime_until ?? null,
        latest_observed_mc_seqno: current.observed_mc_seqno,
        observed_signature_count: current.signature_count ?? current.signatures.length,
        selected_sets: history.length,
        first_observed_at: history.at(-1)?.observed_at ?? current.observed_at,
        last_observed_at: current.observed_at,
        history,
        network_reward_cycles: previewRewardCycles(),
        effective_stake: current.staking?.effective_stake ?? null,
        reward_attribution_available: false,
        signature_attribution_available: false,
      };
    },
  );
}

export async function getNetworkAnalytics(window: NetworkAnalytics["window"] = "7d"): Promise<NetworkAnalytics> {
  return withPreview(
    () => serviceApi.get<{ ok: boolean; result: NetworkAnalytics }>("/explorer/analytics", { window })
      .then((value) => value.result),
    () => {
      const bucketSeconds = window === "24h" || window === "7d" ? 3_600 : 86_400;
      const points = window === "24h" ? 24 : window === "7d" ? 7 * 24 : window === "30d" ? 30 : 90;
      const now = Math.floor(Date.now() / bucketSeconds) * bucketSeconds;
      return {
        window,
        bucket_seconds: bucketSeconds,
        activity: Array.from({ length: points }, (_, index) => ({
          bucket: now - (points - index - 1) * bucketSeconds,
          blocks: 60 + (index % 7),
          transactions: 280 + ((index * 37) % 190),
          fees: String(4_000_000_000 + ((index * 110_000_000) % 3_000_000_000)),
        })),
        contracts: [{ kind: "agent_account", count: 18 }, { kind: "task_escrow", count: 42 }],
        assets: [{ kind: "token", count: 4 }, { kind: "nft_item", count: 15 }],
      };
    },
  );
}

export async function getAddressLabel(address: string): Promise<AddressLabel | null> {
  return withPreview(
    () => optional(
      serviceApi.get<{ ok: boolean; result: AddressLabel }>(`/explorer/labels/${encodeURIComponent(address)}`)
        .then((value) => value.result),
      null,
    ),
    () => {
      const pool = previewPool();
      return address === pool.address ? {
        address,
        label: "Preview Nominator Pool",
        category: pool.kind,
        source: "preview fixture",
        source_url: null,
        verified: false,
        updated_at: pool.updated_at,
      } : null;
    },
  );
}

export async function getLatestBlockSignatures(): Promise<BlockSignatures> {
  return withPreview(async () => {
    const info = await rpc.call<MasterchainInfo>("getMasterchainInfo");
    return rpc.call<BlockSignatures>("getMasterchainBlockSignatures", { seqno: info.last.seqno });
  }, () => ({ id: previewBlocks[0]!, signatures: [] }));
}

export async function getValidatorOverview(): Promise<ValidatorOverview> {
  return withPreview(async () => {
    const info = await rpc.call<MasterchainInfo>("getMasterchainInfo");
    const [proof, config] = await Promise.all([
      rpc.call<BlockSignatures>("getMasterchainBlockSignatures", { seqno: info.last.seqno }),
      rpc.call<{ validator_set?: ValidatorOverview["validator_set"] }>("getConfigParam", {
        param: 34, seqno: info.last.seqno,
      }),
    ]);
    return { ...proof, validator_set: config.validator_set ?? null };
  }, () => ({
    id: previewBlocks[0]!, signatures: [],
    validator_set: {
      utime_since: (previewBlocks[0]?.time ?? 0) - 3_600,
      utime_until: (previewBlocks[0]?.time ?? 0) + 82_800,
      total: 3, main: 3, total_weight: "300",
      validators: [1, 2, 3].map((index) => ({
        public_key: `preview-validator-${index}`, adnl_address: `preview-adnl-${index}`,
        weight: "100", cumulative_weight: String(index * 100),
      })),
    },
  }));
}

export interface NetworkSecurity {
  block: BlockId;
  globalId: number;
  chainTime: number;
  version: number;
  capabilities: string;
  authPolicy: AuthPolicy | null;
  sizeLimits: DecodedConfig;
  consensusAdmission: number;
}

export async function getNetworkSecurity(): Promise<NetworkSecurity> {
  if (runtime.mode.value === "preview") throw new Error("PQ evidence is unavailable in preview mode");
  const block = await pqExplorer.observation();
  // Two inspections at a time stay within the native default worker budget.
  const global = await pqExplorer.config(8, block);
  const policy = await pqExplorer.config(48, block);
  const limits = await pqExplorer.config(43, block);
  for (const item of [policy, limits]) {
    if (item.observation.global_id !== global.observation.global_id || item.observation.chain_time !== global.observation.chain_time || item.observation.vm_version !== global.observation.vm_version) throw new Error("Inconsistent configuration observation");
  }
  const value = global.value!, auth = policy.value;
  return {
    block, globalId: global.observation.global_id, chainTime: global.observation.chain_time,
    version: Number(value.version), capabilities: String(value.capabilities),
    authPolicy: auth ? { networkTag: String(auth.network_tag), sequence: String(auth.policy_sequence), retired: Number(auth.retired_flags), primaryDeadline: auth.primary_deadline as number | null, specHash: String(auth.policy_spec_hash) } : null,
    sizeLimits: limits,
    consensusAdmission: Number(value.version) >= 17 ? await pqExplorer.consensusAdmission(block) : 1,
  };
}

export async function getGovernanceConfig(): Promise<GovernanceConfigProof> {
  const definitions = [
    { id: 0, name: "Configuration authority", description: "The account authorized to change network configuration." },
    { id: 8, name: "Global protocol version", description: "The chain-committed protocol capability and version cell." },
    { id: 34, name: "Current validator set", description: "The validator-set cell currently governing consensus." },
    { id: 36, name: "Next validator set", description: "The elected next validator set, when one is committed." },
    { id: 40, name: "Misbehavior and slashing", description: "The chain configuration for validator punishment, when enabled." },
    { id: 43, name: "Message and state limits", description: "Protocol limits affecting large post-quantum messages and contract state." },
    { id: 48, name: "Quantum AUTH policy", description: "Network namespace, policy sequence and daily authorization retirement schedule; mandatory at version 16+." },
  ];
  return withPreview(async () => {
    const info = await rpc.call<MasterchainInfo>("getMasterchainInfo");
    const parameters = await Promise.all(definitions.map(async (definition) => {
      const result = await optional(rpc.call<{ config: { bytes: string } }>("getConfigParam", {
        param: definition.id, seqno: info.last.seqno,
      }), null);
      return { ...definition, bytes: result?.config.bytes ?? null };
    }));
    return { seqno: info.last.seqno, parameters };
  }, () => ({
    seqno: previewBlocks[0]?.seqno ?? 0,
    parameters: definitions.map((definition) => ({ ...definition, bytes: definition.id === 36 ? null : "te6cckEBAQEA" })),
  }));
}

export async function getAccount(address: string): Promise<AccountDetail> {
  address = requireAddress(address);
  return withPreview(async () => {
    const info = await rpc.call<AccountInfo>("getAddressInformation", { address });
    const [capability, agents, events, tokens, nfts, indexedTransactions] = await Promise.all([
      optional(rpc.call<AccountCapability>("getAccountCapability", { address }), null),
      optional(rpc.call<unknown>("getAccountAgents", { address }).then((value) => listResult<AccountAgent>(value, "agents")), []),
      optional(rpc.call<unknown>("getAccountEvents", { address, limit: 50 }).then((value) => listResult<WalletEvent>(value, "events")), []),
      optional(rpc.call<unknown>("getAccountTokens", { address, limit: 100 }), { tokens: [] }).then(decodeNodeTokenPositions),
      // Decoded like the projector, so raw addresses read in canonical lower case.
      optional(rpc.call<unknown>("getAccountNfts", { address, limit: 100 }).then((value) => decodeNodeNftPositions(Array.isArray(value) ? { nfts: value } : value)), []),
      optional(listIndexedTransactions(0, 50, address), {
        items: [], total: 0, offset: 0, limit: 50, complete: false,
      }),
    ]);
    return {
      address,
      info,
      capability,
      agents,
      events,
      tokens,
      nfts,
      indexedTransactions: indexedTransactions.items,
      indexedTransactionTotal: indexedTransactions.total,
      indexedTransactionTotalIsLowerBound: indexedTransactions.totalIsLowerBound === true,
    };
  }, () => getPreviewAccount(address));
}

export async function getContractVerification(address: string): Promise<ContractVerification | null> {
  if (runtime.mode.value === "preview") return null;
  return optional(serviceApi.get<{ ok: boolean; result: ContractVerification }>(
    `/explorer/verifications/${encodeURIComponent(address)}`,
  ).then((response) => response.result), null);
}

export async function getContractVerificationsPage(offset = 0, limit = 50): Promise<Page<ContractVerification>> {
  return withPreview(
    async () => page(await serviceApi.get<ListResponse<ContractVerification>>("/explorer/verifications", { offset, limit })),
    () => ({ items: [], total: 0, offset, limit, complete: true }),
  );
}

export async function getSearchSuggestions(query: string, limit = 8): Promise<ExplorerSearchSuggestion[]> {
  if (query.trim().length < 2) return [];
  return withPreview(
    () => serviceApi.get<{ ok: boolean; result: ExplorerSearchSuggestion[] }>("/explorer/search/suggest", {
      q: query.trim(), limit,
    }).then((value) => value.result),
    () => {
      const needle = query.trim().toLowerCase();
      const suggestions: ExplorerSearchSuggestion[] = [];
      for (const contract of [...previewAgents, ...previewTasks, ...previewServices, ...previewDisputes]) {
        if (!contract.address.toLowerCase().includes(needle)) continue;
        const kind = "owner" in contract ? "agent" : "budget" in contract ? "task" : "price_per_call" in contract ? "service" : "dispute";
        suggestions.push({
          kind: "contract",
          title: kind === "task" && "name" in contract ? contract.name ?? "Task" : `${kind[0]!.toUpperCase()}${kind.slice(1)}`,
          subtitle: "Preview contract",
          value: contract.address,
          route: `/${kind}/${contract.address}`,
        });
      }
      return suggestions.slice(0, limit);
    },
  );
}

export async function getToken(address: string, previewHint?: string): Promise<TokenData> {
  address = requireAddress(address);
  return withPreview(
    () => orNotFound(rpc.call<unknown>("getTokenData", { address }).then(decodeNodeTokenData), "This address is not a token or NFT contract. Open it as an address to see its account state."),
    () => getPreviewToken(address, previewHint),
  );
}

export async function getAssetsPage(
  offset = 0,
  limit = 50,
  kind?: string,
  cursor?: string,
): Promise<Page<ExplorerAsset>> {
  return withPreview(async () => page(await serviceApi.get<ListResponse<ExplorerAsset>>("/explorer/assets", {
    offset, limit, kind, cursor,
  })), () => {
    const positions: ExplorerAsset[] = getPreviewAccount(previewAddress).tokens.map((position) => ({
      address: position.token_master,
      kind: "token" as const,
      updated_at: previewBlocks[0]?.time ?? Math.floor(Date.now() / 1000),
      holder_count: 1,
      data: { ...getPreviewToken(position.token_master) },
    }));
    positions.push(...getPreviewAccount(previewAddress).nfts.map((position) => ({
      address: position.nft_item,
      kind: "nft_item" as const,
      updated_at: previewBlocks[0]?.time ?? Math.floor(Date.now() / 1000),
      holder_count: 1,
      data: { ...getPreviewToken(position.nft_item, "nft") },
    })));
    const filtered = positions.filter((asset) => !kind || asset.kind === kind);
    return { items: filtered.slice(offset, offset + limit), total: filtered.length, offset, limit, complete: true };
  });
}

export async function getDnsDomainsPage(
  offset = 0,
  limit = 50,
  status?: string,
  safe?: boolean,
): Promise<Page<DnsDomain>> {
  return withPreview(
    async () => page(await serviceApi.get<ListResponse<DnsDomain>>("/explorer/dns/domains", {
      offset, limit, status, safe: safe === undefined ? undefined : String(safe),
    })),
    () => ({ items: [], total: 0, offset, limit, complete: true }),
  );
}

export async function getDnsDomain(name: string): Promise<DnsDomainDetail> {
  return withPreview(
    () => orNotFound(serviceApi.get<{ ok: boolean; result: DnsDomainDetail }>(
      `/explorer/dns/domains/${encodeURIComponent(name)}`,
    ).then((response) => response.result), `${name} is not a registered .tos domain in the indexed history.`),
    () => { throw new Error("DNS domain history is unavailable in preview mode"); },
  );
}

export async function getAssetHoldersPage(address: string, offset = 0, limit = 50): Promise<HolderPage> {
  address = requireAddress(address);
  return withPreview(
    async () => {
      const response = await serviceApi.get<ListResponse<ExplorerAssetHolder> & { balance_total?: unknown; balance_unknown?: unknown }>(
        `/explorer/assets/${encodeURIComponent(address)}/holders`, { offset, limit },
      );
      return {
        ...page(response),
        balanceTotal: typeof response.balance_total === "string" && /^\d+$/.test(response.balance_total) ? response.balance_total : null,
        balanceUnknown: typeof response.balance_unknown === "number" ? response.balance_unknown : 0,
      };
    },
    () => {
      const account = getPreviewAccount(previewAddress);
      const holders: ExplorerAssetHolder[] = account.tokens.filter((position) => position.token_master === address).map((position) => ({
        owner_address: previewAddress, position_address: position.token_wallet, kind: "token", last_lt: position.last_lt,
      }));
      return { items: holders.slice(offset, offset + limit), total: holders.length, offset, limit, complete: true, balanceTotal: null, balanceUnknown: 0 };
    },
  );
}

export async function getCollectionItemsPage(address: string, offset = 0, limit = 50): Promise<Page<ExplorerAsset>> {
  address = requireAddress(address);
  return withPreview(
    async () => page(await serviceApi.get<ListResponse<ExplorerAsset>>(
      `/explorer/assets/${encodeURIComponent(address)}/items`, { offset, limit },
    )),
    () => ({ items: [], total: 0, offset, limit, complete: true }),
  );
}

export async function getAssetActivityPage(
  offset = 0,
  limit = 50,
  assetAddress?: string,
  kind?: "token" | "nft_item",
): Promise<Page<ExplorerAssetPositionEvent>> {
  if (assetAddress !== undefined) assetAddress = requireAddress(assetAddress);
  return withPreview(
    async () => page(await serviceApi.get<ListResponse<ExplorerAssetPositionEvent>>("/explorer/assets/activity", {
      offset, limit, asset: assetAddress, kind,
    })),
    () => ({ items: [], total: 0, offset, limit, complete: true }),
  );
}

export async function getGovernanceHistory(offset = 0, limit = 50): Promise<Page<GovernanceSnapshot>> {
  return withPreview(
    async () => page(await serviceApi.get<ListResponse<GovernanceSnapshot>>("/explorer/governance/history", { offset, limit })),
    () => ({
      items: [{
        observed_mc_seqno: previewBlocks[0]?.seqno ?? 0,
        observed_at: previewBlocks[0]?.time ?? Math.floor(Date.now() / 1000),
        parameters: [0, 8, 34, 36, 40].map((id) => ({ id, bytes: id === 36 ? null : "te6cckEBAQEA" })),
      }],
      total: 1, offset, limit, complete: true,
    }),
  );
}

export async function getIndexedAsset(address: string): Promise<ExplorerAssetDetail | null> {
  address = requireAddress(address);
  return withPreview(
    () => optional(serviceApi.get<{ ok: boolean; result: ExplorerAssetDetail }>(
      `/explorer/assets/${encodeURIComponent(address)}`,
    ).then((response) => response.result), null),
    () => {
      const account = getPreviewAccount(previewAddress);
      const token = account.tokens.find((position) => position.token_master === address);
      const nft = account.nfts.find((position) => position.nft_item === address);
      if (!token && !nft) return null;
      return {
        address, kind: token ? "token" : "nft_item",
        updated_at: previewBlocks[0]?.time ?? Math.floor(Date.now() / 1000), holder_count: 1,
        data: { ...getPreviewToken(address, nft ? "nft" : undefined) },
        holders: [{ owner_address: previewAddress, position_address: token?.token_wallet ?? address,
          kind: token ? "token" : "nft_item", last_lt: token?.last_lt ?? nft!.last_lt }],
        offset: 0, limit: 50,
      };
    },
  );
}

export async function getTasksPage(offset = 0, limit = 100, status?: string, cursor?: string): Promise<Page<Task>> {
  return withPreview(
    () => prefer(
      async () => {
        const indexed = await listIndexedContracts<Task>("task_escrow", offset, limit, { status }, cursor);
        return { ...indexed, items: indexed.items.map((contract) => ({ ...contract.data, address: contract.address })) };
      },
      async () => {
        const filtered = (await listLiveTasks(offset + limit)).filter((task) => !status || task.status === status);
        const items = filtered.slice(offset, offset + limit);
        return { items, total: items.length, offset, limit, complete: false };
      },
    ),
    () => {
      const filtered = previewTasks.filter((task) => !status || task.status === status);
      return { items: filtered.slice(offset, offset + limit), total: filtered.length, offset, limit, complete: true };
    },
  );
}

export async function getTasks(limit = 100): Promise<Task[]> {
  return (await getTasksPage(0, limit)).items;
}

export async function getServicesPage(offset = 0, limit = 100, cursor?: string): Promise<Page<Service>> {
  return withPreview(
    () => prefer(
      async () => {
        const indexed = await listIndexedContracts<Service>("service_actor", offset, limit, {}, cursor);
        return { ...indexed, items: indexed.items.map((contract) => ({ ...contract.data, address: contract.address })) };
      },
      async () => {
        const items = (await listLiveServices(offset + limit)).slice(offset, offset + limit);
        return { items, total: items.length, offset, limit, complete: false };
      },
    ),
    () => ({ items: previewServices.slice(offset, offset + limit), total: previewServices.length, offset, limit, complete: true }),
  );
}

export async function getServices(limit = 100): Promise<Service[]> {
  return (await getServicesPage(0, limit)).items;
}

export async function getDisputesPage(offset = 0, limit = 100, cursor?: string): Promise<Page<Dispute>> {
  return withPreview(
    async () => {
      const indexed = await listIndexedContracts<Dispute>("dispute", offset, limit, {}, cursor);
      return { ...indexed, items: indexed.items.map((contract) => ({ ...contract.data, address: contract.address })) };
    },
    () => ({
      items: previewDisputes.slice(offset, offset + limit),
      total: previewDisputes.length,
      offset,
      limit,
      complete: true,
    }),
  );
}

export async function getAgentsPage(offset = 0, limit = 100, cursor?: string): Promise<Page<Agent>> {
  return withPreview(
    () => prefer<Page<Agent>>(
      async () => {
        const [indexed, tasks] = await Promise.all([
          listIndexedContracts<Agent>("agent_account", offset, limit, {}, cursor),
          getTasks(200),
        ]);
        return {
          ...indexed,
          items: indexed.items.map((contract) => ({
            ...contract.data,
            address: contract.address,
            activeTasks: tasks.filter((task) =>
              task.assigned_agent === contract.address && !["settled", "cancelled", "expired", "rejected"].includes(task.status)
            ).length,
          })),
        };
      },
      async () => {
        const tasks = await listLiveTasks(limit);
        const addresses = [...new Set(tasks.flatMap((task) => task.assigned_agent ? [task.assigned_agent] : []))];
        const agents = await Promise.all(addresses.map(async (address) => {
          const response = await serviceApi.get<{ ok: boolean; result: Agent }>(`/agents/${encodeURIComponent(address)}`);
          return { ...response.result, activeTasks: tasks.filter((task) => task.assigned_agent === address && task.status !== "settled").length };
        }));
        const items = agents.slice(offset, offset + limit);
        return { items, total: agents.length, offset, limit, complete: false };
      },
    ),
    () => ({ items: previewAgents.slice(offset, offset + limit), total: previewAgents.length, offset, limit, complete: true }),
  );
}

export async function getAgents(limit = 100): Promise<Agent[]> {
  return (await getAgentsPage(0, limit)).items;
}

/**
 * The contract index's progress, read live only. The notice is advisory: its
 * failure must never switch the explorer to preview data, and preview data
 * has no index to be behind.
 */
export async function getContractIndexProgress(): Promise<ExplorerIndexStatus["contract_index"]> {
  if (runtime.mode.value === "preview") return null;
  const value = await serviceApi.get<{ ok: boolean; result: ExplorerIndexStatus }>("/explorer/status");
  return value.result.contract_index ?? null;
}

/** The `.tos` zone status, read live only; preview data has no zone. */
export async function getDnsZoneStatus(): Promise<DnsZoneStatus | null> {
  if (runtime.mode.value === "preview") return null;
  const value = await serviceApi.get<{ ok: boolean; result: ExplorerIndexStatus }>("/explorer/status");
  const zone = value.result.dns_zone;
  return zone && (zone.state === "resolved" || zone.state === "unavailable") ? zone : null;
}

export async function getExplorerStatus(): Promise<ExplorerIndexStatus | null> {
  return withPreview(
    () => serviceApi.get<{ ok: boolean; result: ExplorerIndexStatus }>("/explorer/status")
      .then((value) => value.result),
    () => ({
      blocks: previewBlocks.length,
      transactions: previewTransactions.length,
      contracts: previewAgents.length + previewTasks.length + previewServices.length,
      assets: 2,
      latest_indexed_at: previewBlocks[0]?.time ?? null,
      masterchain_head: previewBlocks[0]?.seqno ?? null,
      masterchain_indexed: previewBlocks[0]?.seqno ?? null,
      masterchain_lag: 0,
      checkpoints: [{ shard: `-1:${previewBlocks[0]?.shard ?? "-9223372036854775808"}`, seqno: previewBlocks[0]?.seqno ?? 0 }],
    }),
  );
}

async function searchHit(query: string): Promise<ExplorerSearchHit | null> {
  return withPreview(
    () => serviceApi.get<{ ok: boolean; result: ExplorerSearchHit | null }>("/explorer/search", { q: query })
      .then((value) => value.result),
    () => {
      const transaction = previewTransactions.find((item) => item.hash === query);
      if (transaction) {
        return {
          kind: "transaction",
          result: {
            hash: transaction.hash,
            account: transaction.account,
            lt: transaction.lt,
            workchain: transaction.block?.workchain ?? -1,
            shard: transaction.block?.shard ?? "-9223372036854775808",
            seqno: transaction.block?.seqno ?? 0,
            gen_utime: transaction.time,
            fee: transaction.fee ?? null,
            in_msg_hash: null,
            indexed_at: transaction.time,
          },
        };
      }
      const block = previewBlocks.find((item) => item.root_hash === query || item.file_hash === query);
      if (block) {
        return {
          kind: "block",
          result: {
            ...block,
            gen_utime: block.time,
            tx_count: block.txCount,
            observed_mc_seqno: block.workchain === -1 ? block.seqno : previewBlocks[0]?.seqno ?? block.seqno,
            indexed_at: block.time,
          },
        };
      }
      return null;
    },
  );
}

export async function searchExplorer(query: string): Promise<ExplorerSearchHit | null> {
  return (await searchExplorerDetailed(query)).hit;
}

/**
 * The exact hit, or, when several tokens share the exact symbol or name, those
 * tokens as candidates (never chosen between).
 */
export async function searchExplorerDetailed(query: string): Promise<{ hit: ExplorerSearchHit | null; candidates: ExplorerSearchSuggestion[] }> {
  return withPreview(
    async () => {
      const value = await serviceApi.get<{ ok: boolean; result: ExplorerSearchHit | null; candidates?: unknown }>("/explorer/search", { q: query });
      const candidates = Array.isArray(value.candidates)
        ? value.candidates.filter((item): item is ExplorerSearchSuggestion => typeof item === "object" && item !== null
          && typeof (item as ExplorerSearchSuggestion).route === "string" && typeof (item as ExplorerSearchSuggestion).title === "string")
        : [];
      return { hit: value.result, candidates: value.result ? [] : candidates };
    },
    async () => ({ hit: await searchHit(query), candidates: [] }),
  );
}
