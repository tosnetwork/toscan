import { RpcError, TransportError } from "./jsonRpc";

/**
 * Why a view could not load. Only an unavailable source is worth retrying:
 * invalid input and a missing record give the same answer every time.
 */
export type FailureKind = "invalid" | "not_found" | "unavailable";

export class ExplorerFailure extends Error {
  constructor(message: string, readonly kind: Exclude<FailureKind, "unavailable">) {
    super(message);
    this.name = "ExplorerFailure";
  }
}

/** A non-2xx answer from the read API, kept as a transport failure for fallbacks. */
export class HttpStatusError extends TransportError {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "HttpStatusError";
  }
}

function typedReason(error: RpcError): string | undefined {
  const data = (error.data ?? error.errorInfo) as { schema_version?: unknown; reason?: unknown } | undefined;
  return data && data.schema_version === 1 && typeof data.reason === "string" ? data.reason : undefined;
}

export function failureKind(error: unknown): FailureKind {
  if (error instanceof ExplorerFailure) return error.kind;
  if (error instanceof HttpStatusError) {
    if (error.status === 404) return "not_found";
    if (error.status === 400 || error.status === 413 || error.status === 414 || error.status === 422) return "invalid";
    return "unavailable";
  }
  if (error instanceof RpcError) {
    const reason = typedReason(error);
    if (reason === "INVALID_ARGUMENT" || error.code === -32602) return "invalid";
    if (reason === "NOT_FOUND" || reason === "CONTRACT_KIND_UNSUPPORTED") return "not_found";
  }
  return "unavailable";
}

// Node lookups report a missing block or transaction as a generic upstream
// error. These are the node's own wordings for "no such record".
const MISSING_BLOCK = /\bcannot find block\b/;
const MISSING_TRANSACTION = /\b(transaction hash mismatch|cannot compute block with specified transaction|cannot find block)\b/;

/** Restate a not-found answer in the reader's terms; every other failure passes through. */
export async function orNotFound<T>(promise: Promise<T>, message: string): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    if (failureKind(error) === "not_found") throw new ExplorerFailure(message, "not_found");
    throw error;
  }
}

export function isMissingBlock(error: unknown): boolean {
  return error instanceof RpcError && MISSING_BLOCK.test(error.message);
}

export function isMissingTransaction(error: unknown): boolean {
  return error instanceof RpcError && MISSING_TRANSACTION.test(error.message);
}

// LoadState receives the message text only; remember the kind each message was
// raised with so it can choose the right presentation. Bounded, newest wins.
const kinds = new Map<string, FailureKind>();
export function rememberFailure(message: string, kind: FailureKind): void {
  kinds.delete(message);
  kinds.set(message, kind);
  if (kinds.size > 128) kinds.delete(kinds.keys().next().value as string);
}
export function rememberedFailureKind(message: string): FailureKind {
  return kinds.get(message) ?? "unavailable";
}
