import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { ProjectionDb } from "./db.js";

const databaseUrl = process.env.QUERY_INTEGRATION_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const LEASE_KEY = 1414480718;
const APP = "toscan-connection-errors-test";

/** The database URL with this test's application name, so only its own sessions are ended. */
function taggedUrl(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set("application_name", APP);
  return parsed.toString();
}

/**
 * A database restart ends every connection with "terminating connection due
 * to administrator command". Each case ends the connections the way the
 * server does and expects the process to carry on (an unheard 'error' event
 * would fail the run as an uncaught exception).
 */
suite("database connections ended by the server", () => {
  let admin: pg.Client;
  let db: ProjectionDb;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: databaseUrl });
    await admin.connect();
    db = new ProjectionDb(taggedUrl(databaseUrl!));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await db.close();
    await admin.end();
  });

  /** Ends every session of the explorer under test, as a restart would; other suites' sessions are left alone. */
  async function terminateOthers(): Promise<number> {
    const result = await admin.query<{ n: number }>(
      "SELECT count(pg_terminate_backend(pid))::int n FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1",
      [APP],
    );
    return result.rows[0]!.n;
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

  it("survives the end of idle pooled connections and reconnects", async () => {
    await db.pool.query("SELECT 1");
    expect(db.pool.idleCount).toBeGreaterThan(0);
    expect(await terminateOthers()).toBeGreaterThan(0);
    await settle();
    expect((await db.pool.query<{ one: number }>("SELECT 1 one")).rows[0]!.one).toBe(1);
  });

  it("survives the end of a connection in use between queries", async () => {
    const client = await db.pool.connect();
    await client.query("SELECT 1");
    await terminateOthers();
    await settle();
    await expect(client.query("SELECT 1")).rejects.toThrow();
    client.release(true);
    expect((await db.pool.query<{ one: number }>("SELECT 1 one")).rows[0]!.one).toBe(1);
  });

  it("reports a lost writer lease and lets the next cycle take it again", async () => {
    const release = await db.acquireProjectionLease();
    expect(release).not.toBeNull();
    const held = await admin.query(
      "SELECT l.pid FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE l.locktype = 'advisory' AND l.objid = $1 AND a.application_name = $2",
      [LEASE_KEY, APP],
    );
    expect(held.rowCount).toBe(1);
    await terminateOthers();
    await settle();
    await expect(release!()).rejects.toThrow(/projection lease lost/);
    const again = await db.acquireProjectionLease();
    expect(again).not.toBeNull();
    await again!();
    const after = await admin.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = $1", [LEASE_KEY]);
    expect(after.rowCount).toBe(0);
  });

  it("still releases a lease normally when its connection is fine", async () => {
    const release = await db.acquireProjectionLease();
    expect(release).not.toBeNull();
    // Exclusive: another session cannot take it while it is held.
    expect(await db.acquireProjectionLease()).toBeNull();
    await release!();
    const after = await admin.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = $1 AND granted", [LEASE_KEY]);
    expect(after.rowCount).toBe(0);
  });
});
