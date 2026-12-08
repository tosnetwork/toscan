import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { TosRpc, TosRpcError, WalletIndexUnavailable, walletIndexFromEnv } from "./rpc.js";
import { isMissingConfigParam, isWalletIndexDisabled } from "./projector.js";

const account = "ab".repeat(32);

function response(result: unknown): Response {
  return new Response(JSON.stringify({ ok: true, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("PostgreSQL projector RPC", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses the account cursor and ignores shard zerostates", async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const method = new URL(String(input)).pathname.slice(1);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ method, body });
      if (method === "shards") {
        return response({
          shards: [{ workchain: 0, shard: "9223372036854775808", seqno: 0, root_hash: "zero", file_hash: "zero" }],
        });
      }
      if (method === "getBlockHeader") return response({ gen_utime: 1_700_000_001 });
      if (method === "getBlockTransactionsExt") {
        if (body.after_lt) {
          return response({
            incomplete: false,
            transactions: [{ account, lt: "11", hash: "tx-2", utime: 1_700_000_001, fee: "2", in_msg_hash: "msg-2",
              transaction_type: "ordinary", aborted: false, compute: { skipped: false, success: true, exit_code: 0 },
              action: { success: true }, in_msg: { hash: "msg-2", kind: "internal" }, out_msgs: [] }],
          });
        }
        return response({
          id: { workchain: -1, shard: "-9223372036854775808", seqno: 1, root_hash: "root", file_hash: "file" },
          incomplete: true,
          transactions: [{ account, lt: "10", hash: "tx-1", utime: 1_700_000_001, fee: "1", in_msg_hash: "msg-1" }],
        });
      }
      throw new Error(`unexpected method ${method}`);
    }));

    const rpc = new TosRpc({ baseUrl: "http://node" });
    const bundle = await rpc.masterchainBundle("-9223372036854775808", 1);

    expect(bundle.blocks).toHaveLength(1);
    expect(bundle.blocks[0]?.transactions).toHaveLength(2);
    expect(bundle.blocks[0]?.transactions[0]?.account).toBe(`-1:${account}`);
    expect(bundle.blocks[0]?.transactions[1]?.details).toMatchObject({
      transaction_type: "ordinary", aborted: false, compute: { success: true, exit_code: 0 },
      in_msg: { hash: "msg-2" },
    });
    const secondPage = calls.find((call) => call.method === "getBlockTransactionsExt" && call.body.after_lt);
    expect(secondPage?.body).toMatchObject({ after_lt: "10", after_account: account });
    expect(calls.filter((call) => call.method === "getBlockHeader")).toHaveLength(1);
  });

  it("reads node-verified asset positions and metadata", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const method = new URL(String(input)).pathname.slice(1);
      if (method === "getAccountTokens") return response({ tokens: [{ token_master: "0:master", token_wallet: "0:wallet", last_lt: "10" }] });
      if (method === "getAccountNfts") return response({ nfts: [{ nft_item: "0:item", collection: null, last_lt: "11" }] });
      if (method === "getTokenData") return response({ "@type": "ext.tokens.tokenMasterData", mintable: true, admin_address: "0:admin", token_content: "content-boc", token_wallet_code: "wallet-boc", total_supply: "100", token_name: "Credit", token_decimals: "6" });
      throw new Error(`unexpected method ${method}`);
    }));
    const rpc = new TosRpc({ baseUrl: "http://node" });
    await expect(rpc.accountTokens("0:owner")).resolves.toEqual([{ token_master: "0:master", token_wallet: "0:wallet", last_lt: "10" }]);
    await expect(rpc.accountNfts("0:owner")).resolves.toHaveLength(1);
    await expect(rpc.tokenData("0:master")).resolves.toMatchObject({ "@type": "ext.tokens.tokenMasterData", token_name: "Credit", token_decimals: "6" });
  });
});

describe("RPC backpressure", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  it("spaces concurrent requests and retries HTTP 429 within a bounded budget", async () => {
    vi.useFakeTimers();
    const times: number[] = [];
    const fetcher = vi.fn(async () => { times.push(Date.now()); return response({}); });
    vi.stubGlobal("fetch", fetcher);
    const rpc = new TosRpc({ baseUrl: "http://node", requestsPerSecond: 40 });
    const pending = Promise.all([rpc.call("a"), rpc.call("b"), rpc.call("c")]);
    await vi.runAllTimersAsync(); await pending;
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(25);
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(25);
    fetcher.mockImplementation(async () => new Response("Too many requests", { status: 429 }));
    const failure = rpc.call("limited").catch((error: Error) => error.message);
    await vi.runAllTimersAsync(); expect(await failure).toContain("(429)");
    expect(fetcher).toHaveBeenCalledTimes(7);
    fetcher.mockImplementation(async () => new Response(JSON.stringify({ error: "node unavailable" }), { status: 503 }));
    const noRetry = rpc.call("unavailable").catch((error: Error) => error.message);
    await vi.runAllTimersAsync(); expect(await noRetry).toContain("(503)");
    expect(fetcher).toHaveBeenCalledTimes(8);
  });
});

