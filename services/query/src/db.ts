import pg from "pg";
import type { DnsDomainHistoryItem, ExplorerAsset, ExplorerContract, ExplorerStakingResponse, GovernanceSnapshot, TokenPosition, MasterchainBundle, NftPosition, ValidatorSetSnapshot } from "./types.js";

const { Pool } = pg;
const SCHEMA_VERSION = 22;

/** Queues the owners of known token wallets that appear in a transaction batch. */
/** Tables whose exact row counts the database keeps in explorer_row_counts. */
export const COUNTED_TABLES = ["explorer_blocks", "explorer_transactions"] as const;
/** The newest block of every shard, found one shard at a time through the primary key rather than by reading every block. */
export const STATUS_CHECKPOINTS_SQL = `WITH RECURSIVE shards AS (
  (SELECT workchain, shard FROM explorer_blocks ORDER BY workchain, shard LIMIT 1)
  UNION ALL
  SELECT next.workchain, next.shard FROM shards, LATERAL (
    SELECT b.workchain, b.shard FROM explorer_blocks b
    WHERE (b.workchain, b.shard) > (shards.workchain, shards.shard)
    ORDER BY b.workchain, b.shard LIMIT 1
  ) next
)
SELECT s.workchain, s.shard::text, (SELECT max(b.seqno) FROM explorer_blocks b WHERE b.workchain = s.workchain AND b.shard = s.shard)::int seqno
FROM shards s ORDER BY 1, 2`;

export const WALLET_OWNER_REQUEUE_SQL = `INSERT INTO explorer_asset_accounts(address,last_seen_at)
  SELECT DISTINCT p.owner_address,$2::bigint FROM jsonb_to_recordset($1::jsonb) AS x(account text)
    JOIN explorer_asset_positions p ON p.position_address=lower(x.account) AND p.kind='token'
  ON CONFLICT(address) DO UPDATE SET last_seen_at=GREATEST(explorer_asset_accounts.last_seen_at,EXCLUDED.last_seen_at)`;

/** The newest due attribution block of one queue, given the parameter numbers of the time and of the retry flag. */
/** Source prefix of labels taken from chain configuration. */
export const CHAIN_CONFIG_SOURCE = "chain: config param ";

/**
 * The newest due block in one attribution queue: blocks never tried, or
 * blocks to retry. The planner rewrites `(attempts>0)=false` into
 * `attempts<=0`, which the expression index never matched, so every claim
 * from the fresh queue sorted every masterchain block (2.4 s on the testnet
 * host). The fresh queue now has its own partial index on exactly
 * `attempts<=0`, and each queue's predicate is written out literally so the
 * claim and its index stay in step.
 */
export function attributionCandidate(time: number, retry: boolean): string {
  return `SELECT workchain,shard,seqno FROM explorer_blocks WHERE workchain=-1 AND attribution_status='unavailable'
          AND attribution_retry_at<=$${time} AND ${retry ? "attribution_attempts>0" : "attribution_attempts<=0"}
        ORDER BY seqno DESC LIMIT 1`;
}

/** Search suggestions for a block hash prefix ($1 is the escaped, lowercased prefix with a trailing %). */
/**
 * Inserts the hourly activity rows for the UTC hours in $1 (epoch seconds,
 * each a multiple of 3600), computed from the block and transaction tables.
 * refreshActivity deletes those hours first, so an hour with no block loses
 * its row.
 */
export const ACTIVITY_INSERT_SQL = `WITH hours AS (SELECT DISTINCT unnest($1::bigint[]) bucket),
  -- Each block's transactions are counted inside a per-block aggregate, which
  -- the planner cannot flatten into a join: it reads them through
  -- explorer_transactions_block. A range join over the hours is estimated far
  -- too large, and as a hash join one hour's refresh read every transaction.
  per_block AS (
    SELECT h.bucket, t.transactions, t.fees FROM hours h
    JOIN explorer_blocks x ON x.gen_utime >= h.bucket AND x.gen_utime < h.bucket + 3600
    CROSS JOIN LATERAL (
      SELECT count(*)::int transactions, COALESCE(sum(y.fee),0) fees FROM explorer_transactions y
      WHERE y.workchain=x.workchain AND y.shard=x.shard AND y.seqno=x.seqno) t)
  INSERT INTO explorer_activity_hourly(bucket,blocks,transactions,fees)
  SELECT bucket, count(*)::int, sum(transactions)::int, sum(fees) FROM per_block GROUP BY bucket`;

export async function refreshActivity(client: { query: (sql: string, values: unknown[]) => Promise<unknown> }, hours: Iterable<number | string>): Promise<void> {
  const buckets = [...hours].map(String);
  if (buckets.length === 0) return;
  await client.query("DELETE FROM explorer_activity_hourly WHERE bucket = ANY($1::bigint[])", [buckets]);
  await client.query(ACTIVITY_INSERT_SQL, [buckets]);
}

/** The UTC hour (epoch seconds) a block time falls in. */
export const activityHour = (genUtime: number): number => Math.floor(genUtime / 3600) * 3600;

/** Search suggestions for a block number ($1), in every workchain and shard. */
export const BLOCK_SEQNO_SUGGEST_SQL = "SELECT workchain,shard::text,seqno,root_hash FROM explorer_blocks WHERE seqno=$1 ORDER BY workchain,shard LIMIT 3";
export const BLOCK_HASH_SUGGEST_SQL = "SELECT workchain,shard::text,seqno,root_hash FROM explorer_blocks WHERE lower(root_hash) LIKE $1 OR lower(file_hash) LIKE $1 ORDER BY observed_mc_seqno DESC LIMIT 3";

/**
 * How far the source service's scan had reached, at least, when the contract,
 * staking and DNS projections were last committed; bounded by Query's own
 * checkpoint, up to which DNS history is applied.
 */
export interface ContractIndexProgress { indexed: number; head: number; observedAt: number }

export function parseContractIndex(value: string | undefined): ContractIndexProgress | null {
  if (value === undefined) return null;
  try {
    const parsed = JSON.parse(value) as Partial<ContractIndexProgress>;
    const fields = [parsed.indexed, parsed.head, parsed.observedAt];
    return fields.every((field) => Number.isSafeInteger(field) && (field as number) >= 0)
      ? { indexed: parsed.indexed as number, head: parsed.head as number, observedAt: parsed.observedAt as number }
      : null;
  } catch {
    return null;
  }
}
/** Where the source's indexer finds `.tos` on this network, as it last reported. */
export interface DnsZoneStatus {
  state: "resolved" | "unavailable";
  code: string | null;
  reason: string | null;
  root: string | null;
  /** Where the indexer took the root from; null when the source does not say. */
  root_source: "config_param_4" | "configured" | null;
  collection: string | null;
  mc_seqno: number;
  observed_at: number;
}

const DNS_ZONE_TEXT = 512;
const optionalText = (value: unknown, max: number): string | null | undefined =>
  value === null || value === undefined ? null : typeof value === "string" && value.length <= max ? value : undefined;

/**
 * Accepts the source's `dns_zone` only in its documented shape: a resolved
 * zone names its Collection, an unavailable one carries a code. Anything else
 * reads as unknown (null) rather than as a reason shown to readers.
 */
export function parseDnsZone(value: unknown, observedAt: number): DnsZoneStatus | null {
  if (typeof value !== "object" || value === null) return null;
  const zone = value as Record<string, unknown>;
  if (zone.state !== "resolved" && zone.state !== "unavailable") return null;
  const code = optionalText(zone.code, 64), reason = optionalText(zone.reason, DNS_ZONE_TEXT);
  const root = optionalText(zone.root, 80), collection = optionalText(zone.collection, 80);
  if (code === undefined || reason === undefined || root === undefined || collection === undefined) return null;
  if (code !== null && !/^[a-z_]+$/.test(code)) return null;
  for (const address of [root, collection]) if (address !== null && !/^-?\d+:[0-9a-fA-F]{64}$/.test(address)) return null;
  if (!Number.isSafeInteger(zone.mc_seqno) || (zone.mc_seqno as number) < 0) return null;
  if (zone.state === "resolved" ? collection === null : code === null) return null;
  return {
    state: zone.state, code, reason,
    root: root?.toLowerCase() ?? null,
    // Older sources omit it; an unrecognised value is not shown as either.
    root_source: zone.root_source === "config_param_4" || zone.root_source === "configured" ? zone.root_source : null,
    collection: collection?.toLowerCase() ?? null,
    mc_seqno: zone.mc_seqno as number, observed_at: observedAt,
  };
}

const RAW_ADDRESS = /^-?\d+:[0-9a-f]{64}$/;

