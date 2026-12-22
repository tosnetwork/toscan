import validate from "virtual:uptime-schema";

export type CellState = "signed" | "missed" | "excused" | "pending" | "not-elected";
export interface UptimeCell {
  sample_id: string;
  state: CellState;
  assessed: boolean;
  elected: boolean | null;
  basis: "signing" | "standby";
  probe: "synced" | "behind" | "unreachable" | "error" | null;
  exception: string | null;
}
export interface UptimeValidator {
  node: string;
  operator_label: string;
  pool: string;
  validator_id: string;
  key_ids: string[];
  adnl_ids: string[];
  role: "seat" | "standby" | "team";
  public_profile: { website: null; description: null; icon: null };
  funding_state: "funded" | "unfunded" | "unknown" | "vacated";
  signing: { credits: number; ratio_to_best: number | null; delinquent: boolean | null; last_signed_sample: string | null; last_signed_at: number | null };
  term_history: { term_id: number; signing_credits: number; signing_assessed: number; signing_counted: number; ratio_to_best: number | null; uptime: UptimeValidator["uptime"] }[];
  events: { kind: "promoted" | "vacated"; election_id: number; at: number }[];
  samples: UptimeCell[];
  uptime: { signed: number; missed: number; excused: number; pending: number; assessed: number; percent: number | null; result: "PASS" | "FAIL" | "PENDING" };
}
export interface UptimeData {
  version: 1;
  network: { global_id: number; zero_state: { workchain: string; shard: string; seqno: string; root_hash: string; file_hash: string } };
  generated_at: number;
  /** Integer 1..100; per-validator verdicts were judged against it. */
  threshold_percent: number;
  terms: { id: number; since: number; until: number }[];
  samples: { id: string; kind: "scheduled" | "handover"; start: number; status: "judged" | "PENDING"; first_seqno?: number; last_seqno?: number }[];
  validators: UptimeValidator[];
}
export const STALE_SECONDS = 6 * 3600;
export const uptimeURL = import.meta.env.VITE_VALIDATORS_UPTIME_URL || "/data/validators-uptime.v1.json";
function checkTotals(row: Pick<UptimeValidator, "samples" | "uptime">, threshold: number): void {
  const assessed = row.samples.filter((c) => c.assessed);
  const signed = assessed.filter((c) => c.state === "signed").length;
  const missed = assessed.filter((c) => c.state === "missed" || c.state === "not-elected").length;
  const pending = assessed.filter((c) => c.state === "pending").length;
  const excused = row.samples.filter((c) => c.state === "excused").length;
  const percent = assessed.length ? Math.round(signed * 10000 / assessed.length) / 100 : null;
  // Integer ceiling, identical to the publisher's rule, so a published verdict is reproduced exactly.
  const required = Math.ceil(threshold * assessed.length / 100);
  const result = !assessed.length ? "PENDING" : signed + pending < required ? "FAIL" : pending ? "PENDING" : "PASS";
  if (row.samples.some((c) => c.state === "excused" && c.assessed) || signed !== row.uptime.signed
    || missed !== row.uptime.missed || pending !== row.uptime.pending || excused !== row.uptime.excused
    || assessed.length !== row.uptime.assessed || percent !== row.uptime.percent || result !== row.uptime.result) {
    throw new Error("Invalid validator uptime file: totals do not match samples.");
  }
}
export function parseUptime(value: unknown, now = Date.now() / 1000): UptimeData {
  if (!validate(value)) throw new Error("Invalid validator uptime file: unsupported version or schema.");
  if (value.generated_at > now + 300) throw new Error("Invalid validator uptime file: publication is in the future.");
  if (now - value.generated_at > STALE_SECONDS) throw new Error("Validator uptime file is stale (older than six hours).");
  const ids = value.samples.map((s) => s.id);
  if (new Set(ids).size !== ids.length || new Set(value.validators.map((v) => v.node)).size !== value.validators.length
    || new Set(value.validators.map((v) => v.validator_id)).size !== value.validators.length
    || value.samples.some((s, i) => s.start > value.generated_at || (i > 0 && s.start < value.samples[i - 1]!.start))) {
    throw new Error("Invalid validator uptime file: duplicate identities or sample order.");
  }
  for (const row of value.validators) {
    if (row.pool !== `-1:${row.validator_id}` || row.samples.length !== ids.length
      || row.samples.some((c, i) => c.sample_id !== ids[i])) throw new Error("Invalid validator uptime file: sample or pool identity differs.");
    checkTotals(row, value.threshold_percent);
    const peak = Math.max(0,...value.validators.map(v=>v.signing.credits));
    const ratio = peak ? Math.round(row.signing.credits * 10000 / peak) / 100 : null;
    if (row.signing.credits > value.samples.filter(s=>s.status === "judged").length || row.signing.ratio_to_best !== ratio) throw new Error("Invalid validator uptime file: signing totals differ.");
    if(row.term_history.length!==value.terms.length) throw new Error("Invalid validator uptime file: term history differs.");
    for(const [i,history] of row.term_history.entries()) {
      const term=value.terms[i]!;
      if(history.term_id!==term.id || term.until<=term.since || (i>0 && term.since<value.terms[i-1]!.until)) throw new Error("Invalid validator uptime file: term interval differs.");
      const cells=row.samples.filter((_c,i)=>value.samples[i]!.start>=term.since && value.samples[i]!.start<term.until);
      checkTotals({samples:cells,uptime:history.uptime},value.threshold_percent);
      const signing=cells.filter(c=>c.basis==="signing" && c.assessed);
      if(history.signing_assessed!==signing.length || history.signing_counted!==signing.filter(c=>c.state==="signed").length) throw new Error("Invalid validator uptime file: term signing differs.");
    }
  }
  return value;
}
export async function fetchUptime(): Promise<UptimeData> {
  const response = await fetch(uptimeURL, { cache: "no-store", signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`Validator uptime file is unavailable (HTTP ${response.status}).`);
  const limit = 8 * 1024 * 1024;
  let text = "";
  if (response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > limit) { await reader.cancel(); throw new Error("Validator uptime file exceeds the size limit."); }
        text += decoder.decode(part.value, { stream: true });
      }
      text += decoder.decode();
    } finally { reader.releaseLock(); }
  } else {
    text = await response.text();
    if (text.length > limit) throw new Error("Validator uptime file exceeds the size limit.");
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("Invalid validator uptime file: not JSON."); }
  return parseUptime(value);
}
export type UptimeSort = "uptime-desc" | "uptime-asc" | "node" | "role";
export function sortValidators(rows: UptimeValidator[], role: string, sort: UptimeSort): UptimeValidator[] {
  return rows.filter((row) => role === "all" || row.role === role).sort((a, b) => {
    if (sort === "node") return a.node.localeCompare(b.node);
    if (sort === "role") return a.role.localeCompare(b.role) || a.node.localeCompare(b.node);
    if (a.uptime.percent === null) return b.uptime.percent === null ? a.node.localeCompare(b.node) : 1;
    if (b.uptime.percent === null) return -1;
    return (sort === "uptime-desc" ? b.uptime.percent - a.uptime.percent : a.uptime.percent - b.uptime.percent) || a.node.localeCompare(b.node);
  });
}
export const cellLabel: Record<CellState, string> = {
  signed: "Signed / available", missed: "Missed", excused: "Excused", pending: "Pending", "not-elected": "Not elected (assessed as missed)",
};
