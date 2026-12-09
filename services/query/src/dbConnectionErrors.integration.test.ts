import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { ProjectionDb } from "./db.js";

const databaseUrl = process.env.QUERY_INTEGRATION_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const LEASE_KEY = 1414480718;
const APP = "toscan-connection-errors-test";
const PEER = "toscan-connection-errors-peer";
const SMALL = "toscan-connection-errors-small";

/** The database URL with an application name, so only the sessions under test are ended. */
function taggedUrl(url: string, name: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set("application_name", name);
  return parsed.toString();
}

/** Resolves once `condition` holds; fails the test after `timeoutMs`. */
async function until(condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * A database restart ends every connection with "terminating connection due
 * to administrator command". Each case ends the explorer's own sessions the
 * way the server does and expects the process to carry on: an unheard 'error'
 * event would fail the run as an uncaught exception.
 */
suite("database connections ended by the server", () => {
  let admin: pg.Client;
  let db: ProjectionDb;
  let peer: ProjectionDb;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: databaseUrl });
    await admin.connect();
    db = new ProjectionDb(taggedUrl(databaseUrl!, APP));
    peer = new ProjectionDb(taggedUrl(databaseUrl!, PEER));
    await db.migrate();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await db.close();
    await peer.close();
    await admin.end();
  });

  /** Ends the sessions of one explorer instance, as a restart would; other sessions are left alone. */
  async function terminate(name: string): Promise<number> {
    const result = await admin.query<{ n: number }>(
      "SELECT count(pg_terminate_backend(pid))::int n FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1",
      [name],
    );
    return result.rows[0]!.n;
  }

  /** Ends only the session holding the writer lease for one instance. */
  async function terminateLease(name: string): Promise<void> {
    const result = await admin.query(
      `SELECT pg_terminate_backend(l.pid) FROM pg_locks l JOIN pg_stat_activity a USING (pid)
       WHERE l.locktype = 'advisory' AND l.objid = $1 AND l.granted AND a.application_name = $2`,
      [LEASE_KEY, name],
    );
    expect(result.rowCount).toBe(1);
  }

  async function leaseHolders(): Promise<number> {
    const result = await admin.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = $1 AND granted", [LEASE_KEY]);
    return result.rowCount ?? 0;
  }

  async function setSentinel(): Promise<void> {
    await admin.query(
      "INSERT INTO projection_meta(key,value) VALUES ('master_seqno','77') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    );
  }

  async function sentinel(): Promise<string | undefined> {
    const result = await admin.query<{ value: string }>("SELECT value FROM projection_meta WHERE key = 'master_seqno'");
    return result.rows[0]?.value;
  }

  /** Whether a lease-checked write is now refused because the lease's connection ended. */
  const leaseRefused = () => db.setContractIndex(null).then(() => false, (error: Error) => /projection lease lost/.test(error.message));

  it("survives the end of idle pooled connections and reconnects", async () => {
    await db.pool.query("SELECT 1");
    expect(db.pool.idleCount).toBeGreaterThan(0);
    expect(await terminate(APP)).toBeGreaterThan(0);
    // The pool drops an idle connection when it reports the error.
    await until(() => db.pool.idleCount === 0, "the pool to drop its ended connections");
    expect((await db.pool.query<{ one: number }>("SELECT 1 one")).rows[0]!.one).toBe(1);
  });

  it("survives the end of a connection in use between queries", async () => {
    const client = await db.pool.connect();
    await client.query("SELECT 1");
    let ended = false;
    client.once("error", () => { ended = true; });
    await terminate(APP);
    await until(() => ended, "the connection's error event");
    await expect(client.query("SELECT 1")).rejects.toThrow();
    client.release(true);
    expect((await db.pool.query<{ one: number }>("SELECT 1 one")).rows[0]!.one).toBe(1);
  });

  it("refuses writes once its lease connection ended, and another writer took the lease", async () => {
    await setSentinel();
    const release = await db.acquireProjectionLease();
    expect(release).not.toBeNull();
    await terminateLease(APP);
    // Another instance takes the lease as soon as the lock is gone.
    let peerRelease: (() => Promise<void>) | null = null;
    await until(async () => (peerRelease = await peer.acquireProjectionLease()) !== null, "the peer to take the lease");
    // The superseded writer's checkpoint transaction is refused, whether or
    // not its own connection's error has been reported yet.
    await expect(db.resetChain()).rejects.toThrow(/projection lease (lost|superseded)/);
    expect(await sentinel()).toBe("77");
    await until(leaseRefused, "the lease loss to be reported");
    await expect(release!()).rejects.toThrow(/projection lease lost/);
    // The new holder writes normally.
    await peer.resetChain();
    expect(await sentinel()).toBeUndefined();
    await peerRelease!();
    expect(await leaseHolders()).toBe(0);
    // And this instance can take the lease again afterwards.
    const again = await db.acquireProjectionLease();
    expect(again).not.toBeNull();
    await again!();
  });

  it("refuses to commit under a superseded epoch even while its own connection is fine", async () => {
    await setSentinel();
    const release = await db.acquireProjectionLease();
    expect(release).not.toBeNull();
    // As a new holder's acquisition would: the epoch moves on.
    await admin.query("UPDATE projection_meta SET value = (value::bigint + 1)::text WHERE key = 'lease_epoch'");
    await expect(db.resetChain()).rejects.toThrow(/projection lease superseded/);
    expect(await sentinel()).toBe("77");
    await release!();
    expect(await leaseHolders()).toBe(0);
  });

  it("holds the lease exclusively, writes under it, and releases it cleanly", async () => {
    await setSentinel();
    const release = await db.acquireProjectionLease();
    expect(release).not.toBeNull();
    expect(await peer.acquireProjectionLease()).toBeNull();
    await db.resetChain();
    expect(await sentinel()).toBeUndefined();
    await release!();
    expect(await leaseHolders()).toBe(0);
  });

  it("refuses a write that was waiting for a connection when its lease was taken over", async () => {
    // A writer with a two-connection pool: the lease holds one, the test the other.
    const previous = process.env.QUERY_DB_POOL_SIZE;
    process.env.QUERY_DB_POOL_SIZE = "2";
    const small = new ProjectionDb(taggedUrl(databaseUrl!, SMALL));
    if (previous === undefined) delete process.env.QUERY_DB_POOL_SIZE;
    else process.env.QUERY_DB_POOL_SIZE = previous;
    const address = `0:${"5a".repeat(32)}`;
    const contract = (seqno: number) => ({
      address, kind: "test.fence", creator: null, counterparty: null,
      status: "active", deadline: null, last_seqno: seqno, updated_at: 1_700_000_000 + seqno, data: {},
    });
    const storedSeqno = async () => (await admin.query<{ last_seqno: number }>(
      "SELECT last_seqno FROM explorer_contracts WHERE address = $1", [address])).rows[0]?.last_seqno;
    // Connections still checked out when an assertion fails would keep close() waiting.
    let release: (() => Promise<void>) | null = null;
    let held: pg.PoolClient | null = null;
    let peerRelease: (() => Promise<void>) | null = null;
    try {
      release = await small.acquireProjectionLease();
      expect(release).not.toBeNull();
      held = await small.pool.connect();
      // The older snapshot queues for a connection.
      const stale = small.replaceContracts("test.fence", [contract(10)]);
      const staleResult = stale.then(() => "committed", (error: Error) => error.message);
      await until(() => small.pool.waitingCount === 1, "the write to wait for a connection");
      await terminateLease(SMALL);
      await until(async () => (peerRelease = await peer.acquireProjectionLease()) !== null, "the peer to take the lease");
      await peer.replaceContracts("test.fence", [contract(11)]);
      expect(await storedSeqno()).toBe(11);
      // The queued write now gets a connection, and must not commit.
      held.release();
      held = null;
      expect(await staleResult).toMatch(/projection lease (lost|superseded)/);
      expect(await storedSeqno()).toBe(11);
      const successorRelease = peerRelease!;
      peerRelease = null;
      await successorRelease();
      // The error event and the unlock may arrive in either order: release
      // rejects either way, and the lock is gone.
      const ownRelease = release!;
      release = null;
      await expect(ownRelease()).rejects.toThrow();
      await until(async () => (await leaseHolders()) === 0, "the lock to be gone");
    } finally {
      held?.release(true);
      await release?.().catch(() => undefined);
      await (peerRelease as (() => Promise<void>) | null)?.().catch(() => undefined);
      await admin.query("DELETE FROM explorer_contracts WHERE kind = 'test.fence'");
      await small.close();
    }
  });

  it("reports a lease whose connection ends while it is being released", async () => {
    const release = await db.acquireProjectionLease();
    expect(release).not.toBeNull();
    await terminateLease(APP);
    // Whichever comes first, the error event or the unlock, release rejects
    // and the lock is gone.
    await expect(release!()).rejects.toThrow();
    await until(async () => (await leaseHolders()) === 0, "the lock to be gone");
  });
});
