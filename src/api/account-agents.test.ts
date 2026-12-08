import { expect, it, vi } from "vitest";
import live from "./fixtures/account-agents-multisig.json";
const { call } = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("./jsonRpc", async (original) => ({ ...await original<typeof import("./jsonRpc")>(), JsonRpcClient: class { call = call; } }));
vi.mock("./http", () => ({ HttpClient: class { async get() { return { result: { items: [], total: 0, offset: 0, limit: 50, complete: true } }; } } }));
import { getAccount, listResult } from "./explorer";
import { getPreviewAccount, previewAddress } from "@/data/preview";

const address = "0:a42381f14ff866b8a9bfa6caf9f6d8464f3ccb44c96f6a86a59324d47ace7a0d";

it("reads the node's bare agent array: one capability per multisig owner", async () => {
  call.mockImplementation(async (method: string) => {
    if (method === "getAddressInformation") return { balance: "49995939", state: "active" };
    if (method === "getAccountAgents") return live.result;
    if (method === "getAccountEvents") return { events: [{ event_id: "e", lt: "1", hash: "h" }] };
    if (method === "getAccountTokens") return { tokens: [] };
    if (method === "getAccountNfts") return [];
    return null;
  });
  const account = await getAccount(address);
  expect(account.agents).toHaveLength(3);
  expect(account.agents.map((agent) => agent.agent_id.split(":").at(-1))).toEqual(["0", "1", "2"]);
  expect(account.agents[0]!.constraints_extensions).toMatchObject({ threshold_k: 2, threshold_n: 3 });
  // The wrapped shape still reads; neither list may be undefined.
  expect(account.events).toHaveLength(1);
  expect(account.nfts).toEqual([]);
});

it("turns anything that is not a list into an empty one", () => {
  expect(listResult([{ a: 1 }, null, 3], "agents")).toEqual([{ a: 1 }]);
  expect(listResult({ agents: [{ a: 1 }] }, "agents")).toEqual([{ a: 1 }]);
  for (const value of [undefined, null, {}, { agents: "x" }, "x", 1]) expect(listResult(value, "agents")).toEqual([]);
});

it("keeps the preview's agent count in step with its principal entries", () => {
  const account = getPreviewAccount(previewAddress);
  expect(account.capability?.agent_count).toBe(account.agents.length);
});

it("shows positions under canonical lower-case raw addresses", async () => {
  // The wallet index returns raw addresses in upper case.
  const upper = (n: string) => `0:${n.repeat(64)}`;
  call.mockImplementation(async (method: string) => {
    if (method === "getAddressInformation") return { balance: "1", state: "active" };
    if (method === "getAccountTokens") return { tokens: [{ token_master: upper("A"), token_wallet: upper("B"), last_lt: "2" }] };
    if (method === "getAccountNfts") return { nfts: [{ nft_item: upper("C"), collection: upper("D"), last_lt: "3" }] };
    return [];
  });
  const account = await getAccount(address);
  expect(account.tokens[0]).toMatchObject({ token_master: `0:${"a".repeat(64)}`, token_wallet: `0:${"b".repeat(64)}` });
  expect(account.nfts[0]).toMatchObject({ nft_item: `0:${"c".repeat(64)}`, collection: `0:${"d".repeat(64)}` });
});
