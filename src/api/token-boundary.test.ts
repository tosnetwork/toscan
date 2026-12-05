import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const { call } = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("./jsonRpc", async (original) => ({ ...await original<typeof import("./jsonRpc")>(), JsonRpcClient: class { call = call; } }));
import { getAccount, getAssetActivityPage, getAssetHoldersPage, getCollectionItemsPage, getIndexedAsset, getToken } from "./explorer";
import { ExplorerFailure } from "./failure";
import { HttpClient } from "./http";
import { runtime } from "@/stores/runtime";

describe("browser node token boundary", () => {
  beforeEach(() => { runtime.useLive(); });
  afterEach(() => vi.unstubAllGlobals());

  it("normalizes new metadata for the existing token view", async () => {
    call.mockResolvedValue({ "@type": "ext.tokens.tokenMasterData", mintable: true, admin_address: "0:admin", token_content: "content-boc", token_wallet_code: "wallet-boc", total_supply: "100", token_name: "Credit", token_decimals: "6" });
    await expect(getToken("0:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).resolves.toMatchObject({ "@type": "ext.tokens.tokenMasterData", token_name: "Credit", token_decimals: "6" });
    expect(call).toHaveBeenCalledWith("getTokenData", { address: "0:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
  });

  it("reads token positions and rejects a malformed list through the account fallback", async () => {
    let result: unknown = { tokens: [{ token_master: "0:master", token_wallet: "0:wallet", last_lt: "10" }] };
    call.mockImplementation(async (method: string) => {
      if (method === "getAccountTokens") {
        if (result instanceof Error) throw result;
        return result;
      }
      if (method === "getAddressInformation") return { balance: "0" };
      throw new Error("optional data unavailable");
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    await expect(getAccount("0:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")).resolves.toMatchObject({ tokens: [{ token_master: "0:master", token_wallet: "0:wallet", last_lt: "10" }] });
    result = { positions: [] };
    await expect(getAccount("0:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")).rejects.toThrow("tokens is required");
    result = new Error("Token index unavailable");
    await expect(getAccount("0:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")).resolves.toMatchObject({ tokens: [] });
  });

  it("refuses an invalid asset address before asking the index", async () => {
    // The index client binds fetch when the module loads, so watch the client.
    const get = vi.spyOn(HttpClient.prototype, "get");
    for (const load of [
      () => getIndexedAsset("<script>alert(1)</script>"),
      () => getAssetHoldersPage("<script>alert(1)</script>"),
      () => getCollectionItemsPage("garbage"),
      () => getAssetActivityPage(0, 25, "' OR 1=1--"),
    ]) {
      await expect(load()).rejects.toSatisfy((error) => error instanceof ExplorerFailure && error.kind === "invalid");
    }
    expect(get).not.toHaveBeenCalled();
    get.mockRestore();
  });
});
