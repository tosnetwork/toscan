import type { ValidatorSetConfig } from "@/api/types";

export type ValidatorSort = "weight-desc" | "weight-asc" | "identity-asc";

export function validatorIdentity(member: { public_key?: string | null; validator_id?: string }): string {
  return member.validator_id || member.public_key || "";
}

export function signatureAlgorithm(id?: number): string {
  if (id === 0) return "Ed25519";
  if (id === 1) return "ML-DSA-44";
  if (id === 5) return "ML-DSA-65";
  if (id === 6) return "ML-DSA-87";
  return id === undefined ? "Not reported" : `Unknown suite ${id}`;
}

export type ValidatorRow = ValidatorSetConfig["validators"][number] & {
  rank: number;
  masterchain: boolean;
};

/**
 * Put a proof-extracted 32-byte validator key into a path-safe form.
 * Standard Base64 keys can contain `/`; reverse proxies commonly decode that
 * escape before routing and accidentally turn one identity into many segments.
 */
export function validatorRouteKey(publicKey: string): string {
  if (!/^[A-Za-z0-9+/]{43}=?$/.test(publicKey)) return publicKey;
  return publicKey.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function validatorRows(set: ValidatorSetConfig | null | undefined): ValidatorRow[] {
  return (set?.validators ?? []).map((validator, index) => ({
    ...validator,
    rank: index + 1,
    masterchain: index < (set?.main ?? 0),
  }));
}

function compareWeight(left: string, right: string): number {
  try {
    const a = BigInt(left);
    const b = BigInt(right);
    return a === b ? 0 : a > b ? 1 : -1;
  } catch {
    return Number(left) - Number(right);
  }
}

export function filterAndSortValidators(
  rows: ValidatorRow[],
  query: string,
  sort: ValidatorSort,
): ValidatorRow[] {
  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? rows.filter((row) => [validatorIdentity(row), row.public_key, row.key_id, row.adnl_address, signatureAlgorithm(row.algorithm_id)].some((value) => value?.toLowerCase().includes(needle)))
    : [...rows];
  return filtered.sort((left, right) => {
    if (sort === "identity-asc") return validatorIdentity(left).localeCompare(validatorIdentity(right));
    const weight = compareWeight(left.weight, right.weight);
    if (weight !== 0) return sort === "weight-asc" ? weight : -weight;
    return left.rank - right.rank;
  });
}

export function validatorRoundProgress(start: number, end: number, now: number): number {
  if (!start || end <= start) return 0;
  return Math.min(100, Math.max(0, ((now - start) / (end - start)) * 100));
}

export function formatRemaining(seconds: number): string {
  const remaining = Math.max(0, Math.floor(seconds));
  const days = Math.floor(remaining / 86_400);
  const hours = Math.floor((remaining % 86_400) / 3_600);
  const minutes = Math.floor((remaining % 3_600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}
