import { expect, it } from "vitest";
import live from "./fixtures/wallet-data.json";
import { decodeWalletData } from "./rpc.js";

it("reads a token wallet's balance only for the expected owner and master", () => {
  expect(decodeWalletData(live.result, live.owner, live.master)).toBe("850000000000");
  expect(decodeWalletData(live.result, live.owner.toUpperCase(), live.master.toUpperCase())).toBe("850000000000");
  // Another owner or master: not this position's balance.
  expect(decodeWalletData(live.result, live.master, live.master)).toBeNull();
  expect(decodeWalletData(live.result, live.owner, live.owner)).toBeNull();
  // A failed run, a short stack or a non-numeric balance reads as unknown.
  expect(decodeWalletData({ ...live.result, exit_code: 9 }, live.owner, live.master)).toBeNull();
  expect(decodeWalletData({ ...live.result, stack: live.result.stack.slice(1) }, live.owner, live.master)).toBeNull();
  expect(decodeWalletData({ ...live.result, stack: [...live.result.stack.slice(0, 3), ["num", "-5"]] }, live.owner, live.master)).toBeNull();
  expect(decodeWalletData({ ...live.result, stack: [...live.result.stack.slice(0, 3), ["num", "0x10"]] }, live.owner, live.master)).toBe("16");
  expect(decodeWalletData({ ...live.result, stack: [...live.result.stack.slice(0, 3), ["num", "12345678901234567890123"]] }, live.owner, live.master)).toBe("12345678901234567890123");
});
