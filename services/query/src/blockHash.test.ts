import { describe, expect, it } from "vitest";
import { blockHashHex } from "./db.js";

const hex = "510f4aba6e1c3910ffaf87958ede80587bbe13140c109d66c3bfb9024164c5cc";
const base64 = "UQ9Kum4cORD/r4eVjt6AWHu+ExQMEJ1mw7+5AkFkxcw=";

describe("a stored block hash read as hex", () => {
  it("reads lower-case hex and the node's base64 as the same hash", () => {
    expect(blockHashHex(hex)).toBe(hex);
    expect(blockHashHex(base64)).toBe(hex);
  });

  it("refuses every other spelling", () => {
    for (const stored of [
      hex.toUpperCase(),
      hex.slice(2),
      // The same bytes with nonzero padding bits.
      "UQ9Kum4cORD/r4eVjt6AWHu+ExQMEJ1mw7+5AkFkxcx=",
      // Unpadded, URL-safe and wrong-length base64.
      base64.slice(0, -1),
      base64.replace("/", "_"),
      "UQ9Kum4cORD/r4eVjt6AWHu+ExQMEJ1mw7+5AkFk",
      "",
    ]) {
      expect(blockHashHex(stored), stored).toBeNull();
    }
  });
});
