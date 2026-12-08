const TOS_DECIMALS = 9;

export function compact(value: string, head = 8, tail = 6): string {
  if (value.length <= head + tail + 3) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

export function formatTos(value: string | number | bigint | undefined, maximumFractionDigits = 4): string {
  if (value === undefined || value === null || value === "") return "—";
  try {
    const raw = BigInt(value);
    const divisor = 10n ** BigInt(TOS_DECIMALS);
    const whole = raw / divisor;
    const fractional = (raw % divisor).toString().padStart(TOS_DECIMALS, "0").slice(0, maximumFractionDigits);
    // A nonzero amount must never read as zero once shortened.
    if (raw > 0n && whole === 0n && !Number(fractional)) {
      return maximumFractionDigits > 0 ? `<0.${"0".repeat(maximumFractionDigits - 1)}1` : "<1";
    }
    return `${whole.toLocaleString()}${fractional && Number(fractional) ? `.${fractional.replace(/0+$/, "")}` : ""}`;
  } catch {
    return Number(value).toLocaleString(undefined, { maximumFractionDigits });
  }
}

/**
 * An exact token amount in whole units: grouped integer part, every
 * significant fractional digit. Null when the inputs are not a non-negative
 * integer amount and a decimals count of 0-255.
 */
export function formatTokenUnits(raw: string | number | bigint | undefined, decimals: string | number | undefined): string | null {
  const places = typeof decimals === "number" ? decimals : /^\d{1,3}$/.test(String(decimals ?? "")) ? Number(decimals) : NaN;
  if (!Number.isInteger(places) || places < 0 || places > 255) return null;
  let amount: bigint;
  try { amount = BigInt(raw ?? ""); } catch { return null; }
  if (amount < 0n || raw === "" || raw === undefined) return null;
  const divisor = 10n ** BigInt(places);
  const fraction = places ? (amount % divisor).toString().padStart(places, "0").replace(/0+$/, "") : "";
  return `${(amount / divisor).toLocaleString("en-US")}${fraction ? `.${fraction}` : ""}`;
}

export function formatInteger(value: number | string | undefined): string {
  if (value === undefined || value === null || value === "") return "—";
  const number = Number(value);
  return Number.isFinite(number) ? number.toLocaleString() : String(value);
}

/** Largest annual rate written out; larger ones are shown as a bound. */
export const ANNUAL_RATE_DISPLAY_LIMIT = 10_000;

/**
 * Writes an annual rate given as a ratio (0.25 = 25%). Compounding a short
 * holding period's reward over a year gives astronomically large figures that
 * carry no information, so anything at or above the limit is written as a
 * bound instead of a twelve-digit or exponent-notation percentage.
 */
export function formatAnnualRate(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return "—";
  const percent = ratio * 100;
  if (percent >= ANNUAL_RATE_DISPLAY_LIMIT) return `> ${ANNUAL_RATE_DISPLAY_LIMIT.toLocaleString("en-US")}%`;
  return `${percent.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
}

export function ratioPercent(value: string | number, total: string | number): number {
  try {
    const numerator = BigInt(value);
    const denominator = BigInt(total);
    if (denominator <= 0n || numerator <= 0n) return 0;
    return Number((numerator * 10_000n) / denominator) / 100;
  } catch {
    const denominator = Number(total);
    return denominator > 0 ? Number(value) / denominator * 100 : 0;
  }
}

export function formatDate(unixSeconds?: number): string {
  if (!unixSeconds) return "—";
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  }).format(new Date(unixSeconds * 1000));
}

export function timeAgo(unixSeconds?: number): string {
  if (!unixSeconds) return "—";
  const delta = Math.round(unixSeconds - Date.now() / 1000);
  const abs = Math.abs(delta);
  const formatter = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  if (abs < 60) return formatter.format(delta, "second");
  if (abs < 3600) return formatter.format(Math.round(delta / 60), "minute");
  if (abs < 86_400) return formatter.format(Math.round(delta / 3600), "hour");
  return formatter.format(Math.round(delta / 86_400), "day");
}

export function statusTone(status: string): "positive" | "warning" | "danger" | "neutral" {
  const normalized = status.toLowerCase();
  if (["active", "settled", "final", "ready", "responded"].includes(normalized)) return "positive";
  if (["open", "accepted", "pending", "result_submitted", "refundable"].includes(normalized)) return "warning";
  if (["rejected", "expired", "cancelled", "disputed", "frozen"].includes(normalized)) return "danger";
  return "neutral";
}
