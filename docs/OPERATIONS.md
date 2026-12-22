# TOSCAN Production Operations

For the shared-host December testnet native install and Cloudflare edge, use
[Native testnet deployment](../deploy/TESTNET-NODE1.md). It requires no containers.

## Deployment topology

TOSCAN has four independently scalable layers:

1. one or more archival TOS nodes exposing read-only JSON-RPC behind a private network;
2. an explorer-only `tosctl explorer` source index with persistent SQLite storage;
3. the TOSCAN query service backed by PostgreSQL;
4. stateless Nginx/Vue gateways behind the public load balancer.

Only the gateway is public. It allowlists the exact node read methods and `/explorer/*` query paths used by the UI. The node's general JSON-RPC endpoint, `tosctld` authentication/operator routes, PostgreSQL and query-service metrics remain private.

Query-service replicas coordinate with a PostgreSQL advisory lease. Exactly one replica projects at a time; every replica can serve reads. A failed writer releases the lease with its database connection, so another replica resumes from the committed masterchain checkpoint. Each projection batch commits blocks, replacement deletions, transaction execution, message edges, changed asset-scan accounts and the checkpoint atomically.

## Configuration

Required production values:

- `DATABASE_URL`: TLS-enabled PostgreSQL connection string supplied by the secret manager;
- `TOS_RPC_UPSTREAM`: private read-only node REST origin;
- `TOS_SOURCE_EXPLORER`: private explorer-only `tosctld` origin;
- `TOS_SERVICE_UPSTREAM`: query-service origin used by the public gateway;
- `TOS_RPC_API_KEY`: node read key, held only by backend services and the gateway.
- `VITE_PUBLIC_ORIGIN`: canonical HTTPS public origin used at build time for metadata and sitemap output;
- `VITE_TOS_NETWORK`: explicit `mainnet` or `testnet` public network label;
- `VITE_ENABLE_PREVIEW=false`: required fail-closed production setting.

Optional:

- `TOS_WALLET_RPC_UPSTREAM`: bare origin (`scheme://host[:port]`, no path, query or credentials; one trailing `/` is ignored) of the `tos-rpc` service backed by a wallet index. Any other form stops the query service, the edge, the container gateway and `pnpm production:validate` with a message naming the variable. When set, only `getAccountTokens`, `getAccountNfts` and `getAccountEvents` are sent there: the query service reads the first two for its holdings scan, and the gateway forwards all three for the address page. Every other method, `getTokenData` included, stays on `TOS_RPC_UPSTREAM`. Unset or empty, these methods are read from `TOS_RPC_UPSTREAM` as before. Set it for the query service and for the gateway (the native edge reads it from `edge.env`; the container gateway defaults it to the node at start-up through `deploy/wallet-rpc-upstream.envsh`, so a deployment that renders `deploy/default.conf.template` itself must define both wallet variables). A failing wallet upstream pauses only the holdings scan, with one warning and a retry that backs off from 30 seconds to 5 minutes. A holdings answer that carries an `index_state` which is not complete and caught up is never recorded, and the account stays pending; an answer without `index_state` is accepted for compatibility. Holdings lists are still capped at 256 entries per account and kind, and a complete index does not mean the list was not cut at that cap. Redirects from either upstream are refused. See `deploy/TESTNET-DEDICATED.md`.
- `TOS_WALLET_RPC_API_KEY`: key for that upstream, if it requires one. The node's `TOS_RPC_API_KEY` is never sent to it.

Capacity controls:

- `QUERY_PROJECT_BATCH` (default `64`): concurrent masterchain heights fetched during catch-up;
- `QUERY_DB_POOL_SIZE` (default `20`): PostgreSQL connections per query replica;
- `QUERY_POLL_MS` (default `1000`): delay between projection cycles;
- `QUERY_CONTRACT_SYNC_MS` (default `30000`): contract-state refresh interval;
  the dedicated testnet hosts use `15000`. In a healthy cycle the contract index trails the
  chain by roughly the source's scan delay (24–33 s measured on the testnet host), plus the
  spacing between refreshes (this interval plus the periodic work, about 5 s when node reads
  are quick), so about 53 s at 15 s. That is an observed estimate, not a bound: slow node or
  source reads lengthen the spacing, and the published progress advances only when status,
  contracts, staking and DNS history all sync. Measure the lag after changing it.
  Holdings are not on this interval: they are refreshed from the wallet index on every
  projection cycle, at a pace set by `QUERY_RPC_REQUESTS_PER_SECOND` and the number of
  positions.
  `QUERY_RPC_REQUESTS_PER_SECOND` paces Query's own node reads (core projection, assets,
  statistics). Each periodic refresh also makes the source service read the node (about four
  calls: masterchain info for its status, and Elector and configuration reads for staking),
  outside that limit; budget them with the node's other consumers.