describe("block attribution boundary", () => {
  it("retains creator/protocol metadata only from the same full block id",async()=>{
    const id={workchain:-1,shard:"-9223372036854775808",seqno:1,root_hash:"root",file_hash:"file"};
    let mismatched=false;
    vi.stubGlobal("fetch",vi.fn(async(input:string|URL|Request)=>{
      const method=new URL(String(input)).pathname.slice(1);
      if(method==="shards")return response({shards:[]});
      if(method==="getBlockTransactionsExt")return response({id,incomplete:false,transactions:[]});
      if(method==="getBlockHeader")return response({id:{...id,root_hash:mismatched?"other":"root"},gen_utime:1700000001,created_by:"a".repeat(64),gen_software:{version:16,capabilities:"3"}});
      throw new Error("unexpected method");
    }));
    const rpc=new TosRpc({baseUrl:"http://node"});
    expect((await rpc.masterchainBundle(id.shard,1)).blocks[0]).toMatchObject({creator_id:"a".repeat(64),software_version:16,software_capabilities:"3"});
    mismatched=true;
    await expect(rpc.masterchainBundle(id.shard,1)).rejects.toThrow(/identity differs/);
  });
});

async function masterchainBlock(){
 const {beginCell}=await import("@ton/core");const {createHash}=await import("node:crypto");
 const empty=beginCell().endCell(),creator="a".repeat(64);
 const info=beginCell().storeUint(0x9bc7a987,32).storeUint(0,32).storeBit(false).storeUint(0,7).storeUint(1,8)
 .storeUint(2,32).storeUint(0,32).storeUint(0,2).storeUint(0,6).storeInt(-1,32).storeUint(0,64)
 .storeUint(1700000000,32).storeUint(0,128).storeUint(0,32).storeUint(1,32).storeUint(1,32).storeUint(1,32)
 .storeUint(0xc4,8).storeUint(16,32).storeUint(123,64).storeRef(empty).endCell();
 const extra=beginCell().storeUint(0x4a33f6fd,32).storeBuffer(Buffer.alloc(32)).storeBuffer(Buffer.from(creator,"hex")).storeBit(false).storeRef(empty).storeRef(empty).storeRef(empty).endCell();
 const root=beginCell().storeUint(0x11ef55aa,32).storeInt(2,32).storeRef(info).storeRef(empty).storeRef(empty).storeRef(extra).endCell(),bytes=root.toBoc();
 const id={workchain:-1,shard:"-9223372036854775808",seqno:2,root_hash:root.hash().toString("hex"),file_hash:createHash("sha256").update(bytes).digest("hex")};
 return {empty,creator,bytes,id};
}

it("attributes a switching block to the pre-state stable validator id, not its PQ key id",async()=>{
 const {empty,creator,bytes,id}=await masterchainBlock();
 const calls:Record<string,unknown>[]=[];
 vi.stubGlobal("fetch",vi.fn(async(input:string|URL|Request,init?:RequestInit)=>{
  const method=new URL(String(input)).pathname.slice(1),body=JSON.parse(String(init?.body));calls.push({method,...body});
  if(method==="shards")return response({shards:[]});
  if(method==="getBlockTransactionsExt")return response({id,incomplete:false,transactions:[]});
  if(method==="getBlockHeader")return response({id,gen_utime:1700000000});
  if(method==="lookupBlock")return response({...id,seqno:body.seqno});
  if(method==="getConfigParam")return response({config:{bytes:empty.toBoc().toString("base64")},validator_set:{validators:[{validator_id:creator,key_id:"b".repeat(64)}]}});
  throw new Error("Unexpected method");
 }));
 const rpc=new TosRpc({baseUrl:"http://node",blockReader:async()=>bytes});
 expect((await rpc.masterchainBundle(id.shard,2)).blocks[0]).toMatchObject({attribution_status:"unavailable",creator_id:null});
 expect(await rpc.attributeBlock(id)).toMatchObject({attribution_status:"available",creator_id:creator,software_version:16,software_capabilities:"123",production_set_hash:empty.hash().toString("hex")});
 expect(calls.find(c=>c.method==="getConfigParam")).toMatchObject({param:34,seqno:1});
});

