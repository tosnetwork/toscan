import { AttributionBackfill } from "./attributionBackfill.js";
import { dhtObserver, nativeBlockReader } from "./nativeObservers.js";
import { openGeo } from "./validatorGeo.js";
import { ProjectionDb } from "./db.js";
import { Metrics } from "./metrics.js";
import { Projector } from "./projector.js";
import { TosRpc, walletIndexFromEnv } from "./rpc.js";
import { buildServer } from "./server.js";
import { once, shutdownInOrder } from "./shutdown.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");

const db = new ProjectionDb(databaseUrl);
await db.migrate();
const metrics = new Metrics();
const checkpoint = await db.checkpoint();
metrics.indexed = checkpoint.seqno;
const rpcOptions = {
  baseUrl: process.env.TOS_RPC_UPSTREAM ?? "http://127.0.0.1:8011",
  apiKey: process.env.TOS_RPC_API_KEY,
  timeoutMs: Number(process.env.TOS_RPC_TIMEOUT_MS ?? 15_000),
};
// The wallet index methods (account holdings) are read from
// TOS_WALLET_RPC_UPSTREAM when it is set; every other method, and all of them
// when it is unset, goes to TOS_RPC_UPSTREAM.
const rpc = new TosRpc({
  ...rpcOptions,
  walletIndex: walletIndexFromEnv(process.env),
  requestsPerSecond: Number(process.env.QUERY_RPC_REQUESTS_PER_SECOND ?? 40),
});
// Block attribution has its own request budget, so its backlog neither waits
// behind the projection's polling nor slows it down.
const attributionRpc = new TosRpc({
  ...rpcOptions,
  blockReader: process.env.QUERY_GLOBAL_CONFIG ? nativeBlockReader(process.env.QUERY_LITE_CLIENT ?? "lite-client", process.env.QUERY_GLOBAL_CONFIG) : undefined,
  requestsPerSecond: Number(process.env.QUERY_ATTRIBUTION_RPC_REQUESTS_PER_SECOND ?? 15),
});
let networkObserver;
try { networkObserver=process.env.QUERY_GLOBAL_CONFIG ? dhtObserver(process.env.QUERY_DHT_RESOLVE ?? "dht-resolve",process.env.QUERY_GLOBAL_CONFIG,Number(process.env.QUERY_DHT_PORT ?? 2380)) : undefined; }
catch { console.warn("Optional DHT observer configuration unavailable"); }
const projector = new Projector(db, rpc, metrics, {
  networkObserver,
  geo: await openGeo(process.env.QUERY_GEO_CITY_DATABASE, process.env.QUERY_GEO_ASN_DATABASE).catch(() => { console.warn("Offline geo databases unavailable; location enrichment is unknown"); return undefined; }),
  sourceUrl: process.env.TOS_SOURCE_EXPLORER ?? "http://127.0.0.1:8080",
  batchSize: Math.max(1, Number(process.env.QUERY_PROJECT_BATCH ?? 8)),
  pollMs: Math.max(250, Number(process.env.QUERY_POLL_MS ?? 1_000)),
  contractSyncMs: Math.max(5_000, Number(process.env.QUERY_CONTRACT_SYNC_MS ?? 30_000)),
  assetScanBatch: Math.max(1, Number(process.env.QUERY_ASSET_SCAN_BATCH ?? 16)),
});
const app = buildServer(db, metrics, {
  maxLag: Math.max(0, Number(process.env.QUERY_READY_MAX_LAG ?? 2)),
  maxStaleSeconds: Math.max(1, Number(process.env.QUERY_READY_MAX_STALE_SECONDS ?? 30)),
});
const abort = new AbortController();
const workers = [
  projector.run(abort.signal),
  projector.runOptional(abort.signal),
  new AttributionBackfill(db, attributionRpc).run(abort.signal),
];
// The service manager allows 60 s to stop and is the hard limit; waiting
// at most half of it for the loops leaves time to close the pool.
const shutdown = once(() => shutdownInOrder({
  abort,
  workers,
  closeServer: () => app.close(),
  closeDatabase: () => db.close(),
  drainTimeoutMs: 30_000,
}));
const stop = (): void => {
  shutdown().catch((error: unknown) => {
    console.error("shutdown failed", error);
    process.exitCode = 1;
  });
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

await app.listen({
  host: process.env.QUERY_HOST ?? "0.0.0.0",
  port: Number(process.env.QUERY_PORT ?? 8081),
});
// Fill the status cache now, so the first visitors after a restart are not
// the ones who wait for it. A failure here is only a missed head start.
void app.inject({ method: "GET", url: "/explorer/status" }).catch(() => undefined);
