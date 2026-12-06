import pg from "pg";
import { describe, expect, it } from "vitest";
import { shutdownInOrder } from "./shutdown.js";

const databaseUrl = process.env.QUERY_INTEGRATION_DATABASE_URL;

describe.runIf(Boolean(databaseUrl))("shutdownInOrder with a real pool", () => {
  it("lets a timed-out loop's transaction finish; closing the pool neither interrupts nor rolls it back", async () => {
    const setup = new pg.Client({ connectionString: databaseUrl });
    await setup.connect();
    await setup.query("DROP TABLE IF EXISTS shutdown_probe; CREATE TABLE shutdown_probe(id int)");
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
    const client = await pool.connect();
    await client.query("BEGIN");
    const worker = (async () => {
      try {
        await client.query("INSERT INTO shutdown_probe VALUES (1)");
        await client.query("SELECT pg_sleep(0.4)");
        await client.query("COMMIT");
      } finally {
        client.release();
      }
    })();
    try {
      const started = Date.now();
      let settledAt = 0;
      const stopping = shutdownInOrder({
        abort: new AbortController(),
        workers: [worker],
        closeServer: async () => undefined,
        closeDatabase: () => pool.end(),
        drainTimeoutMs: 20,
      }).then((outcome) => { settledAt = Date.now(); return outcome; });
      await expect(stopping).resolves.toBe("timed_out");
      // pool.end() waited for the checked-out client, well past the bound.
      expect(settledAt - started).toBeGreaterThanOrEqual(300);
      await worker;
      expect((await setup.query("SELECT count(*)::int n FROM shutdown_probe")).rows[0].n).toBe(1);
    } finally {
      await setup.query("DROP TABLE IF EXISTS shutdown_probe");
      await setup.end();
    }
  }, 10_000);
});