describe("pre-state retention",()=>{
 const DAY=86_400;
 const pruned="getConfigParam failed: [Error : 602 : cannot load state for (-1,8000000000000000,1)]";
 async function attempt(failures:Record<string,string|undefined>,age:number){
  const {bytes,id,empty,creator}=await masterchainBlock();
  const lookups:number[]=[];
  vi.stubGlobal("fetch",vi.fn(async(input:string|URL|Request,init?:RequestInit)=>{
   const method=new URL(String(input)).pathname.slice(1),body=JSON.parse(String(init?.body));
   const key=method==="lookupBlock"?`lookupBlock@${body.seqno===id.seqno?"target":"previous"}#${lookups.push(body.seqno)}`:method;
   const failure=failures[key]??failures[method];
   if(failure)return new Response(JSON.stringify({ok:false,error:failure}),{status:200});
   if(method==="lookupBlock")return response({...id,seqno:body.seqno});
   if(method==="getConfigParam")return response({config:{bytes:empty.toBoc().toString("base64")},validator_set:{validators:[{validator_id:creator,key_id:"b".repeat(64)}]}});
   throw new Error("Unexpected method");
  }));
  // The block reader returns the block whose own time is 1700000000.
  return new TosRpc({baseUrl:"http://node",blockReader:async()=>bytes,clock:()=>1700000000+age}).attributeBlock({...id,gen_utime:1700000000});
 }
 it("marks a state that cannot be loaded for an old block as not retained",async()=>{
  expect(await attempt({getConfigParam:pruned},DAY)).toMatchObject({attribution_status:"unavailable",state_not_retained:true});
 });
 it.each([
  ["the same failure for a recent block",{getConfigParam:pruned},3600],
  ["a block the node cannot find yet",{getConfigParam:"getConfigParam failed: lookupBlock: [Error : 651 : cannot find block (-1,8000000000000000,1)]"},DAY],
  ["a node timeout",{getConfigParam:"getBlockHeader: lookupBlock: [Error : -503 : timeout]"},DAY],
  ["another 602 error",{getConfigParam:"getConfigParam failed: [Error : 602 : bad parameter]"},DAY],
  ["the target block's own lookup",{"lookupBlock@target#3":"lookupBlock: [Error : 602 : cannot load state for (-1,8000000000000000,2)]"},DAY],
  ["the previous block's lookup",{"lookupBlock@previous#1":"lookupBlock: [Error : 602 : cannot load state for (-1,8000000000000000,1)]"},DAY],
 ])("keeps the normal retry for %s",async(_name,failures,age)=>{
  const result=await attempt(failures,age);
  expect(result).toMatchObject({attribution_status:"unavailable",creator_id:null});
  expect(result.state_not_retained).toBeUndefined();
 });
 it("attributes a block once a node that was not ready catches up",async()=>{
  expect((await attempt({getConfigParam:"getConfigParam failed: lookupBlock: [Error : 651 : cannot find block (-1,8000000000000000,1)]"},DAY)).state_not_retained).toBeUndefined();
  expect(await attempt({},DAY)).toMatchObject({attribution_status:"available"});
 });
});

it.each([{created_by:"invalid"},{created_by:{toString:{}}},{gen_software:{version:16,capabilities:{toString:{}}}},{gen_software:"invalid"}])("drops invalid optional metadata without refusing the RPC block: %j",async(metadata)=>{
 const id={workchain:-1,shard:"-9223372036854775808",seqno:1,root_hash:"r",file_hash:"f"};
 vi.stubGlobal("fetch",vi.fn(async(input:string|URL|Request)=>{
  const method=new URL(String(input)).pathname.slice(1);
  return response(method==="shards"?{shards:[]}:method==="getBlockHeader"?{id,gen_utime:1,...metadata}:{id,incomplete:false,transactions:[]});
 }));
 const result=await new TosRpc({baseUrl:"http://node",blockReader:async()=>Buffer.from("invalid")}).masterchainBundle(id.shard,1);
 expect(result.blocks[0]).toMatchObject({attribution_status:"invalid",creator_id:null,gen_utime:1});
});

