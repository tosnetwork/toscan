import { describe, expect, it } from "vitest";
import { createCsv } from "./csv";

describe("CSV export", () => {
  it("preserves spreadsheet text and safely quotes commas, quotes and newlines", () => {
    expect(createCsv(["Name", "Value"], [["pool, one", 'say "hello"'], ["line\nbreak", null]]))
      .toBe('\uFEFFName,Value\r\n"pool, one","say ""hello"""\r\n"line\nbreak",\r\n');
  });

  it("keeps addresses, hashes and long integers as text in spreadsheets", () => {
    expect(createCsv(["Value"], [
      ["-1:" + "3".repeat(64)], ["+abc/def="], ["=HYPERLINK(\"x\")"], ["@SUM(A1)"], ["\tcmd"],
      ["-9223372036854775808"], ["1152921504606846960"], ["302111000001"], ["0:abcd"], ["12.5"],
    ])).toBe([
      "\uFEFFValue", `'-1:${"3".repeat(64)}`, "'+abc/def=", '"\'=HYPERLINK(""x"")"', "'@SUM(A1)", "'\tcmd",
      "'-9223372036854775808", "'1152921504606846960", "302111000001", "0:abcd", "12.5",
    ].join("\r\n") + "\r\n");
  });

  it("leaves number cells unchanged", () => {
    expect(createCsv(["N"], [[-5], [0], [1.5], [true], [null]])).toBe("\uFEFFN\r\n-5\r\n0\r\n1.5\r\ntrue\r\n\r\n");
  });
});
