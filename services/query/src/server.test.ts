import { describe, expect, it } from "vitest";
import type { ProjectionDb } from "./db.js";
import { Metrics } from "./metrics.js";
import { aggregateCache, buildServer } from "./server.js";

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

  it("limits cursor-less offsets so a request cannot force a full scan", async () => {
    const { db, queries } = recording((sql) => sql.includes("count(*)") ? [{ total: 0 }] : []);
    const app = buildServer(db, new Metrics());
    for (const path of ["/explorer/blocks", "/explorer/transactions", "/explorer/governance/history", "/explorer/assets"]) {
      const response = await app.inject(`${path}?offset=10001`);
      expect(response.statusCode, path).toBe(400);
      expect(response.json().error.message).toMatch(/next_cursor/);
    }
    expect(queries).toHaveLength(0);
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

  it("serves unfiltered list totals from the aggregate cache", async () => {
    const { db, queries } = recording((sql) => sql.includes("count(*)") ? [{ total: 42 }] : []);
    const app = buildServer(db, new Metrics());
    for (let index = 0; index < 5; index += 1) expect((await app.inject("/explorer/blocks")).json().total).toBe(42);
    expect(queries.filter((sql) => sql === "SELECT count(*)::int total FROM explorer_blocks")).toHaveLength(1);
    await app.close();
  });

  it("finds a validator by key ID or ADNL address as well as by identity", async () => {
    const member = { validator_id: "identity", public_key: null, key_id: "m8GdYX7socCaLwbvFWhX029nYn5WrqdxzmsOkSqGX8I=", adnl_address: "1oZ+eM5MLJv3GT9h3E0gkQQOSB8kSg8cpQ+nk8glzaI=", weight: "1" };
    const { db } = recording((sql) => sql.includes("FROM explorer_validator_sets") ? [{ observed_mc_seqno: 10, observed_at: "1", data: { observed_mc_seqno: 10, observed_at: 1, validator_set: { total_weight: "1", validators: [member] } } }] : []);
    const app = buildServer(db, new Metrics());
    for (const key of ["identity", "m8GdYX7socCaLwbvFWhX029nYn5WrqdxzmsOkSqGX8I", "1oZ-eM5MLJv3GT9h3E0gkQQOSB8kSg8cpQ-nk8glzaI"]) {
      const response = await app.inject(`/explorer/validators/${key}`);
      expect(response.statusCode, key).toBe(200);
      expect(response.json().result.validator_id).toBe("identity");
    }
    expect((await app.inject(`/explorer/validators/${"cd".repeat(32)}`)).statusCode).toBe(404);
    await app.close();
  });

  it("builds the activity series from separate block and transaction aggregates", async () => {
    const { db, queries } = recording((sql) => {
      if (sql.includes("FROM explorer_transactions t JOIN")) return [{ bucket: "7200", transactions: 5, fees: "9" }];
      if (sql.includes("count(*)::int blocks")) return [{ bucket: "7200", blocks: 3 }, { bucket: "3600", blocks: 2 }];
      return [];
    });
    const app = buildServer(db, new Metrics());
    const response = await app.inject("/explorer/analytics?window=24h");
    expect(response.json().result.activity).toEqual([
      { bucket: 3600, blocks: 2, transactions: 0, fees: "0" },
      { bucket: 7200, blocks: 3, transactions: 5, fees: "9" },
    ]);
    await app.inject("/explorer/analytics?window=24h");
    expect(queries.filter((sql) => sql.includes("count(*)::int blocks"))).toHaveLength(1);
    expect((await app.inject("/explorer/analytics?window=1y")).statusCode).toBe(400);
    await app.close();
  });
});

describe("aggregate cache", () => {
  it("coalesces concurrent reads, serves stale values while one refresh runs, and recovers from a failed refresh", async () => {
    let clock = 0;
    const cache = aggregateCache<number>(1_000, () => clock);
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
    await Promise.resolve();
    await Promise.resolve();
    expect(await cache("k", slow)).toBe(2);
    clock = 4_000;
    expect(await cache("k", async () => { throw new Error("database down"); })).toBe(2);
    await expect(cache("other", async () => { throw new Error("database down"); })).rejects.toThrow("database down");
  });
});
