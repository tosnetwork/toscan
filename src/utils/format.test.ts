import { describe, expect, it } from "vitest";
import { compact, formatAnnualRate, formatDate, formatTokenUnits, formatTos, ratioPercent, statusTone } from "./format";

describe("format helpers", () => {
  it("formats base units without losing bigint precision", () => {
    expect(formatTos("2847350000000")).toBe("2,847.35");
    expect(ratioPercent("90071992547409930", "180143985094819860")).toBe(50);
  });

  it("shows exact fees at full precision and never shortens a nonzero amount to zero", () => {
    // Fees taken from live transactions.
    expect(formatTos("767000", 9)).toBe("0.000767");
    expect(formatTos("24595018", 9)).toBe("0.024595018");
    expect(formatTos("24595018")).toBe("0.0245");
    expect(formatTos("50000")).toBe("<0.0001");
    expect(formatTos("1", 9)).toBe("0.000000001");
    expect(formatTos("0")).toBe("0");
    expect(formatTos("1000000000", 0)).toBe("1");
    expect(formatTos("5", 0)).toBe("<1");
  });

  it("states token supplies exactly in whole units", () => {
    // Supplies of the testnet's test tokens (9, 6 and 0 decimals).
    expect(formatTokenUnits("1242500000001", "9")).toBe("1,242.500000001");
    expect(formatTokenUnits("6344550000", "6")).toBe("6,344.55");
    expect(formatTokenUnits("1083", "0")).toBe("1,083");
    expect(formatTokenUnits("0", 9)).toBe("0");
    expect(formatTokenUnits("5", 18)).toBe("0.000000000000000005");
    // Far above Number.MAX_SAFE_INTEGER: every digit must survive.
    expect(formatTokenUnits("9007199254740993000000001", "9")).toBe("9,007,199,254,740,993.000000001");
    for (const decimals of [undefined, "", "x", "-1", "256", "1.5", 256]) expect(formatTokenUnits("1", decimals)).toBeNull();
    for (const raw of [undefined, "", "-1", "1.5", "abc"]) expect(formatTokenUnits(raw, "9")).toBeNull();
  });

  it("names the time zone of a timestamp", () => {
    // Whatever the runner's zone (including offsets such as GMT+5:30), the
    // formatted time ends with that zone's name for the same instant.
    const instant = 1796719457;
    const zone = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" })
      .formatToParts(new Date(instant * 1000)).find((part) => part.type === "timeZoneName")?.value;
    expect(zone).toBeTruthy();
    expect(formatDate(instant)).toMatch(/2026, \d\d:\d\d:17 [AP]M /);
    expect(formatDate(instant).endsWith(` ${zone}`)).toBe(true);
  });

  it("keeps short identities intact and compacts long ones", () => {
    expect(compact("abc")).toBe("abc");
    expect(compact("0:1234567890abcdef", 4, 3)).toBe("0:12…def");
  });

  it("maps execution states to consistent semantic tones", () => {
    expect(statusTone("settled")).toBe("positive");
    expect(statusTone("result_submitted")).toBe("warning");
    expect(statusTone("disputed")).toBe("danger");
  });

  it("writes annual rates as percentages and bounds the astronomically large ones", () => {
    expect(formatAnnualRate(0.2282)).toBe("22.82%");
    expect(formatAnnualRate(23.1063)).toBe("2,310.63%");
    expect(formatAnnualRate(99.9999)).toBe("9,999.99%");
    // Compounding a six-hour testnet reward over a year: 9e11 % and 7e23 %.
    expect(formatAnnualRate(9_045_431_711.3164)).toBe("> 10,000%");
    expect(formatAnnualRate(7.055e21)).toBe("> 10,000%");
    expect(formatAnnualRate(100)).toBe("> 10,000%");
    expect(formatAnnualRate(0)).toBe("0.00%");
    for (const missing of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) expect(formatAnnualRate(missing)).toBe("—");
  });
});
