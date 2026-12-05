import { ExplorerFailure } from "./failure";

/** Identifier checks applied before any request, so malformed input never reaches the network. */
export const RAW_ADDRESS = /^-?\d{1,10}:[0-9a-fA-F]{64}$/;
export const FRIENDLY_ADDRESS = /^[A-Za-z0-9_+/-]{46,52}={0,2}$/;
const HASH_BASE64 = /^[A-Za-z0-9+/_-]{43}=?$/;
const HASH_HEX = /^[0-9a-fA-F]{64}$/;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
export const MAX_SEQNO = 2_147_483_647;

function invalid(message: string): never {
  throw new ExplorerFailure(message, "invalid");
}

export function isAddress(value: string): boolean {
  return RAW_ADDRESS.test(value) || FRIENDLY_ADDRESS.test(value);
}

export function requireAddress(value: string): string {
  if (!isAddress(value)) invalid("This is not a valid TOS address. Use the raw form (workchain:64 hex digits) or the 48-character user-friendly form.");
  return value;
}

export function requireHash(value: string, what = "hash"): string {
  if (!HASH_BASE64.test(value) && !HASH_HEX.test(value)) invalid(`This is not a valid ${what}. Hashes are 64 hex digits or 44 base64 characters.`);
  return value;
}

export function requireLogicalTime(value: string): string {
  if (!/^\d{1,19}$/.test(value) || BigInt(value) > INT64_MAX) invalid("This is not a valid logical time. It must be a whole number.");
  return value;
}

export function parseSeqno(value: string): number | null {
  if (!/^\d{1,10}$/.test(value)) return null;
  const seqno = Number(value);
  return seqno <= MAX_SEQNO ? seqno : null;
}

export function requireBlockId(workchain: string | number, shard: string, seqno: string | number): { workchain: number; shard: string; seqno: number } {
  const wc = typeof workchain === "number" ? workchain : /^-?\d{1,10}$/.test(workchain) ? Number(workchain) : Number.NaN;
  if (!Number.isInteger(wc) || wc < -(2 ** 31) || wc >= 2 ** 31) invalid("This is not a valid workchain. Use -1 for the masterchain or 0 for the basechain.");
  if (!/^-?\d{1,19}$/.test(shard) || BigInt(shard) < INT64_MIN || BigInt(shard) > INT64_MAX) {
    invalid("This is not a valid shard. Use the signed decimal shard id, for example -9223372036854775808.");
  }
  const number = typeof seqno === "number" ? (Number.isInteger(seqno) && seqno >= 0 && seqno <= MAX_SEQNO ? seqno : null) : parseSeqno(seqno);
  if (number === null) invalid(`This is not a valid block number. Block numbers are whole numbers from 0 to ${MAX_SEQNO.toLocaleString("en-US")}.`);
  return { workchain: wc, shard, seqno: number };
}