describe("typed node errors", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  // Bodies as the testnet node's JSON-RPC returns them.
  const typed = (code: number, message: string, reason: string, retryable = false) =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message, data: { schema_version: 1, reason, retryable } } }), { status: 200 });

  it("keeps the code and reason of a JSON-RPC error object", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const method = new URL(String(input)).pathname.slice(1);
      if (method === "getConfigParam") return typed(-32004, "config param 36 not found", "CONFIG_PARAM_ABSENT");
      if (method === "getAccountTokens") return typed(-32601, "wallet index disabled on this node", "METHOD_NOT_FOUND");
      return typed(-32603, "config param 36 not found", "UPSTREAM_UNAVAILABLE", true);
    }));
    const rpc = new TosRpc({ baseUrl: "http://node" });
    const absent = await rpc.call("getConfigParam", { param: 36 }).catch((error: unknown) => error);
    expect(absent).toBeInstanceOf(TosRpcError);
    expect(absent).toMatchObject({ status: 200, code: -32004, errorInfo: { reason: "CONFIG_PARAM_ABSENT", retryable: false } });
    expect(isMissingConfigParam(absent, 36)).toBe(true);
    expect(isWalletIndexDisabled(await rpc.accountTokens("-1:aa").catch((error: unknown) => error))).toBe(true);
    // Text matching an absence does not override a retryable upstream failure.
    const upstream = await rpc.call("other").catch((error: unknown) => error);
    expect(upstream).toMatchObject({ code: -32603, errorInfo: { reason: "UPSTREAM_UNAVAILABLE", retryable: true } });
  });
});


