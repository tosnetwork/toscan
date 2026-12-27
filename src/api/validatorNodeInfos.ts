import { MAX_ELECTION_MEMBERS } from "../../services/query/src/validatorLimits";
import { normalizedId } from "../../services/query/src/validatorStatistics";
import { RpcError, TransportError, type RpcCallOptions } from "./jsonRpc";
import type { UptimeData } from "./uptime";
import { formatRemaining } from "@/utils/validators";

/**
 * Node build records: what each validator seat reports about the build it
 * runs, as held by the one node that answers `getValidatorNodeInfos`.
 *
 * A record is self-reported and signed with the seat's transport key. It
 * proves what the key holder said, not which binary runs. The answer is one
 * node's unproven view at its own clock.
 */

/** Client numbers of a record: 1 is the C++ node, 2 is the Rust node. */
export const CPP_NODE_CLIENT = 1;
export const RUST_NODE_CLIENT = 2;
const CPP_NODE_COMMIT_URL = "https://github.com/tosnetwork/tos/commit/";

export interface NodeBuildRecord {
  client: number;
  /** 40 lowercase hex digits; null when the build does not know its commit. */
  commit: string | null;
  supported_version: number;
  issued_at: number;
  received_at: number | null;
}
export interface NodeInfoSeat {
  validator_id: string;
  weight: string;
  /** `fresh`, `stale` or `none`; any other value is kept verbatim. */
  state: string;
  record: NodeBuildRecord | null;
}
export interface NodeInfoTally { seats: number; weight: string }
export interface NodeInfoSummary {
  total: NodeInfoTally;
  none: NodeInfoTally;
  stale: NodeInfoTally;
  by_supported_version: (NodeInfoTally & { supported_version: number })[];
  by_build: (NodeInfoTally & { client: number; commit: string | null })[];
}
export interface NodeInfoSet { validators: NodeInfoSeat[]; summary: NodeInfoSummary }
export interface ValidatorNodeInfos {
  zero_state_file_hash: string | null;
  /** The answering node's clock at the reading, Unix seconds. */
  now: number;
  /** Key block the seats were read from; null until the node has loaded the sets. */
  key_block_seqno: number | null;
  cache_warm: boolean;
  incomplete: boolean;
  left_out: number;
  unlisted: number;
  current: NodeInfoSet | null;
  next: NodeInfoSet | null;
}

/**
 * Why no build records can be read at all:
 * - `gateway`: the explorer's gateway does not forward the method;
 * - `method`: the node's RPC server does not know the method;
 * - `backend`: the RPC server knows it, the node behind it does not.
 */
export type NodeInfosUnavailable = "gateway" | "method" | "backend";
export type NodeInfosAnswer =
  | { available: true; infos: ValidatorNodeInfos }
  | { available: false; reason: NodeInfosUnavailable };

type Json = Record<string, unknown>;
function malformed(what: string): Error {
  return new Error(`The node's build-record answer is malformed: ${what}.`);
}
function object(value: unknown, what: string): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw malformed(`${what} is not an object`);
  return value as Json;
}
function integer(value: unknown, what: string, minimum = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) throw malformed(`${what} is not an integer in range`);
  return value;
}
// Weights are unsigned 64-bit sums written as decimal strings; they never pass through Number.
function weight(value: unknown, what: string): string {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,29})$/.test(value)) throw malformed(`${what} is not a decimal weight`);
  return value;
}
function commit(value: unknown, what: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !/^[0-9a-f]{40}$/.test(value)) throw malformed(`${what} is not a commit id`);
  return value;
}
function tally(value: unknown, what: string): NodeInfoTally {
  const data = object(value, what);
  return { seats: integer(data.seats, `${what}.seats`), weight: weight(data.weight, `${what}.weight`) };
}
function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value) || value.length > MAX_ELECTION_MEMBERS) throw malformed(`${what} is not a bounded list`);
  return value;
}
function record(value: unknown, what: string): NodeBuildRecord | null {
  if (value === null || value === undefined) return null;
  const data = object(value, what);
  return {
    // Any 32-bit value is a client number, negative ones included.
    client: integer(data.client, `${what}.client`, -(2 ** 31)),
    commit: commit(data.commit, `${what}.commit`),
    supported_version: integer(data.supported_version, `${what}.supported_version`),
    issued_at: integer(data.issued_at, `${what}.issued_at`, 1),
    received_at: data.received_at === null || data.received_at === undefined ? null : integer(data.received_at, `${what}.received_at`),
  };
}
function seat(value: unknown, what: string): NodeInfoSeat {
  const data = object(value, what);
  if (typeof data.validator_id !== "string" || !/^[0-9a-fA-F]{64}$/.test(data.validator_id)) throw malformed(`${what}.validator_id is not 64 hex digits`);
  if (typeof data.state !== "string" || !data.state || data.state.length > 32) throw malformed(`${what}.state is not a state name`);
  return {
    validator_id: data.validator_id.toLowerCase(),
    weight: weight(data.weight, `${what}.weight`),
    state: data.state,
    record: record(data.record, `${what}.record`),
  };
}
function set(value: unknown, what: string): NodeInfoSet | null {
  if (value === null || value === undefined) return null;
  const data = object(value, what);
  const summary = object(data.summary, `${what}.summary`);
  return {
    validators: list(data.validators, `${what}.validators`).map((item, index) => seat(item, `${what}.validators[${index}]`)),
    summary: {
      total: tally(summary.total, `${what}.summary.total`),
      none: tally(summary.none, `${what}.summary.none`),
      stale: tally(summary.stale, `${what}.summary.stale`),
      by_supported_version: list(summary.by_supported_version, `${what}.summary.by_supported_version`).map((item, index) => {
        const name = `${what}.summary.by_supported_version[${index}]`;
        return { ...tally(item, name), supported_version: integer(object(item, name).supported_version, `${name}.supported_version`) };
      }),
      by_build: list(summary.by_build, `${what}.summary.by_build`).map((item, index) => {
        const name = `${what}.summary.by_build[${index}]`;
        const data = object(item, name);
        return { ...tally(item, name), client: integer(data.client, `${name}.client`, -(2 ** 31)), commit: commit(data.commit, `${name}.commit`) };
      }),
    },
  };
}

