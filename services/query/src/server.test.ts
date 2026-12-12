import { describe, expect, it } from "vitest";
import type { ProjectionDb } from "./db.js";
import { Metrics } from "./metrics.js";
import { MAX_OFFSET, aggregateCache, buildServer } from "./server.js";

function database(): ProjectionDb {
  return {
    pool: { query: async () => ({ rows: [] }) },
  } as unknown as ProjectionDb;
}

describe("query readiness", () => {
  it("fails closed until projection is fresh, healthy and caught up", async () => {
    const metrics = new Metrics();
    const app = buildServer(database(), metrics, { maxLag: 2, maxStaleSeconds: 30 });

    expect((await app.inject("/readyz")).statusCode).toBe(503);

    metrics.head = 100;
    metrics.indexed = 90;
    metrics.lastProjectionSuccess = Math.floor(Date.now() / 1000);
    metrics.sourceHealthy = true;
    const catchingUp = await app.inject("/readyz");
    expect(catchingUp.statusCode).toBe(503);
    expect(catchingUp.json().error.message).toBe("projection is still catching up");

    metrics.indexed = 99;
    metrics.sourceHealthy = false;
    expect((await app.inject("/readyz")).json().error.message).toBe("projection source is unhealthy");

    metrics.sourceHealthy = true;
    metrics.lastProjectionSuccess = Math.floor(Date.now() / 1000) - 31;
    expect((await app.inject("/readyz")).json().error.message).toBe("projection is stale");

    metrics.lastProjectionSuccess = Math.floor(Date.now() / 1000);
    const ready = await app.inject("/readyz");
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toMatchObject({ ok: true, indexed: 99, head: 100, lag: 1 });
    await app.close();
  });

  it("rejects malformed numeric filters before PostgreSQL", async () => {
    const app = buildServer(database(), new Metrics());
    expect((await app.inject("/explorer/transactions?workchain=zero&shard=1&seqno=2")).statusCode).toBe(400);
    expect((await app.inject("/explorer/transactions?workchain=0&shard=not-a-shard&seqno=2")).statusCode).toBe(400);
    expect((await app.inject("/explorer/contracts/task_escrow?deadline_after=tomorrow")).statusCode).toBe(400);
    expect((await app.inject(`/explorer/search/suggest?q=${"a".repeat(257)}`)).statusCode).toBe(400);
    expect((await app.inject("/explorer/assets/activity?kind=coin")).statusCode).toBe(400);
    expect((await app.inject("/explorer/assets/not-an-address/holders")).statusCode).toBe(400);
    expect((await app.inject("/explorer/dns/domains?status=owned")).statusCode).toBe(400);
    expect((await app.inject("/explorer/dns/domains?owner=not-an-address")).statusCode).toBe(400);
    expect((await app.inject("/explorer/dns/domains?safe=yes")).statusCode).toBe(400);
    expect((await app.inject("/explorer/dns/domains/Alice.tos")).statusCode).toBe(400);
    await app.close();
  });

  it("exports bounded route-template latency metrics without address-cardinality labels", async () => {
    const metrics = new Metrics();
    const app = buildServer(database(), metrics);
    await app.inject("/healthz");
    const response = await app.inject("/metrics");
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('toscan_query_duration_seconds_count{method="GET",route="/healthz",status="200"} 1');
    expect(response.body).not.toContain("127.0.0.1");
    await app.close();
  });
});

describe("PQ validator history", () => {
  it("keeps key rotations under one stable identity without inventing an Ed25519 public key", async () => {
    const identity = "YQ".repeat(21) + "==";
    const snapshots = [2, 1].map((seqno) => ({ observed_mc_seqno: seqno, observed_at: 100 + seqno, data: {
      observed_mc_seqno: seqno, observed_at: 100 + seqno,
      signature_count: 2, signature_payloads_retained: false, signatures: [],
      validator_set: { total_weight: "10", validators: [{ validator_id: identity, public_key: null, key_id: `key-${seqno}`, algorithm_id: 1, pq_public_key: "public-pq-bytes", weight: "10" }] },
    } }));
    const db = { pool: { query: async (sql: string) => ({ rows: sql.includes("explorer_validator_sets") ? snapshots : [] }) } } as unknown as ProjectionDb;
    const app = buildServer(db, new Metrics());
    const reply = await app.inject(`/explorer/validators/${encodeURIComponent(identity)}`);
    expect(reply.statusCode).toBe(200);
    const result = reply.json().result;
    expect(result).toMatchObject({ identity, validator_id: identity, public_key: null, currently_selected: true, selected_sets: 2, observed_signature_count: 2 });
    expect(result.history.map((point: { key_id: string }) => point.key_id)).toEqual(["key-2", "key-1"]);
    await app.close();
  });
});