describe("wallet index upstream", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const settled = { complete: true, pending: 0, lost: 0, unverifiable: 0, unfinished_block: false, needs_rebuild: false, parked: 0,
    replay: { masterchain_seqno: 7, source_seqno: 7, caught_up: true, replay_ceiling: null, settled: true, initialized: true } };
  const MASTER = `0:${"1A".repeat(32)}`, WALLET = `0:${"2B".repeat(32)}`, ITEM = `0:${"3C".repeat(32)}`, COLLECTION = `0:${"4D".repeat(32)}`;
  const tokenAnswer = (index_state: unknown = settled) => ({ "@type": "wallet.accountTokens", index_state, tokens: [{ token_master: MASTER, token_wallet: WALLET, last_lt: "573290000008" }] });
  const nftAnswer = (index_state: unknown = settled) => ({ "@type": "wallet.accountNfts", index_state, nfts: [{ nft_item: ITEM, collection: COLLECTION, last_lt: "573361000001" }] });
  const master = { "@type": "ext.tokens.tokenMasterData", mintable: true, admin_address: "0:admin", token_content: "c", token_wallet_code: "w", total_supply: "1" };
  // Every request, with the origin it went to and the key it carried.
  const record = (answer: (origin: string, method: string) => Response | Promise<Response>) => {
    const seen: Array<{ origin: string; method: string; key: string | null }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input)), method = url.pathname.split("/").pop() ?? "";
      seen.push({ origin: `${url.origin}${url.pathname.slice(0, -method.length - 1)}`, method, key: new Headers(init?.headers).get("x-api-key") });
      return answer(url.origin, method);
    }));
    return seen;
  };
  const healthy = (_origin: string, method: string) => response(
    method === "getAccountTokens" ? tokenAnswer() : method === "getAccountNfts" ? nftAnswer()
      : method === "getTokenData" ? master : { last: { seqno: 7 } });
  const all = async (rpc: TosRpc) => {
    await rpc.accountTokens("0:owner"); await rpc.accountNfts("0:owner"); await rpc.tokenData("0:master"); await rpc.masterchainInfo();
  };

  it("reads every method from the node when no wallet upstream is configured", async () => {
    expect(walletIndexFromEnv({})).toBeUndefined();
    expect(walletIndexFromEnv({ TOS_WALLET_RPC_UPSTREAM: "", TOS_WALLET_RPC_API_KEY: "unused" })).toBeUndefined();
    expect(walletIndexFromEnv({ TOS_WALLET_RPC_UPSTREAM: "   " })).toBeUndefined();
    const seen = record(healthy);
    await all(new TosRpc({ baseUrl: "http://node", apiKey: "node-key", walletIndex: walletIndexFromEnv({}) }));
    expect(seen).toEqual(["getAccountTokens", "getAccountNfts", "getTokenData", "getMasterchainInfo"]
      .map((method) => ({ origin: "http://node", method, key: "node-key" })));
  });

  it("sends only the wallet index methods to the wallet upstream, with its own key", async () => {
    const seen = record(healthy);
    // One trailing slash is the same origin and is normalised away.
    const walletIndex = walletIndexFromEnv({ TOS_WALLET_RPC_UPSTREAM: " http://wallet:9/ ", TOS_WALLET_RPC_API_KEY: "wallet-key" });
    expect(walletIndex).toEqual({ baseUrl: "http://wallet:9", apiKey: "wallet-key" });
    expect(walletIndexFromEnv({ TOS_WALLET_RPC_UPSTREAM: "https://[::1]:9" })).toEqual({ baseUrl: "https://[::1]:9" });
    const rpc = new TosRpc({ baseUrl: "http://node", apiKey: "node-key", walletIndex });
    await all(rpc);
    for (const method of ["getAccountEvents", "getAccountEvent", "getAccountAgents", "getAddressInformation"]) await rpc.call(method, { address: "0:owner" });
    expect(seen).toEqual([
      { origin: "http://wallet:9", method: "getAccountTokens", key: "wallet-key" },
      { origin: "http://wallet:9", method: "getAccountNfts", key: "wallet-key" },
      { origin: "http://node", method: "getTokenData", key: "node-key" },
      { origin: "http://node", method: "getMasterchainInfo", key: "node-key" },
      { origin: "http://wallet:9", method: "getAccountEvents", key: "wallet-key" },
      // Nothing here reads a single event, so that method is not routed.
      { origin: "http://node", method: "getAccountEvent", key: "node-key" },
      { origin: "http://node", method: "getAccountAgents", key: "node-key" },
      { origin: "http://node", method: "getAddressInformation", key: "node-key" },
    ]);
  });

  it("never sends the node's key to a wallet upstream that has none", async () => {
    const seen = record(healthy);
    const walletIndex = walletIndexFromEnv({ TOS_WALLET_RPC_UPSTREAM: "http://wallet" });
    expect(walletIndex).toEqual({ baseUrl: "http://wallet" });
    await all(new TosRpc({ baseUrl: "http://node", apiKey: "node-key", walletIndex }));
    expect(seen.filter((call) => call.origin === "http://wallet").map((call) => call.key)).toEqual([null, null]);
    expect(seen.filter((call) => call.origin === "http://node").map((call) => call.key)).toEqual(["node-key", "node-key"]);
  });

  it("refuses a wallet upstream that is not a bare http or https origin", () => {
    for (const value of ["wallet:9", "ftp://wallet", "http://user:secret@wallet", "http://wallet/?key=1", "http://wallet/#x", "http://wallet?key=1", "not a url",
      "http://wallet/rpc", "http://wallet:9/rpc/", "http://wallet//", "http://wallet/.", "http://wall et", "http://"]) {
      expect(() => walletIndexFromEnv({ TOS_WALLET_RPC_UPSTREAM: value }), value).toThrow("TOS_WALLET_RPC_UPSTREAM");
    }
  });

  // Real HTTP on loopback: mocked fetch cannot show what a redirect does.
  describe("redirects", () => {
    const servers: Server[] = [];
    afterEach(async () => { await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }))); });
    const listen = async (handle: (path: string, headers: IncomingHttpHeaders) => { status: number; headers?: Record<string, string>; body?: unknown }) => {
      const requests: Array<{ path: string; key: string | undefined }> = [];
      const server = createServer((req, res) => {
        req.resume();
        requests.push({ path: req.url ?? "", key: req.headers["x-api-key"] as string | undefined });
        const answer = handle(req.url ?? "", req.headers);
        res.writeHead(answer.status, { "content-type": "application/json", ...answer.headers });
        res.end(answer.body === undefined ? "" : JSON.stringify(answer.body));
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing listener");
      return { origin: `http://127.0.0.1:${address.port}`, requests };
    };
    const emptyHoldings = (path: string) => ({ status: 200, body: { ok: true, result: path === "/getAccountNfts" ? { nfts: [] } : path === "/getMasterchainInfo" ? { last: { seqno: 7 } } : { tokens: [] } } });

    it("never follows a wallet upstream redirect, to the node or anywhere else, and sends its key nowhere", async () => {
      const node = await listen(emptyHoldings);
      const elsewhere = await listen(emptyHoldings);
      for (const status of [301, 302, 303, 307, 308]) {
        for (const target of [node, elsewhere]) {
          const wallet = await listen((path) => ({ status, headers: { location: `${target.origin}${path}` } }));
          const rpc = new TosRpc({ baseUrl: node.origin, apiKey: "node-key", walletIndex: { baseUrl: wallet.origin, apiKey: "wallet-key" } });
          for (const read of [() => rpc.accountTokens("0:owner"), () => rpc.accountNfts("0:owner")]) {
            const error = await read().catch((reason: unknown) => reason);
            expect(error, `status ${status}`).toBeInstanceOf(WalletIndexUnavailable);
            expect(error).toMatchObject({ kind: "unreachable" });
          }
          await expect(rpc.call("getAccountEvents", { address: "0:owner" })).rejects.toThrow();
          expect(wallet.requests.map((request) => request.key)).toEqual(["wallet-key", "wallet-key", "wallet-key"]);
        }
      }
      expect(node.requests).toEqual([]);
      expect(elsewhere.requests).toEqual([]);
    });

    it("never follows a node redirect either", async () => {
      const elsewhere = await listen(emptyHoldings);
      const node = await listen((path) => ({ status: 307, headers: { location: `${elsewhere.origin}${path}` } }));
      const rpc = new TosRpc({ baseUrl: node.origin, apiKey: "node-key" });
      await expect(rpc.masterchainInfo()).rejects.toThrow();
      await expect(rpc.accountTokens("0:owner")).rejects.toThrow();
      expect(node.requests).toHaveLength(2);
      expect(elsewhere.requests).toEqual([]);
    });

    it("still reads both upstreams directly over real HTTP", async () => {
      const node = await listen(emptyHoldings);
      const wallet = await listen(emptyHoldings);
      const rpc = new TosRpc({ baseUrl: node.origin, apiKey: "node-key", walletIndex: { baseUrl: wallet.origin, apiKey: "wallet-key" } });
      await expect(rpc.accountTokens("0:owner")).resolves.toEqual([]);
      await expect(rpc.masterchainInfo()).resolves.toEqual({ last: { seqno: 7 } });
      expect(wallet.requests).toEqual([{ path: "/getAccountTokens", key: "wallet-key" }]);
      expect(node.requests).toEqual([{ path: "/getMasterchainInfo", key: "node-key" }]);
    });
  });

  it("decodes the wallet index answer and lowers its upper-case raw addresses", async () => {
    record(healthy);
    const rpc = new TosRpc({ baseUrl: "http://node", walletIndex: { baseUrl: "http://wallet" } });
    await expect(rpc.accountTokens("0:owner")).resolves.toEqual([{ token_master: MASTER.toLowerCase(), token_wallet: WALLET.toLowerCase(), last_lt: "573290000008" }]);
    await expect(rpc.accountNfts("0:owner")).resolves.toEqual([{ nft_item: ITEM.toLowerCase(), collection: COLLECTION.toLowerCase(), last_lt: "573361000001" }]);
  });

  it("reports any failure of the wallet upstream as holdings being unavailable, and keeps reading the node", async () => {
    const failures: Array<() => Response | Promise<Response>> = [
      () => { throw new TypeError("fetch failed"); },
      () => new Response("bad gateway", { status: 502 }),
      () => new Response(JSON.stringify({ ok: false, error: "internal" }), { status: 500 }),
      () => new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32601, message: "wallet index disabled on this node", data: { schema_version: 1, reason: "METHOD_NOT_FOUND", retryable: false } } }), { status: 200 }),
      () => response({ "@type": "wallet.accountTokens", index_state: settled }),
    ];
    for (const fail of failures) {
      record((origin, method) => origin === "http://wallet" ? fail() : healthy(origin, method));
      const rpc = new TosRpc({ baseUrl: "http://node", walletIndex: { baseUrl: "http://wallet" } });
      for (const read of [() => rpc.accountTokens("0:owner"), () => rpc.accountNfts("0:owner")]) {
        const error = await read().catch((reason: unknown) => reason);
        expect(error).toBeInstanceOf(WalletIndexUnavailable);
        expect(error).toMatchObject({ kind: "unreachable" });
        expect((error as Error).cause).toBeInstanceOf(Error);
        expect(isWalletIndexDisabled(error)).toBe(false);
      }
      await expect(rpc.tokenData("0:master")).resolves.toMatchObject({ "@type": "ext.tokens.tokenMasterData" });
      await expect(rpc.masterchainInfo()).resolves.toEqual({ last: { seqno: 7 } });
    }
  });

  it("gives up on a wallet upstream that does not answer within the client timeout", async () => {
    vi.stubGlobal("fetch", vi.fn((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
    })));
    const rpc = new TosRpc({ baseUrl: "http://node", timeoutMs: 20, walletIndex: { baseUrl: "http://wallet" } });
    await expect(rpc.accountTokens("0:owner")).rejects.toMatchObject({ name: "WalletIndexUnavailable", kind: "unreachable" });
  });

  it("keeps the node's own error types when holdings are read from the node", async () => {
    record(() => new Response("bad gateway", { status: 502 }));
    const rpc = new TosRpc({ baseUrl: "http://node" });
    const error = await rpc.accountTokens("0:owner").catch((reason: unknown) => reason);
    expect(error).not.toBeInstanceOf(WalletIndexUnavailable);
    expect(error).toBeInstanceOf(Error);
  });

  it("does not return a list from an index that is not complete, from either upstream", async () => {
    const incomplete = { ...settled, complete: false, pending: 2 };
    for (const walletIndex of [undefined, { baseUrl: "http://wallet" }]) {
      record((_origin, method) => response(method === "getAccountTokens" ? { ...tokenAnswer(incomplete), tokens: [] } : { ...nftAnswer({ ...settled, replay: { ...settled.replay, caught_up: false } }), nfts: [] }));
      const rpc = new TosRpc({ baseUrl: "http://node", walletIndex });
      const tokens = await rpc.accountTokens("0:owner").catch((reason: unknown) => reason);
      expect(tokens).toBeInstanceOf(WalletIndexUnavailable);
      expect(tokens).toMatchObject({ kind: "incomplete", message: "getAccountTokens: the wallet index is incomplete (complete is not true, pending=2)" });
      await expect(rpc.accountNfts("0:owner")).rejects.toMatchObject({ kind: "incomplete", message: "getAccountNfts: the wallet index is incomplete (replay has not caught up)" });
    }
  });
});