/**
 * Reads the `result` of `getValidatorNodeInfos`. Unknown members are ignored.
 * A missing completeness flag is read as the cautious value, so a short
 * answer is never shown as a complete view. Anything else that is not the
 * documented shape is refused whole with one sentence naming the member.
 */
export function parseValidatorNodeInfos(value: unknown): ValidatorNodeInfos {
  const data = object(value, "result");
  const leftOut = data.left_out === undefined ? 0 : integer(data.left_out, "left_out");
  const unlisted = data.unlisted === undefined ? 0 : integer(data.unlisted, "unlisted");
  return {
    zero_state_file_hash: typeof data.zero_state_file_hash === "string" ? data.zero_state_file_hash : null,
    now: integer(data.now, "now", 1),
    key_block_seqno: data.key_block_seqno === null || data.key_block_seqno === undefined ? null : integer(data.key_block_seqno, "key_block_seqno"),
    cache_warm: data.cache_warm === true,
    incomplete: data.incomplete !== false || leftOut > 0 || unlisted > 0,
    left_out: leftOut,
    unlisted,
    current: set(data.current, "current"),
    next: set(data.next, "next"),
  };
}

function typedReason(error: RpcError): { reason: string; retryable: boolean } | null {
  const data = (error.data ?? error.errorInfo) as { reason?: unknown; retryable?: unknown } | undefined;
  return data && typeof data.reason === "string" && typeof data.retryable === "boolean" ? { reason: data.reason, retryable: data.retryable } : null;
}

/**
 * Tells "this node has no build records to offer" from an outage. Null means
 * the failure is something else and is reported as it is.
 */
export function nodeInfosUnavailable(error: unknown): NodeInfosUnavailable | null {
  if (error instanceof RpcError) {
    const info = typedReason(error);
    if (error.code === -32601 || info?.reason === "METHOD_NOT_FOUND") return "method";
    // The method's documented answer when the node behind the server does not know the query.
    if (info?.reason === "INTERNAL_ERROR" && !info.retryable) return "backend";
    return null;
  }
  // A gateway that does not forward the method answers 404 itself.
  if (error instanceof TransportError && error.httpStatus === 404) return "gateway";
  return null;
}

export type NodeInfosCall = (method: string, params: Record<string, unknown>, options: RpcCallOptions) => Promise<unknown>;

export async function fetchValidatorNodeInfos(call: NodeInfosCall): Promise<NodeInfosAnswer> {
  let result: unknown;
  try {
    // The largest answer is two sets of a few dozen seats.
    result = await call("getValidatorNodeInfos", {}, { maxResponseBytes: 1024 * 1024 });
  } catch (error) {
    const reason = nodeInfosUnavailable(error);
    if (reason) return { available: false, reason };
    throw error;
  }
  return { available: true, infos: parseValidatorNodeInfos(result) };
}

/** `part` of `total` as a percentage with one decimal, rounded down; exact integer arithmetic. */
export function weightShare(part: string, total: string): string {
  try {
    const whole = BigInt(total);
    const piece = BigInt(part);
    if (whole <= 0n || piece < 0n) return "—";
    const tenths = piece * 1000n / whole;
    return `${tenths / 10n}.${tenths % 10n}%`;
  } catch {
    return "—";
  }
}

/** Seats and weight with a fresh record: every seat that is neither `none` nor `stale`. */
export function reportingTally(summary: NodeInfoSummary): NodeInfoTally {
  const seats = summary.total.seats - summary.none.seats - summary.stale.seats;
  const remaining = BigInt(summary.total.weight) - BigInt(summary.none.weight) - BigInt(summary.stale.weight);
  return { seats: Math.max(0, seats), weight: (remaining > 0n ? remaining : 0n).toString() };
}

export function clientLabel(client: number): string {
  if (client === CPP_NODE_CLIENT) return "C++ node";
  if (client === RUST_NODE_CLIENT) return "Rust node";
  return `client ${client}`;
}

/** A source link exists only for the client whose repository the commit belongs to. */
export function commitUrl(client: number, commitId: string | null): string | null {
  return client === CPP_NODE_CLIENT && commitId ? `${CPP_NODE_COMMIT_URL}${commitId}` : null;
}

/** Age of a record at the answering node's clock, the clock its state was decided by. */
export function recordAge(now: number, issuedAt: number): string {
  const seconds = Math.max(0, now - issuedAt);
  return seconds < 60 ? `${seconds}s` : formatRemaining(seconds);
}

/**
 * Public node names from the coordinator's uptime publication, by validator
 * id. Empty unless the publication names the same network as the answer.
 */
export function seatLabels(tally: UptimeData | null, infos: ValidatorNodeInfos): Map<string, string> {
  const labels = new Map<string, string>();
  if (!tally || !infos.zero_state_file_hash) return labels;
  try {
    if (normalizedId(tally.network.zero_state.file_hash) !== normalizedId(infos.zero_state_file_hash)) return labels;
  } catch {
    return labels;
  }
  for (const row of tally.validators) labels.set(row.validator_id.toLowerCase(), row.node);
  return labels;
}
