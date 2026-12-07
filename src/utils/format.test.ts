import { describe, expect, it } from "vitest";
import { compact, formatAnnualRate, formatTos, ratioPercent, statusTone } from "./format";

describe("format helpers", () => {
  it("formats base units without losing bigint precision", () => {
    expect(formatTos("2847350000000")).toBe("2,847.35");
    expect(ratioPercent("90071992547409930", "180143985094819860")).toBe(50);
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