- `QUERY_ASSET_SCAN_BATCH` (default `16`): changed accounts scanned for Token/NFT positions per cycle;
- `QUERY_READY_MAX_LAG` (default `2`): maximum masterchain lag accepted by readiness;
- `QUERY_READY_MAX_STALE_SECONDS` (default `30`): maximum age of the last healthy cycle;
- `TOS_RPC_TIMEOUT_MS` (default `15000`): individual node request timeout;
- `QUERY_ATTRIBUTION_RPC_REQUESTS_PER_SECOND` (default `15`): separate request budget for the block-attribution backfill, which needs four node requests per masterchain block. It is added to `QUERY_RPC_REQUESTS_PER_SECOND`, and both share the node's per-IP limit with the source service (see `deploy/TESTNET-DEDICATED.md`).

Tune projection concurrency against a replica/archive node rather than the validator's consensus-critical RPC capacity.

The same `QUERY_CONTRACT_SYNC_MS` interval refreshes Elector reward cycles and Nominator Pool state. A failed staking source refresh marks the projection source unhealthy, so readiness fails closed instead of serving a silently stale rewards page.

## Health and monitoring

- `/healthz` proves the query HTTP process is alive.
- `/readyz` requires PostgreSQL, a healthy source, a recent successful projection/observer cycle and lag within the configured threshold.
- `/metrics` exposes the node head, projected head, lag, projection cycles/errors, query request count and last successful projection time.
- request latency uses stable Fastify route templates rather than raw URLs, preventing an address/hash from creating an unbounded Prometheus label;
- projection-cycle duration exposes catch-up and source-refresh regressions without putting account identities in telemetry;
- `/explorer/status` adds durable block/transaction/contract/asset totals and per-shard heads for the product UI.
- `/explorer/staking` serves the last committed Elector/pool projection. Its `updated_at` is the evidence freshness boundary shown to clients.

Recommended alerts:

- `toscan_projection_errors_total` increases in two consecutive evaluation windows;
- `toscan_projection_last_success_unixtime` is older than 60 seconds;
- `toscan_projection_lag` grows for 10 minutes or exceeds the network's agreed freshness SLO;
- query `/readyz` has no healthy replica;
- PostgreSQL storage exceeds 75% or replication lag breaches the database SLO.

The repository includes a local production-equivalent observability overlay:

```bash
docker compose -f compose.yaml -f compose.monitoring.yaml up --build -d
```

Prometheus is bound to `127.0.0.1:19090` and Grafana to `127.0.0.1:13000` by default. Override `PROMETHEUS_PORT`, `GRAFANA_PORT`, `GRAFANA_ADMIN_USER` and `GRAFANA_ADMIN_PASSWORD`; never expose the local default password. The provisioned `TOSCAN / Projection and serving` dashboard covers lag, source health, cycle errors, projection duration and public query p95. Six checked alert rules cover missing telemetry, source failure, stale/lagging projection, repeated projection errors and high query latency.

Validate the configuration before deployment:

```bash
docker run --rm -v "$PWD/monitoring/prometheus:/etc/prometheus:ro" \
  --entrypoint promtool prom/prometheus:v3.5.0 check config /etc/prometheus/prometheus.yml
```

### External public monitor

The native testnet hosts run no Prometheus. `.github/workflows/monitor.yml` checks
the public explorer from outside every 10 minutes with
`deploy/monitor/public-monitor.mjs`. The run fails when any of these fails:

