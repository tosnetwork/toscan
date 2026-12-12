import { expect, it, vi } from "vitest";
const { call, list } = vi.hoisted(() => ({ call: vi.fn(), list: vi.fn() }));
vi.mock("./jsonRpc", async (original) => ({ ...await original<typeof import("./jsonRpc")>(), JsonRpcClient: class { call = call; } }));
vi.mock("./http", () => ({ HttpClient: class { get = list; } }));
import { getAccount } from "./explorer";

const address = "-1:3333333333333333333333333333333333333333333333333333333333333333";

it("marks an account's transaction total as a lower bound when the service counted only up to the paging limit", async () => {
  call.mockImplementation(async (method: string) => {
    if (method === "getAddressInformation") return { balance: "1", state: "active" };
    if (method === "getAccountTokens") return { tokens: [] };
    return [];
  });
  list.mockResolvedValue({ ok: true, total: 10_000, total_is_lower_bound: true, offset: 0, limit: 50, result: [] });
  const busy = await getAccount(address);
  expect(busy.indexedTransactionTotal).toBe(10_000);
  expect(busy.indexedTransactionTotalIsLowerBound).toBe(true);

  // An exact count, or a service that does not send the flag, is not a bound.
  list.mockResolvedValue({ ok: true, total: 12, total_is_lower_bound: false, offset: 0, limit: 50, result: [] });
  expect((await getAccount(address)).indexedTransactionTotalIsLowerBound).toBe(false);
  list.mockResolvedValue({ ok: true, total: 12, offset: 0, limit: 50, result: [] });
  const older = await getAccount(address);
  expect(older.indexedTransactionTotal).toBe(12);
  expect(older.indexedTransactionTotalIsLowerBound).toBe(false);
});
