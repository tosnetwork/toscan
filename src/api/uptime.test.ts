import { afterEach, describe, expect, it, vi } from "vitest";
import fixture from "@/data/uptime/synthetic.json";
import { cellLabel, fetchUptime, parseUptime, sortValidators, STALE_SECONDS } from "./uptime";
const now = fixture.generated_at;
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
describe("public coordinator uptime", () => {
  it("reads the publisher's synthetic ledger fixture without turning pending into success", () => {
    const value = parseUptime(structuredClone(fixture), now);
    expect(value.validators[0]!.uptime.percent).toBe(50);
    expect(value.validators[2]!.samples[1]!.probe).toBe("synced");
    expect(value.samples.at(-1)!.status).toBe("PENDING");
    expect(value.validators[0]!.uptime.result).toBe("PENDING");
  });
  it.each(["version", "extra", "nested", "cell", "totals", "pool", "order", "future"])("refuses invalid %s", (kind) => {
    const value = structuredClone(fixture);
    if (kind === "version") value.version = 2;
    if (kind === "extra") Object.assign(value, { discord_handle: "private" });
    if (kind === "nested") Object.assign(value.validators[0]!, { email: "private" });
    if (kind === "cell") value.validators[0]!.samples[0]!.state = "healthy";
    if (kind === "totals") value.validators[0]!.uptime.percent = 100;
    if (kind === "pool") value.validators[0]!.pool = `-1:${"e".repeat(64)}`;
    if (kind === "order") value.validators[0]!.samples.reverse();
    if (kind === "future") value.generated_at = now + 301;
    expect(() => parseUptime(value, now)).toThrow(/Invalid validator uptime/);
  });
  it("accepts the block range of a judged sample and refuses a malformed one", () => {
    const value = structuredClone(fixture) as typeof fixture & { samples: { first_seqno?: unknown; last_seqno?: unknown }[] };
    Object.assign(value.samples[0]!, { first_seqno: 1200, last_seqno: 1799 });
    const parsed = parseUptime(structuredClone(value), now);
    expect([parsed.samples[0]!.first_seqno, parsed.samples[0]!.last_seqno]).toEqual([1200, 1799]);
    expect(parsed.samples.at(-1)!.first_seqno).toBeUndefined();
    for (const bad of [0, -1, "1200", 1.5, null]) {
      const broken = structuredClone(value);
      broken.samples[0]!.first_seqno = bad;
      expect(() => parseUptime(broken, now)).toThrow(/Invalid validator uptime/);
    }
    const unknown = structuredClone(value);
    Object.assign(unknown.samples[0]!, { first_block_hash: "x" });
    expect(() => parseUptime(unknown, now)).toThrow(/Invalid validator uptime/);
  });
  it.each([80, 85])("accepts a publication judged at %i percent", (threshold) => {
    const value = structuredClone(fixture);
    value.threshold_percent = threshold;
    expect(parseUptime(value, now).threshold_percent).toBe(threshold);
  });
  it.each([
    ["zero", 0], ["above 100", 101], ["fractional", 80.5], ["string", "80"], ["null", null],
  ])("refuses a %s threshold", (_kind, threshold) => {
    const value: Record<string, unknown> = structuredClone(fixture);
    value.threshold_percent = threshold;
    expect(() => parseUptime(value, now)).toThrow(/Invalid validator uptime/);
  });
  it("refuses a publication without a threshold", () => {
    const value: Record<string, unknown> = structuredClone(fixture);
    delete value.threshold_percent;
    expect(() => parseUptime(value, now)).toThrow(/Invalid validator uptime/);
  });
  it("checks every verdict against the published threshold, not a fixed one", () => {
    // ext-01 signs 3 of 4 judged samples (75%): PASS at 75, FAIL at 80 or 85.
    function judged(threshold: number, result: "PASS" | "FAIL") {
      const value = structuredClone(fixture);
      value.threshold_percent = threshold;
      for (const sample of value.samples) sample.status = "judged";
      const row = value.validators[0]!;
      row.samples[2]!.state = "signed";
      row.samples[3]!.state = "missed";
      const uptime = { ...row.uptime, signed: 3, missed: 1, pending: 0, percent: 75, result };
      row.uptime = uptime;
      row.term_history[0]!.uptime = { ...uptime };
      row.term_history[0]!.signing_counted = row.samples.filter((c) => c.basis === "signing" && c.assessed && c.state === "signed").length;
      return value;
    }
    expect(parseUptime(judged(75, "PASS"), now).validators[0]!.uptime.result).toBe("PASS");
    expect(parseUptime(judged(80, "FAIL"), now).validators[0]!.uptime.result).toBe("FAIL");
    expect(parseUptime(judged(85, "FAIL"), now).validators[0]!.uptime.result).toBe("FAIL");
    expect(() => parseUptime(judged(80, "PASS"), now)).toThrow(/totals do not match/);
    expect(() => parseUptime(judged(75, "FAIL"), now)).toThrow(/totals do not match/);
  });
  it("refuses stale publication, including a file that became stale in the browser", () => {
    expect(() => parseUptime(fixture, now + STALE_SECONDS)).not.toThrow();
    expect(() => parseUptime(fixture, now + STALE_SECONDS + 1)).toThrow(/stale/);
  });
  it("sorts both directions and filters roles without mutating input", () => {
    const value = parseUptime(fixture, now);
    expect(sortValidators(value.validators, "all", "uptime-desc").map((v) => v.node)).toEqual(["ext-01", "sb-03", "ext-02"]);
    expect(sortValidators(value.validators, "all", "uptime-asc")[0]!.node).toBe("ext-02");
    expect(sortValidators(value.validators, "standby", "node").map((v) => v.node)).toEqual(["sb-03"]);
    expect(value.validators.map((v) => v.node)).toEqual(["ext-01", "ext-02", "sb-03"]);
  });
  it("names every state explicitly, including non-election as missed", () => {
    expect(Object.keys(cellLabel).sort()).toEqual(["excused", "missed", "not-elected", "pending", "signed"]);
    expect(cellLabel["not-elected"]).toContain("missed");
  });
  it("shows missing, invalid and stale files as errors instead of preview data", async () => {
    const mock = vi.fn(); vi.stubGlobal("fetch", mock);
    mock.mockResolvedValueOnce({ ok: false, status: 404 });
    await expect(fetchUptime()).rejects.toThrow(/unavailable.*404/);
    mock.mockResolvedValueOnce({ ok: true, text: async () => "<html>" });
    await expect(fetchUptime()).rejects.toThrow(/not JSON/);
    vi.useFakeTimers(); vi.setSystemTime(new Date((now + STALE_SECONDS + 1) * 1000));
    mock.mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify(fixture) });
    await expect(fetchUptime()).rejects.toThrow(/stale/);
  });
});
