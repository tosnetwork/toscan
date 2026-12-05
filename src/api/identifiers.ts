import { ExplorerFailure } from "./failure";

/**
 * Identifier checks applied before any request, so malformed input never
 * reaches the network. Each check normalizes what the node would also accept
 * (surrounding spaces, a leading plus, leading zeros) and returns the
 * canonical form.
 */
export const RAW_ADDRESS = /^-?\d{1,10}:[0-9a-fA-F]{64}$/;
export const FRIENDLY_ADDRESS = /^[A-Za-z0-9_+/-]{46,52}={0,2}$/;
const HASH_BASE64 = /^[A-Za-z0-9+/_-]{43}=?$/;
const HASH_HEX = /^[0-9a-fA-F]{64}$/;
const INTEGER = /^[+-]?\d+$/;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
export const MAX_SEQNO = 2_147_483_647;
export const WORKCHAINS = [-1, 0] as const;

function invalid(message: string): never {
  throw new ExplorerFailure(message, "invalid");
}

function integer(value: string | number): bigint | null {
  if (typeof value === "number") return Number.isSafeInteger(value) ? BigInt(value) : null;
  const text = value.trim();
  return INTEGER.test(text) && text.length <= 64 ? BigInt(text) : null;
}

export function isAddress(value: string): boolean {
  const text = value.trim();
  return RAW_ADDRESS.test(text) || FRIENDLY_ADDRESS.test(text);
}

export function requireAddress(value: string): string {
  if (!isAddress(value)) invalid("This is not a valid TOS address. Use the raw form (workchain:64 hex digits) or the 48-character user-friendly form.");
  return value.trim();
}

export function requireHash(value: string, what = "hash"): string {
  const text = value.trim();
  if (!HASH_BASE64.test(text) && !HASH_HEX.test(text)) invalid(`This is not a valid ${what}. Hashes are 64 hex digits or 44 base64 characters.`);
  return text;
}

export function requireLogicalTime(value: string): string {
  const lt = integer(value);
  if (lt === null || lt < 0n || lt > INT64_MAX) invalid("This is not a valid logical time. It must be a whole number.");
  return lt.toString();
}

export function parseSeqno(value: string | number): number | null {
  const seqno = integer(value);
  return seqno !== null && seqno >= 0n && seqno <= BigInt(MAX_SEQNO) ? Number(seqno) : null;
}

export function parseWorkchain(value: string | number): number | null {
  const workchain = integer(value);
  return workchain !== null && (WORKCHAINS as readonly number[]).includes(Number(workchain)) ? Number(workchain) : null;
}

export function requireBlockId(workchain: string | number, shard: string, seqno: string | number): { workchain: number; shard: string; seqno: number } {
  const wc = parseWorkchain(workchain);
  if (wc === null) invalid("This is not a valid workchain. This network has the masterchain (-1) and the basechain (0).");
  const shardId = integer(shard);
  if (shardId === null || shardId < INT64_MIN || shardId > INT64_MAX) {
    invalid("This is not a valid shard. Use the signed decimal shard id, for example -9223372036854775808.");
  }
  const number = parseSeqno(seqno);
  if (number === null) invalid(`This is not a valid block number. Block numbers are whole numbers from 0 to ${MAX_SEQNO.toLocaleString("en-US")}.`);
  return { workchain: wc, shard: shardId.toString(), seqno: number };
}