- the home page answers 200 with the TOSCAN shell;
- `/tos-service-api/explorer/status` answers 200 and the data is current. The
  newest indexed block must be at most 300 s old and the projection lag at
  most 300. The contract index must have been observed within 600 s and lag
  at most 3,000 heights;
- `/tos-rpc/getMasterchainInfo` returns a masterchain seqno;
- `/data/host-health.v1.json`, which the host writes every two minutes, is at
  most 600 s old and reports no problem: free disk space, the node and
  explorer services active and not restarted automatically in the last 30
  minutes, and a backup run within the last 26 hours that did not fail. See
  `deploy/TESTNET-NODE1.md`.

Each check is tried three times, 10 s apart, so the tunnel's few-second drops
do not alert.

- **Incident.** A failing run opens one issue, "Explorer monitor: <origin>
  failing", unless one is already open for that origin. The next passing run
  against the same origin closes it with a comment. An issue counts only when
  its title is exactly that title and the first line of its body is the
  monitor's hidden marker for that origin. A person's issue with a similar
  title, or a marker quoted elsewhere in a body, is never counted or closed.
- **Who is told.** GitHub only notifies people whose settings allow it:
  - Set the repository variable `TOSCAN_MONITOR_NOTIFY` to the GitHub logins
    on call, separated by spaces or commas. Each incident mentions and
    assigns them. They must be able to be assigned in this repository
    (collaborators); otherwise opening the incident fails, and only the red
    run is left.
  - They must keep issue notifications for mentions and assignments, by
    email or on mobile, switched on.
  - The account that last changed the schedule also gets failed-run
    notifications, if Actions notifications are enabled for it.
  - A failed run that nobody receives is not an alert. Check with a drill.
