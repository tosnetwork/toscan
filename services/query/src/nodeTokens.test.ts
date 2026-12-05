import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { decodeNodeTokenData, decodeNodeTokenPositions } from "./nodeTokens.js";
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
    const db = { pendingAssetAccounts: async () => ["0:owner"], replaceAssetSnapshot } as unknown as ProjectionDb;
    const rpc = new TosRpc({ baseUrl: "http://offline-node" });
    const projector = new Projector(db, rpc, new Metrics(), { sourceUrl: "http://offline-source", pollMs: 1000, batchSize: 16, contractSyncMs: 1000 });
    await (projector as unknown as { syncAssets(): Promise<void> }).syncAssets();
    expect(methods).toContain("getAccountTokens");
    expect(replaceAssetSnapshot).toHaveBeenCalledWith("0:owner", decodeNodeTokenPositions(positions), [], expect.arrayContaining([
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
    const db = { pendingAssetAccounts: async () => ["0:owner"], replaceAssetSnapshot } as unknown as ProjectionDb;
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
    const db = { pendingAssetAccounts: async () => ["0:owner"], replaceAssetSnapshot } as unknown as ProjectionDb;
    const projector = new Projector(db, new TosRpc({ baseUrl: "http://offline-node" }), new Metrics(), { sourceUrl: "http://offline-source", pollMs: 1000, batchSize: 16, contractSyncMs: 1000 });
    await expect((projector as unknown as { syncAssets(): Promise<void> }).syncAssets()).rejects.toThrow("discriminator");
    expect(replaceAssetSnapshot).not.toHaveBeenCalled();
  });

  it("allows the replacement RPC through the production proxy", () => {
    const config = readFileSync("deploy/default.conf.template", "utf8");
    expect(config).toContain("|getAccountTokens|");
  });
});
