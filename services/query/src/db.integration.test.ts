import { decodeNodeNftPositions, decodeNodeTokenData, decodeNodeTokenPositions } from "./nodeTokens.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ACTIVITY_INSERT_SQL, BLOCK_HASH_SUGGEST_SQL, BLOCK_SEQNO_SUGGEST_SQL, ProjectionDb, STATUS_CHECKPOINTS_SQL, WALLET_OWNER_REQUEUE_SQL, attributionCandidate } from "./db.js";
import { BALANCE_RETRY_SECONDS, Projector } from "./projector.js";
import type { TosRpc } from "./rpc.js";
import { Metrics } from "./metrics.js";
import { buildServer } from "./server.js";
import type { DnsDomainHistoryItem, MasterchainBundle, ProjectedBlock } from "./types.js";

const databaseUrl = process.env.QUERY_INTEGRATION_DATABASE_URL;
const suite = describe.runIf(Boolean(databaseUrl));
let db: ProjectionDb;

function block(seqno: number, hash: string, observed = seqno): ProjectedBlock {
  return {
    workchain: -1,
    shard: "-9223372036854775808",
    seqno,
    root_hash: `root-${hash}`,
    file_hash: `file-${hash}`,
    gen_utime: 1_700_000_000 + seqno,
    observed_mc_seqno: observed,
    transactions: [{
      hash: `tx-${hash}`,
      account: `-1:${"11".repeat(32)}`,
      lt: String(seqno * 10),
      workchain: -1,
      shard: "-9223372036854775808",
      seqno,
      fee: "42",
      in_msg_hash: `msg-${hash}`,
      details: {
        transaction_type: "ordinary",
        aborted: false,
        compute: { skipped: false, success: true, exit_code: 0, vm_steps: 12 },
        action: { success: true, valid: true, no_funds: false, result_code: 0, total_actions: 1, skipped_actions: 0, messages_created: 1 },
        in_msg: { hash: `msg-${hash}`, kind: "internal", source: `-1:${"22".repeat(32)}`, destination: `-1:${"11".repeat(32)}`, value: "10" },
        out_msgs: [{ hash: `out-${hash}`, kind: "internal", source: `-1:${"11".repeat(32)}`, destination: `-1:${"33".repeat(32)}`, value: "5" }],
      },
    }],
  };
}

function bundle(seqno: number, blocks: ProjectedBlock[]): MasterchainBundle {
  return { seqno, rootHash: blocks[0]!.root_hash, blocks };
}