describe("compact signature summaries", () => {
  it("coalesces polling reads and returns counts without validator keys or signature payloads", async () => {
    let reads = 0;
    const db = { pool: { query: async () => { reads++; return { rows: [{ observed_mc_seqno: 7, signature_count: 3, signatures_available: true }] }; } } } as unknown as ProjectionDb;
    const app = buildServer(db, new Metrics());
    const replies = await Promise.all(Array.from({ length: 10 }, () => app.inject("/explorer/validators/signature-summary")));
    expect(reads).toBe(1);
    for (const response of replies) {
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true, result: { observed_mc_seqno: 7, signature_count: 3, signatures_available: true } });
      expect(response.body.length).toBeLessThan(200);
    }
    await app.close();
  });
  it("does not fabricate a zero count before projection", async () => {
    const app = buildServer(database(), new Metrics());
    expect((await app.inject("/explorer/validators/signature-summary")).statusCode).toBe(503);
    await app.close();
  });
});

describe("bounded validator statistics read model",()=>{
  it("returns 503 before projection and strips repeated validator payloads from history",async()=>{
    let rows: {data:Record<string,unknown>}[]=[];
    const db={pool:{query:async(sql:string)=>{expect(sql).toContain("LIMIT 64");return {rows};}}} as unknown as ProjectionDb;
    const app=buildServer(db,new Metrics());
    expect((await app.inject("/explorer/validators/statistics")).statusCode).toBe(503);
    rows=[{data:{term:{since:100,until:200},observed_at:150,elected_count:21,total_weight:"210",total_stake:"1000",validators:[{validator_id:"public"}],block_protocol_versions:[]}}];
    const result=(await app.inject("/explorer/validators/statistics")).json();
    expect(result.result.validators).toHaveLength(1);
    expect(result.history).toHaveLength(1);
    expect(result.history[0]).not.toHaveProperty("validators");
    expect(result.history[0].elected_count).toBe(21);
    await app.close();
  });
});