- **Getting past the CDN.** Cloudflare meets requests from GitHub's runners
  (Microsoft's address range) with a bot challenge, HTTP 403 with
  `cf-mitigated: challenge`. The monitor reports that as a CDN challenge, not
  as an outage. To let it through:
  1. Generate a long random token, one line of visible ASCII (for example
    `python3 -c "import secrets;print(secrets.token_urlsafe(32))"`), and
    store it as the repository secret `TOSCAN_MONITOR_EDGE_TOKEN`. The
    monitor refuses a malformed token without showing it, keeps only numbers
    from the remote answers in its figures, and removes the token from
    everything it prints.
  2. In the explorer's Cloudflare zone, open **Security rules**, select
    **Create rule** > **Custom rules**, and add a rule, first in order,
    matching
    `(http.host eq "<EXPLORER_HOST>" and any(http.request.headers["x-toscan-monitor"][*] eq "<TOKEN>"))`.
    Its action is **Skip**, for the components that issued the challenge:
    the remaining custom rules, Super Bot Fight Mode, managed rules,
    Security Level or Browser Integrity Check. Custom rules and Page Rules
    cannot skip Bot Fight Mode (the simple switch, not Super Bot Fight
    Mode). If it issues the challenge, run the monitor from another
    network. An IP Access rule would also stop Bot Fight Mode for matching
    addresses, but allowing a shared cloud range is a much broader
    exception and needs its own decision.
  3. Leave every other protection, JavaScript detections included, on.

  The workflow sends the token in `X-Toscan-Monitor` only to the configured
  origin, never to an `origin` typed in for a drill. The Worker does not
  forward the header to the origin. To rotate the token, change the secret
  and the rule together.
- **Origin.** Set the repository variable `TOSCAN_MONITOR_ORIGIN` to check
  another origin; it defaults to the public testnet explorer.
- **Drill.** Dispatch the workflow by hand with an `origin` input that fails
  (for example `https://example.com`). Confirm that the on-call logins
  actually receive the incident, then close that drill issue by hand. A drill
  incident is keyed to its own origin: it never opens, suppresses or closes
  the public site's incident.
- **Scheduling.** GitHub has not run this workflow on its own cron schedule;
  every run so far was dispatched. An always-on machine with an authenticated
  `gh` (the token needs to start workflows in this repository) therefore
  starts it with `deploy/monitor/dispatch.sh` from cron:
  `2-59/10 * * * * /path/to/dispatch.sh`. The script appends `ok` or `FAIL`
  with the error to `~/toscan-monitor/dispatch.log`.
  - Check it: the last log lines should be recent `ok` entries, and
    `gh run list --workflow monitor.yml` should show a run about every
    10 minutes.
  - If that machine is off or its `gh` login expires, the dispatches stop.
    The watchdog, `deploy/monitor/watchdog.mjs`, notices checks that stop
    running; which causes each copy can see is listed below. A monitor
    run counts only if its "Check the public explorer" step actually ran,
    passing or failing; created, queued or replaced runs do not. When none
    ran in the last 30 minutes, it dispatches one and opens an issue,
    "Explorer monitor: runs stopped", mentioning `TOSCAN_MONITOR_NOTIFY`. A
    later watchdog run that finds a recent check closes it. A disabled
    monitor workflow is reported, not re-enabled.
  - The watchdog runs two ways:
    - `.github/workflows/monitor-watchdog.yml`, hourly on GitHub's schedule
      with the repository's token. GitHub has not fired new schedules in
      this repository (neither this one nor the monitor's), so it is only a
      spare. Check `gh run list --workflow monitor-watchdog.yml --event
      schedule`; it also runs when dispatched by hand.
    - `deploy/monitor/watchdog-cron.sh` from cron on the dispatching
      machine: `23 * * * * /path/to/watchdog-cron.sh`, with
      `watchdog.mjs` beside it. It logs to `~/toscan-monitor/watchdog.log`.
      This catches runs that never execute and a disabled monitor, but not
      that machine going down: then neither dispatches nor watchdog runs.
  - The workflow runs one check at a time and keeps at most one waiting; a
    new dispatch replaces a waiting one. Repeated checks of the public site
    are harmless, but a waiting drill can be replaced before it runs, so
    confirm a drill by its run, not by the log.
  - An `ok` line means GitHub accepted the dispatch, not that the check ran
    or passed. The script exits non-zero when the dispatch or the log write
    fails.
- **Limits.** Runs can start late, so this is a backstop rather than an
  uptime measurement.

Run the same check locally:

```bash
TOSCAN_MONITOR_ORIGIN=https://explorer.example node deploy/monitor/public-monitor.mjs
```

## Recovery

PostgreSQL is a rebuildable read projection. Back it up for fast recovery, but never treat it as ledger truth. If it is lost or corrupted:

1. point a clean query service at a fresh database;
2. let migrations create the schema;
3. project from genesis and monitor lag to zero;
4. switch public traffic only after recent transaction/block searches match the node.

The node-local `tosctl-indexer.db` is also rebuildable. Schema migrations that change canonical meaning intentionally clear chain-derived tables and checkpoints, then replay. Preserve the validator/archive database and genesis configuration; they are the recovery authority.

A confirmed masterchain root mismatch causes both index paths to discard chain-derived state and replay. Block replacement deletes transactions retired by the old block before the canonical identities are inserted.

Curated public address labels are operational metadata, not chain-derived state, and survive canonical reset/replay. Back up their reviewed manifest alongside the release. Import it transactionally with:

```bash
DATABASE_URL=postgresql://… pnpm labels:import ./labels.production.json
```

The manifest must be version 1. Each raw TOS address may appear once and includes `label`, `category`, `source`, optional HTTPS `source_url`, `verified`, and optional Unix `updated_at`. Validation rejects markup, control characters, duplicate addresses and non-HTTPS evidence links. Personal browser labels never enter PostgreSQL.

## Release gate

Before promotion:

```bash
pnpm check
pnpm test:e2e
NODE_ENV=production VITE_ENABLE_PREVIEW=false VITE_TOS_NETWORK=mainnet \
  VITE_PUBLIC_ORIGIN=https://explorer.example TOS_RPC_UPSTREAM=http://tos-rpc:8011 \
  TOS_SERVICE_UPSTREAM=http://query:8081 TOS_SOURCE_EXPLORER=http://tos-service:8080 \
  DATABASE_URL=postgresql://toscan:…@postgres:5432/toscan pnpm production:validate
QUERY_INTEGRATION_DATABASE_URL=postgresql://toscan:toscan-local-only@127.0.0.1:55432/toscan_test pnpm test:query:integration
QUERY_RECOVERY_DATABASE_URL=postgresql://toscan:toscan-local-only@127.0.0.1:55432/toscan_test pnpm test:query:recovery
QUERY_SCALE_DATABASE_URL=postgresql://toscan:toscan-local-only@127.0.0.1:55432/toscan_test QUERY_SCALE_ROWS=1000000 pnpm test:query:scale
docker compose build
TOSCAN_SMOKE_ORIGIN=https://explorer.example pnpm production:smoke
```

The scale gate inserts one million transactions, verifies thousands of unique keyset-paginated records while concurrent newer rows arrive, requires the intended index plan, and enforces a one-second local p95 budget. The recovery gate repeatedly closes and reopens the projection database, verifies canonical reset/replay and tests advisory-lease takeover. Treat both as release gates, not optional benchmarks.

TOSCAN's GitHub workflows intentionally stop at the application boundary: they do not clone, compile, boot or query a TOS node. When a node, indexer or explorer API contract changes, run the TOS repository's own service tests and invoke `pnpm test:e2e:real-chain` (or `scripts/real-chain-browser-gate.py`) explicitly against the prepared environment. This compatibility exercise is local or deployment-stage evidence, not a pull-request or image-build dependency.

Promote only when PostgreSQL projection lag reaches zero (or the explicitly approved deployment threshold) and search resolves a recent base64 node block hash, transaction hash and seeded contract address.

## Supply-chain release

Every pull request and main-branch change runs production dependency audit, filesystem scanning and both production-image scans. A version tag publishes `toscan` and `toscan-query` to GHCR with BuildKit SBOM/provenance, signs each immutable digest keylessly through GitHub OIDC, and publishes a GitHub build attestation. Promotion must use the signed digest, never a mutable tag alone.


## Public validator uptime

`/validators` shows the coordinator's public availability projection, separately
from chain membership at `/validators/sets`. Set `VITE_VALIDATORS_UPTIME_URL` at
build time; the default is `/data/validators-uptime.v1.json`. Prefer same-origin
publication. A different origin needs an explicit deployment CSP `connect-src`
allowance and CORS; do not put credentials in a frontend URL.

The coordinator runs tos-ops `signer-tally.py publish` after every sample and
copies **only** `validators-uptime.v1.json` atomically to
`<explorer-static-root>/data/validators-uptime.v1.json`. The static root is the
web server's mounted HTML directory. The deployment template serves `/data/`
with a real 404 for absent files and no caching; do not let SPA fallback return
HTML for a missing generation. Never publish a ceremony directory, applications,
private roster, probe endpoints or the ledger itself.

The versioned schema is mirrored at
[src/data/uptime/validators-uptime.v1.schema.json](../src/data/uptime/validators-uptime.v1.schema.json).
A judged sample may carry `first_seqno` and `last_seqno`, the masterchain block
range it was read from; the page does not display them. Because the receiving
command and the page both refuse unknown fields, deploy a release with the new
schema before the coordinator publishes a file that carries a new field.
The schema is compiled to a static validator during the Vite build, keeping
runtime validation compatible with the deployed no-eval CSP. It rejects
unknown fields/versions, inconsistent totals and
publications older than six hours. Refresh at least every four hours even when
a sample is pending. A missing, stale or invalid file produces an explicit error,
not preview data. Probe observations bind to expected sample times; coincident
scheduled and handover slots share an observation, but a probe at another time
cannot stand in for a missing handover capture.

The synthetic fixture at
[src/data/uptime/synthetic.json](../src/data/uptime/synthetic.json) is produced by
the tos-ops publisher from `test_uptime_publish.py`'s synthetic ledger, not from
an application or live host. It is test input only and is not shipped at the
public data URL. `pnpm check` validates its parsing, sorting, cell states and
missing/stale-file behavior. Reward decisions remain subject to the coordinator's
Reward Acceptance rules; no qualification or payout is inferred by the page.

See [Validator statistics and evidence boundaries](VALIDATOR_STATISTICS.md) for
chain sources, the offline database licence, schema migration and current source
gaps. Full statistics parity is blocked by the missing node observations named
there; unavailable figures are never represented as measured zero.