describe("shard blocks between two masterchain blocks", () => {
  afterEach(() => vi.unstubAllGlobals());
  const MC = "-9223372036854775808";
  const left = "-4611686018427387904", right = "4611686018427387904", whole = "-9223372036854775808";
  const bid = (workchain: number, shard: string, seqno: number) => ({ workchain, shard, seqno, root_hash: `r${workchain}:${shard}:${seqno}`, file_hash: `f${workchain}:${shard}:${seqno}` });
  // prev: block key -> previous block ids; tops: masterchain seqno -> shard tops.
  function node(tops: Record<number, ReturnType<typeof bid>[]>, prev: (id: ReturnType<typeof bid>) => unknown, header?: (id: ReturnType<typeof bid>) => Record<string, unknown>) {
    const headers: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const method = new URL(String(input)).pathname.slice(1);
      const body = JSON.parse(String(init?.body ?? "{}")) as { workchain: number; shard: string; seqno: number };
      if (method === "shards") {
        // As the node: shards reads a masterchain block, and the zerostate is none.
        if (body.seqno === 0) return new Response(JSON.stringify({ error: { code: -32603, message: "lookupBlock: block not found" } }), { status: 200 });
        return response({ shards: tops[body.seqno] ?? [] });
      }
      const id = bid(body.workchain, body.shard, body.seqno);
      if (method === "getBlockHeader") {
        headers.push(`${body.workchain}:${body.shard}:${body.seqno}`);
        const base = { id, gen_utime: 1_700_000_000 + body.seqno, prev_blocks: body.workchain === -1 ? [] : prev(id) };
        return response(body.workchain === -1 || !header ? base : { ...base, ...header(id) });
      }
      // A header override's id is served by the transaction page too, so a
      // block that answers as another block is consistent with itself.
      const answered = body.workchain !== -1 && header ? ((header(id).id as typeof id | undefined) ?? id) : id;
      if (method === "getBlockTransactionsExt") return response({ id: answered, incomplete: false, transactions: [] });
      throw new Error(`unexpected method ${method}`);
    }));
    return headers;
  }
  const chain = (id: ReturnType<typeof bid>) => [bid(id.workchain, id.shard, id.seqno - 1)];
  const shardBlocks = (blocks: Array<{ workchain: number; shard: string; seqno: number }>) =>
    blocks.filter((b) => b.workchain !== -1).map((b) => `${b.shard}:${b.seqno}`);

  it("indexes every shard block committed since the previous masterchain block", async () => {
    const headers = node({ 9: [bid(0, whole, 2)], 10: [bid(0, whole, 5)] }, chain);
    const bundle = await new TosRpc({ baseUrl: "http://node" }).masterchainBundle(MC, 10);
    expect(shardBlocks(bundle.blocks)).toEqual([`${whole}:5`, `${whole}:4`, `${whole}:3`]);
    expect(bundle.blocks.every((b) => b.observed_mc_seqno === 10)).toBe(true);
    expect(bundle.blocks.find((b) => b.seqno === 4)?.gen_utime).toBe(1_700_000_004);
    // One header per new block (reused for the block itself) plus the masterchain block's.
    expect(headers.filter((h) => !h.startsWith("-1:")).sort()).toEqual([`0:${whole}:3`, `0:${whole}:4`, `0:${whole}:5`]);
  });

  it("indexes nothing new when the shard top did not move", async () => {
    node({ 9: [bid(0, whole, 5)], 10: [bid(0, whole, 5)] }, chain);
    expect(shardBlocks((await new TosRpc({ baseUrl: "http://node" }).masterchainBundle(MC, 10)).blocks)).toEqual([]);
  });

  it("walks to the shard's first block under the first masterchain block", async () => {
    node({ 1: [bid(0, whole, 3)] }, chain);
    expect(shardBlocks((await new TosRpc({ baseUrl: "http://node" }).masterchainBundle(MC, 1)).blocks)).toEqual([`${whole}:3`, `${whole}:2`, `${whole}:1`]);
  });

  it("follows both parents of a merge and both children of a split", async () => {
    // Merge: whole:8 has parents left:6 and right:7; the previous tops were left:5 and right:6.
    node({ 9: [bid(0, left, 5), bid(0, right, 6)], 10: [bid(0, whole, 8)] },
      (id) => id.shard === whole && id.seqno === 8 ? [bid(0, left, 6), bid(0, right, 7)] : chain(id));
    expect(shardBlocks((await new TosRpc({ baseUrl: "http://node" }).masterchainBundle(MC, 10)).blocks).sort())
      .toEqual([`${left}:6`, `${right}:7`, `${whole}:8`].sort());
    vi.unstubAllGlobals();
    // Split: left:3 and right:3 both come from whole:2, which was the previous top.
    node({ 9: [bid(0, whole, 2)], 10: [bid(0, left, 3), bid(0, right, 3)] },
      (id) => id.shard !== whole && id.seqno === 3 ? [bid(0, whole, 2)] : chain(id));
    expect(shardBlocks((await new TosRpc({ baseUrl: "http://node" }).masterchainBundle(MC, 10)).blocks).sort())
      .toEqual([`${left}:3`, `${right}:3`].sort());
  });

  it("refuses a walk that never reaches the previous tops", async () => {
    node({ 9: [bid(0, whole, 1)], 10: [bid(0, whole, 1000)] }, chain);
    await expect(new TosRpc({ baseUrl: "http://node" }).masterchainBundle(MC, 10)).rejects.toThrow(/more than 256 new shard blocks/);
  }, 30_000);

  it("refuses a shard header without its previous blocks instead of indexing only the top", async () => {
    for (const [name, override] of [["missing", { prev_blocks: undefined }], ["empty", { prev_blocks: [] }], ["three", { prev_blocks: [bid(0, whole, 4), bid(0, whole, 3), bid(0, whole, 2)] }]] as const) {
      node({ 9: [bid(0, whole, 2)], 10: [bid(0, whole, 5)] }, chain, () => override);
      await expect(new TosRpc({ baseUrl: "http://node" }).masterchainBundle(MC, 10), name).rejects.toThrow(/lacks its previous blocks/);
      vi.unstubAllGlobals();
    }
  });

  it("refuses a shard header that is not the block the walk asked for", async () => {
    for (const override of [{ id: undefined }, { id: { ...bid(0, whole, 4), root_hash: "other" } }, { id: { ...bid(0, whole, 4), file_hash: "other" } }]) {
      // Block 4 answers, in its header and its transaction page alike, as a
      // block other than the one block 5 names as its predecessor.
      node({ 9: [bid(0, whole, 2)], 10: [bid(0, whole, 5)] }, chain, (id) => (id.seqno === 4 ? override : {}));
      await expect(new TosRpc({ baseUrl: "http://node" }).masterchainBundle(MC, 10)).rejects.toThrow(/header identity differs/);
      vi.unstubAllGlobals();
    }
  });

  it("refuses a previous block that is not an earlier block of the same workchain", async () => {
    for (const bad of [[bid(0, whole, 5)], [bid(1, whole, 4)], [{ workchain: 0, shard: whole, seqno: 4 }], ["x"]]) {
      node({ 9: [bid(0, whole, 2)], 10: [bid(0, whole, 5)] }, () => bad);
      await expect(new TosRpc({ baseUrl: "http://node" }).masterchainBundle(MC, 10)).rejects.toThrow(/Invalid previous shard block/);
      vi.unstubAllGlobals();
    }
  });
});