/** A stored 32-byte block hash as lower-case hex, or null if it is not one. */
export function blockHashHex(stored: string): string | null {
  if (HEX_HASH.test(stored)) return stored;
  if (!/^[A-Za-z0-9+/]{43}=$/.test(stored)) return null;
  const bytes = Buffer.from(stored, "base64");
  // Only the canonical spelling: other padding bits would decode to the same
  // bytes, and a hash is one value with one stored form.
  return bytes.length === 32 && bytes.toString("base64") === stored ? bytes.toString("hex") : null;
}
const HEX_HASH = /^[0-9a-f]{64}$/;
const DNS_LEASE_SECONDS = 31_622_400;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projection_schema_migrations (
  version integer PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS projection_meta (
  key text PRIMARY KEY,
  value text NOT NULL
);
CREATE TABLE IF NOT EXISTS explorer_blocks (
  workchain integer NOT NULL,
  shard numeric(20,0) NOT NULL,
  seqno integer NOT NULL,
  root_hash text NOT NULL,
  file_hash text NOT NULL,
  gen_utime integer NOT NULL,
  observed_mc_seqno integer NOT NULL,
  indexed_at bigint NOT NULL,
  PRIMARY KEY (workchain, shard, seqno)
);
CREATE UNIQUE INDEX IF NOT EXISTS explorer_blocks_root_hash ON explorer_blocks(root_hash);
CREATE INDEX IF NOT EXISTS explorer_blocks_file_hash ON explorer_blocks(file_hash);
CREATE INDEX IF NOT EXISTS explorer_blocks_observed ON explorer_blocks(observed_mc_seqno);
CREATE TABLE IF NOT EXISTS explorer_transactions (
  hash text PRIMARY KEY,
  account text NOT NULL,
  lt numeric(20,0) NOT NULL,
  workchain integer NOT NULL,
  shard numeric(20,0) NOT NULL,
  seqno integer NOT NULL,
  fee numeric(40,0),
  in_msg_hash text,
  indexed_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS explorer_transactions_account ON explorer_transactions(account, lt DESC);
CREATE INDEX IF NOT EXISTS explorer_transactions_block ON explorer_transactions(workchain, shard, seqno, lt DESC);
CREATE INDEX IF NOT EXISTS explorer_transactions_recent ON explorer_transactions(indexed_at DESC, lt DESC);
CREATE TABLE IF NOT EXISTS explorer_contracts (
  address text PRIMARY KEY,
  kind text NOT NULL,
  creator text,
  counterparty text,
  status text,
  deadline numeric(20,0),
  last_seqno integer NOT NULL,
  updated_at bigint NOT NULL,
  data jsonb NOT NULL,
  sync_epoch bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS explorer_contracts_kind ON explorer_contracts(kind, updated_at DESC);
CREATE INDEX IF NOT EXISTS explorer_contracts_filters ON explorer_contracts(kind, creator, status, deadline);
`;

/** The projection_meta row that numbers writer leases, so a writer can tell it was superseded. */
const LEASE_EPOCH_KEY = "lease_epoch";

export class ProjectionDb {
  readonly pool: pg.Pool;
  /** The lease epoch this instance holds while it writes; null when it holds none. */
  private leaseEpoch: string | null = null;
  /** Why the lease's connection ended, once it has. */
  private leaseLost: Error | null = null;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString, max: Number(process.env.QUERY_DB_POOL_SIZE ?? 20) });
    // A connection the server ends (a database restart, an administrator)
    // emits 'error'. Unheard, that event ends the process; heard, the pool
    // drops the connection and the next query opens a new one. An idle
    // connection reports through the pool, one in use through itself.
    this.pool.on("error", (error) => {
      console.error("idle database connection ended", error.message);
    });
    this.pool.on("connect", (client) => {
      client.on("error", (error) => {
        console.error("database connection ended", error.message);
      });
    });
  }

  async migrate(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(1414480719)");
      await client.query(
        "CREATE TABLE IF NOT EXISTS projection_schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
      );
      const current = await client.query<{ version: number }>(
        "SELECT COALESCE(max(version),0)::int version FROM projection_schema_migrations",
      );
      const version = current.rows[0]?.version ?? 0;
      if (version > SCHEMA_VERSION) {
        throw new Error(`database schema ${version} is newer than supported ${SCHEMA_VERSION}`);
      }
      if (version < 1) {
        await client.query(SCHEMA);
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES (1)");
      }
      if (version < 2) {
        await client.query("ALTER TABLE explorer_transactions ADD COLUMN IF NOT EXISTS details jsonb NOT NULL DEFAULT '{}'::jsonb");
        await client.query(`CREATE TABLE IF NOT EXISTS explorer_messages (
          hash text NOT NULL,
          transaction_hash text NOT NULL REFERENCES explorer_transactions(hash) ON DELETE CASCADE,
          direction text NOT NULL CHECK (direction IN ('in','out')),
          kind text NOT NULL,
          source text,
          destination text,
          value numeric(40,0),
          bounced boolean,
          created_lt numeric(20,0),
          created_at integer,
          PRIMARY KEY(hash,transaction_hash,direction)
        )`);
        await client.query("CREATE INDEX IF NOT EXISTS explorer_messages_hash ON explorer_messages(hash)");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_messages_source ON explorer_messages(source,created_lt DESC)");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_messages_destination ON explorer_messages(destination,created_lt DESC)");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES (2)");
      }
      if (version < 3) {
        await client.query(`CREATE TABLE IF NOT EXISTS explorer_asset_accounts (
          address text PRIMARY KEY,
          last_seen_at bigint NOT NULL,
          scanned_at bigint NOT NULL DEFAULT 0
        )`);
        await client.query("CREATE INDEX IF NOT EXISTS explorer_asset_accounts_pending ON explorer_asset_accounts(scanned_at,last_seen_at)");
        await client.query(`CREATE TABLE IF NOT EXISTS explorer_assets (
          address text PRIMARY KEY,
          kind text NOT NULL CHECK (kind IN ('token','nft_item','nft_collection')),
          updated_at bigint NOT NULL,
          data jsonb NOT NULL
        )`);
        await client.query("CREATE INDEX IF NOT EXISTS explorer_assets_kind ON explorer_assets(kind,updated_at DESC,address)");
        await client.query(`CREATE TABLE IF NOT EXISTS explorer_asset_positions (
          owner_address text NOT NULL,
          asset_address text NOT NULL,
          position_address text,
          kind text NOT NULL CHECK (kind IN ('token','nft_item')),
          last_lt numeric(20,0) NOT NULL,
          PRIMARY KEY(owner_address,asset_address,kind)
        )`);
        await client.query("CREATE INDEX IF NOT EXISTS explorer_asset_positions_asset ON explorer_asset_positions(asset_address,last_lt DESC,owner_address)");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES (3)");
      }
      if (version < 4) {
        await client.query(`CREATE TABLE IF NOT EXISTS explorer_contract_verifications (
          address text PRIMARY KEY,
          compiler text NOT NULL,
          compiler_version text NOT NULL,
          repository_url text NOT NULL,
          source_commit text NOT NULL,
          source_digest text NOT NULL,
          build_command text NOT NULL,
          code_boc text NOT NULL,
          verified_at bigint NOT NULL,
          observed_mc_seqno integer NOT NULL,
          manifest jsonb NOT NULL
        )`);
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES (4)");
      }
      if (version < 5) {
        await client.query(`CREATE TABLE IF NOT EXISTS explorer_staking_overview (
          singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
          data jsonb NOT NULL,
          updated_at bigint NOT NULL
        )`);
        await client.query(`CREATE TABLE IF NOT EXISTS explorer_staking_cycles (
          election_id bigint PRIMARY KEY,
          unfreeze_at bigint NOT NULL,
          duration_seconds bigint NOT NULL,
          total_stake numeric(40,0) NOT NULL,
          rewards numeric(40,0) NOT NULL,
          reward_rate double precision NOT NULL,
          annualized_apr double precision,
          compounded_apy double precision,
          validator_count integer NOT NULL,
          vset_hash text NOT NULL,
          observed_at bigint NOT NULL
        )`);
        await client.query("CREATE INDEX IF NOT EXISTS explorer_staking_cycles_recent ON explorer_staking_cycles(election_id DESC)");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES (5)");
      }
      if (version < 6) {
        await client.query(`CREATE TABLE IF NOT EXISTS explorer_pool_snapshots (
          address text NOT NULL,
          observed_at bigint NOT NULL,
          status text,
          last_seqno integer NOT NULL,
          data jsonb NOT NULL,
          PRIMARY KEY(address,observed_at)
        )`);
        await client.query("CREATE INDEX IF NOT EXISTS explorer_pool_snapshots_recent ON explorer_pool_snapshots(address,observed_at DESC)");
        await client.query(`CREATE TABLE IF NOT EXISTS explorer_validator_sets (
          observed_mc_seqno integer PRIMARY KEY,
          observed_at bigint NOT NULL,
          data jsonb NOT NULL
        )`);
        await client.query("CREATE INDEX IF NOT EXISTS explorer_validator_sets_recent ON explorer_validator_sets(observed_at DESC,observed_mc_seqno DESC)");
        await client.query(`CREATE TABLE IF NOT EXISTS explorer_address_labels (
          address text PRIMARY KEY,
          label text NOT NULL,
          category text NOT NULL,
          source text NOT NULL,
          source_url text,
          verified boolean NOT NULL DEFAULT false,
          updated_at bigint NOT NULL
        )`);
        await client.query("CREATE INDEX IF NOT EXISTS explorer_address_labels_search ON explorer_address_labels(lower(label),category,address)");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES (6)");
      }
      if (version < 7) {
        await client.query(`CREATE TABLE IF NOT EXISTS explorer_asset_position_events (
          id bigserial PRIMARY KEY,
          owner_address text NOT NULL,
          asset_address text NOT NULL,
          position_address text,
          kind text NOT NULL CHECK (kind IN ('token','nft_item')),
          event_type text NOT NULL CHECK (event_type IN ('observed','removed')),
          last_lt numeric(20,0) NOT NULL,
          observed_at bigint NOT NULL,
          UNIQUE(owner_address,asset_address,kind,last_lt,event_type)
        )`);
        await client.query("CREATE INDEX IF NOT EXISTS explorer_asset_position_events_recent ON explorer_asset_position_events(observed_at DESC,id DESC)");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_asset_position_events_asset ON explorer_asset_position_events(asset_address,observed_at DESC,id DESC)");
        await client.query(`CREATE TABLE IF NOT EXISTS explorer_governance_snapshots (
          observed_mc_seqno integer PRIMARY KEY,
          observed_at bigint NOT NULL,
          data jsonb NOT NULL
        )`);
        await client.query("CREATE INDEX IF NOT EXISTS explorer_governance_snapshots_recent ON explorer_governance_snapshots(observed_at DESC,observed_mc_seqno DESC)");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_address_labels_prefix ON explorer_address_labels(lower(label) text_pattern_ops)");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_address_labels_address_prefix ON explorer_address_labels(address text_pattern_ops)");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_contracts_name_prefix ON explorer_contracts(lower(COALESCE(data->>'name',data->>'title','')) text_pattern_ops)");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_contracts_address_prefix ON explorer_contracts(address text_pattern_ops)");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_assets_name_prefix ON explorer_assets(lower(COALESCE(data->>'token_name',data->>'token_symbol','')) text_pattern_ops)");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_assets_address_prefix ON explorer_assets(address text_pattern_ops)");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_transactions_hash_prefix ON explorer_transactions(lower(hash) text_pattern_ops)");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_messages_hash_prefix ON explorer_messages(lower(hash) text_pattern_ops)");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_verifications_address_prefix ON explorer_contract_verifications(address text_pattern_ops)");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES (7)");
      }
      if (version < 8) {
        await client.query(`CREATE TABLE IF NOT EXISTS explorer_dns_domain_history (
          address text NOT NULL,
          account_seqno integer NOT NULL,
          observed_mc_seqno integer NOT NULL,
          observed_at bigint NOT NULL,
          root_hash text NOT NULL,
          file_hash text NOT NULL,
          data jsonb NOT NULL,
          PRIMARY KEY(address,observed_mc_seqno)
        )`);
        await client.query("CREATE INDEX IF NOT EXISTS explorer_dns_history_checkpoint ON explorer_dns_domain_history(observed_mc_seqno,address)");
        await client.query(`CREATE TABLE IF NOT EXISTS explorer_dns_domains (
          address text PRIMARY KEY,
          name text NOT NULL UNIQUE,
          status text NOT NULL,
          owner text,
          renewal_deadline bigint,
          safe_to_resolve boolean NOT NULL,
          observed_mc_seqno integer NOT NULL,
          observed_at bigint NOT NULL,
          root_hash text NOT NULL,
          file_hash text NOT NULL,
          data jsonb NOT NULL
        )`);
        await client.query("CREATE INDEX IF NOT EXISTS explorer_dns_domains_owner ON explorer_dns_domains(owner,name)");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_dns_domains_status ON explorer_dns_domains(status,renewal_deadline,name)");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES (8)");
      }
      if (version < 9) {
        await client.query("ALTER TABLE explorer_blocks ADD COLUMN IF NOT EXISTS creator_id text, ADD COLUMN IF NOT EXISTS software_version integer, ADD COLUMN IF NOT EXISTS software_capabilities text");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_blocks_term ON explorer_blocks(workchain,gen_utime)");
        await client.query(`CREATE TABLE IF NOT EXISTS explorer_validator_statistics (
          term_since bigint PRIMARY KEY, observed_mc_seqno integer NOT NULL, observed_at bigint NOT NULL, data jsonb NOT NULL
        )`);
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES (9)");
      }
      if (version < 10) {
        await client.query("ALTER TABLE explorer_blocks ADD COLUMN IF NOT EXISTS production_set_hash text");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_blocks_production_set ON explorer_blocks(production_set_hash) WHERE workchain=-1");
        await client.query("CREATE TABLE IF NOT EXISTS explorer_validator_rewards (singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), data jsonb NOT NULL)");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES (10)");
      }
      if (version < 11) {
        await client.query("ALTER TABLE explorer_blocks ADD COLUMN IF NOT EXISTS attribution_status text NOT NULL DEFAULT 'unavailable' CHECK(attribution_status IN ('available','unavailable','invalid')), ADD COLUMN IF NOT EXISTS attribution_attempts integer NOT NULL DEFAULT 0 CHECK(attribution_attempts BETWEEN 0 AND 16), ADD COLUMN IF NOT EXISTS attribution_retry_at bigint NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS attribution_claim text");
        await client.query("UPDATE explorer_blocks SET attribution_status='available' WHERE production_set_hash IS NOT NULL");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_blocks_attribution_due ON explorer_blocks((attribution_attempts>0),attribution_retry_at,seqno) WHERE workchain=-1 AND attribution_status='unavailable'");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES(11)");
      }
      if (version < 12) {
        // Assets indexed before version 12 used the former "jetton" name for
        // token masters and their payload keys; store the node's own token names.
        for (const [table, kinds] of [["explorer_assets", "'token','nft_item','nft_collection'"], ["explorer_asset_positions", "'token','nft_item'"], ["explorer_asset_position_events", "'token','nft_item'"]] as const) {
          await client.query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${table}_kind_check`);
          await client.query(`UPDATE ${table} SET kind='token' WHERE kind='jetton'`);
          await client.query(`ALTER TABLE ${table} ADD CONSTRAINT ${table}_kind_check CHECK (kind IN (${kinds}))`);
        }
        await client.query(`UPDATE explorer_assets SET data=(
            SELECT jsonb_object_agg(
              CASE WHEN key LIKE 'jetton\\_%' THEN 'token_' || substr(key, 8) ELSE key END,
              CASE WHEN key='@type' AND value='"ext.tokens.jettonMasterData"'::jsonb THEN '"ext.tokens.tokenMasterData"'::jsonb ELSE value END)
            FROM jsonb_each(data))
          WHERE data->>'@type'='ext.tokens.jettonMasterData'
             OR EXISTS (SELECT 1 FROM jsonb_object_keys(data) key WHERE key LIKE 'jetton\\_%')`);
        await client.query("DROP INDEX IF EXISTS explorer_assets_name_prefix");
        await client.query("CREATE INDEX explorer_assets_name_prefix ON explorer_assets(lower(COALESCE(data->>'token_name',data->>'token_symbol','')) text_pattern_ops)");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES(12)");
      }
      if (version < 13) {
        // Search suggestions match block hashes by prefix. Without these, a
        // prefix that matches no block reads every block row.
        await client.query("CREATE INDEX IF NOT EXISTS explorer_blocks_root_hash_prefix ON explorer_blocks(lower(root_hash) text_pattern_ops)");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_blocks_file_hash_prefix ON explorer_blocks(lower(file_hash) text_pattern_ops)");
        // Statistics for the new expressions exist only after an analysis
        // pass; without it the planner keeps the full backward scan until
        // autovacuum happens to analyze the table.
        await client.query("ANALYZE explorer_blocks");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES(13)");
      }
      if (version < 14) {
        // Network analytics reads per-hour totals kept beside the blocks
        // instead of aggregating every block and transaction in its window.
        // Hours are UTC, independent of the database session's time zone.
        await client.query(`CREATE TABLE IF NOT EXISTS explorer_activity_hourly (
          bucket bigint PRIMARY KEY CHECK (bucket % 3600 = 0),
          blocks integer NOT NULL CHECK (blocks > 0),
          transactions integer NOT NULL CHECK (transactions >= 0),
          fees numeric(60,0) NOT NULL CHECK (fees >= 0))`);
        await client.query("CREATE INDEX IF NOT EXISTS explorer_blocks_gen_utime ON explorer_blocks(gen_utime)");
        await refreshActivity(client, (await client.query<{ bucket: string }>("SELECT DISTINCT (gen_utime/3600)::bigint*3600 bucket FROM explorer_blocks")).rows.map((row) => row.bucket));
        await client.query("ANALYZE explorer_activity_hourly");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES(14)");
      }
      if (version < 15) {
        // Attribution takes the newest due block first: the current term is
        // what validator statistics show, and the node prunes old states, so
        // the oldest blocks are the least likely to succeed. The due-time
        // index stays: when most rows are sleeping, finding the few due ones
        // through it avoids scanning the whole backlog on every claim.
        await client.query("CREATE INDEX IF NOT EXISTS explorer_blocks_attribution_newest ON explorer_blocks((attribution_attempts>0),seqno DESC) WHERE workchain=-1 AND attribution_status='unavailable'");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES(15)");
      }
      if (version < 16) {
        // Holdings used to be stored with the raw addresses as the wallet
        // index prints them, in upper-case hex, while every lookup lowers the
        // address it asks for. Raw addresses are now lowered when they are
        // read, so the rows already stored are lowered too: otherwise the
        // next unchanged snapshot would differ from them only by case and be
        // recorded as one asset removed and another observed, beside a second
        // asset row. Only the raw workchain:hex form is touched; any other
        // form is case-sensitive. Each step keeps one row where two would
        // become the same key, so it can run over data that is partly
        // lowered already.
        const raw = "'^-?[0-9]+:[0-9a-fA-F]{64}$'";
        // An asset known under both spellings keeps its newest record, as a
        // later snapshot would have left it; between equal ages the lower-case
        // row stays (it sorts last in byte order).
        await client.query(`DELETE FROM explorer_assets a USING explorer_assets b
          WHERE a.address ~ ${raw} AND b.address ~ ${raw} AND a.address<>b.address AND lower(a.address)=lower(b.address)
            AND (b.updated_at>a.updated_at OR (b.updated_at=a.updated_at AND b.address COLLATE "C">a.address COLLATE "C"))`);
        await client.query(`UPDATE explorer_assets SET address=lower(address) WHERE address ~ ${raw} AND address<>lower(address)`);
        // One owner holding one asset under both spellings keeps the position
        // with the newest logical time.
        await client.query(`DELETE FROM explorer_asset_positions a USING explorer_asset_positions b
          WHERE a.owner_address=b.owner_address AND a.kind=b.kind
            AND a.asset_address ~ ${raw} AND b.asset_address ~ ${raw} AND a.asset_address<>b.asset_address AND lower(a.asset_address)=lower(b.asset_address)
            AND (b.last_lt>a.last_lt OR (b.last_lt=a.last_lt AND b.asset_address COLLATE "C">a.asset_address COLLATE "C"))`);
        await client.query(`UPDATE explorer_asset_positions SET asset_address=lower(asset_address) WHERE asset_address ~ ${raw} AND asset_address<>lower(asset_address)`);
        await client.query(`UPDATE explorer_asset_positions SET position_address=lower(position_address) WHERE position_address ~ ${raw} AND position_address<>lower(position_address)`);
        // History keeps every event with its type, logical time, observation
        // time and order. Two events that become the same record (same owner,
        // asset, kind, logical time and type) are one fact seen twice; the
        // first observation stays.
        await client.query(`DELETE FROM explorer_asset_position_events a USING explorer_asset_position_events b
          WHERE a.owner_address=b.owner_address AND a.kind=b.kind AND a.last_lt=b.last_lt AND a.event_type=b.event_type
            AND a.asset_address ~ ${raw} AND b.asset_address ~ ${raw} AND lower(a.asset_address)=lower(b.asset_address) AND b.id<a.id`);
        await client.query(`UPDATE explorer_asset_position_events SET asset_address=lower(asset_address) WHERE asset_address ~ ${raw} AND asset_address<>lower(asset_address)`);
        await client.query(`UPDATE explorer_asset_position_events SET position_address=lower(position_address) WHERE position_address ~ ${raw} AND position_address<>lower(position_address)`);
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES(16)");
      }
      if (version < 17) {
        // A token position's balance in base units, as its wallet reported it
        // at the last scan; null until read. Existing rows get theirs on the
        // owner's next scan.
        await client.query("ALTER TABLE explorer_asset_positions ADD COLUMN IF NOT EXISTS balance numeric(78,0) CHECK (balance >= 0)");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_asset_positions_balance ON explorer_asset_positions(asset_address,balance DESC NULLS LAST,owner_address)");
        // When an unread balance was last tried, so it is retried later.
        await client.query("ALTER TABLE explorer_asset_positions ADD COLUMN IF NOT EXISTS balance_read_at bigint NOT NULL DEFAULT 0");
        await client.query("CREATE INDEX IF NOT EXISTS explorer_asset_positions_unread ON explorer_asset_positions(balance_read_at,owner_address,asset_address) WHERE kind='token' AND balance IS NULL");
        // Finds the owner of a token wallet that transacted.
        await client.query("CREATE INDEX IF NOT EXISTS explorer_asset_positions_wallet ON explorer_asset_positions(position_address) WHERE kind='token'");
        await client.query("UPDATE explorer_asset_accounts SET scanned_at=0 WHERE address IN (SELECT owner_address FROM explorer_asset_positions WHERE kind='token')");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES(17)");
      }
      if (version < 18) {
        // Token symbols are searched on their own, not only when a token has
        // no name.
        await client.query("CREATE INDEX IF NOT EXISTS explorer_assets_symbol_prefix ON explorer_assets(lower(COALESCE(data->>'token_symbol','')) text_pattern_ops)");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES(18)");
      }
      if (version < 19) {
        // Exact row counts for the explorer status, kept by the database on
        // every insert, delete and truncate, so a status read no longer scans
        // the whole table (a full read of over a gigabyte of transactions on
        // every refresh). Statement triggers see every write path, including
        // rewrites, retirements and resets; an upsert's insert transition
        // table holds only the rows it inserted. The triggers are created
        // before the counts are taken, and their locks last until this
        // transaction commits, so no write falls between the two.
        await client.query("CREATE TABLE IF NOT EXISTS explorer_row_counts(table_name text PRIMARY KEY, n bigint NOT NULL CHECK (n >= 0))");
        await client.query(`CREATE OR REPLACE FUNCTION explorer_count_inserted() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN UPDATE explorer_row_counts SET n = n + (SELECT count(*) FROM inserted) WHERE table_name = TG_TABLE_NAME; RETURN NULL; END $$`);
        await client.query(`CREATE OR REPLACE FUNCTION explorer_count_deleted() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN UPDATE explorer_row_counts SET n = n - (SELECT count(*) FROM deleted) WHERE table_name = TG_TABLE_NAME; RETURN NULL; END $$`);
        await client.query(`CREATE OR REPLACE FUNCTION explorer_count_truncated() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN UPDATE explorer_row_counts SET n = 0 WHERE table_name = TG_TABLE_NAME; RETURN NULL; END $$`);
        for (const table of COUNTED_TABLES) {
          await client.query(`DROP TRIGGER IF EXISTS ${table}_count_inserted ON ${table}`);
          await client.query(`DROP TRIGGER IF EXISTS ${table}_count_deleted ON ${table}`);
          await client.query(`DROP TRIGGER IF EXISTS ${table}_count_truncated ON ${table}`);
          await client.query(`CREATE TRIGGER ${table}_count_inserted AFTER INSERT ON ${table} REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT EXECUTE FUNCTION explorer_count_inserted()`);
          await client.query(`CREATE TRIGGER ${table}_count_deleted AFTER DELETE ON ${table} REFERENCING OLD TABLE AS deleted FOR EACH STATEMENT EXECUTE FUNCTION explorer_count_deleted()`);
          await client.query(`CREATE TRIGGER ${table}_count_truncated AFTER TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION explorer_count_truncated()`);
          await client.query(`INSERT INTO explorer_row_counts(table_name, n) SELECT '${table}', count(*) FROM ${table}
            ON CONFLICT(table_name) DO UPDATE SET n = EXCLUDED.n`);
        }
        // The newest indexing time, read by the status without a scan.
        await client.query("CREATE INDEX IF NOT EXISTS explorer_blocks_indexed_at ON explorer_blocks(indexed_at)");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES(19)");
      }
      if (version < 20) {
        // Blocks never tried for attribution, newest first. The queue's
        // predicate is literal in the claim (see attributionCandidate), and
        // this index answers it without sorting the whole backlog.
        await client.query("CREATE INDEX IF NOT EXISTS explorer_blocks_attribution_fresh ON explorer_blocks(seqno DESC) WHERE workchain=-1 AND attribution_status='unavailable' AND attribution_attempts<=0");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES(20)");
      }
      if (version < 21) {
        // Search suggests blocks by number across every workchain and shard.
        // The primary key leads with the workchain, so without this index
        // each numeric search read the whole block table.
        await client.query("CREATE INDEX IF NOT EXISTS explorer_blocks_seqno ON explorer_blocks(seqno)");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES(21)");
      }
      if (version < 22) {
        // Blocks to retry for attribution, newest first, matching the retry
        // queue's literal predicate as the fresh index matches the other.
        // Retried blocks are old while the newest blocks are attributed or
        // fresh, so walking the plain seqno index backwards and filtering
        // read 1.8 million rows per claim (1.9 s on the testnet host).
        await client.query("CREATE INDEX IF NOT EXISTS explorer_blocks_attribution_retry ON explorer_blocks(seqno DESC) WHERE workchain=-1 AND attribution_status='unavailable' AND attribution_attempts>0");
        await client.query("INSERT INTO projection_schema_migrations(version) VALUES(22)");
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async schemaVersion(): Promise<number> {
    const result = await this.pool.query<{ version: number }>(
      "SELECT COALESCE(max(version),0)::int version FROM projection_schema_migrations",
    );
    return result.rows[0]?.version ?? 0;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /**
   * The writer lease: a session advisory lock held by one connection, and a
   * new epoch in projection_meta. If that connection ends, so does the lock,
   * and another instance may take the lease. Writes under the lease are
   * fenced: the transactions that move the checkpoint confirm, under a row
   * lock, that the epoch is still this one, and every other write first
   * checks that the lease's connection has not ended. Releasing a lost lease
   * discards the connection and rejects, so the cycle is not reported as done.
   */
  async acquireProjectionLease(): Promise<(() => Promise<void>) | null> {
    const client = await this.pool.connect();
    const onError = (error: Error) => { this.leaseLost ??= error; };
    client.on("error", onError);
    const discard = (error: Error) => {
      client.off("error", onError);
      client.release(error);
    };
    try {
      const result = await client.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_lock(1414480718) acquired",
      );
      if (!result.rows[0]?.acquired) {
        client.off("error", onError);
        client.release();
        return null;
      }
      // Taking the epoch row's lock waits for any write a superseded holder
      // still has in flight, which then commits before this lease begins.
      const epoch = await client.query<{ value: string }>(
        `INSERT INTO projection_meta(key,value) VALUES ($1,'1')
         ON CONFLICT (key) DO UPDATE SET value = (projection_meta.value::bigint + 1)::text
         RETURNING value`,
        [LEASE_EPOCH_KEY],
      );
      this.leaseEpoch = epoch.rows[0]!.value;
      this.leaseLost = null;
    } catch (error) {
      discard(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    return async () => {
      const lost = this.leaseLost;
      this.leaseEpoch = null;
      this.leaseLost = null;
      if (lost !== null) {
        discard(lost);
        throw new Error(`projection lease lost: ${lost.message}`);
      }
      try {
        await client.query("SELECT pg_advisory_unlock(1414480718)");
      } catch (error) {
        discard(error instanceof Error ? error : new Error(String(error)));
        throw error;
      }
      client.off("error", onError);
      client.release();
    };
  }

  /** Refuses a write once the lease's connection has ended. */
  private assertLease(): void {
    if (this.leaseLost !== null) {
      throw new Error(`projection lease lost: ${this.leaseLost.message}`);
    }
  }

  /**
   * Inside a write transaction: refuses to commit unless this instance still
   * holds the current lease epoch. The row lock keeps a new lease from being
   * taken until this transaction ends. Writes made without a lease (tools,
   * tests) are not fenced.
   */
  private async fence(client: pg.PoolClient): Promise<void> {
    if (this.leaseEpoch === null) return;
    this.assertLease();
    const current = await client.query<{ value: string }>(
      "SELECT value FROM projection_meta WHERE key = $1 FOR SHARE",
      [LEASE_EPOCH_KEY],
    );
    if (current.rows[0]?.value !== this.leaseEpoch) {
      throw new Error(`projection lease superseded (held epoch ${this.leaseEpoch}, current ${current.rows[0]?.value ?? "none"})`);
    }
  }

  /**
   * Runs one write statement. Under a lease it runs in a transaction fenced
   * by the lease epoch, so a superseded writer cannot commit it.
   */
  private async fencedQuery(text: string, values?: unknown[]): Promise<void> {
    if (this.leaseEpoch === null) {
      await this.pool.query(text, values);
      return;
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await this.fence(client);
      await client.query(text, values);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async checkpoint(): Promise<{ seqno: number; rootHash: string | null }> {
    const result = await this.pool.query<{ key: string; value: string }>(
      "SELECT key, value FROM projection_meta WHERE key IN ('master_seqno', 'master_root')",
    );
    const values = new Map(result.rows.map((row) => [row.key, row.value]));
    return { seqno: Number(values.get("master_seqno") ?? 0), rootHash: values.get("master_root") ?? null };
  }

  async resetChain(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("TRUNCATE explorer_validator_rewards, explorer_validator_statistics, explorer_dns_domains, explorer_dns_domain_history, explorer_governance_snapshots, explorer_asset_position_events, explorer_pool_snapshots, explorer_validator_sets, explorer_staking_cycles, explorer_staking_overview, explorer_asset_positions, explorer_asset_accounts, explorer_assets, explorer_messages, explorer_transactions, explorer_blocks, explorer_activity_hourly, explorer_contracts RESTART IDENTITY");
      await client.query("DELETE FROM projection_meta WHERE key IN ('master_seqno', 'master_root', 'dns_mc_seqno', 'dns_address', 'contract_index', 'dns_zone')");
      await this.fence(client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async applyBundle(bundle: MasterchainBundle): Promise<void> {
    await this.applyBundles([bundle]);
  }

  async contractIndex(): Promise<ContractIndexProgress | null> {
    const result = await this.pool.query<{ value: string }>("SELECT value FROM projection_meta WHERE key = 'contract_index'");
    return parseContractIndex(result.rows[0]?.value);
  }

  async setContractIndex(progress: ContractIndexProgress | null): Promise<void> {
    this.assertLease();
    if (progress === null) {
      await this.fencedQuery("DELETE FROM projection_meta WHERE key = 'contract_index'");
      return;
    }
    await this.fencedQuery(
      "INSERT INTO projection_meta(key,value) VALUES('contract_index',$1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [JSON.stringify(progress)],
    );
  }

  /** Records the source's zone status, or forgets it when the source has none. */
  async setDnsZone(zone: DnsZoneStatus | null): Promise<void> {
    this.assertLease();
    if (zone === null) {
      await this.fencedQuery("DELETE FROM projection_meta WHERE key = 'dns_zone'");
      return;
    }
    await this.fencedQuery(
      "INSERT INTO projection_meta(key,value) VALUES('dns_zone',$1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [JSON.stringify(zone)],
    );
  }

  async dnsCursor(): Promise<{ mcSeqno: number; address: string }> {
    const result = await this.pool.query<{ key: string; value: string }>(
      "SELECT key,value FROM projection_meta WHERE key IN ('dns_mc_seqno','dns_address')",
    );
    const values = new Map(result.rows.map((row) => [row.key, row.value]));
    return { mcSeqno: Number(values.get("dns_mc_seqno") ?? 0), address: values.get("dns_address") ?? "" };
  }

  async applyDnsHistory(items: DnsDomainHistoryItem[]): Promise<void> {
    if (items.length === 0) return;
    const ordered = [...items].sort((left, right) =>
      left.observed_mc_seqno - right.observed_mc_seqno || left.address.localeCompare(right.address));
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const item of ordered) {
        if (!RAW_ADDRESS.test(item.address) || !HEX_HASH.test(item.root_hash) || !HEX_HASH.test(item.file_hash) ||
            !Number.isSafeInteger(item.account_seqno) || !Number.isSafeInteger(item.observed_mc_seqno) ||
            !Number.isSafeInteger(item.observed_at) || item.observed_mc_seqno <= 0 || item.observed_at <= 0 ||
            item.data.name !== `${item.data.label}.tos` || !/^[a-z0-9][a-z0-9-]{2,124}[a-z0-9]$/.test(item.data.label) ||
            // Which Collection is canonical is the source's verdict: it
            // publishes an Item only when its Collection is the one the
            // `.tos` zone resolves to at the observed checkpoint, and that
            // Collection differs between networks and deployments.
            !RAW_ADDRESS.test(item.data.collection) ||
            item.data.owner !== null && !RAW_ADDRESS.test(item.data.owner) ||
            item.data.max_bid_address !== null && !RAW_ADDRESS.test(item.data.max_bid_address) ||
            !/^\d+$/.test(item.data.index) || !/^\d+$/.test(item.data.max_bid_amount) ||
            !Number.isSafeInteger(item.data.auction_end_time) || item.data.auction_end_time < 0 ||
            !Number.isSafeInteger(item.data.last_fill_up_time) || item.data.last_fill_up_time <= 0 ||
            !HEX_HASH.test(item.data.content_hash)) {
          throw new Error("DNS history item violates the TIP-1 projection shape");
        }
        const canonical = await client.query<{ root_hash: string; file_hash: string }>(
          "SELECT root_hash,file_hash FROM explorer_blocks WHERE workchain=-1 AND seqno=$1",
          [item.observed_mc_seqno],
        );
        const block = canonical.rows[0];
        // Blocks keep the node's base64 hashes; the source states them in hex.
        if (!block || blockHashHex(block.root_hash) !== item.root_hash ||
            blockHashHex(block.file_hash) !== item.file_hash) {
          throw new Error(`DNS history checkpoint ${item.observed_mc_seqno} is not canonical`);
        }
        const status = item.data.auction_end_time !== 0
          ? (item.observed_at > item.data.auction_end_time ? "auction-ended-unfinalized" : "auction")
          : (item.data.renewal_deadline !== null && item.observed_at > item.data.renewal_deadline ? "releasable" : "leased");
        const expectedDeadline = item.data.auction_end_time === 0
          ? item.data.last_fill_up_time + DNS_LEASE_SECONDS : null;
        if (item.data.renewal_deadline !== expectedDeadline || item.data.safe_to_resolve !== (status === "leased")) {
          throw new Error("DNS history lifecycle fields disagree with inherited contract rules");
        }
        await client.query(
          `INSERT INTO explorer_dns_domain_history
            (address,account_seqno,observed_mc_seqno,observed_at,root_hash,file_hash,data)
           VALUES($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT(address,observed_mc_seqno) DO UPDATE SET
             account_seqno=EXCLUDED.account_seqno,observed_at=EXCLUDED.observed_at,
             root_hash=EXCLUDED.root_hash,file_hash=EXCLUDED.file_hash,data=EXCLUDED.data`,
          [item.address, item.account_seqno, item.observed_mc_seqno, item.observed_at,
            item.root_hash, item.file_hash, item.data],
        );
        await client.query(
          `INSERT INTO explorer_dns_domains
            (address,name,status,owner,renewal_deadline,safe_to_resolve,observed_mc_seqno,
             observed_at,root_hash,file_hash,data)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           ON CONFLICT(address) DO UPDATE SET name=EXCLUDED.name,status=EXCLUDED.status,
             owner=EXCLUDED.owner,renewal_deadline=EXCLUDED.renewal_deadline,
             safe_to_resolve=EXCLUDED.safe_to_resolve,observed_mc_seqno=EXCLUDED.observed_mc_seqno,
             observed_at=EXCLUDED.observed_at,root_hash=EXCLUDED.root_hash,
             file_hash=EXCLUDED.file_hash,data=EXCLUDED.data
           WHERE explorer_dns_domains.observed_mc_seqno<=EXCLUDED.observed_mc_seqno`,
          [item.address, item.data.name, status, item.data.owner, item.data.renewal_deadline,
            item.data.safe_to_resolve, item.observed_mc_seqno, item.observed_at,
            item.root_hash, item.file_hash, item.data],
        );
      }
      const last = ordered.at(-1)!;
      await client.query(
        `INSERT INTO projection_meta(key,value) VALUES('dns_mc_seqno',$1),('dns_address',$2)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [String(last.observed_mc_seqno), last.address],
      );
      await this.fence(client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async applyBundles(bundles: MasterchainBundle[]): Promise<void> {
    if (bundles.length === 0) return;
    const ordered = [...bundles].sort((a, b) => a.seqno - b.seqno);
    const lastBundle = ordered.at(-1)!;
    const blockMap = new Map<string, MasterchainBundle["blocks"][number]>();
    for (const bundle of ordered) {
      for (const block of bundle.blocks) {
        blockMap.set(`${block.workchain}:${block.shard}:${block.seqno}`, block);
      }
    }
    const blocks = [...blockMap.values()];
    const blockRows = blocks.map((block) => ({
      workchain: block.workchain,
      shard: block.shard,
      seqno: block.seqno,
      root_hash: block.root_hash,
      file_hash: block.file_hash,
      gen_utime: block.gen_utime,
      attribution_status: block.attribution_status ?? (block.production_set_hash ? "available" : "unavailable"),
      creator_id: block.creator_id ?? null,
      production_set_hash: block.production_set_hash ?? null,
      software_version: block.software_version ?? null,
      software_capabilities: block.software_capabilities ?? null,
      observed_mc_seqno: block.observed_mc_seqno,
    }));
    const transactions = blocks.flatMap((block) => block.transactions);
    const transactionRows = transactions.map((transaction) => ({
      ...transaction,
      details: transaction.details ?? {},
    }));
    const messages = transactions.flatMap((transaction) => {
      const details = (transaction.details ?? {}) as {
        in_msg?: Record<string, unknown> | null;
        out_msgs?: Array<Record<string, unknown>>;
      };
      const rows: Array<Record<string, unknown>> = [];
      const add = (message: Record<string, unknown>, direction: "in" | "out") => {
        if (!message.hash) return;
        rows.push({
          hash: message.hash, transaction_hash: transaction.hash, direction,
          kind: message.kind ?? "unknown", source: message.source ?? null,
          destination: message.destination ?? null, value: message.value ?? null,
          bounced: message.bounced ?? null, created_lt: message.created_lt ?? null,
          created_at: message.created_at ?? null,
        });
      };
      if (details.in_msg) add(details.in_msg, "in");
      for (const message of details.out_msgs ?? []) add(message, "out");
      return rows;
    });
    const client = await this.pool.connect();
    const indexedAt = Math.floor(Date.now() / 1000);
    try {
      await client.query("BEGIN");
      // Every hour this batch can change: the new blocks' hours, and the hours
      // of the rows it replaces or retires (blocks in its masterchain range,
      // blocks it rewrites, and blocks its transactions move away from).
      const hours = new Set<number>(blockRows.map((row) => activityHour(row.gen_utime)));
      const previous = await client.query<{ gen_utime: number }>(
        `SELECT b.gen_utime FROM explorer_blocks b WHERE b.observed_mc_seqno BETWEEN $2 AND $3
         UNION
         SELECT b.gen_utime FROM jsonb_to_recordset($1::jsonb) AS i(workchain integer, shard numeric(20,0), seqno integer)
           JOIN explorer_blocks b ON b.workchain=i.workchain AND b.shard=i.shard AND b.seqno=i.seqno
         UNION
         SELECT b.gen_utime FROM jsonb_to_recordset($4::jsonb) AS x(hash text)
           JOIN explorer_transactions t ON t.hash=x.hash
           JOIN explorer_blocks b ON b.workchain=t.workchain AND b.shard=t.shard AND b.seqno=t.seqno`,
        [JSON.stringify(blockRows), ordered[0]!.seqno, lastBundle.seqno, JSON.stringify(transactionRows.map((row) => ({ hash: row.hash })))],
      );
      for (const row of previous.rows) hours.add(activityHour(row.gen_utime));
      await client.query(
        `WITH incoming AS (
           SELECT * FROM jsonb_to_recordset($1::jsonb)
             AS x(workchain integer, shard numeric(20,0), seqno integer)
         )
         DELETE FROM explorer_transactions t USING incoming i
         WHERE t.workchain=i.workchain AND t.shard=i.shard AND t.seqno=i.seqno`,
        [JSON.stringify(blockRows)],
      );
      await client.query(
        `WITH incoming AS (
           SELECT * FROM jsonb_to_recordset($1::jsonb)
             AS x(workchain integer, shard numeric(20,0), seqno integer)
         ), stale AS (
           SELECT b.workchain,b.shard,b.seqno FROM explorer_blocks b
           WHERE b.observed_mc_seqno BETWEEN $2 AND $3
             AND NOT EXISTS (SELECT 1 FROM incoming i WHERE
               i.workchain=b.workchain AND i.shard=b.shard AND i.seqno=b.seqno)
         )
         DELETE FROM explorer_transactions t USING stale s
         WHERE t.workchain=s.workchain AND t.shard=s.shard AND t.seqno=s.seqno`,
        [JSON.stringify(blockRows), ordered[0]!.seqno, lastBundle.seqno],
      );
      await client.query(
        `WITH incoming AS (
           SELECT * FROM jsonb_to_recordset($1::jsonb)
             AS x(workchain integer, shard numeric(20,0), seqno integer)
         )
         DELETE FROM explorer_blocks b
         WHERE b.observed_mc_seqno BETWEEN $2 AND $3
           AND NOT EXISTS (SELECT 1 FROM incoming i WHERE
             i.workchain=b.workchain AND i.shard=b.shard AND i.seqno=b.seqno)`,
        [JSON.stringify(blockRows), ordered[0]!.seqno, lastBundle.seqno],
      );
      await client.query(
        `INSERT INTO explorer_blocks
          (workchain,shard,seqno,root_hash,file_hash,gen_utime,observed_mc_seqno,indexed_at,creator_id,production_set_hash,software_version,software_capabilities,attribution_status)
         SELECT x.workchain,x.shard,x.seqno,x.root_hash,x.file_hash,x.gen_utime,
                x.observed_mc_seqno,$2,x.creator_id,x.production_set_hash,x.software_version,x.software_capabilities,x.attribution_status
         FROM jsonb_to_recordset($1::jsonb) AS x(
           workchain integer, shard numeric(20,0), seqno integer, root_hash text,
           file_hash text, gen_utime integer, observed_mc_seqno integer, creator_id text, production_set_hash text, software_version integer, software_capabilities text, attribution_status text
         )
         ON CONFLICT (workchain,shard,seqno) DO UPDATE SET
           root_hash=EXCLUDED.root_hash,file_hash=EXCLUDED.file_hash,
           gen_utime=EXCLUDED.gen_utime,observed_mc_seqno=EXCLUDED.observed_mc_seqno,
           indexed_at=EXCLUDED.indexed_at,creator_id=CASE WHEN explorer_blocks.root_hash=EXCLUDED.root_hash AND explorer_blocks.file_hash=EXCLUDED.file_hash THEN explorer_blocks.creator_id ELSE EXCLUDED.creator_id END,production_set_hash=CASE WHEN explorer_blocks.root_hash=EXCLUDED.root_hash AND explorer_blocks.file_hash=EXCLUDED.file_hash THEN explorer_blocks.production_set_hash ELSE EXCLUDED.production_set_hash END,software_version=CASE WHEN explorer_blocks.root_hash=EXCLUDED.root_hash AND explorer_blocks.file_hash=EXCLUDED.file_hash THEN explorer_blocks.software_version ELSE EXCLUDED.software_version END,software_capabilities=CASE WHEN explorer_blocks.root_hash=EXCLUDED.root_hash AND explorer_blocks.file_hash=EXCLUDED.file_hash THEN explorer_blocks.software_capabilities ELSE EXCLUDED.software_capabilities END,attribution_status=CASE WHEN explorer_blocks.root_hash=EXCLUDED.root_hash AND explorer_blocks.file_hash=EXCLUDED.file_hash THEN explorer_blocks.attribution_status ELSE EXCLUDED.attribution_status END,attribution_attempts=CASE WHEN explorer_blocks.root_hash=EXCLUDED.root_hash AND explorer_blocks.file_hash=EXCLUDED.file_hash THEN explorer_blocks.attribution_attempts ELSE 0 END,attribution_retry_at=CASE WHEN explorer_blocks.root_hash=EXCLUDED.root_hash AND explorer_blocks.file_hash=EXCLUDED.file_hash THEN explorer_blocks.attribution_retry_at ELSE 0 END,attribution_claim=CASE WHEN explorer_blocks.root_hash=EXCLUDED.root_hash AND explorer_blocks.file_hash=EXCLUDED.file_hash THEN explorer_blocks.attribution_claim ELSE NULL END`,
        [JSON.stringify(blockRows), indexedAt],
      );
      if (transactions.length > 0) {
        await client.query(
          `INSERT INTO explorer_transactions
            (hash,account,lt,workchain,shard,seqno,fee,in_msg_hash,details,indexed_at)
           SELECT x.hash,x.account,x.lt,x.workchain,x.shard,x.seqno,x.fee,x.in_msg_hash,x.details,$2
           FROM jsonb_to_recordset($1::jsonb) AS x(
             hash text, account text, lt numeric(20,0), workchain integer,
             shard numeric(20,0), seqno integer, fee numeric(40,0), in_msg_hash text, details jsonb
           )
           ON CONFLICT (hash) DO UPDATE SET account=EXCLUDED.account,lt=EXCLUDED.lt,
             workchain=EXCLUDED.workchain,shard=EXCLUDED.shard,seqno=EXCLUDED.seqno,
             fee=EXCLUDED.fee,in_msg_hash=EXCLUDED.in_msg_hash,details=EXCLUDED.details,indexed_at=EXCLUDED.indexed_at`,
          [JSON.stringify(transactionRows), indexedAt],
        );
        await client.query(
          `INSERT INTO explorer_asset_accounts(address,last_seen_at)
           SELECT account,max($2::bigint) FROM jsonb_to_recordset($1::jsonb) AS x(account text) GROUP BY account
           ON CONFLICT(address) DO UPDATE SET last_seen_at=GREATEST(explorer_asset_accounts.last_seen_at,EXCLUDED.last_seen_at)`,
          [JSON.stringify(transactionRows), indexedAt],
        );
        // A transfer changes the token wallets' balances, and the receiving
        // owner may not transact at all; rescan the owners of known wallets.
        await client.query(
          WALLET_OWNER_REQUEUE_SQL,
          [JSON.stringify(transactionRows), indexedAt],
        );
      }
      if (messages.length > 0) {
        await client.query(
          `INSERT INTO explorer_messages
            (hash,transaction_hash,direction,kind,source,destination,value,bounced,created_lt,created_at)
           SELECT x.hash,x.transaction_hash,x.direction,x.kind,x.source,x.destination,
                  x.value,x.bounced,x.created_lt,x.created_at
           FROM jsonb_to_recordset($1::jsonb) AS x(
             hash text,transaction_hash text,direction text,kind text,source text,destination text,
             value numeric(40,0),bounced boolean,created_lt numeric(20,0),created_at integer
           ) ON CONFLICT(hash,transaction_hash,direction) DO UPDATE SET
             kind=EXCLUDED.kind,source=EXCLUDED.source,destination=EXCLUDED.destination,
             value=EXCLUDED.value,bounced=EXCLUDED.bounced,created_lt=EXCLUDED.created_lt,
             created_at=EXCLUDED.created_at`,
          [JSON.stringify(messages)],
        );
      }
      await refreshActivity(client, hours);
      await client.query(
        `INSERT INTO projection_meta(key,value) VALUES ('master_seqno',$1),('master_root',$2)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [String(lastBundle.seqno), lastBundle.rootHash],
      );
      await this.fence(client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async replaceContracts(kind: string, records: ExplorerContract[]): Promise<void> {
    const client = await this.pool.connect();
    const epoch = Date.now();
    try {
      await client.query("BEGIN");
      for (const record of records) {
        await client.query(
          `INSERT INTO explorer_contracts
            (address,kind,creator,counterparty,status,deadline,last_seqno,updated_at,data,sync_epoch)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT(address) DO UPDATE SET kind=EXCLUDED.kind, creator=EXCLUDED.creator,
             counterparty=EXCLUDED.counterparty, status=EXCLUDED.status,
             deadline=EXCLUDED.deadline, last_seqno=EXCLUDED.last_seqno,
             updated_at=EXCLUDED.updated_at, data=EXCLUDED.data, sync_epoch=EXCLUDED.sync_epoch`,
          [record.address, record.kind, record.creator, record.counterparty, record.status,
            record.deadline, record.last_seqno, record.updated_at, record.data, epoch],
        );
        if (record.kind === "contract.pool.nominator") {
          await client.query(
            `INSERT INTO explorer_pool_snapshots(address,observed_at,status,last_seqno,data)
             VALUES($1,$2,$3,$4,$5)
             ON CONFLICT(address,observed_at) DO UPDATE SET
               status=EXCLUDED.status,last_seqno=EXCLUDED.last_seqno,data=EXCLUDED.data`,
            [record.address, record.updated_at, record.status, record.last_seqno, record.data],
          );
        }
      }
      await client.query("DELETE FROM explorer_contracts WHERE kind=$1 AND sync_epoch<>$2", [kind, epoch]);
      await this.fence(client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Stores the chain-named system contracts. These labels replace only
   * earlier labels from chain configuration, never another source's (even
   * one also filed as "system"), and one whose address the configuration no
   * longer names is removed.
   */
  async replaceSystemLabels(labels: import("./systemLabels.js").SystemLabel[], now = Math.floor(Date.now() / 1000)): Promise<void> {
    this.assertLease();
    if (!labels.length) throw new Error("No system labels");
    if (labels.some((entry) => !entry.source.startsWith(CHAIN_CONFIG_SOURCE))) throw new Error("System labels must come from chain configuration");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM explorer_address_labels WHERE source LIKE $2 AND NOT (address = ANY($1::text[]))", [labels.map((entry) => entry.address), `${CHAIN_CONFIG_SOURCE}%`]);
      for (const entry of labels) {
        await client.query(`INSERT INTO explorer_address_labels(address,label,category,source,source_url,verified,updated_at)
          VALUES ($1,$2,'system',$3,NULL,true,$4)
          ON CONFLICT (address) DO UPDATE SET label=EXCLUDED.label,source=EXCLUDED.source,verified=true,updated_at=EXCLUDED.updated_at
          WHERE explorer_address_labels.source LIKE $5`, [entry.address, entry.label, entry.source, now, `${CHAIN_CONFIG_SOURCE}%`]);
      }
      await this.fence(client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async replaceStaking(snapshot: ExplorerStakingResponse): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO explorer_staking_overview(singleton,data,updated_at) VALUES(true,$1,$2)
         ON CONFLICT(singleton) DO UPDATE SET data=EXCLUDED.data,updated_at=EXCLUDED.updated_at`,
        [snapshot.result, snapshot.result.updated_at],
      );
      for (const cycle of snapshot.cycles) {
        await client.query(
          `INSERT INTO explorer_staking_cycles
            (election_id,unfreeze_at,duration_seconds,total_stake,rewards,reward_rate,
             annualized_apr,compounded_apy,validator_count,vset_hash,observed_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           ON CONFLICT(election_id) DO UPDATE SET
             unfreeze_at=EXCLUDED.unfreeze_at,duration_seconds=EXCLUDED.duration_seconds,
             total_stake=EXCLUDED.total_stake,rewards=EXCLUDED.rewards,
             reward_rate=EXCLUDED.reward_rate,annualized_apr=EXCLUDED.annualized_apr,
             compounded_apy=EXCLUDED.compounded_apy,validator_count=EXCLUDED.validator_count,
             vset_hash=EXCLUDED.vset_hash,observed_at=EXCLUDED.observed_at`,
          [cycle.election_id, cycle.unfreeze_at, cycle.duration_seconds, cycle.total_stake,
            cycle.rewards, cycle.reward_rate, cycle.annualized_apr, cycle.compounded_apy,
            cycle.validator_count, cycle.vset_hash, snapshot.result.updated_at],
        );
      }
      await this.fence(client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async recordValidatorSet(snapshot: ValidatorSetSnapshot): Promise<void> {
    this.assertLease();
    await this.fencedQuery(
      `INSERT INTO explorer_validator_sets(observed_mc_seqno,observed_at,data)
       VALUES($1,$2,$3)
       ON CONFLICT(observed_mc_seqno) DO UPDATE SET observed_at=EXCLUDED.observed_at,data=EXCLUDED.data`,
      [snapshot.observed_mc_seqno, snapshot.observed_at, snapshot],
    );
  }

  async claimAttribution(token:string,now:number,preferRetry:boolean):Promise<import("./attributionBackfill.js").AttributionJob|null>{
    if(!Number.isSafeInteger(now)||now<0||now>Number.MAX_SAFE_INTEGER-3600)throw new Error("Invalid attribution clock");
    for(const retry of [preferRetry,!preferRetry]){
      const result=await this.pool.query<import("./attributionBackfill.js").AttributionJob>(`WITH candidate AS (
        ${attributionCandidate(2,retry)} FOR UPDATE SKIP LOCKED
      ) UPDATE explorer_blocks b SET attribution_claim=$1,attribution_retry_at=$3,attribution_attempts=LEAST(b.attribution_attempts,15)+1
        FROM candidate c WHERE b.workchain=c.workchain AND b.shard=c.shard AND b.seqno=c.seqno
        RETURNING b.workchain,b.shard::text,b.seqno,b.root_hash,b.file_hash,b.gen_utime,b.attribution_claim,b.attribution_attempts`,[token,now,now+300]);
      if(result.rows[0])return result.rows[0];
    }
    return null;
  }
  async finishAttribution(job:import("./attributionBackfill.js").AttributionJob,result:import("./blockObservation.js").AttributionResult,retryAt:number):Promise<boolean>{
    if(!Number.isSafeInteger(retryAt)||retryAt<0)throw new Error("Invalid attribution retry time");
    const updated=await this.pool.query(`UPDATE explorer_blocks SET creator_id=$7,production_set_hash=$8,software_version=$9,software_capabilities=$10,
      attribution_status=$11,attribution_retry_at=$12,attribution_claim=NULL
      WHERE workchain=$1 AND shard=$2 AND seqno=$3 AND root_hash=$4 AND file_hash=$5 AND attribution_claim=$6`,
      [job.workchain,job.shard,job.seqno,job.root_hash,job.file_hash,job.attribution_claim,result.creator_id,result.production_set_hash,result.software_version,result.software_capabilities,result.attribution_status,result.attribution_status==="unavailable"?retryAt:0]);
    return updated.rowCount===1;
  }

  async productionCounts(since: number, until: number, setHash?: string, checkpointSeqno=2147483647): Promise<Array<{creator_id: string | null; count: number; software_version: number | null; software_capabilities: string | null}>> {
    const result = await this.pool.query<{creator_id: string | null; count: number; software_version: number | null; software_capabilities: string | null}>(
      `WITH observations AS (
         SELECT CASE WHEN production_set_hash=$1 AND attribution_status='available' THEN creator_id ELSE NULL END creator_id,
           CASE WHEN production_set_hash=$1 AND attribution_status='available' THEN software_version ELSE NULL END software_version,
           CASE WHEN production_set_hash=$1 AND attribution_status='available' THEN software_capabilities ELSE NULL END software_capabilities
         FROM explorer_blocks WHERE workchain=-1 AND seqno<=$4 AND (production_set_hash=$1 OR (production_set_hash IS NULL AND gen_utime>=$2 AND gen_utime<$3))
       ), variants AS (
         SELECT creator_id,software_version,software_capabilities,count(*) blocks,
           row_number() OVER(PARTITION BY creator_id ORDER BY count(*) DESC,software_version,software_capabilities) ordinal
         FROM observations
         GROUP BY creator_id,software_version,software_capabilities
       ), bounded AS (
         SELECT creator_id,CASE WHEN ordinal<=16 THEN software_version ELSE NULL END software_version,
           CASE WHEN ordinal<=16 THEN software_capabilities ELSE NULL END software_capabilities,blocks FROM variants
       ) SELECT creator_id,software_version,software_capabilities,sum(blocks)::int count FROM bounded
       GROUP BY creator_id,software_version,software_capabilities ORDER BY creator_id,software_version,software_capabilities`, [setHash ?? null,since,until,checkpointSeqno]);
    return result.rows;
  }

  async validatorRewardState():Promise<import("./validatorRewards.js").RewardState|null> {
    const result=await this.pool.query("SELECT data FROM explorer_validator_rewards WHERE singleton=true");
    return result.rows[0]?.data ?? null;
  }
  async recordValidatorRewardState(data:import("./validatorRewards.js").RewardState):Promise<void> {
    this.assertLease();
    await this.fencedQuery("INSERT INTO explorer_validator_rewards(singleton,data) VALUES(true,$1) ON CONFLICT(singleton) DO UPDATE SET data=EXCLUDED.data WHERE (explorer_validator_rewards.data->>'seqno')::bigint<=(EXCLUDED.data->>'seqno')::bigint",[data]);
  }
  /**
   * Validator locations from the newest published statistics, so a restart
   * starts from them instead of an empty cache. The projector is the only
   * writer of these rows and validated each observation before publishing
   * it, so this checks only a minimum shape and expiry, not the full record;
   * the caller still checks set membership and ADNL id.
   */
  async publishedValidatorLocations(now = Math.floor(Date.now() / 1000)): Promise<Map<string, import("./validatorGeo.js").GeoRecord>> {
    const result = await this.pool.query<{ data: { validators?: unknown } }>("SELECT data FROM explorer_validator_statistics ORDER BY term_since DESC LIMIT 1");
    const locations = new Map<string, import("./validatorGeo.js").GeoRecord>();
    const rows = result.rows[0]?.data.validators;
    if (!Array.isArray(rows)) return locations;
    for (const row of rows as ({ validator_id?: unknown; location?: Partial<import("./validatorGeo.js").GeoRecord> | null } | null)[]) {
      if (!row || typeof row !== "object") continue;
      const location = row.location;
      if (typeof row.validator_id !== "string" || !location || typeof location.adnl_id !== "string" || typeof location.public_address !== "string"
        || !Number.isSafeInteger(location.observed_at) || !Number.isSafeInteger(location.expires_at) || (location.expires_at as number) <= now) continue;
      locations.set(row.validator_id, location as import("./validatorGeo.js").GeoRecord);
    }
    return locations;
  }

  async recordValidatorStatistics<T extends {term: {since: number}; observed_mc_seqno: number; observed_at: number}>(data: T): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO explorer_validator_statistics(term_since,observed_mc_seqno,observed_at,data) VALUES($1,$2,$3,$4)
        ON CONFLICT(term_since) DO UPDATE SET observed_mc_seqno=EXCLUDED.observed_mc_seqno,observed_at=EXCLUDED.observed_at,data=EXCLUDED.data
        WHERE explorer_validator_statistics.observed_mc_seqno<=EXCLUDED.observed_mc_seqno`,
        [data.term.since,data.observed_mc_seqno,data.observed_at,data]);
      await client.query("DELETE FROM explorer_validator_statistics WHERE term_since NOT IN (SELECT term_since FROM explorer_validator_statistics ORDER BY term_since DESC LIMIT 64)");
      await this.fence(client);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }

  async recordGovernanceSnapshot(snapshot: GovernanceSnapshot): Promise<void> {
    this.assertLease();
    await this.fencedQuery(
      `INSERT INTO explorer_governance_snapshots(observed_mc_seqno,observed_at,data)
       VALUES($1,$2,$3)
       ON CONFLICT(observed_mc_seqno) DO UPDATE SET observed_at=EXCLUDED.observed_at,data=EXCLUDED.data`,
      [snapshot.observed_mc_seqno, snapshot.observed_at, snapshot],
    );
  }

  async pendingAssetAccounts(limit: number): Promise<string[]> {
    const result = await this.pool.query<{ address: string }>(
      "SELECT address FROM explorer_asset_accounts WHERE scanned_at<last_seen_at ORDER BY last_seen_at,address LIMIT $1",
      [limit],
    );
    return result.rows.map((row) => row.address);
  }

  /** Token positions whose balance is unread and was last tried before `before`. */
  async unreadBalances(limit: number, before: number): Promise<{ owner_address: string; asset_address: string; position_address: string }[]> {
    const result = await this.pool.query<{ owner_address: string; asset_address: string; position_address: string }>(
      `SELECT owner_address,asset_address,position_address FROM explorer_asset_positions
       WHERE kind='token' AND balance IS NULL AND balance_read_at<$1 AND position_address IS NOT NULL
       ORDER BY balance_read_at,owner_address,asset_address LIMIT $2`,
      [before, limit],
    );
    return result.rows;
  }

  /**
   * Records a retried balance read. Applies only while the position is the same
   * wallet and still unread, so a newer snapshot is never overwritten.
   */
  async recordBalance(owner: string, asset: string, wallet: string, balance: string | null, readAt: number): Promise<void> {
    this.assertLease();
    await this.fencedQuery(
      `UPDATE explorer_asset_positions SET balance=$4,balance_read_at=$5
       WHERE owner_address=$1 AND asset_address=$2 AND kind='token' AND position_address=$3 AND balance IS NULL`,
      [owner, asset, wallet, balance, readAt],
    );
  }

  async replaceAssetSnapshot(
    owner: string,
    tokens: TokenPosition[],
    nfts: NftPosition[],
    assets: ExplorerAsset[],
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const previous = await client.query<{
        owner_address: string;
        asset_address: string;
        position_address: string | null;
        kind: "token" | "nft_item";
        last_lt: string;
      }>(
        `SELECT owner_address,asset_address,position_address,kind,last_lt::text
         FROM explorer_asset_positions WHERE owner_address=$1`,
        [owner],
      );
      const observedAt = Math.floor(Date.now() / 1000);
      const next = [
        ...tokens.map((position) => ({
          owner_address: owner,
          asset_address: position.token_master,
          position_address: position.token_wallet,
          kind: "token" as const,
          last_lt: position.last_lt,
        })),
        ...nfts.map((position) => ({
          owner_address: owner,
          asset_address: position.nft_item,
          position_address: position.nft_item,
          kind: "nft_item" as const,
          last_lt: position.last_lt,
        })),
      ];
      const identity = (position: { asset_address: string; kind: string }) => `${position.kind}:${position.asset_address}`;
      const previousByIdentity = new Map(previous.rows.map((position) => [identity(position), position]));
      const nextByIdentity = new Map(next.map((position) => [identity(position), position]));
      const positionEvents = [
        ...next.filter((position) => {
          const old = previousByIdentity.get(identity(position));
          return !old || old.last_lt !== position.last_lt || old.position_address !== position.position_address;
        }).map((position) => ({ ...position, event_type: "observed" as const })),
        ...previous.rows.filter((position) => !nextByIdentity.has(identity(position)))
          .map((position) => ({ ...position, event_type: "removed" as const })),
      ];
      for (const asset of assets) {
        await client.query(
          `INSERT INTO explorer_assets(address,kind,updated_at,data) VALUES($1,$2,$3,$4)
           ON CONFLICT(address) DO UPDATE SET kind=EXCLUDED.kind,updated_at=EXCLUDED.updated_at,data=EXCLUDED.data`,
          [asset.address, asset.kind, asset.updated_at, asset.data],
        );
      }
      await client.query("DELETE FROM explorer_asset_positions WHERE owner_address=$1", [owner]);
      for (const position of tokens) {
        await client.query(
          `INSERT INTO explorer_asset_positions(owner_address,asset_address,position_address,kind,last_lt,balance,balance_read_at)
           VALUES($1,$2,$3,'token',$4,$5,$6)`,
          [owner, position.token_master, position.token_wallet, position.last_lt, position.balance ?? null, observedAt],
        );
      }
      for (const position of nfts) {
        await client.query(
          `INSERT INTO explorer_asset_positions(owner_address,asset_address,position_address,kind,last_lt)
           VALUES($1,$2,$2,'nft_item',$3)`,
          [owner, position.nft_item, position.last_lt],
        );
      }
      for (const event of positionEvents) {
        await client.query(
          `INSERT INTO explorer_asset_position_events
            (owner_address,asset_address,position_address,kind,event_type,last_lt,observed_at)
           VALUES($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT(owner_address,asset_address,kind,last_lt,event_type) DO NOTHING`,
          [event.owner_address, event.asset_address, event.position_address, event.kind,
            event.event_type, event.last_lt, observedAt],
        );
      }
      await client.query(
        "UPDATE explorer_asset_accounts SET scanned_at=last_seen_at WHERE address=$1",
        [owner],
      );
      await this.fence(client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
