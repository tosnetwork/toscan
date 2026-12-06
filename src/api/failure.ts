import { shallowRef } from "vue";
import { RpcError, TransportError } from "./jsonRpc";

/**
 * Why a view could not load. Only an unavailable source is retried
 * automatically: invalid input and a missing record answer the same way every
 * time. Anything not proven final is treated as unavailable.
 */
export type FailureKind = "invalid" | "not_found" | "unavailable";

export class ExplorerFailure extends Error {
  constructor(message: string, readonly kind: FailureKind) {
    super(message);
    this.name = "ExplorerFailure";
  }
}

/**
 * A non-2xx answer from the read API, kept as a transport failure for
 * fallbacks. `answered` is true when the query service itself produced the
 * JSON error body, as opposed to a gateway or a route missing mid-rollout.
 */
export class HttpStatusError extends TransportError {
  constructor(message: string, readonly status: number, readonly answered = false) {
    super(message);
    this.name = "HttpStatusError";
  }
}

function typed(error: RpcError): { reason: string; retryable: boolean } | undefined {
  const data = (error.data ?? error.errorInfo) as { schema_version?: unknown; reason?: unknown; retryable?: unknown } | undefined;
  return data && data.schema_version === 1 && typeof data.reason === "string" && typeof data.retryable === "boolean"
    ? { reason: data.reason, retryable: data.retryable }
    : undefined;
}

export function failureKind(error: unknown): FailureKind {
  if (error instanceof ExplorerFailure) return error.kind;
  if (error instanceof HttpStatusError) {
    if (error.status === 404 && error.answered) return "not_found";
    if (error.status === 400 || error.status === 409 || error.status === 413 || error.status === 414 || error.status === 422) return "invalid";
    return "unavailable";
  }
  if (error instanceof RpcError) {
    const info = typed(error);
    if (!info || info.retryable) return "unavailable";
    if (info.reason === "INVALID_ARGUMENT") return "invalid";
    if (info.reason === "NOT_FOUND" || info.reason === "BLOCK_UNAVAILABLE" || info.reason === "CONTRACT_KIND_UNSUPPORTED") return "not_found";
  }
  return "unavailable";
}

const RAW_NODE_ERROR = /\[Error\s*:|^[a-zA-Z]+: \[|ltdb|liteserver/;

/** The sentence a reader sees for a failure; node internals never reach the page. */
export function failureMessage(error: unknown): string {
  if (error instanceof RpcError) {
    const info = typed(error);
    if (info?.reason === "RATE_LIMITED") return "The explorer is handling many requests right now. This page retries automatically.";
    if (info?.reason === "BLOCK_UNAVAILABLE") return "This record is outside the history the explorer's node retains.";
    if (RAW_NODE_ERROR.test(error.message)) {
      return failureKind(error) === "unavailable"
        ? "The TOS node could not answer this request right now. This page retries automatically."
        : "The TOS node could not answer this request.";
    }
  }
  return error instanceof Error && error.message ? error.message : "Something went wrong";
}

/** Restate a not-found answer in the reader's terms; every other failure passes through. */
export async function orNotFound<T>(promise: Promise<T>, message: string): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    if (failureKind(error) === "not_found") throw new ExplorerFailure(message, "not_found");
    throw error;
  }
}

/** The node's wording when a block lookup fails. Not proof of absence on its own. */
export function isBlockLookupFailure(error: unknown): boolean {
  return error instanceof RpcError && /\bcannot find block\b/.test(error.message);
}

// LoadState receives the message text only; remember the kind each message was
// raised with. A message seen with two different kinds falls back to
// "unavailable", which keeps the manual retry. Bounded, newest wins.
const CONFLICT = "conflict";
const kinds = new Map<string, FailureKind | typeof CONFLICT>();
// The Map is not reactive; this counter is, so a view that read a kind
// recomputes when a later failure turns that message into a conflict.
const generation = shallowRef(0);
export function rememberFailure(message: string, kind: FailureKind): void {
  const known = kinds.get(message);
  kinds.delete(message);
  kinds.set(message, known !== undefined && known !== kind ? CONFLICT : kind);
  if (kinds.size > 128) kinds.delete(kinds.keys().next().value as string);
  generation.value += 1;
}
export function rememberedFailureKind(message: string): FailureKind {
  void generation.value;
  const kind = kinds.get(message);
  return kind === undefined || kind === CONFLICT ? "unavailable" : kind;
}