describe("boundary and extreme inputs", () => {
  function recording(rows: (sql: string) => unknown[] = () => []) {
    const queries: string[] = [];
    const db = { pool: { query: async (sql: string) => { queries.push(sql); return { rows: rows(sql) }; } } } as unknown as ProjectionDb;
    return { db, queries };
  }

  it("limits cursor-less offsets on cursor lists, and only there", async () => {
    const { db, queries } = recording((sql) => sql.includes("count(*)") || sql.includes("FROM explorer_row_counts") ? [{ total: 0 }] : []);
    const app = buildServer(db, new Metrics());
    for (const path of ["/explorer/blocks", "/explorer/transactions", "/explorer/assets", "/explorer/contracts/task_escrow"]) {
      const response = await app.inject(`${path}?offset=10001`);
      expect(response.statusCode, path).toBe(400);
      expect(response.json().error.message).toMatch(/next_cursor/);
    }
    expect(queries).toHaveLength(0);
    for (const path of ["/explorer/governance/history", "/explorer/assets/activity", "/explorer/verifications", "/explorer/dns/domains"]) {
      expect((await app.inject(`${path}?offset=10050`)).statusCode, path).toBe(200);
    }
    expect((await app.inject("/explorer/blocks?offset=10000")).statusCode).toBe(200);
    for (const offset of ["-5", "abc", "NaN", "Infinity", "1e309"]) {
      expect((await app.inject(`/explorer/blocks?offset=${offset}`)).statusCode, offset).toBe(200);
    }
    await app.close();
  });

  it("does not send an out-of-range block number to PostgreSQL from suggestions", async () => {
    const { db, queries } = recording();
    const app = buildServer(db, new Metrics());
    for (const q of ["9999999999999999", "2147483648", "99999999999999999999999999"]) {
      const response = await app.inject(`/explorer/search/suggest?q=${q}`);
      expect(response.statusCode, q).toBe(200);
      expect(response.json().result).toEqual([]);
    }
    expect(queries.some((sql) => sql.includes("WHERE seqno=$1"))).toBe(false);
    await app.inject("/explorer/search/suggest?q=2147483647");
    expect(queries.some((sql) => sql.includes("WHERE seqno=$1"))).toBe(true);
    await app.close();
  });

  it("serves unfiltered list totals from the aggregate cache, never below what the page shows", async () => {
    const block = { workchain: -1, shard: "-9223372036854775808", seqno: 1, root_hash: "r", file_hash: "f", gen_utime: 1, tx_count: 0, observed_mc_seqno: 1, indexed_at: 1 };
    const { db, queries } = recording((sql) => sql.includes("FROM explorer_row_counts") ? [{ total: "3" }] : sql.includes("FROM explorer_blocks b") ? Array(5).fill(block) : []);
    const app = buildServer(db, new Metrics());
    for (let index = 0; index < 5; index += 1) expect((await app.inject("/explorer/blocks?limit=5")).json().total).toBe(5);
    expect((await app.inject("/explorer/blocks?limit=5&offset=20")).json().total).toBe(25);
    expect(queries.filter((sql) => sql.includes("FROM explorer_row_counts") && sql.includes("'explorer_blocks'"))).toHaveLength(1);
    await app.close();
  });

  it("never counts a whole table for an unfiltered list total, reading the kept row count instead", async () => {
    const { db, queries } = recording((sql) => sql.includes("FROM explorer_row_counts")
      ? [{ total: sql.includes("'explorer_transactions'") ? "4000000000" : "7" }] : []);
    const app = buildServer(db, new Metrics());
    expect((await app.inject("/explorer/blocks")).json().total).toBe(7);
    // A count past the 32-bit range is passed on exactly.
    expect((await app.inject("/explorer/transactions")).json().total).toBe(4_000_000_000);
    expect(queries.filter((sql) => sql === "SELECT count(*)::int total FROM explorer_blocks" || sql === "SELECT count(*)::int total FROM explorer_transactions")).toEqual([]);
    // A filtered list still counts only its own rows.
    await app.inject("/explorer/transactions?account=0:" + "a".repeat(64));
    expect(queries.some((sql) => sql.startsWith("SELECT count(*)::int total FROM (SELECT 1 FROM explorer_transactions t WHERE"))).toBe(true);
    await app.close();
  });

  it("counts a filtered transaction list only as far as paging reaches, and says when the total is a lower bound", async () => {
    let filtered = 0;
    const { db, queries } = recording((sql) => sql.startsWith("SELECT count(*)::int total FROM (SELECT 1 FROM explorer_transactions t WHERE") ? [{ total: filtered }] : []);
    const app = buildServer(db, new Metrics());
    const account = "-1:" + "3".repeat(64);
    filtered = MAX_OFFSET + 1;
    const busy = (await app.inject(`/explorer/transactions?account=${account}`)).json();
    expect(busy.total).toBe(MAX_OFFSET);
    expect(busy.total_is_lower_bound).toBe(true);
    const counted = queries.find((sql) => sql.includes("SELECT 1 FROM explorer_transactions t WHERE"));
    expect(counted).toContain(`LIMIT ${MAX_OFFSET + 1}) counted`);
    filtered = MAX_OFFSET;
    const exact = (await app.inject(`/explorer/transactions?account=${account}`)).json();
    expect(exact.total).toBe(MAX_OFFSET);
    expect(exact.total_is_lower_bound).toBe(false);
    // A block's transactions are counted exactly, never flagged as a bound.
    const { db: blockDb, queries: blockQueries } = recording((sql) => sql.startsWith("SELECT count(*)::int total FROM explorer_transactions t WHERE") ? [{ total: 12_000 }] : []);
    const blockApp = buildServer(blockDb, new Metrics());
    expect((await blockApp.inject(`/explorer/transactions?workchain=-1&shard=-9223372036854775808&seqno=5`)).json()).toMatchObject({ total: 12_000, total_is_lower_bound: false });
    expect(blockQueries.some((sql) => sql.includes("LIMIT ") && sql.includes("counted"))).toBe(false);
    await blockApp.close();
    await app.close();
  });

  it("fails the request rather than invent a total when no row count is kept", async () => {
    const { db } = recording(() => []);
    const app = buildServer(db, new Metrics());
    expect((await app.inject("/explorer/blocks")).statusCode).toBe(500);
    expect((await app.inject("/explorer/transactions")).statusCode).toBe(500);
    await app.close();
  });

  it("resolves a key ID or ADNL alias to one stable validator, across key rotation", async () => {
    const before = { validator_id: "identity", public_key: null, key_id: "K1K1K1K1K1K1K1K1K1K1K1K1K1K1K1K1K1K1K1K1K1A=", adnl_address: "A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1A=", weight: "1" };
    const after = { ...before, key_id: "K2K2K2K2K2K2K2K2K2K2K2K2K2K2K2K2K2K2K2K2K2A=" };
    const snapshot = (seqno: number, member: Record<string, unknown>) => ({ observed_mc_seqno: seqno, observed_at: String(seqno), data: { observed_mc_seqno: seqno, observed_at: seqno, validator_set: { total_weight: "1", validators: [member] } } });
    const { db } = recording((sql) => sql.includes("FROM explorer_validator_sets") ? [snapshot(20, after), snapshot(10, before)] : []);
    const app = buildServer(db, new Metrics());
    for (const key of ["identity", before.key_id, after.key_id, before.adnl_address]) {
      const response = await app.inject(`/explorer/validators/${encodeURIComponent(key)}`);
      expect(response.statusCode, key).toBe(200);
      expect(response.json().result).toMatchObject({ validator_id: "identity", currently_selected: true, selected_sets: 2 });
    }
    expect((await app.inject(`/explorer/validators/${"cd".repeat(32)}`)).statusCode).toBe(404);
    await app.close();
  });

  it("keeps one history across a node upgrade that added the derived validator ID", async () => {
    const old = { public_key: "PUBKEYPUBKEYPUBKEYPUBKEYPUBKEYPUBKEYPUBKEY=", adnl_address: "ADNLADNLADNLADNLADNLADNLADNLADNLADNLADNLAD=", weight: "1" };
    const upgraded = { ...old, validator_id: "derivedidentity" };
    const snapshot = (seqno: number, member: Record<string, unknown>) => ({ observed_mc_seqno: seqno, observed_at: String(seqno), data: { observed_mc_seqno: seqno, observed_at: seqno, validator_set: { total_weight: "1", validators: [member] } } });
    const { db } = recording((sql) => sql.includes("FROM explorer_validator_sets") ? [snapshot(20, upgraded), snapshot(10, old)] : []);
    const app = buildServer(db, new Metrics());
    for (const key of ["derivedidentity", old.public_key, old.adnl_address]) {
      const response = await app.inject(`/explorer/validators/${encodeURIComponent(key)}`);
      expect(response.statusCode, key).toBe(200);
      expect(response.json().result.selected_sets, key).toBe(2);
    }
    await app.close();
  });

  it("prefers an exact identity over another validator's alias", async () => {
    const snapshot = { observed_mc_seqno: 1, observed_at: "1", data: { observed_mc_seqno: 1, observed_at: 1, validator_set: { total_weight: "2", validators: [
      { validator_id: "firstvalidator", adnl_address: "ADNLADNLADNLADNLADNLADNLADNLADNLADNLADNLAD=", weight: "1" },
      { validator_id: "secondvalidator", adnl_address: "firstvalidator", weight: "1" },
    ] } } };
    const { db } = recording((sql) => sql.includes("FROM explorer_validator_sets") ? [snapshot] : []);
    const app = buildServer(db, new Metrics());
    const response = await app.inject("/explorer/validators/firstvalidator");
    expect(response.statusCode).toBe(200);
    expect(response.json().result.validator_id).toBe("firstvalidator");
    await app.close();
  });

  it("refuses an alias that names two validators", async () => {
    const shared = "SHAREDADNLSHAREDADNLSHAREDADNLSHAREDADNLSHA=";
    const snapshot = { observed_mc_seqno: 1, observed_at: "1", data: { observed_mc_seqno: 1, observed_at: 1, validator_set: { total_weight: "2", validators: [
      { validator_id: "firstvalidator", adnl_address: shared, weight: "1" }, { validator_id: "secondvalidator", adnl_address: shared, weight: "1" },
    ] } } };
    const { db } = recording((sql) => sql.includes("FROM explorer_validator_sets") ? [snapshot] : []);
    const app = buildServer(db, new Metrics());
    expect((await app.inject(`/explorer/validators/${encodeURIComponent(shared)}`)).statusCode).toBe(409);
    expect((await app.inject("/explorer/validators/firstvalidator")).statusCode).toBe(200);
    await app.close();
  });

  it("reads the activity series from the hourly totals and caches it", async () => {
    const { db, queries } = recording((sql) => sql.includes("FROM explorer_activity_hourly") ? [{ bucket: "3600", blocks: 2, transactions: 0, fees: "0" }, { bucket: "7200", blocks: 3, transactions: 5, fees: "9" }] : []);
    const app = buildServer(db, new Metrics());
    const response = await app.inject("/explorer/analytics?window=24h");
    expect(response.json().result.activity).toEqual([
      { bucket: 3600, blocks: 2, transactions: 0, fees: "0" },
      { bucket: 7200, blocks: 3, transactions: 5, fees: "9" },
    ]);
    await app.inject("/explorer/analytics?window=24h");
    expect(queries.filter((sql) => sql.includes("FROM explorer_activity_hourly"))).toHaveLength(1);
    expect(queries.some((sql) => /FROM explorer_(blocks|transactions)\b/.test(sql))).toBe(false);
    expect((await app.inject("/explorer/analytics?window=1y")).statusCode).toBe(400);
    await app.close();
  });
});

