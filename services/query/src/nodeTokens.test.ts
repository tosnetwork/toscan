import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { decodeNodeNftPositions, decodeNodeTokenData, decodeNodeTokenPositions, holdingsIndexGap } from "./nodeTokens.js";
import { Projector } from "./projector.js";
import { ProjectionDb } from "./db.js";
import { Metrics } from "./metrics.js";
import { TosRpc } from "./rpc.js";

const master = {
  "@type": "ext.tokens.tokenMasterData", total_supply: "100", mintable: true, admin_address: "0:admin",
  token_content: "content-boc", token_wallet_code: "wallet-boc", token_name: "Credit", token_symbol: "CR",
  token_decimals: "6", token_metadata_uri: "https://example.invalid/credit.json", token_image: "https://example.invalid/credit.png",
};
const positions = { tokens: [{ token_master: "0:master", token_wallet: "0:wallet", last_lt: "10" }] };

describe("node token boundary", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps validated node positions and metadata in the node's token shape", () => {
    expect(decodeNodeTokenPositions(positions)).toEqual([{ token_master: "0:master", token_wallet: "0:wallet", last_lt: "10" }]);
    expect(decodeNodeTokenPositions({ tokens: [] })).toEqual([]);
    const data = decodeNodeTokenData(master);
    expect(data).toMatchObject({ "@type": "ext.tokens.tokenMasterData", token_name: "Credit", token_symbol: "CR", token_decimals: "6", token_metadata_uri: master.token_metadata_uri, token_image: master.token_image, token_content: "content-boc", token_wallet_code: "wallet-boc" });
  });

  it("refuses malformed node data instead of reporting empty holdings", () => {
    for (const data of [{}, { tokens: null }, { tokens: [{ token_master: "0:master", last_lt: "10" }] }, { tokens: [{ token_master: "", token_wallet: "0:wallet", last_lt: "10" }] }]) {
      expect(() => decodeNodeTokenPositions(data)).toThrow();
    }
    expect(decodeNodeTokenPositions({ tokens: [] })).toEqual([]);
    expect(() => decodeNodeTokenData({ "@type": "ext.tokens.unknownData" })).toThrow("discriminator");
    expect(() => decodeNodeTokenData({ "@type": "ext.tokens.tokenMasterData" })).toThrow("master fields");
    expect(() => decodeNodeTokenData({ ...master, token_decimals: 6 })).toThrow("token_decimals");
  });

  // Answers in the shape the wallet index returns them: an index_state beside
  // the list, and raw addresses in upper-case hex.
  const settled = { complete: true, pending: 0, lost: 0, unverifiable: 0, unfinished_block: false, needs_rebuild: false, parked: 0,
    replay: { masterchain_seqno: 1000, source_seqno: 1000, caught_up: true, replay_ceiling: null, settled: true, initialized: true } };
  const MASTER = `0:${"1A".repeat(32)}`, WALLET = `0:${"2B".repeat(32)}`, ITEM = `0:${"3C".repeat(32)}`, COLLECTION = `0:${"4D".repeat(32)}`;

  it("decodes wallet index answers and lowers their raw addresses", () => {
    const tokens = { "@type": "wallet.accountTokens", index_state: settled, tokens: [{ token_master: MASTER, token_wallet: WALLET, last_lt: "573290000008" }] };
    const nfts = { "@type": "wallet.accountNfts", index_state: settled, nfts: [{ nft_item: ITEM, collection: COLLECTION, last_lt: "573361000001" }, { nft_item: ITEM, collection: null, last_lt: "1" }] };
    expect(decodeNodeTokenPositions(tokens)).toEqual([{ token_master: MASTER.toLowerCase(), token_wallet: WALLET.toLowerCase(), last_lt: "573290000008" }]);
    expect(decodeNodeNftPositions(nfts)).toEqual([
      { nft_item: ITEM.toLowerCase(), collection: COLLECTION.toLowerCase(), last_lt: "573361000001" },
      { nft_item: ITEM.toLowerCase(), collection: null, last_lt: "1" },
    ]);
    expect(holdingsIndexGap(tokens)).toBeNull();
    expect(holdingsIndexGap(nfts)).toBeNull();
    // Only the raw form is case-insensitive; any other text is kept as it is.
    expect(decodeNodeTokenPositions({ tokens: [{ token_master: "EQMixedCase", token_wallet: "0:ABC", last_lt: "1" }] })[0]).toMatchObject({ token_master: "EQMixedCase", token_wallet: "0:ABC" });
  });

  it("refuses a malformed NFT list instead of reporting no items", () => {
    for (const data of [{}, { nfts: null }, { nfts: [{ collection: null, last_lt: "1" }] }, { nfts: [{ nft_item: ITEM, collection: 5, last_lt: "1" }] }, { nfts: [{ nft_item: ITEM, collection: null }] }]) {
      expect(() => decodeNodeNftPositions(data)).toThrow();
    }
    expect(decodeNodeNftPositions({ nfts: [] })).toEqual([]);
  });

  it("takes a list as everything held only from a complete, caught-up index", () => {
    // No index_state: the answer makes no statement and is taken as it is.
    expect(holdingsIndexGap({ tokens: [] })).toBeNull();
    expect(holdingsIndexGap({ index_state: settled, tokens: [] })).toBeNull();
    expect(holdingsIndexGap({ index_state: { ...settled, replay: undefined }, tokens: [] })).toBeNull();
    expect(holdingsIndexGap({ index_state: { ...settled, complete: false, pending: 3, needs_rebuild: true }, tokens: [] })).toBe("complete is not true, pending=3, needs_rebuild");
    expect(holdingsIndexGap({ index_state: { ...settled, complete: undefined }, tokens: [] })).toContain("complete is not true");
    expect(holdingsIndexGap({ index_state: { ...settled, complete: "true" }, tokens: [] })).toContain("complete is not true");
    expect(holdingsIndexGap({ index_state: { ...settled, ownership_complete: false }, tokens: [] })).toBe("ownership is not derived yet");
    expect(holdingsIndexGap({ index_state: { ...settled, replay: { ...settled.replay, caught_up: false } }, tokens: [] })).toBe("replay has not caught up");
    expect(holdingsIndexGap({ index_state: { ...settled, replay: "done" }, tokens: [] })).toBe("index_state.replay is malformed");
    for (const malformed of [null, "complete", [], 1]) expect(holdingsIndexGap({ index_state: malformed, tokens: [] })).toBe("index_state is malformed");
  });

  it("preserves the unchanged NFT data shapes", () => {
    const nft = { "@type": "ext.tokens.nftItemData", index: "1", owner_address: "0:owner" };
    expect(decodeNodeTokenData(nft)).toEqual(nft);
  });

  it("projects real adapter results into the unchanged asset kind and stored payload", async () => {
    const methods: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const method = new URL(String(input)).pathname.slice(1);
      methods.push(method);
      const result = method === "getAccountTokens" ? positions : method === "getAccountNfts" ? { nfts: [] } : master;
      return new Response(JSON.stringify({ result }), { headers: { "content-type": "application/json" } });
    }));
    const replaceAssetSnapshot = vi.fn();
    const db = { pendingAssetAccounts: async () => ["0:owner"], unreadBalances: async () => [], replaceAssetSnapshot } as unknown as ProjectionDb;
    const rpc = new TosRpc({ baseUrl: "http://offline-node" });
    const projector = new Projector(db, rpc, new Metrics(), { sourceUrl: "http://offline-source", pollMs: 1000, batchSize: 16, contractSyncMs: 1000 });
    await (projector as unknown as { syncAssets(): Promise<void> }).syncAssets();
    expect(methods).toContain("getAccountTokens");
    expect(replaceAssetSnapshot).toHaveBeenCalledWith("0:owner", decodeNodeTokenPositions(positions).map((position) => ({ ...position, balance: null })), [], expect.arrayContaining([
      expect.objectContaining({ address: "0:master", kind: "token", data: expect.objectContaining({ token_name: "Credit", token_decimals: "6" }) }),
    ]));
  });

  it("does not overwrite stored holdings when a node returns a list without tokens", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const method = new URL(String(input)).pathname.slice(1);
      const result = method === "getAccountTokens" ? { positions: [] } : method === "getAccountNfts" ? { nfts: [] } : master;
      return new Response(JSON.stringify({ result }));
    }));
    const replaceAssetSnapshot = vi.fn();
    const db = { pendingAssetAccounts: async () => ["0:owner"], unreadBalances: async () => [], replaceAssetSnapshot } as unknown as ProjectionDb;
    const projector = new Projector(db, new TosRpc({ baseUrl: "http://offline-node" }), new Metrics(), { sourceUrl: "http://offline-source", pollMs: 1000, batchSize: 16, contractSyncMs: 1000 });
    await expect((projector as unknown as { syncAssets(): Promise<void> }).syncAssets()).rejects.toThrow("tokens is required");
    expect(replaceAssetSnapshot).not.toHaveBeenCalled();
  });

  it("does not replace cached metadata with an empty payload on an unrecognized master response", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const method = new URL(String(input)).pathname.slice(1);
      const result = method === "getAccountTokens" ? positions : method === "getAccountNfts" ? { nfts: [] } : { ...master, "@type": "ext.tokens.unknownMasterData" };
      return new Response(JSON.stringify({ result }));
    }));
    const replaceAssetSnapshot = vi.fn();
    const db = { pendingAssetAccounts: async () => ["0:owner"], unreadBalances: async () => [], replaceAssetSnapshot } as unknown as ProjectionDb;
    const projector = new Projector(db, new TosRpc({ baseUrl: "http://offline-node" }), new Metrics(), { sourceUrl: "http://offline-source", pollMs: 1000, batchSize: 16, contractSyncMs: 1000 });
    await expect((projector as unknown as { syncAssets(): Promise<void> }).syncAssets()).rejects.toThrow("discriminator");
    expect(replaceAssetSnapshot).not.toHaveBeenCalled();
  });

  it("allows the replacement RPC through the production proxy", () => {
    const config = readFileSync("deploy/default.conf.template", "utf8");
    expect(config).toContain("|getAccountTokens|");
  });
});