suite("PostgreSQL projection", () => {
  beforeAll(async () => {
    db = new ProjectionDb(databaseUrl!);
    await db.migrate();
    await db.migrate();
    expect(await db.schemaVersion()).toBe(22);
    await db.resetChain();
    await db.pool.query("TRUNCATE explorer_address_labels");
  });

  afterAll(async () => db.close());

  it("uses the prefix indexes right after upgrading a populated schema-12 database", async () => {
    // As deployed: blocks with base64 hashes, analyzed under schema 12, then
    // migrated; no analysis pass besides the migration's own.
    await db.resetChain();
    try {
      await db.pool.query(`INSERT INTO explorer_blocks(workchain,shard,seqno,root_hash,file_hash,gen_utime,observed_mc_seqno,indexed_at)
        SELECT -1,-9223372036854775808,n,encode(sha256(('r'||n)::bytea),'base64'),encode(sha256(('f'||n)::bytea),'base64'),n,n,n
        FROM generate_series(1,50000) n`);
      await db.pool.query("DROP INDEX explorer_blocks_root_hash_prefix, explorer_blocks_file_hash_prefix");
      await db.pool.query("DELETE FROM projection_schema_migrations WHERE version>=13");
      await db.pool.query("ANALYZE explorer_blocks");
      await db.migrate();
      const plan = (await db.pool.query(`EXPLAIN ${BLOCK_HASH_SUGGEST_SQL}`, ["zzzzzzzz%"])).rows.map((row) => row["QUERY PLAN"]).join("\n");
      expect(plan).toContain("explorer_blocks_root_hash_prefix");
      expect(plan).toContain("explorer_blocks_file_hash_prefix");
    } finally {
      await db.resetChain();
    }
  });

  describe("kept row counts", () => {
    const at = (seqno: number, hash: string, observed = seqno): ProjectedBlock => block(seqno, hash, observed);
    // What the kept counts must equal: a fresh count of each table.
    const direct = async () => (await db.pool.query(
      "SELECT (SELECT count(*) FROM explorer_blocks)::int blocks, (SELECT count(*) FROM explorer_transactions)::int transactions")).rows[0];
    const kept = async () => {
      const rows = (await db.pool.query<{ table_name: string; n: string }>("SELECT table_name, n::text n FROM explorer_row_counts")).rows;
      const count = (table: string) => Number(rows.find((row) => row.table_name === table)?.n);
      return { blocks: count("explorer_blocks"), transactions: count("explorer_transactions") };
    };

    it("match a fresh count after appends, rewrites, retirements, moved transactions, upserts and resets", async () => {
      await db.resetChain();
      expect(await kept()).toEqual({ blocks: 0, transactions: 0 });
      await db.applyBundles([bundle(1, [at(1, "k1")]), bundle(2, [at(2, "k2")])]);
      expect(await kept()).toEqual({ blocks: 2, transactions: 2 });
      // A rewrite of block 2 replaces its row and its transaction.
      await db.applyBundles([bundle(2, [at(2, "l2")])]);
      expect(await kept()).toEqual(await direct());
      // Replaying masterchain block 2 without its block retires it.
      const basechain = at(2, "m2");
      await db.applyBundles([bundle(2, [{ ...basechain, workchain: 0, transactions: basechain.transactions.map((t) => ({ ...t, workchain: 0 })) }])]);
      expect(await kept()).toEqual(await direct());
      // A transaction that moves to another block is updated, not added.
      const moved = at(3, "n3");
      moved.transactions[0]!.hash = "tx-k1";
      await db.applyBundles([bundle(3, [moved])]);
      expect(await kept()).toEqual(await direct());
      // The same bundle again changes nothing.
      await db.applyBundles([bundle(3, [moved])]);
      expect(await kept()).toEqual(await direct());
      await db.resetChain();
      expect(await kept()).toEqual({ blocks: 0, transactions: 0 });
    });

    it("are taken from existing rows when migrating to schema 19, and the status reads them without scanning", async () => {
      await db.resetChain();
      await db.applyBundles([bundle(1, [at(1, "o1")]), bundle(2, [at(2, "o2")]), bundle(3, [at(3, "o3")])]);
      await db.pool.query("DROP TABLE explorer_row_counts");
      await db.pool.query("DELETE FROM projection_schema_migrations WHERE version>=19");
      await db.migrate();
      expect(await db.schemaVersion()).toBe(22);
      expect(await kept()).toEqual({ blocks: 3, transactions: 3 });
      expect(await kept()).toEqual(await direct());
      // Writes after the migration are counted by the recreated triggers.
      await db.applyBundles([bundle(4, [at(4, "o4")])]);
      expect(await kept()).toEqual({ blocks: 4, transactions: 4 });
      await db.resetChain();
    });

    it("finds each shard's newest block as the full grouping does, through the primary key", async () => {
      await db.resetChain();
      const client = await db.pool.connect();
      try {
        await client.query("BEGIN");
        expect((await client.query(STATUS_CHECKPOINTS_SQL)).rows).toEqual([]);
        await client.query(`INSERT INTO explorer_blocks(workchain,shard,seqno,root_hash,file_hash,gen_utime,observed_mc_seqno,indexed_at)
          SELECT w, s, n, md5('cr'||w||s||n), md5('cf'||w||s||n), n, n, n
          FROM (VALUES (-1, -9223372036854775808::numeric), (0, -9223372036854775808::numeric), (0, 4611686018427387904::numeric)) shards(w, s),
               generate_series(1, 20000) n`);
        await client.query("ANALYZE explorer_blocks");
        const grouped = (await client.query("SELECT workchain, shard::text, max(seqno)::int seqno FROM explorer_blocks GROUP BY workchain,shard ORDER BY workchain,shard")).rows;
        expect((await client.query(STATUS_CHECKPOINTS_SQL)).rows).toEqual(grouped);
        expect(grouped).toHaveLength(3);
        const plan = (await client.query(`EXPLAIN ${STATUS_CHECKPOINTS_SQL}`)).rows.map((row) => row["QUERY PLAN"]).join("\n");
        expect(plan).not.toMatch(/Seq Scan on explorer_blocks/);
        const newest = (await client.query("EXPLAIN SELECT max(indexed_at) FROM explorer_blocks")).rows.map((row) => row["QUERY PLAN"]).join("\n");
        expect(newest).toContain("explorer_blocks_indexed_at");
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });
  });

  describe("hourly activity totals", () => {
    const H = 1_700_002_800; // a UTC hour boundary
    const at = (seqno: number, hash: string, genUtime: number, observed = seqno): ProjectedBlock => ({ ...block(seqno, hash, observed), gen_utime: genUtime });
    // What the totals must equal: a fresh aggregation of the block and transaction tables.
    const direct = async () => (await db.pool.query(
      `SELECT ((b.gen_utime/3600)::bigint*3600)::text bucket, count(DISTINCT (b.workchain,b.shard,b.seqno))::int blocks,
              count(t.hash)::int transactions, COALESCE(sum(t.fee),0)::text fees
       FROM explorer_blocks b LEFT JOIN explorer_transactions t ON t.workchain=b.workchain AND t.shard=b.shard AND t.seqno=b.seqno
       GROUP BY 1 ORDER BY 1`)).rows;
    const kept = async () => (await db.pool.query("SELECT bucket::text bucket, blocks, transactions, fees::text fees FROM explorer_activity_hourly ORDER BY bucket")).rows;

    it("match a fresh aggregation after appends, rewrites, retirements and moved transactions", async () => {
      await db.resetChain();
      await db.applyBundles([bundle(1, [at(1, "a1", H + 10)]), bundle(2, [at(2, "a2", H + 20)])]);
      expect(await kept()).toEqual([{ bucket: String(H), blocks: 2, transactions: 2, fees: "84" }]);
      // A rewrite moves block 2 to the next hour.
      await db.applyBundles([bundle(2, [at(2, "b2", H + 3_700)])]);
      expect(await kept()).toEqual([{ bucket: String(H), blocks: 1, transactions: 1, fees: "42" }, { bucket: String(H + 3_600), blocks: 1, transactions: 1, fees: "42" }]);
      expect(await kept()).toEqual(await direct());
      // Replaying masterchain block 2 without its block retires it; that hour's row goes.
      const basechain = at(2, "c2", H + 30);
      await db.applyBundles([bundle(2, [{ ...basechain, workchain: 0, transactions: basechain.transactions.map((t) => ({ ...t, workchain: 0 })) }])]);
      expect(await kept()).toEqual(await direct());
      expect((await kept()).map((row) => row.bucket)).toEqual([String(H)]);
      // A transaction that moves to a block in another hour leaves its old hour.
      const moved = at(3, "d3", H + 7_300);
      moved.transactions[0]!.hash = "tx-a1";
      await db.applyBundles([bundle(3, [moved])]);
      expect(await kept()).toEqual(await direct());
      expect((await kept()).find((row) => row.bucket === String(H))?.transactions).toBe(1);
      await db.resetChain();
      expect(await kept()).toEqual([]);
    });

    it("refresh one hour through the per-block transaction index, not a scan of every transaction", async () => {
      const client = await db.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`INSERT INTO explorer_blocks(workchain,shard,seqno,root_hash,file_hash,gen_utime,observed_mc_seqno,indexed_at)
          SELECT -1,-9223372036854775808,n,md5('pr'||n),md5('pf'||n),${H}+n*2,n,0 FROM generate_series(1,50000) n`);
        await client.query(`INSERT INTO explorer_transactions(hash,account,lt,workchain,shard,seqno,fee,in_msg_hash,details,indexed_at)
          SELECT 'ph'||n,'-1:x',n,-1,-9223372036854775808,n,1,null,'{}',0 FROM generate_series(1,50000) n`);
        await client.query("ANALYZE explorer_blocks; ANALYZE explorer_transactions");
        const plan = (await client.query(`EXPLAIN ${ACTIVITY_INSERT_SQL}`, [[String(H + 36_000)]])).rows.map((row) => row["QUERY PLAN"]).join("\n");
        expect(plan).toContain("explorer_blocks_gen_utime");
        expect(plan).toContain("explorer_transactions_block");
        expect(plan).not.toMatch(/Seq Scan on explorer_(transactions|blocks)/);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });

    it("are backfilled from existing blocks when migrating to schema 14", async () => {
      await db.resetChain();
      await db.applyBundles([bundle(1, [at(1, "e1", H + 5)]), bundle(2, [at(2, "e2", H + 9_000)])]);
      await db.pool.query("TRUNCATE explorer_activity_hourly");
      await db.pool.query("DELETE FROM projection_schema_migrations WHERE version>=14");
      await db.migrate();
      expect(await db.schemaVersion()).toBe(22);
      expect(await kept()).toEqual(await direct());
      expect((await kept()).length).toBe(2);
      await db.resetChain();
    });

    it("serve UTC buckets whatever the database session's time zone", async () => {
      await db.resetChain();
      const now = Math.floor(Date.now() / 1000), hour = Math.floor(now / 3_600) * 3_600, day = Math.floor(now / 86_400) * 86_400;
      await db.applyBundles([bundle(1, [at(1, "f1", hour + 1)])]);
      // Every connection of this reader starts in Tokyo time, nine hours from
      // UTC, so a day bucketed in the session's zone would start at another hour.
      const url = new URL(databaseUrl!);
      url.searchParams.set("options", "-c TimeZone=Asia/Tokyo");
      const tokyo = new ProjectionDb(url.toString());
      const app = buildServer(tokyo, new Metrics());
      try {
        const zones = await Promise.all([0, 1, 2].map(async () => {
          const client = await tokyo.pool.connect();
          try { return (await client.query("SHOW TimeZone")).rows[0].TimeZone; } finally { client.release(); }
        }));
        expect(zones).toEqual(["Asia/Tokyo", "Asia/Tokyo", "Asia/Tokyo"]);
        const hourly = (await app.inject("/explorer/analytics?window=24h")).json().result.activity;
        const daily = (await app.inject("/explorer/analytics?window=30d")).json().result.activity;
        expect(hourly).toEqual([{ bucket: hour, blocks: 1, transactions: 1, fees: "42" }]);
        expect(daily).toEqual([{ bucket: day, blocks: 1, transactions: 1, fees: "42" }]);
      } finally {
        await app.close();
        await tokyo.close();
        await db.resetChain();
      }
    });
  });

  it("answers a block-hash prefix that matches nothing from the prefix indexes", async () => {
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO explorer_blocks(workchain,shard,seqno,root_hash,file_hash,gen_utime,observed_mc_seqno,indexed_at)
        SELECT 0,-9223372036854775808,n,md5('r'||n),md5('f'||n),n,n,n FROM generate_series(1,50000) n`);
      await client.query("ANALYZE explorer_blocks");
      const plan = (await client.query(`EXPLAIN ${BLOCK_HASH_SUGGEST_SQL}`, ["zz%"])).rows.map((row) => row["QUERY PLAN"]).join("\n");
      expect(plan).toContain("explorer_blocks_root_hash_prefix");
      expect(plan).toContain("explorer_blocks_file_hash_prefix");
      expect(plan).not.toContain("explorer_blocks_observed");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("stores contract-index progress and clears it with a chain reset", async () => {
    await db.setContractIndex({ indexed: 10, head: 20, observedAt: 30 });
    expect(await db.contractIndex()).toEqual({ indexed: 10, head: 20, observedAt: 30 });
    await db.setContractIndex({ indexed: 11, head: 21, observedAt: 31 });
    expect(await db.contractIndex()).toEqual({ indexed: 11, head: 21, observedAt: 31 });
    await db.resetChain();
    expect(await db.contractIndex()).toBeNull();
    await db.setContractIndex({ indexed: 1, head: 2, observedAt: 3 });
    await db.setContractIndex(null);
    // The source's .tos zone status is served as recorded, and forgotten with it.
    const statusApp = buildServer(db, new Metrics());
    const zone = { state: "unavailable" as const, code: "dns_root_not_configured", reason: "absent", root: null, root_source: "config_param_4" as const, collection: null, mc_seqno: 12, observed_at: 34 };
    await db.setDnsZone(zone);
    expect((await statusApp.inject("/explorer/status")).json().result.dns_zone).toEqual(zone);
    await db.setDnsZone(null);
    await statusApp.close();
    const cleared = buildServer(db, new Metrics());
    expect((await cleared.inject("/explorer/status")).json().result.dns_zone).toBeNull();
    await cleared.close();
    // A chain reset forgets it too, with no later source sync to clear it.
    await db.setDnsZone(zone);
    await db.resetChain();
    const reset = buildServer(db, new Metrics());
    expect((await reset.inject("/explorer/status")).json().result.dns_zone).toBeNull();
    await reset.close();
    expect(await db.contractIndex()).toBeNull();
  });

  it("atomically applies batches and removes transactions retired by replacement", async () => {
    await db.applyBundles([
      bundle(1, [block(1, "one")]),
      bundle(2, [block(2, "two")]),
    ]);
    expect(await db.checkpoint()).toEqual({ seqno: 2, rootHash: "root-two" });

    const rich = await db.pool.query("SELECT fee::text,in_msg_hash FROM explorer_transactions WHERE hash='tx-two'");
    expect(rich.rows[0]).toEqual({ fee: "42", in_msg_hash: "msg-two" });

    await db.applyBundle(bundle(2, [block(2, "canonical")]));
    const hashes = await db.pool.query<{ hash: string }>("SELECT hash FROM explorer_transactions ORDER BY hash");
    expect(hashes.rows.map((row) => row.hash)).toEqual(["tx-canonical", "tx-one"]);
  });

  it("elects exactly one projection writer", async () => {
    const other = new ProjectionDb(databaseUrl!);
    const release = await db.acquireProjectionLease();
    expect(release).not.toBeNull();
    expect(await other.acquireProjectionLease()).toBeNull();
    await release!();
    const otherRelease = await other.acquireProjectionLease();
    expect(otherRelease).not.toBeNull();
    await otherRelease!();
    await other.close();
  });

  it("paginates immutable history with opaque keyset cursors", async () => {
    const metrics = new Metrics();
    const app = buildServer(db, metrics);
    const first = await app.inject("/explorer/transactions?limit=1");
    expect(first.statusCode).toBe(200);
    const firstBody = first.json();
    expect(firstBody.next_cursor).toBeTypeOf("string");
    const second = await app.inject(`/explorer/transactions?limit=1&cursor=${encodeURIComponent(firstBody.next_cursor)}`);
    expect(second.statusCode).toBe(200);
    expect(second.json().result[0].hash).not.toBe(firstBody.result[0].hash);
    expect((await app.inject("/explorer/transactions?cursor=broken")).statusCode).toBe(400);
    const malformed = Buffer.from(JSON.stringify({ version: 1, kind: "transactions", indexed: "nope" })).toString("base64url");
    expect((await app.inject(`/explorer/transactions?cursor=${malformed}`)).statusCode).toBe(400);
    await app.close();
  });

  it("indexes message causality and execution details through reorg replacement", async () => {
    const metrics = new Metrics();
    const app = buildServer(db, metrics);
    const message = await app.inject("/explorer/message?hash=out-canonical");
    expect(message.statusCode).toBe(200);
    expect(message.json().result.occurrences[0]).toMatchObject({
      direction: "out", transaction_hash: "tx-canonical", value: "5",
    });
    const transaction = await app.inject("/explorer/transaction?hash=tx-canonical");
    expect(transaction.json().result.details).toMatchObject({
      transaction_type: "ordinary", aborted: false,
      compute: { success: true, exit_code: 0 },
    });
    expect((await app.inject("/explorer/message?hash=out-two")).statusCode).toBe(404);
    await app.close();
  });

  it("aggregates the indexed Agent Economy without estimates", async () => {
    await db.replaceContracts("agent_account", [{
      address: `0:${"44".repeat(32)}`, kind: "agent_account", creator: null, counterparty: null,
      status: "active", deadline: null, last_seqno: 2, updated_at: 1_700_000_002, data: {},
    }]);
    await db.replaceContracts("task_escrow", [
      { address: `0:${"55".repeat(32)}`, kind: "task_escrow", creator: null, counterparty: null,
        status: "open", deadline: null, last_seqno: 2, updated_at: 1_700_000_002, data: { budget: "100" } },
      { address: `0:${"66".repeat(32)}`, kind: "task_escrow", creator: null, counterparty: null,
        status: "settled", deadline: null, last_seqno: 2, updated_at: 1_700_000_002, data: { budget: "250" } },
    ]);
    const app = buildServer(db, new Metrics());
    const response = await app.inject("/explorer/economy");
    expect(response.statusCode).toBe(200);
    expect(response.json().result).toMatchObject({ agents: 1, tasks: 2, open_tasks: 1, settled_tasks: 1, total_task_budget: "350" });
    await app.close();
  });

  it("persists Elector reward cycles and joins code-verified Nominator Pools", async () => {
    const poolAddress = `0:${"77".repeat(32)}`;
    await db.replaceContracts("contract.pool.nominator", [{
      address: poolAddress, kind: "contract.pool.nominator", creator: `0:${"88".repeat(32)}`,
      counterparty: null, status: "staked", deadline: 1_700_004_000,
      last_seqno: 2, updated_at: 1_700_000_002,
      data: {
        validator_address: `0:${"88".repeat(32)}`, nominators_count: 2,
        max_nominators_count: 40, total_balance_at_risk: "6000000000",
        validator_reward_share_bps: 4000, min_nominator_stake: "100000000",
      },
    }]);
    await db.replaceStaking({
      ok: true,
      result: {
        active_election_id: 101, election_closes_at: 1_700_003_000,
        current_election_stake: "9000000000", current_participants: 3,
        minimum_stake: "1000000000", election_failed: false, election_finished: false,
        pools: 1, active_pools: 1, nominators: 2, total_pool_stake: "6000000000",
        effective_stake: {
          max_stake_factor_raw: 65_536, max_stake_factor: 1,
          smallest_elected_stake: "10000000000000",
          effective_stake_cap: "10000000000000", surplus_earns: false,
        },
        updated_at: 1_700_000_100,
      },
      cycles: [{
        election_id: 100, unfreeze_at: 1_700_002_000, duration_seconds: 3600,
        total_stake: "8000000000", rewards: "80000000", reward_rate: 0.01,
        annualized_apr: 87.66, compounded_apy: 9.9e37, validator_count: 3,
        vset_hash: "aa".repeat(32),
      }],
    });
    const app = buildServer(db, new Metrics());
    const response = await app.inject("/explorer/staking");
    expect(response.statusCode).toBe(200);
    expect(response.json().result).toMatchObject({
      active_election_id: 101, current_election_stake: "9000000000",
      effective_stake: { max_stake_factor_raw: 65_536, max_stake_factor: 1, effective_stake_cap: "10000000000000", surplus_earns: false },
      cycles: [{ election_id: 100, rewards: "80000000" }],
      pool_records: [{ address: poolAddress, kind: "contract.pool.nominator", status: "staked" }],
    });
    await app.close();
  });

  it("retains pool and validator evidence history without inventing reward attribution", async () => {
    const poolAddress = `0:${"79".repeat(32)}`;
    const poolData = {
      validator_address: `0:${"80".repeat(32)}`, nominators_count: 1,
      max_nominators_count: 40, total_balance_at_risk: "7000000000",
      validator_reward_share_bps: 1000, min_nominator_stake: "100000000",
      nominators: [{ address: `0:${"81".repeat(32)}`, amount: "6000000000", pending_deposit: "0", withdraw_requested: false }],
    };
    await db.replaceContracts("contract.pool.nominator", [{
      address: poolAddress, kind: "contract.pool.nominator", creator: null, counterparty: null,
      status: "active", deadline: null, last_seqno: 20, updated_at: 1_700_001_000, data: poolData,
    }]);
    await db.replaceContracts("contract.pool.nominator", [{
      address: poolAddress, kind: "contract.pool.nominator", creator: null, counterparty: null,
      status: "active", deadline: null, last_seqno: 21, updated_at: 1_700_001_100,
      data: { ...poolData, total_balance_at_risk: "7100000000" },
    }]);
    const publicKey = Buffer.alloc(32, 0xff).toString("base64");
    const nextPublicKey = "validator-next-only-proof";
    for (const seqno of [500, 501]) {
      await db.recordValidatorSet({
        observed_mc_seqno: seqno,
        observed_at: 1_700_001_000 + seqno,
        validator_set: {
          utime_since: 1_700_000_000, utime_until: 1_700_100_000,
          total: 1, main: 1, total_weight: "100",
          validators: [{ public_key: publicKey, adnl_address: "adnl-proof", weight: "100", cumulative_weight: "100" }],
        },
        next_validator_set: {
          utime_since: 1_700_100_000, utime_until: 1_700_200_000,
          total: 2, main: 2, total_weight: "200",
          validators: [
            { public_key: publicKey, adnl_address: "adnl-proof", weight: "100", cumulative_weight: "100" },
            { public_key: nextPublicKey, adnl_address: "adnl-next", weight: "100", cumulative_weight: "200" },
          ],
        },
        signatures: [{ node_id_short: "proof-signer", signature: "proof-signature" }],
      });
    }
    const app = buildServer(db, new Metrics());
    const pool = await app.inject(`/explorer/staking/pools/${encodeURIComponent(poolAddress)}`);
    expect(pool.statusCode).toBe(200);
    expect(pool.json().result).toMatchObject({
      pool: { address: poolAddress, data: { total_balance_at_risk: "7100000000" } },
      history: [{ observed_at: 1_700_001_100 }, { observed_at: 1_700_001_000 }],
      effective_stake: { max_stake_factor_raw: 65_536, max_stake_factor: 1, effective_stake_cap: "10000000000000", surplus_earns: false },
    });
    const validators = await app.inject("/explorer/validators");
    expect(validators.json().result).toMatchObject({
      observed_mc_seqno: 501,
      validator_set: { total: 1 },
      next_validator_set: { total: 2 },
      staking: {
        current_election_available: false,
        current_election_stake: "9000000000",
        latest_cycle: { election_id: 100, rewards: "80000000" },
        effective_stake: { max_stake_factor: 1, surplus_earns: false },
      },
    });
    const validator = await app.inject(`/explorer/validators/${encodeURIComponent(publicKey)}`);
    expect(validator.json().result).toMatchObject({
      public_key: publicKey, currently_selected: true, selected_for_next_set: true,
      selected_sets: 2, observed_signature_count: 1,
      reward_attribution_available: false, signature_attribution_available: false,
      effective_stake: { max_stake_factor: 1, surplus_earns: false },
      history: [{ observed_mc_seqno: 501, selection_phase: "current" }, { observed_mc_seqno: 500 }],
    });
    const routeSafeValidator = await app.inject(
      `/explorer/validators/${publicKey.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`,
    );
    expect(routeSafeValidator.statusCode).toBe(200);
    expect(routeSafeValidator.json().result.public_key).toBe(publicKey);
    const nextValidator = await app.inject(`/explorer/validators/${encodeURIComponent(nextPublicKey)}`);
    expect(nextValidator.statusCode).toBe(200);
    expect(nextValidator.json().result).toMatchObject({
      public_key: nextPublicKey, currently_selected: false, selected_for_next_set: true,
      selected_sets: 2,
      history: [
        { observed_mc_seqno: 501, selection_phase: "next", adnl_address: "adnl-next" },
        { observed_mc_seqno: 500, selection_phase: "next", adnl_address: "adnl-next" },
      ],
    });
    await app.close();
  });

  it("serves evidence-bearing address labels and resolves exact names", async () => {
    const address = `0:${"82".repeat(32)}`;
    await db.pool.query(`INSERT INTO explorer_address_labels
      (address,label,category,source,source_url,verified,updated_at)
      VALUES($1,'Genesis Treasury','system','genesis manifest','https://tos.network',true,1700002000)`, [address]);
    const app = buildServer(db, new Metrics());
    const label = await app.inject(`/explorer/labels/${encodeURIComponent(address)}`);
    expect(label.json().result).toMatchObject({ label: "Genesis Treasury", verified: true });
    // An unlabeled address is a normal answer, not a 404; bad input stays 400.
    const none = await app.inject(`/explorer/labels/${encodeURIComponent(`0:${"83".repeat(32)}`)}`);
    expect(none.statusCode).toBe(200);
    expect(none.json()).toEqual({ ok: true, result: null });
    expect((await app.inject("/explorer/labels/not-an-address")).statusCode).toBe(400);
    const search = await app.inject("/explorer/search?q=Genesis%20Treasury");
    expect(search.json().result).toMatchObject({ kind: "label", result: { address } });
    await app.close();
  });

  it("returns only well-formed, unexpired locations from the newest published statistics", async () => {
    await db.pool.query("TRUNCATE explorer_validator_statistics");
    expect((await db.publishedValidatorLocations(1000)).size).toBe(0);
    const loc = (adnl: string, expires_at: number) => ({ adnl_id: adnl, public_address: "10.0.0.1", public_port: null, country: null, city: null, asn: null, provider: null, data_center: null, observed_at: 900, expires_at, database: "d", license: "l" });
    const stats = (since: number, validators: unknown[]) => ({ term: { since }, observed_mc_seqno: since, observed_at: since, validators });
    await db.recordValidatorStatistics(stats(10, [{ validator_id: "old", location: loc("a", 5000) }]));
    await db.recordValidatorStatistics(stats(20, [
      { validator_id: "live", location: loc("b", 2000) },
      { validator_id: "expired", location: loc("c", 1000) },
      { validator_id: "none", location: null },
      { validator_id: "broken", location: { adnl_id: "d", expires_at: 2000 } },
      null,
    ]));
    expect([...(await db.publishedValidatorLocations(1000)).keys()]).toEqual(["live"]);
  });

  it("keeps chain-named system contract labels current without touching other labels", async () => {
    const config = `-1:${"55".repeat(32)}`, elector = `-1:${"33".repeat(32)}`, moved = `-1:${"44".repeat(32)}`, treasury = `0:${"82".repeat(32)}`;
    await db.pool.query("TRUNCATE explorer_address_labels");
    await db.pool.query(`INSERT INTO explorer_address_labels(address,label,category,source,source_url,verified,updated_at)
      VALUES($1,'Genesis Treasury','system','genesis manifest',NULL,true,1),($2,'Hand-named elector','system','operator registry',NULL,true,1)`, [treasury, moved]);
    const entry = (address: string, label: string, param: number) => ({ address, label, category: "system" as const, source: `chain: config param ${param} at masterchain 7` });
    await db.replaceSystemLabels([entry(config, "Config contract", 0), entry(elector, "Elector contract", 1)], 100);
    // Byte order, so the expected order holds under any database collation
    // (a locale collation ignores the leading "-" of masterchain addresses).
    const rows = async () => (await db.pool.query(`SELECT address,label,source FROM explorer_address_labels ORDER BY address COLLATE "C"`)).rows;
    expect((await rows()).map((r) => r.label)).toEqual(["Elector contract", "Hand-named elector", "Config contract", "Genesis Treasury"]);
    // The elector moves to an address another source already names: that label stays,
    // and the old chain label is removed.
    await db.replaceSystemLabels([entry(config, "Config contract", 0), entry(moved, "Elector contract", 1)], 200);
    expect((await rows()).map((r) => `${r.address.slice(0, 4)} ${r.label}`)).toEqual(["-1:4 Hand-named elector", "-1:5 Config contract", "0:82 Genesis Treasury"]);
    await expect(db.replaceSystemLabels([{ ...entry(config, "Config contract", 0), source: "operator registry" }])).rejects.toThrow(/chain configuration/);
    await expect(db.replaceSystemLabels([])).rejects.toThrow(/No system labels/);
    const app = buildServer(db, new Metrics());
    const search = await app.inject("/explorer/search?q=Config%20contract");
    expect(search.json().result).toMatchObject({ kind: "label", result: { address: config } });
    await app.close();
  });

  it("discovers assets and atomically refreshes owner positions", async () => {
    const owner = `0:${"99".repeat(32)}`;
    const master = `0:${"aa".repeat(32)}`;
    await db.replaceAssetSnapshot(owner, decodeNodeTokenPositions({ tokens: [{
      token_master: master, token_wallet: `0:${"bb".repeat(32)}`, last_lt: "700",
    }] }), [], [{
      address: master, kind: "token", updated_at: 1_700_000_700,
      data: decodeNodeTokenData({ "@type": "ext.tokens.tokenMasterData", mintable: true, admin_address: "0:admin", token_content: "content-boc", token_wallet_code: "wallet-boc", token_name: "Indexed Credit", total_supply: "1000" }),
    }]);
    const app = buildServer(db, new Metrics());
    const listing = await app.inject("/explorer/assets?kind=token");
    expect(listing.statusCode).toBe(200);
    expect(listing.json().result[0]).toMatchObject({ address: master, holder_count: 1 });
    const suggestions = await app.inject("/explorer/search/suggest?q=Indexed%20Credit");
    expect(suggestions.json().result).toEqual(expect.arrayContaining([{ kind: "asset", title: "Indexed Credit", subtitle: "token", value: master, route: `/token/${master}` }]));
    const detail = await app.inject(`/explorer/assets/${encodeURIComponent(master)}`);
    expect(detail.json().result.holders[0]).toMatchObject({ owner_address: owner, last_lt: "700" });
    const holders = await app.inject(`/explorer/assets/${encodeURIComponent(master)}/holders`);
    expect(holders.json()).toMatchObject({ total: 1, result: [{ owner_address: owner, last_lt: "700" }] });
    const observed = await app.inject(`/explorer/assets/activity?asset=${encodeURIComponent(master)}`);
    expect(observed.json()).toMatchObject({ total: 1, result: [{ event_type: "observed", asset_address: master, owner_address: owner }] });
    const search = await app.inject(`/explorer/search?q=${encodeURIComponent(master)}`);
    expect(search.json().result).toMatchObject({ kind: "asset", result: { address: master } });

    await db.replaceAssetSnapshot(owner, [], [], []);
    const refreshed = await app.inject(`/explorer/assets/${encodeURIComponent(master)}`);
    expect(refreshed.json().result.holder_count).toBe(0);
    const removed = await app.inject(`/explorer/assets/activity?asset=${encodeURIComponent(master)}`);
    expect(removed.json().result.map((event: { event_type: string }) => event.event_type).sort()).toEqual(["observed", "removed"]);
    await app.close();
  });

  it("records token balances, orders holders by them and rescans owners whose wallets transact", async () => {
    await db.pool.query("TRUNCATE explorer_assets, explorer_asset_positions, explorer_asset_position_events, explorer_asset_accounts");
    const master = `0:${"a7".repeat(32)}`;
    const small = { owner: `0:${"e1".repeat(32)}`, wallet: `0:${"f1".repeat(32)}` };
    const large = { owner: `0:${"e2".repeat(32)}`, wallet: `0:${"f2".repeat(32)}` };
    const unread = { owner: `0:${"e3".repeat(32)}`, wallet: `0:${"f3".repeat(32)}` };
    const asset = { address: master, kind: "token" as const, updated_at: 1_700_000_900, data: {} };
    // Balances above 2^64 survive exactly.
    await db.replaceAssetSnapshot(small.owner, [{ token_master: master, token_wallet: small.wallet, last_lt: "900", balance: "5" }], [], [asset]);
    await db.replaceAssetSnapshot(large.owner, [{ token_master: master, token_wallet: large.wallet, last_lt: "800", balance: "123456789012345678901234567890" }], [], [asset]);
    await db.replaceAssetSnapshot(unread.owner, [{ token_master: master, token_wallet: unread.wallet, last_lt: "950", balance: null }], [], [asset]);
    const app = buildServer(db, new Metrics());
    const holders = (await app.inject(`/explorer/assets/${encodeURIComponent(master)}/holders`)).json();
    expect(holders.result.map((holder: { owner_address: string; balance: string | null }) => [holder.owner_address, holder.balance])).toEqual([
      [large.owner, "123456789012345678901234567890"], [small.owner, "5"], [unread.owner, null],
    ]);
    expect(holders).toMatchObject({ total: 3, balance_total: "123456789012345678901234567895", balance_unknown: 1 });
    await expect(db.pool.query("UPDATE explorer_asset_positions SET balance=-1 WHERE owner_address=$1", [small.owner])).rejects.toThrow(/check/i);

    // A transaction on a known token wallet queues its owner for a rescan,
    // though the owner itself did not transact.
    await db.pool.query("UPDATE explorer_asset_accounts SET scanned_at=last_seen_at");
    const touched = block(900, "wallet-touch");
    touched.transactions = touched.transactions.map((transaction) => ({ ...transaction, account: small.wallet.toUpperCase(), workchain: 0 }));
    await db.applyBundles([bundle(900, [{ ...touched, workchain: 0 }])]);
    const pending = await db.pendingAssetAccounts(10);
    expect(pending).toContain(small.owner);
    expect(pending).not.toContain(large.owner);
    await app.close();
  });

  it("finds tokens by symbol or exact name, and offers shared symbols as candidates", async () => {
    await db.pool.query("TRUNCATE explorer_assets, explorer_asset_positions, explorer_asset_position_events, explorer_asset_accounts");
    const token = (byte: string, name: string | null, symbol: string | null) => ({
      address: `0:${byte.repeat(32)}`, kind: "token" as const, updated_at: 1_700_001_000,
      data: { token_name: name, token_symbol: symbol, total_supply: "1" },
    });
    const alpha = token("a1", "Explorer Test Token Alpha", "XTA");
    const dupOne = token("a2", "Copy One", "DUP"), dupTwo = token("a3", "Copy Two", "DUP");
    const unnamed = token("a4", null, "SOLO");
    await db.replaceAssetSnapshot(`0:${"0e".repeat(32)}`, [], [], [alpha, dupOne, dupTwo, unnamed]);
    const app = buildServer(db, new Metrics());
    const search = async (q: string) => (await app.inject(`/explorer/search?q=${encodeURIComponent(q)}`)).json().result;
    const suggest = async (q: string) => (await app.inject(`/explorer/search/suggest?q=${encodeURIComponent(q)}`)).json().result
      .filter((item: { kind: string }) => item.kind === "asset");
    // A unique symbol or name, in any case, is an exact hit.
    expect(await search("xta")).toMatchObject({ kind: "asset", result: { address: alpha.address } });
    expect(await search("Explorer Test Token Alpha")).toMatchObject({ kind: "asset", result: { address: alpha.address } });
    expect(await search("SOLO")).toMatchObject({ kind: "asset", result: { address: unnamed.address } });
    // A symbol two tokens share picks neither; both are suggested.
    expect(await search("DUP")).toBeNull();
    const full = async (q: string) => (await app.inject(`/explorer/search?q=${encodeURIComponent(q)}`)).json();
    // The shared tokens come back as candidates, however many other records
    // match the prefix: four labels and four contracts here, which fill the
    // suggestion list.
    await db.pool.query(`INSERT INTO explorer_address_labels(address,label,category,source,source_url,verified,updated_at)
      SELECT '0:'||repeat(to_hex(16+i),32),'DUP label '||i,'community','test',NULL,false,1 FROM generate_series(1,4) i`);
    await db.pool.query(`INSERT INTO explorer_contracts(address,kind,status,last_seqno,updated_at,data,sync_epoch)
      SELECT '0:'||repeat(to_hex(32+i),32),'service_actor','active',1,1,jsonb_build_object('name','DUP service '||i),0 FROM generate_series(1,4) i`);
    expect((await suggest("DUP"))).toHaveLength(0);
    expect(await full("dup")).toMatchObject({ result: null, candidates: [
      expect.objectContaining({ kind: "asset", title: "Copy One (DUP)", value: dupOne.address, route: `/token/${dupOne.address}` }),
      expect.objectContaining({ kind: "asset", title: "Copy Two (DUP)", value: dupTwo.address }),
    ] });
    await db.pool.query("DELETE FROM explorer_address_labels WHERE label LIKE 'DUP label %'");
    await db.pool.query("DELETE FROM explorer_contracts WHERE data->>'name' LIKE 'DUP service %'");
    // A one-character symbol has no prefix suggestions, but a shared one still
    // returns its tokens; a unique one is an exact hit; nothing matching
    // returns no candidates.
    await db.replaceAssetSnapshot(`0:${"0e".repeat(32)}`, [], [], [token("b1", "Ex One", "X"), token("b2", "Ex Two", "X"), token("b3", "Why", "Y")]);
    expect((await full("x")).candidates.map((item: { value: string }) => item.value)).toEqual([`0:${"b1".repeat(32)}`, `0:${"b2".repeat(32)}`]);
    expect(await search("Y")).toMatchObject({ kind: "asset", result: { address: `0:${"b3".repeat(32)}` } });
    expect(await full("nothing-like-this")).toEqual({ ok: true, result: null, candidates: [] });
    expect((await suggest("DUP")).map((item: { value: string }) => item.value).sort()).toEqual([dupOne.address, dupTwo.address]);
    // A named token is found by its symbol prefix and titled with both.
    expect(await suggest("XT")).toEqual([expect.objectContaining({ title: "Explorer Test Token Alpha (XTA)", value: alpha.address, route: `/token/${alpha.address}` })]);
    expect(await suggest("SO")).toEqual([expect.objectContaining({ title: "SOLO" })]);
    // LIKE wildcards in the query are literal.
    expect(await suggest("X%")).toEqual([]);
    await app.close();
  });

  it("retries an unread balance after the node recovers, with no new transaction", async () => {
    await db.pool.query("TRUNCATE explorer_assets, explorer_asset_positions, explorer_asset_position_events, explorer_asset_accounts");
    const owner = `0:${"c1".repeat(32)}`, master = `0:${"c2".repeat(32)}`, wallet = `0:${"c3".repeat(32)}`;
    await db.pool.query("INSERT INTO explorer_asset_accounts(address,last_seen_at,scanned_at) VALUES($1,10,0)", [owner]);
    let nodeUp = false;
    const balanceReads: string[] = [];
    const rpc = {
      accountTokens: async () => [{ token_master: master, token_wallet: wallet, last_lt: "10" }],
      accountNfts: async () => [],
      tokenData: async () => { throw new Error("not a token"); },
      tokenWalletBalance: async (address: string) => {
        balanceReads.push(address);
        if (!nodeUp) throw new Error("fetch failed");
        return "42";
      },
    } as unknown as TosRpc;
    const projector = new Projector(db, rpc, new Metrics(), { sourceUrl: "http://source", pollMs: 1, batchSize: 1, contractSyncMs: 1 });
    const sync = () => (projector as unknown as { syncAssets(): Promise<void> }).syncAssets();
    const stored = async () => (await db.pool.query("SELECT balance::text FROM explorer_asset_positions WHERE owner_address=$1", [owner])).rows;
    const start = Date.now();
    try {
      // The first read fails: the holding is kept with an unknown balance and
      // the owner is no longer pending.
      await sync();
      expect(await stored()).toEqual([{ balance: null }]);
      expect(await db.pendingAssetAccounts(10)).toEqual([]);
      // Within the retry interval nothing is read again.
      nodeUp = true;
      await sync();
      expect(balanceReads).toEqual([wallet]);
      // After it, the balance is read and published without any transaction.
      vi.spyOn(Date, "now").mockReturnValue(start + (BALANCE_RETRY_SECONDS + 1) * 1000);
      await sync();
      expect(balanceReads).toEqual([wallet, wallet]);
      expect(await stored()).toEqual([{ balance: "42" }]);
      // A read balance is not retried.
      vi.spyOn(Date, "now").mockReturnValue(start + (2 * BALANCE_RETRY_SECONDS + 2) * 1000);
      await sync();
      expect(balanceReads).toHaveLength(2);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("finds the owners of transacting wallets through an index, not a scan of every position", async () => {
    await db.pool.query("TRUNCATE explorer_asset_positions");
    await db.pool.query(`INSERT INTO explorer_asset_positions(owner_address,asset_address,position_address,kind,last_lt,balance)
      SELECT '0:'||lpad(to_hex(i),64,'0'),'0:'||repeat('ab',32),'0:'||lpad(to_hex(i+1000000),64,'0'),'token',i,i
      FROM generate_series(1,20000) i`);
    await db.pool.query("ANALYZE explorer_asset_positions");
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      // Planning only: EXPLAIN without ANALYZE does not run the insert.
      const plan = await client.query(`EXPLAIN (FORMAT JSON) ${WALLET_OWNER_REQUEUE_SQL}`,
        [JSON.stringify([{ account: `0:${"ff".repeat(32)}` }]), 1]);
      type PlanNode = { "Node Type": string; "Relation Name"?: string; "Index Name"?: string; Plans?: PlanNode[] };
      const nodes: PlanNode[] = [];
      const walk = (node: PlanNode) => { nodes.push(node); node.Plans?.forEach(walk); };
      walk((plan.rows[0] as { "QUERY PLAN": { Plan: PlanNode }[] })["QUERY PLAN"][0]!.Plan);
      const positions = nodes.filter((node) => node["Relation Name"] === "explorer_asset_positions");
      expect(positions.map((node) => node["Node Type"])).not.toContain("Seq Scan");
      expect(positions.map((node) => node["Index Name"])).toContain("explorer_asset_positions_wallet");
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    await db.pool.query("TRUNCATE explorer_asset_positions");
  });

  it("lowers stored raw asset addresses when migrating to schema 16, without inventing ownership changes", async () => {
    await db.pool.query("TRUNCATE explorer_assets, explorer_asset_positions, explorer_asset_position_events");
    // Rewind to the data a database holds that indexed holdings before 16:
    // raw addresses as the wallet index prints them, in upper-case hex.
    await db.pool.query("DELETE FROM projection_schema_migrations WHERE version>=16");
    const owner = `0:${"d1".repeat(32)}`, other = `0:${"d2".repeat(32)}`;
    const MASTER = `0:${"AB".repeat(32)}`, WALLET = `0:${"CD".repeat(32)}`, ITEM = `0:${"EF".repeat(32)}`, TWICE = `0:${"A1".repeat(32)}`;
    // Not the raw form: case-sensitive, and must come through untouched.
    const friendly = "EQFriendlyMixedCaseAsset", friendlyWallet = "EQFriendlyMixedCaseWallet";
    const tokenData = (name: string) => JSON.stringify({ "@type": "ext.tokens.tokenMasterData", total_supply: "5", mintable: false, admin_address: "", token_content: "c", token_wallet_code: "w", token_name: name });
    await db.pool.query(
      `INSERT INTO explorer_assets(address,kind,updated_at,data) VALUES
        ($1,'token',10,$5),($2,'nft_item',11,'{}'),($3,'token',5,$6),(lower($3),'token',6,$7),($4,'token',1,'{}')`,
      [MASTER, ITEM, TWICE, friendly, tokenData("Upper Credit"), tokenData("Older spelling"), tokenData("Newer spelling")],
    );
    await db.pool.query(
      `INSERT INTO explorer_asset_positions(owner_address,asset_address,position_address,kind,last_lt) VALUES
        ($1,$3,$4,'token',100),($1,$5,$5,'nft_item',90),($1,$7,$8,'token',1),
        ($2,$6,$4,'token',40),($2,lower($6),lower($4),'token',50)`,
      [owner, other, MASTER, WALLET, ITEM, TWICE, friendly, friendlyWallet],
    );
    await db.pool.query(
      `INSERT INTO explorer_asset_position_events(owner_address,asset_address,position_address,kind,event_type,last_lt,observed_at) VALUES
        ($1,$3,$4,'token','removed',80,900),($1,$3,$4,'token','observed',100,1000),($1,$5,$5,'nft_item','observed',90,1001),
        ($1,$7,$8,'token','observed',1,1005),
        ($2,$6,$4,'token','observed',40,1002),($2,lower($6),lower($4),'token','observed',40,1003),($2,lower($6),lower($4),'token','observed',50,1004)`,
      [owner, other, MASTER, WALLET, ITEM, TWICE, friendly, friendlyWallet],
    );

    await db.migrate();
    await db.migrate();
    expect(await db.schemaVersion()).toBe(22);
    const assets = await db.pool.query("SELECT address,data->>'token_name' name FROM explorer_assets ORDER BY address COLLATE \"C\"");
    expect(assets.rows).toEqual([
      { address: TWICE.toLowerCase(), name: "Newer spelling" },
      { address: MASTER.toLowerCase(), name: "Upper Credit" },
      { address: ITEM.toLowerCase(), name: null },
      { address: friendly, name: null },
    ]);
    const positions = await db.pool.query("SELECT owner_address,asset_address,position_address,kind,last_lt::text FROM explorer_asset_positions p ORDER BY p.owner_address,p.last_lt DESC");
    expect(positions.rows).toEqual([
      { owner_address: owner, asset_address: MASTER.toLowerCase(), position_address: WALLET.toLowerCase(), kind: "token", last_lt: "100" },
      { owner_address: owner, asset_address: ITEM.toLowerCase(), position_address: ITEM.toLowerCase(), kind: "nft_item", last_lt: "90" },
      { owner_address: owner, asset_address: friendly, position_address: friendlyWallet, kind: "token", last_lt: "1" },
      { owner_address: other, asset_address: TWICE.toLowerCase(), position_address: WALLET.toLowerCase(), kind: "token", last_lt: "50" },
    ]);
    const history = () => db.pool.query("SELECT owner_address,asset_address,position_address,event_type,last_lt::text,observed_at::text FROM explorer_asset_position_events ORDER BY id");
    const migrated = (await history()).rows;
    // Every event keeps its type, logical time, observation time and order;
    // the one fact recorded under both spellings is kept once, as first seen.
    expect(migrated).toEqual([
      { owner_address: owner, asset_address: MASTER.toLowerCase(), position_address: WALLET.toLowerCase(), event_type: "removed", last_lt: "80", observed_at: "900" },
      { owner_address: owner, asset_address: MASTER.toLowerCase(), position_address: WALLET.toLowerCase(), event_type: "observed", last_lt: "100", observed_at: "1000" },
      { owner_address: owner, asset_address: ITEM.toLowerCase(), position_address: ITEM.toLowerCase(), event_type: "observed", last_lt: "90", observed_at: "1001" },
      { owner_address: owner, asset_address: friendly, position_address: friendlyWallet, event_type: "observed", last_lt: "1", observed_at: "1005" },
      { owner_address: other, asset_address: TWICE.toLowerCase(), position_address: WALLET.toLowerCase(), event_type: "observed", last_lt: "40", observed_at: "1002" },
      { owner_address: other, asset_address: TWICE.toLowerCase(), position_address: WALLET.toLowerCase(), event_type: "observed", last_lt: "50", observed_at: "1004" },
    ]);

    // The wallet index answers with the same holdings at the same logical
    // times, still in upper case. Nothing changed on chain, so nothing may be
    // recorded as observed or removed, and no second asset row may appear.
    await db.replaceAssetSnapshot(owner,
      decodeNodeTokenPositions({ tokens: [{ token_master: MASTER, token_wallet: WALLET, last_lt: "100" }, { token_master: friendly, token_wallet: friendlyWallet, last_lt: "1" }] }),
      decodeNodeNftPositions({ nfts: [{ nft_item: ITEM, collection: null, last_lt: "90" }] }),
      [{ address: MASTER.toLowerCase(), kind: "token", updated_at: 20, data: decodeNodeTokenData(JSON.parse(tokenData("Upper Credit"))) }]);
    expect((await history()).rows).toEqual(migrated);
    expect((await db.pool.query("SELECT count(*)::int n FROM explorer_assets WHERE lower(address)=lower($1)", [MASTER])).rows[0].n).toBe(1);
    expect((await db.pool.query("SELECT count(*)::int n FROM explorer_assets")).rows[0].n).toBe(4);

    // The stored history and holders answer for the address however it is spelled.
    const app = buildServer(db, new Metrics());
    for (const spelling of [MASTER, MASTER.toLowerCase()]) {
      const activity = await app.inject(`/explorer/assets/activity?asset=${encodeURIComponent(spelling)}`);
      expect(activity.json()).toMatchObject({ total: 2 });
      expect(activity.json().result.map((event: { event_type: string; last_lt: string }) => `${event.event_type}@${event.last_lt}`).sort()).toEqual(["observed@100", "removed@80"]);
      const detail = await app.inject(`/explorer/assets/${encodeURIComponent(spelling)}`);
      expect(detail.json().result).toMatchObject({ address: MASTER.toLowerCase(), holder_count: 1 });
      expect(detail.json().result.holders[0]).toMatchObject({ owner_address: owner, last_lt: "100" });
    }
    await app.close();
    await db.pool.query("TRUNCATE explorer_assets, explorer_asset_positions, explorer_asset_position_events");
  });

  it("converts assets stored under the former jetton name when migrating to schema 12", async () => {
    const tables = [["explorer_assets", "'jetton','nft_item','nft_collection'"], ["explorer_asset_positions", "'jetton','nft_item'"], ["explorer_asset_position_events", "'jetton','nft_item'"]] as const;
    await db.pool.query("TRUNCATE explorer_assets, explorer_asset_positions, explorer_asset_position_events");
    // Rewind to the schema 11 shape and data a database migrated before 12 holds.
    await db.pool.query("DELETE FROM projection_schema_migrations WHERE version>=12");
    for (const [table, kinds] of tables) {
      await db.pool.query(`ALTER TABLE ${table} DROP CONSTRAINT ${table}_kind_check`);
      await db.pool.query(`ALTER TABLE ${table} ADD CONSTRAINT ${table}_kind_check CHECK (kind IN (${kinds}))`);
    }
    await db.pool.query("DROP INDEX explorer_assets_name_prefix");
    await db.pool.query("CREATE INDEX explorer_assets_name_prefix ON explorer_assets(lower(COALESCE(data->>'jetton_name',data->>'jetton_symbol','')) text_pattern_ops)");
    const master = `0:${"ca".repeat(32)}`, item = `0:${"cb".repeat(32)}`, owner = `0:${"cc".repeat(32)}`;
    await db.pool.query(
      `INSERT INTO explorer_assets(address,kind,updated_at,data) VALUES
        ($1,'jetton',1,'{"@type":"ext.tokens.jettonMasterData","total_supply":"5","mintable":false,"admin_address":"","jetton_content":"c","jetton_wallet_code":"w","jetton_name":"Legacy Credit","jetton_symbol":"LC"}'),
        ($2,'nft_item',2,'{"@type":"ext.tokens.nftItemData","init":true,"index":1,"collection_address":"0:c","owner_address":"0:o","individual_content":"x"}')`,
      [master, item],
    );
    await db.pool.query("INSERT INTO explorer_asset_positions VALUES ($1,$2,'0:wallet','jetton',9),($1,$3,NULL,'nft_item',8)", [owner, master, item]);
    await db.pool.query("INSERT INTO explorer_asset_position_events(owner_address,asset_address,position_address,kind,event_type,last_lt,observed_at) VALUES ($1,$2,'0:wallet','jetton','observed',9,1)", [owner, master]);

    await db.migrate();
    await db.migrate();
    expect(await db.schemaVersion()).toBe(22);
    for (const [table] of tables) {
      const kinds = await db.pool.query(`SELECT DISTINCT kind FROM ${table} ORDER BY kind`);
      expect(kinds.rows.map((row) => row.kind), table).not.toContain("jetton");
    }
    for (const statement of [
      "INSERT INTO explorer_assets(address,kind,updated_at,data) VALUES ('0:x','jetton',1,'{}')",
      "INSERT INTO explorer_asset_positions(owner_address,asset_address,kind,last_lt) VALUES ('0:x','0:y','jetton',1)",
      "INSERT INTO explorer_asset_position_events(owner_address,asset_address,kind,event_type,last_lt,observed_at) VALUES ('0:x','0:y','jetton','observed',1,1)",
    ]) {
      await expect(db.pool.query(statement), statement).rejects.toThrow(/kind_check/);
    }
    const stored = await db.pool.query("SELECT kind, data FROM explorer_assets WHERE address=$1", [master]);
    expect(stored.rows[0]).toEqual({ kind: "token", data: { "@type": "ext.tokens.tokenMasterData", total_supply: "5", mintable: false, admin_address: "", token_content: "c", token_wallet_code: "w", token_name: "Legacy Credit", token_symbol: "LC" } });
    expect((await db.pool.query("SELECT data->>'@type' type FROM explorer_assets WHERE address=$1", [item])).rows[0].type).toBe("ext.tokens.nftItemData");
    const index = await db.pool.query("SELECT indexdef FROM pg_indexes WHERE indexname='explorer_assets_name_prefix'");
    expect(index.rows[0].indexdef).toContain("token_name");

    const app = buildServer(db, new Metrics());
    expect((await app.inject("/explorer/assets?kind=token")).json().result).toEqual([expect.objectContaining({ address: master, kind: "token" })]);
    expect((await app.inject("/explorer/assets?kind=jetton")).statusCode).toBe(400);
    expect((await app.inject("/explorer/search/suggest?q=legacy")).json().result).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Legacy Credit (LC)", subtitle: "token", value: master })]));
    await app.close();
    await db.pool.query("TRUNCATE explorer_assets, explorer_asset_positions, explorer_asset_position_events");
  });

  it("serves only build attestations whose deployed code was matched by the importer", async () => {
    const address = `0:${"cc".repeat(32)}`;
    await db.pool.query(
      `INSERT INTO explorer_contract_verifications
       (address,compiler,compiler_version,repository_url,source_commit,source_digest,build_command,
        code_boc,verified_at,observed_mc_seqno,manifest)
       VALUES($1,'func','1.0','https://example.com/source','abc123',$2,'func contract.fc','boc',1700000900,500,'{}')
       ON CONFLICT(address) DO UPDATE SET verified_at=EXCLUDED.verified_at`,
      [address, "dd".repeat(32)],
    );
    const app = buildServer(db, new Metrics());
    const response = await app.inject(`/explorer/verifications/${encodeURIComponent(address)}`);
    expect(response.statusCode).toBe(200);
    expect(response.json().result).toMatchObject({ address, compiler: "func", observed_mc_seqno: 500 });
    const listing = await app.inject("/explorer/verifications");
    expect(listing.json()).toMatchObject({ total: 1, result: [{ address, compiler: "func" }] });
    const suggestion = await app.inject(`/explorer/search/suggest?q=${encodeURIComponent(address.slice(0, 20))}`);
    expect(suggestion.json().result).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "verification", route: `/contracts/verified/${address}` }),
    ]));
    const absent = await app.inject(`/explorer/verifications/${encodeURIComponent(`0:${"ee".repeat(32)}`)}`);
    expect(absent.statusCode).toBe(200);
    expect(absent.json()).toEqual({ ok: true, result: null });
    expect((await app.inject("/explorer/verifications/not-an-address")).statusCode).toBe(400);
    await app.close();
  });

  it("retains proof-backed governance configuration history without vote attribution", async () => {
    await db.recordGovernanceSnapshot({
      observed_mc_seqno: 700,
      observed_at: 1_700_003_000,
      parameters: [{ id: 0, bytes: "authority-a" }, { id: 34, bytes: "validators-a" }],
    });
    await db.recordGovernanceSnapshot({
      observed_mc_seqno: 701,
      observed_at: 1_700_003_100,
      parameters: [{ id: 0, bytes: "authority-a" }, { id: 34, bytes: "validators-b" }],
    });
    const app = buildServer(db, new Metrics());
    const response = await app.inject("/explorer/governance/history?limit=10");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      total: 2,
      result: [
        { observed_mc_seqno: 701, parameters: [{ id: 0, bytes: "authority-a" }, { id: 34, bytes: "validators-b" }] },
        { observed_mc_seqno: 700 },
      ],
    });
    await app.close();
  });

  it("keeps keyset pages stable while newer history arrives at scale", async () => {
    const blocks = Array.from({ length: 120 }, (_, blockIndex) => {
      const seqno = 10 + blockIndex;
      const projected = block(seqno, `load-${seqno}`);
      projected.transactions = Array.from({ length: 25 }, (_, txIndex) => ({
        hash: `tx-load-${seqno}-${txIndex.toString().padStart(2, "0")}`,
        account: `-1:${(txIndex % 2 ? "77" : "88").repeat(32)}`,
        lt: String(seqno * 1_000 + txIndex), workchain: -1,
        shard: "-9223372036854775808", seqno, fee: String(txIndex), in_msg_hash: null,
      }));
      return projected;
    });
    await db.applyBundles(blocks.map((projected) => bundle(projected.seqno, [projected])));
    const app = buildServer(db, new Metrics());
    const first = (await app.inject("/explorer/transactions?limit=200")).json();
    expect(first.result).toHaveLength(200);
    expect(new Set(first.result.map((row: { hash: string }) => row.hash)).size).toBe(200);

    await db.applyBundle(bundle(130, [block(130, "arrived-after-page-one")]));
    const second = (await app.inject(
      `/explorer/transactions?limit=200&cursor=${encodeURIComponent(first.next_cursor)}`,
    )).json();
    const overlap = second.result.filter((row: { hash: string }) =>
      first.result.some((old: { hash: string }) => old.hash === row.hash));
    expect(overlap).toEqual([]);
    expect(second.result.some((row: { hash: string }) => row.hash === "tx-arrived-after-page-one")).toBe(false);
    await app.close();
  }, 20_000);

  it("atomically replaces every block retired by a same-height reorg", async () => {
    const oldShard = block(7, "old-shard", 400);
    oldShard.workchain = 0;
    oldShard.shard = "-9223372036854775808";
    oldShard.transactions[0]!.workchain = 0;
    const oldMaster = block(400, "old-master", 400);
    await db.applyBundle(bundle(400, [oldMaster, oldShard]));

    const newShard = block(8, "new-shard", 400);
    newShard.workchain = 0;
    newShard.shard = "-9223372036854775808";
    newShard.transactions[0]!.workchain = 0;
    const newMaster = block(400, "new-master", 400);
    await db.applyBundle(bundle(400, [newMaster, newShard]));

    const rows = await db.pool.query<{ root_hash: string }>(
      "SELECT root_hash FROM explorer_blocks WHERE observed_mc_seqno=400 ORDER BY root_hash",
    );
    expect(rows.rows.map((row) => row.root_hash)).toEqual(["root-new-master", "root-new-shard"]);
    expect((await db.pool.query("SELECT 1 FROM explorer_transactions WHERE hash IN ('tx-old-master','tx-old-shard')")).rowCount).toBe(0);
  });

  it("binds DNS lifecycle history to the canonical full block identity", async () => {
    const observedAt = Math.floor(Date.now() / 1_000);
    const lastFillUpTime = observedAt - 100;
    const master = block(450, "dns-master");
    // As the node returns them, and as block 587002 is stored on the testnet:
    // base64, while the source states DNS checkpoints in hex.
    master.root_hash = "UQ9Kum4cORD/r4eVjt6AWHu+ExQMEJ1mw7+5AkFkxcw=";
    master.file_hash = "Ba9qta5b2lG5YkymNujs920uH+ybbz3MLg0LTTEKY8w=";
    await db.applyBundle(bundle(450, [master]));
    const rootHex = "510f4aba6e1c3910ffaf87958ede80587bbe13140c109d66c3bfb9024164c5cc";
    const fileHex = "05af6ab5ae5bda51b9624ca636e8ecf76d2e1fec9b6f3dcc2e0d0b4d310a63cc";
    const item: DnsDomainHistoryItem = {
      address: `0:${"44".repeat(32)}`,
      account_seqno: 9,
      observed_mc_seqno: 450,
      observed_at: observedAt,
      root_hash: rootHex,
      file_hash: fileHex,
      data: {
        name: "alice.tos", label: "alice", index: "1",
        // The Collection the zone resolves to on the public testnet.
        collection: `0:96c7add8dd2cecb5861e9a6c70f44e47a2884952264b97564fd57123b7070623`,
        owner: `0:${"55".repeat(32)}`, max_bid_address: null, max_bid_amount: "0",
        auction_end_time: 0, last_fill_up_time: lastFillUpTime,
        renewal_deadline: lastFillUpTime + 31_622_400, safe_to_resolve: true,
        content_boc_base64: "te6ccgEBAQEAAgAAAA==", content_hash: "66".repeat(32),
      },
    };
    await db.applyDnsHistory([item]);
    expect(await db.dnsCursor()).toEqual({ mcSeqno: 450, address: item.address });
    const app = buildServer(db, new Metrics());
    const response = await app.inject("/explorer/dns/domains/alice.tos");
    expect(response.statusCode).toBe(200);
    expect(response.json().result.current).toMatchObject({
      name: "alice.tos", status: "leased", safe_to_resolve: true,
      observed_mc_seqno: 450, root_hash: rootHex,
    });
    await app.close();
    await expect(db.applyDnsHistory([{ ...item, address: `0:${"45".repeat(32)}`, root_hash: "ef".repeat(32) }]))
      .rejects.toThrow("not canonical");
    await expect(db.applyDnsHistory([{ ...item, address: `0:${"45".repeat(32)}`, file_hash: "ef".repeat(32) }]))
      .rejects.toThrow("not canonical");
    for (const collection of ["", "0:abc", `0:${"5".repeat(63)}`, `0:${"AB".repeat(32)}`, "-1:cec2"]) {
      await expect(db.applyDnsHistory([{
        ...item, address: `0:${"46".repeat(32)}`, data: { ...item.data, collection },
      }])).rejects.toThrow("TIP-1 projection shape");
    }
    expect(await db.dnsCursor()).toEqual({ mcSeqno: 450, address: item.address });
  });

  it("rolls back a malformed projection without advancing its durable checkpoint", async () => {
    const before = await db.checkpoint();
    const malformed = block(401, "malformed");
    malformed.shard = "not-a-number";
    await expect(db.applyBundle(bundle(401, [malformed]))).rejects.toThrow();
    expect(await db.checkpoint()).toEqual(before);
    expect((await db.pool.query("SELECT 1 FROM explorer_blocks WHERE root_hash='root-malformed'")).rowCount).toBe(0);
  });
  it("reads compact PQ counts, legacy arrays and unavailable evidence through actual PostgreSQL", async () => {
    const cases = [
      { signatures: [{ node_id_short: "classic-a", signature: "a" }, { node_id_short: "classic-b", signature: "b" }], expected: 2 },
      { signatures: [], signature_count: 3, signature_payloads_retained: false, expected: 3 },
      { signatures: [], signatures_available: false, expected: null },
    ];
    for (const [index, sample] of cases.entries()) {
      const { expected, ...fields } = sample;
      await db.recordValidatorSet({ observed_mc_seqno: 9_000 + index, observed_at: 1_700_000_000, validator_set: null, ...fields });
      const app = buildServer(db, new Metrics());
      try {
        const response = await app.inject("/explorer/validators/signature-summary");
        expect(response.statusCode).toBe(200);
        expect(response.json().result).toEqual({ observed_mc_seqno: 9_000 + index, signature_count: expected, signatures_available: expected !== null });
        expect(response.body.length).toBeLessThan(200);
      } finally { await app.close(); }
    }
  });


 it("binds counts to producing sets, bounds protocol variants without losing counts, and retains rewards",async()=>{
  const hash="production-set";
  const blocks=Array.from({length:17},(_,i)=>({...block(900+i,`variant-${i}`),creator_id:"a".repeat(64),production_set_hash:hash,software_version:i,software_capabilities:String(i)}));
  await db.applyBundles(blocks.map(b=>bundle(b.seqno,[b])));
  const other={...block(920,"other-set"),creator_id:"a".repeat(64),production_set_hash:"other-set",software_version:99,software_capabilities:"99"};await db.applyBundle(bundle(other.seqno,[other]));
  const groups=await db.productionCounts(0,0,hash);
  expect(groups.reduce((n,g)=>n+g.count,0)).toBe(17);
  expect(groups.filter(g=>g.software_version!==null)).toHaveLength(16);
  expect(groups.find(g=>g.software_version===null)?.count).toBe(1);
  const state={seqno:920,elector:{active_id:1,active_hash:"h",credits:{},election:null,past:[]},records:[]};
  await db.recordValidatorRewardState(state);expect(await db.validatorRewardState()).toEqual(state);
 });
 it("claims the newest due block first in each attribution queue",async()=>{
  await db.resetChain();
  const now=9000000000;
  const empty={creator_id:null,production_set_hash:null,software_version:null,software_capabilities:null};
  const older={...block(1200,"older"),attribution_status:"unavailable" as const},newer={...block(1201,"newer"),attribution_status:"unavailable" as const};
  await db.applyBundle(bundle(older.seqno,[older]));await db.applyBundle(bundle(newer.seqno,[newer]));
  const first=await db.claimAttribution("n1",now,false);expect(first?.seqno).toBe(1201);
  expect(await db.finishAttribution(first!,{...empty,attribution_status:"unavailable"},now+10)).toBe(true);
  const second=await db.claimAttribution("n2",now,false);expect(second?.seqno).toBe(1200);
  // The older block becomes due first, yet the newer one is still taken first.
  expect(await db.finishAttribution(second!,{...empty,attribution_status:"unavailable"},now+5)).toBe(true);
  expect((await db.claimAttribution("n3",now+10,true))?.seqno).toBe(1201);
  expect((await db.claimAttribution("n4",now+10,true))?.seqno).toBe(1200);
  const indexes=await db.pool.query("SELECT indexname FROM pg_indexes WHERE tablename='explorer_blocks' AND indexname LIKE 'explorer_blocks_attribution%' ORDER BY indexname");
  expect(indexes.rows.map(r=>r.indexname)).toEqual(["explorer_blocks_attribution_due","explorer_blocks_attribution_fresh","explorer_blocks_attribution_newest","explorer_blocks_attribution_retry"]);
 });
 it("claims old retry blocks without walking every newer block",async()=>{
  await db.resetChain();
  const now=9000000000;
  // As on the testnet: 5,000 old blocks to retry, all due, under 40,000
  // newer blocks that are attributed already.
  await db.pool.query(`INSERT INTO explorer_blocks(workchain,shard,seqno,root_hash,file_hash,gen_utime,observed_mc_seqno,indexed_at,attribution_status,attribution_attempts,attribution_retry_at)
    SELECT -1,-9223372036854775808,s,'retry-r'||s,'retry-f'||s,1,s,1,CASE WHEN s<=5000 THEN 'unavailable' ELSE 'available' END,CASE WHEN s<=5000 THEN 3 ELSE 1 END,0 FROM generate_series(1,45000) s`);
  await db.pool.query("ANALYZE explorer_blocks");
  const filtered=(node:Record<string,unknown>):number=>Number(node["Rows Removed by Filter"]??0)+((node.Plans as Record<string,unknown>[]|undefined)??[]).reduce((sum,child)=>sum+filtered(child),0);
  const indexes=(node:Record<string,unknown>):string[]=>[...(node["Index Name"]?[String(node["Index Name"])]:[]),...((node.Plans as Record<string,unknown>[]|undefined)??[]).flatMap(indexes)];
  for(const [retry,index] of [[true,"explorer_blocks_attribution_retry"],[false,"explorer_blocks_attribution_fresh"]] as const){
   const result=(await db.pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${attributionCandidate(1,retry)}`,[now])).rows[0]["QUERY PLAN"][0];
   expect(filtered(result.Plan),`queue retry=${retry} filtered`).toBeLessThan(100);
   // Each queue has an index on exactly its predicate. Without it the
   // planner weighs a filtered walk of the plain seqno index against the
   // expression index as a near-tie, and live statistics can tip it.
   expect(indexes(result.Plan),`queue retry=${retry}`).toContain(index);
  }
  expect((await db.claimAttribution("old",now,true))?.seqno).toBe(5000);
 });
 it("finds the due attribution block without scanning a sleeping backlog",async()=>{
  await db.resetChain();
  const now=9000000000;
  // 20,000 newer blocks sleep (pruned state, retried tomorrow); one older block is due.
  await db.pool.query(`INSERT INTO explorer_blocks(workchain,shard,seqno,root_hash,file_hash,gen_utime,observed_mc_seqno,indexed_at,attribution_status,attribution_attempts,attribution_retry_at)
    SELECT -1,-9223372036854775808,s,'scale-r'||s,'scale-f'||s,1,s,1,'unavailable',3,CASE WHEN s=1 THEN $1::bigint-10 ELSE $1::bigint+86400 END FROM generate_series(1,20000) s`,[now]);
  await db.pool.query("ANALYZE explorer_blocks");
  const plan=async(time:number)=>(await db.pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${attributionCandidate(1,true)}`,[time])).rows[0]["QUERY PLAN"][0];
  const filtered=(node:Record<string,unknown>):number=>Number(node["Rows Removed by Filter"]??0)+((node.Plans as Record<string,unknown>[]|undefined)??[]).reduce((sum,child)=>sum+filtered(child),0);
  for(const [time,due] of [[now,1],[now-100,0]] as const){
   const result=await plan(time);
   expect(result.Plan["Actual Rows"]).toBe(due);
   // Through the due-time index, not a filter over the 20,000 sleeping rows.
   expect(filtered(result.Plan)).toBeLessThan(100);
  }
  expect((await db.claimAttribution("scale",now,true))?.seqno).toBe(1);
  // When everything is due, the newest still comes first.
  await db.pool.query("UPDATE explorer_blocks SET attribution_retry_at=0 WHERE workchain=-1");
  await db.pool.query("ANALYZE explorer_blocks");
  expect((await db.claimAttribution("dense",now,true))?.seqno).toBe(20000);
 });
 it("suggests blocks by number through an index, not by reading every block",async()=>{
  await db.resetChain();
  // 30,000 blocks across the masterchain and a basechain shard.
  await db.pool.query(`INSERT INTO explorer_blocks(workchain,shard,seqno,root_hash,file_hash,gen_utime,observed_mc_seqno,indexed_at)
    SELECT CASE WHEN s%2=0 THEN -1 ELSE 0 END,-9223372036854775808,s/2,'seqno-r'||s,'seqno-f'||s,1,s,1 FROM generate_series(1,30000) s`);
  await db.pool.query("ANALYZE explorer_blocks");
  const result=(await db.pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${BLOCK_SEQNO_SUGGEST_SQL}`,[7000])).rows[0]["QUERY PLAN"][0];
  const nodes=(node:Record<string,unknown>):Record<string,unknown>[]=>[node,...((node.Plans as Record<string,unknown>[]|undefined)??[]).flatMap(nodes)];
  expect(nodes(result.Plan).some((node)=>node["Node Type"]==="Seq Scan")).toBe(false);
  const rows=(await db.pool.query(BLOCK_SEQNO_SUGGEST_SQL,[7000])).rows;
  expect(rows.map((row)=>[row.workchain,row.seqno])).toEqual([[-1,7000],[0,7000]]);
 });
 it("finds the newest never-tried block through an index, not by sorting the backlog",async()=>{
  await db.resetChain();
  const now=9000000000;
  // 20,000 never-tried blocks beside 20,000 retried ones, all due.
  await db.pool.query(`INSERT INTO explorer_blocks(workchain,shard,seqno,root_hash,file_hash,gen_utime,observed_mc_seqno,indexed_at,attribution_status,attribution_attempts,attribution_retry_at)
    SELECT -1,-9223372036854775808,s,'fresh-r'||s,'fresh-f'||s,1,s,1,'unavailable',CASE WHEN s%2=0 THEN 0 ELSE 3 END,0 FROM generate_series(1,40000) s`);
  await db.pool.query("ANALYZE explorer_blocks");
  const nodes=(node:Record<string,unknown>):Record<string,unknown>[]=>[node,...((node.Plans as Record<string,unknown>[]|undefined)??[]).flatMap(nodes)];
  for(const retry of [false,true]){
   const result=(await db.pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${attributionCandidate(1,retry)}`,[now])).rows[0]["QUERY PLAN"][0];
   const all=nodes(result.Plan);
   expect(all.some((node)=>node["Node Type"]==="Sort"),`queue retry=${retry} sorted`).toBe(false);
   expect(all.some((node)=>String(node["Node Type"]).startsWith("Index")),`queue retry=${retry} used no index`).toBe(true);
   expect(result.Plan["Actual Rows"]).toBe(1);
  }
  expect((await db.claimAttribution("fresh",now,false))?.seqno).toBe(40000);
  expect((await db.claimAttribution("retry",now,true))?.seqno).toBe(39999);
 });
 it("retries attribution durably, preserves same-block results, and fences replaced blocks",async()=>{
  await db.resetChain();
  const pending={...block(1100,"attribution-pending"),attribution_status:"unavailable" as const};
  await db.applyBundle(bundle(pending.seqno,[pending]));
  const now=9000000000;
  const claims=await Promise.all([db.claimAttribution("first",now,false),db.claimAttribution("other",now,false)]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  const job=claims.find(Boolean);
  expect(job?.seqno).toBe(1100);
  const empty={creator_id:null,production_set_hash:null,software_version:null,software_capabilities:null};
  expect(await db.finishAttribution(job!,{...empty,attribution_status:"unavailable"},now+60)).toBe(true);
  expect(await db.claimAttribution("early",now+59,true)).toBeNull();
  const retry=await db.claimAttribution("second",now+60,true);expect(retry?.seqno).toBe(1100);
  const good={attribution_status:"available" as const,creator_id:"a".repeat(64),production_set_hash:"verified-set",software_version:16,software_capabilities:"3"};
  expect(await db.finishAttribution(retry!,good,0)).toBe(true);
  await db.applyBundle(bundle(pending.seqno,[pending]));
  const kept=await db.pool.query("SELECT attribution_status,creator_id FROM explorer_blocks WHERE workchain=-1 AND seqno=1100");
  expect(kept.rows[0]).toMatchObject({attribution_status:"available",creator_id:good.creator_id});
  const replacement={...block(1100,"replacement"),attribution_status:"unavailable" as const};
  await db.applyBundle(bundle(1100,[replacement]));
  expect(await db.finishAttribution(retry!,good,0)).toBe(false);
  const replacementJob=await db.claimAttribution("replacement",now+400,false);expect(replacementJob?.root_hash).toBe(replacement.root_hash);
  // A crashed claim becomes eligible again, and its old token cannot finish it.
  expect(await db.claimAttribution("premature",now+699,true)).toBeNull();
  const reclaimed=await db.claimAttribution("reclaimed",now+700,true);expect(reclaimed?.seqno).toBe(1100);
  expect(await db.finishAttribution(replacementJob!,good,0)).toBe(false);
  expect(await db.finishAttribution(reclaimed!,good,0)).toBe(true);
  const unknown={...block(1101,"missing-metadata"),attribution_status:"unavailable" as const};
  await db.applyBundle(bundle(1101,[unknown]));
  const counts=await db.productionCounts(unknown.gen_utime,unknown.gen_utime+1,"verified-set");
  expect(counts.some(r=>r.creator_id===null && r.count>0)).toBe(true);
  const earlier=await db.productionCounts(unknown.gen_utime,unknown.gen_utime+1,"verified-set",1100);
  expect(earlier.some(r=>r.creator_id===null)).toBe(false);
 });
});