describe("aggregate cache", () => {
  it("coalesces concurrent reads and serves a stale value while one refresh runs", async () => {
    let clock = 0;
    const cache = aggregateCache<number>(1_000, { maxStaleMs: 10_000, now: () => clock });
    let calls = 0;
    let release: (value: number) => void = () => undefined;
    const slow = () => { calls += 1; return new Promise<number>((resolve) => { release = resolve; }); };
    const first = Promise.all([cache("k", slow), cache("k", slow)]);
    release(1);
    expect(await first).toEqual([1, 1]);
    expect(calls).toBe(1);
    clock = 2_000;
    expect(await cache("k", slow)).toBe(1);
    expect(await cache("k", slow)).toBe(1);
    expect(calls).toBe(2);
    release(2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await cache("k", slow)).toBe(2);
  });

  it("cools down after a failed refresh, and stops serving a value past its maximum age", async () => {
    let clock = 0;
    const cache = aggregateCache<number>(1_000, { maxStaleMs: 10_000, cooldownMs: 5_000, now: () => clock });
    expect(await cache("k", async () => 1)).toBe(1);
    let failures = 0;
    const failing = async () => { failures += 1; throw new Error("database down"); };
    clock = 2_000;
    expect(await cache("k", failing)).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    clock = 3_000;
    expect(await cache("k", failing)).toBe(1);
    expect(failures).toBe(1);
    clock = 8_000;
    expect(await cache("k", failing)).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(failures).toBe(2);
    // Past the maximum age with a failure still cooling down: repeat it
    // without a new scan.
    clock = 12_000;
    await expect(cache("k", failing)).rejects.toThrow("database down");
    expect(failures).toBe(2);
    clock = 13_001;
    await expect(cache("k", failing)).rejects.toThrow("database down");
    await expect(cache("k", failing)).rejects.toThrow("database down");
    expect(failures).toBe(3);
    clock = 18_002;
    expect(await cache("k", async () => 3)).toBe(3);
    await expect(cache("other", failing)).rejects.toThrow("database down");
  });
});
