# Testnet explorer on a dedicated host

This variant of [TESTNET-NODE1.md](TESTNET-NODE1.md) runs the explorer on its
own host with its own full node, instead of beside a serving validator. Follow
TESTNET-NODE1.md for everything not mentioned here. The differences are:

- the host runs a TOS full node of its own, installed with the tos-ops scripts;
- the Worker reaches the origin through a **Workers VPC** binding, so the
  origin has no public hostname and needs no Access service token;
- the Query catch-up settings can be raised, since no validator shares the host.

Nothing on the team's validators or other nodes changes for the explorer.

## 1. Host

A 12 GB / 6 vCPU / 100 GB VM on Ubuntu 24.04 LTS (x86_64) was used. Before
installing anything:

- key-only SSH (`PermitRootLogin prohibit-password`, no password login);
- let the first-boot unattended upgrade finish, upgrade, and reboot into the
  new kernel;
- `ufw` active, default deny incoming. Allow SSH and, for the full node,
  UDP 30001 and 31001 only. Do **not** open TCP 30002 (console) or 30003
  (lite server): the explorer reads the node over loopback. If the provider has
  its own security group, it needs the same inbound UDP ports.

No inbound port is opened for the explorer itself: the tunnel connects out.

## 2. Full node

Use the tos-ops release tag and scripts the network publishes for this epoch.
Each host compiles its own binaries from the pinned `tos` commit.

```bash
git clone --branch <EPOCH_TAG> --depth 1 https://github.com/tosnetwork/tos-ops.git
install -d -m 0755 /opt/tos-testnet && cp -a tos-ops/testnet/. /opt/tos-testnet/
sha256sum /opt/tos-testnet/network/profile.json        # compare with the published value
/opt/tos-testnet/scripts/build-node-binaries.sh --rev <TOS_COMMIT> --role fullnode
/opt/tos-testnet/scripts/build-tosctl.sh --rev <TOS_COMMIT>
/opt/tos-testnet/scripts/install-node.sh prepare --role fullnode --public-ip <PUBLIC_IPV4> \
  --release /var/lib/tos-build/release-<TOS_COMMIT> --rev <TOS_COMMIT>
```

Compare the release `SHA256SUMS` with another host built from the same commit
on the same Ubuntu release: they should be byte-identical. Download the
published genesis files and global config, check them against the release's
`SHA256SUMS`, then activate:

```bash
/opt/tos-testnet/scripts/install-node.sh activate --role fullnode \
  --global-config <GENESIS_DIR>/global-config.json --sha256 <PUBLISHED_SHA256> \
  --genesis <GENESIS_DIR>
```

**Retention.** The standard full node keeps 30 days of archive. On a 100 GB
disk that does not last a two-week campaign at about 0.5 GB/h of archive, so
add a drop-in that repeats the unit's command with a shorter `--archive-ttl`
(three days, `259200`, was used) and restart the node. Regenerate the drop-in
if the tos-ops unit template changes. The explorer's own database keeps the
history; the node only has to serve blocks until Query has indexed them.

Wait until the node is synchronized: its zero state and a published early block
match, a recent block's root and file hashes match another reference node, and
`tos_masterchain_head_age_seconds` on the exporter (`127.0.0.1:9100`) is a few
seconds. The JSON-RPC answers `node not synced` until then.

Copy `tosctl` and `lite-client` from the build into `/opt/toscan/tools/`.
`dht-resolve` is optional (it only adds network attribution).

## 3. Explorer services

Follow TESTNET-NODE1.md sections 2–4 unchanged: build the release as an
unprivileged user, install it, create the accounts, render and install the
units, set up PostgreSQL with `bootstrap-db.py`, and write `edge.env` and the
source `explorer.json`. The local node needs no API key.

Start the services only after the node is synchronized.

### Query catch-up on a dedicated host

The rendered settings are deliberately low for a host shared with a validator.
Each cycle projects at most `QUERY_PROJECT_BATCH` masterchain blocks and then
always waits `QUERY_POLL_MS`, so the defaults index at most about one block per
second, less than the chain produces. Query also spends a fixed number of node
RPC calls per masterchain block whatever the block contains: about six to seven
with one basechain shard, more with more shards or with transaction lists that
span several pages. On a dedicated
host, raise these keys in `/etc/toscan/query.env` (edit only these keys; the
file holds the database password):

| Key | Shared-host default | Catch-up | Steady state |
| --- | --- | --- | --- |
| `QUERY_RPC_REQUESTS_PER_SECOND` | 5 | 100 (the code's maximum) | 25 |
| `QUERY_PROJECT_BATCH` | 2 | 64 | 16 |
| `QUERY_POLL_MS` | 2000 | 250 | 1000 |
| `QUERY_ATTRIBUTION_RPC_REQUESTS_PER_SECOND` | 15 | 15 | 15 |

Block attribution has its own budget on top of `QUERY_RPC_REQUESTS_PER_SECOND`;
at 15 requests per second it attributes about 3.7 blocks per second. Keep the
two together, plus the source service, under the node's per-IP limit below.

The catch-up values gave about 8.8 blocks per second. The limit is then the
node's per-IP JSON-RPC rate limit, 600 requests per 10 seconds by default. Query,
the source service and the public reads forwarded by the edge all reach the node
from `127.0.0.1`, so they share that one budget: Query at 100 requests per
second exceeds it on its own. Cycles then fail with `Rate limit exceeded
(per-IP)` and restart from the same checkpoint, losing time but no data, and the
source service logs `rpc_error_category=rate_limit` scan errors. A chain that
was already about 90,000 blocks old took about 3.5 hours to index.

Public reads must not share that budget. The Worker passes each visitor's
address, taken only from Cloudflare's `CF-Connecting-IP`, as
`X-Toscan-Client-Ip`. The edge forwards a well-formed address to the node as
`X-Real-IP` on node reads. Start the node with `--json-rpc-trust-proxy-headers`
so it charges each visitor's own budget. The node honours the header only from
a loopback peer. Query and the source service send no such header and keep the
`127.0.0.1` budget for indexing. Without the flag the header is ignored and
every visitor shares the gateway's budget: a few busy visitors then see `Rate
limit exceeded (per-IP)` and slow the indexer.

The edge runs at most twelve upstream reads at once, with 64 waiting. With all
twelve holding the largest allowed reply (8 MiB) for a slow client it peaked
near 305 MiB, so its unit has `MemoryHigh=320M` and `MemoryMax=384M`. Typical
replies are a few kilobytes and it runs near 40 MiB.

Once `readyz` is 200, switch to the steady-state values and restart
`toscan-query`. They still index faster than the chain produces, and leave
budget for the source service and public readers. Starting the explorer
together with the chain avoids the catch-up altogether, and a `pg_dump` backup
avoids it on a rebuild.

### Holdings: read them from the wallet index

`getAccountTokens`, `getAccountNfts` and `getAccountEvents` are served by the
separate `tos-rpc` service backed by `tos-wallet-index` (the tos-ops `rpc`
role), not by the full node's operator JSON-RPC. That node answers them with
JSON-RPC code `-32601`, reason `METHOD_NOT_FOUND`, "wallet index disabled on
this node". Without further configuration Query then pauses the holdings scan,
keeps the accounts pending and logs one warning; blocks, transactions, accounts
and validators are still indexed. The address page then shows no holdings and
no wallet events.

To show holdings, install the `rpc` role on this host while the node still
holds the archive from block 1, then name its `tos-rpc` listener in both
environment files and restart the two services:

```text
# /etc/toscan/query.env and /etc/toscan/edge.env
TOS_WALLET_RPC_UPSTREAM=http://127.0.0.1:<TOS_RPC_PORT>
# Only if tos-rpc was started with --api-key-file:
TOS_WALLET_RPC_API_KEY=<TOS_RPC_READ_KEY>
```

```sh
sudo systemctl restart toscan-query toscan-edge
```

- The value must be a bare origin: `scheme://host[:port]`, with nothing after
  it but an optional single `/`. A path, query, fragment or credentials are
  refused by Query, by the edge, by the container gateway's start-up and by
  `pnpm production:validate`, each with a message naming the variable, and the
  service does not start. (A path cannot be proxied by the container gateway,
  so no configuration path accepts one.)
- With the variable set, only `getAccountTokens`, `getAccountNfts` and
  `getAccountEvents` go to that upstream. Query reads the first two for its
  holdings scan (`query.env`); it does not read events. The gateway
  (`edge.env`) forwards all three for the address page. The single-event
  lookup `getAccountEvent` is not used by TOSCAN and is not a gateway route.
  Every other method, `getTokenData` included, stays on the operator JSON-RPC.
  Do not point `TOS_RPC_UPSTREAM` at `tos-rpc`, which refuses validator reads
  such as `getMasterchainBlockSignatures`.
- With the variable unset or empty, nothing changes: these methods are read
  from the node as before.
- The node's `TOS_RPC_API_KEY` is never sent to the wallet upstream; it takes
  only `TOS_WALLET_RPC_API_KEY`. Query follows no redirect from either
  upstream, and neither does the edge: a redirected read fails, so a key never
  travels to another address and a wallet read is never answered by the node.
- Query's holdings reads share `QUERY_RPC_REQUESTS_PER_SECOND` and
  `TOS_RPC_TIMEOUT_MS` with its node reads. The gateway forwards the visitor's
  address as `X-Real-IP` to the wallet upstream as it does to the node; start
  `tos-rpc` with `--trust-proxy-headers` for its per-client limits to apply per
  visitor.
- A wallet upstream that is down, times out or answers with an error does not
  stop projection. Query leaves the accounts pending, logs one warning
  (`asset projection paused: ... the wallet upstream is unavailable`) and asks
  again after 30 seconds, doubling to at most 5 minutes while it keeps failing.
  The address page's own reads through the gateway get HTTP 502 meanwhile and
  the page shows no holdings or wallet events.
- A holdings answer from `tos-rpc` carries `index_state`. When it is present,
  Query records the account's holdings only if `index_state.complete` is true,
  `ownership_complete` is not false and, where `replay` is reported,
  `replay.caught_up` is true. Otherwise the list may omit holdings, so the
  account stays pending (one warning, `the wallet index is incomplete`) and is
  asked again on the next cycle. Nothing is recorded as "holds nothing" from an
  incomplete index. An index that never becomes complete, for example one with
  a parked candidate, keeps the scan paused; check `/readyz` on the index.
  An answer without `index_state` is still accepted, for compatibility with
  nodes that do not report it; such an answer says nothing about completeness.
  These rules apply to Query's holdings scan only. The gateway passes holdings
  and events answers to the browser unchanged, complete or not.
- Known limitation, unchanged here: Query asks for at most 256 tokens and 256
  NFTs per account (`limit: 256`), and the address page for 100. The answer does
  not say whether the list was cut at the limit, and `index_state.complete`
  describes the index, not the length of the list, so an account holding more
  is recorded with a partial list.
- Upgrading: schema migration 16 runs when `toscan-query` starts. Holdings
  stored by an earlier release kept raw addresses in the upper-case hex the
  wallet index prints; they are lowered in place (assets, positions and
  position history), so the first scan after the upgrade records no ownership
  change for holdings that did not change. It needs no operator action, but it
  is one transaction that rewrites those three tables: Query does not listen
  until it commits, and PostgreSQL needs WAL headroom for a full copy of the
  rewritten rows (measured: 58.7 s and about 2 GiB of WAL for 50,000 assets,
  100,000 positions and 500,000 position events). Stop the old Query before
  the new one starts, so the old projector cannot write upper-case keys back,
  and keep the backup taken before the upgrade until the new release is serving.
- The pending accounts are scanned once the upstream answers from a complete
  index; nothing has to be reset.

To check after the restart, with an account that holds a token:

```sh
curl -s -X POST -H 'content-type: application/json' \
  -d '{"address":"<ACCOUNT>","limit":1}' \
  http://127.0.0.1:<TOS_RPC_PORT>/getAccountTokens
journalctl -u toscan-query --since -10min | grep 'asset projection'
```

The first must print a `wallet.accountTokens` result whose `index_state` has
`"complete":true`; the second must print nothing new.

Query relies on the node's typed JSON-RPC errors: an error object with a
numeric `code` and `data.reason`. It treats an absent optional config parameter
only as `-32004` `CONFIG_PARAM_ABSENT` and a missing wallet index only as
`-32601` `METHOD_NOT_FOUND`, both in HTTP 200. A node that reports these
without `data.reason` fails the projection cycle instead; use a node release
that emits typed errors.

## 4. Cloudflare: Workers VPC instead of an Access hostname

1. Check the tunnel prerequisites for Workers VPC: `cloudflared` 2025.7.0 or
   later, and outbound UDP 7844 allowed so the tunnel runs over QUIC. A tunnel
   that falls back to HTTP/2 over TCP can show as connected while the Worker's
   origin reads fail with 502. `journalctl -u toscan-tunnel` should report
   `protocol=quic`. Keep QUIC even when connections drop: on the testnet host
   all four tunnel connections timed out together (`no recent network
   activity`) a few times a day and re-registered within about 2–4 seconds.
   Nearly all of those were IPv6 connections (57 of 60 failures over four
   days), so the rendered unit runs `cloudflared tunnel --edge-ip-version 4`.
   After a deploy, check that the `Registered tunnel connection` lines show
   only IPv4 edge addresses (`ip=198.41.…`).
   The Worker sends a read that could not reach the origin again after about
   0.5, 1, 2 and 3 seconds (each with up to 20% random jitter), so visitors
   normally see a slower answer rather than a 502. An answer from the origin
   and a timeout are not retried. The 40-second timeout applies to each
   attempt, so the retries add at most about 8 seconds of waiting, not a
   40-second budget overall. The origin's read queue still bounds the load
   when many retried reads arrive together after an outage.
2. Create a remotely managed tunnel and give it **no public hostname**: its
   only ingress rule is `http_status:404`. Deliver its token to
   `/etc/toscan/tunnel-token` (root:root 0600) without displaying it, for
   example by piping the API response straight into the file over SSH.
3. Create a VPC service that points at the read gateway through that tunnel:

   ```bash
   npx wrangler vpc service create <SERVICE_NAME> --type http \
     --tunnel-id <TUNNEL_ID> --ipv4 127.0.0.1 --http-port 18083
   ```

   Use the IPv4 loopback address: the gateway listens on `127.0.0.1` only.
4. Deploy the Worker with a local configuration that adds the binding and the
   custom domain. Keep it outside version control (`*.local.jsonc` is ignored):

   ```jsonc
   {
     "name": "toscan-testnet",
     "main": "worker.mjs",
     "compatibility_date": "2026-12-01",
     "workers_dev": false,
     "preview_urls": false,
     "keep_vars": true,
     "send_metrics": false,
     "assets": { "directory": "../../dist", "binding": "ASSETS", "not_found_handling": "single-page-application", "run_worker_first": true },
     "vpc_services": [ { "binding": "ORIGIN_VPC", "service_id": "<VPC_SERVICE_ID>" } ],
     "routes": [ { "pattern": "<EXPLORER_HOST>", "custom_domain": true } ]
   }
   ```

   Build the frontend with the variables of TESTNET-NODE1.md section 5, then
   `npx wrangler deploy --config deploy/cloudflare/<NAME>.local.jsonc`.

With `ORIGIN_VPC` bound, the Worker sends allow-listed reads to the gateway
through the tunnel and sends no Access headers. Without the binding it uses the
Access-protected `ORIGIN` exactly as before. Workers VPC is an open beta; the
Access topology of TESTNET-NODE1.md remains the fallback.

A successful explorer read (`/tos-service-api/explorer/...`, status 200) is kept
in the serving Cloudflare location's cache for `EDGE_CACHE_SECONDS` (5 s) and
answered from there until it expires; browsers still receive `no-store`. Node
RPC reads, `/healthz`, the `/data/` files, the standby probes and every non-200
answer always go to the origin. Freshness figures read through the Worker,
including the monitor's, can therefore be up to 5 s older than the origin's,
and an origin outage is visible on a cached URL up to 5 s later.

### Standby origin

A second host can serve as a standby: the same explorer services with their
own full node, database and indexer, reached through their own tunnel and VPC
service. Add its binding as `ORIGIN_VPC_STANDBY` next to `ORIGIN_VPC`:

```jsonc
"vpc_services": [
  { "binding": "ORIGIN_VPC", "service_id": "<PRIMARY_VPC_SERVICE_ID>" },
  { "binding": "ORIGIN_VPC_STANDBY", "service_id": "<STANDBY_VPC_SERVICE_ID>" }
]
```

- **When a read moves:** the Worker sends every read to the primary first. If
  the primary cannot be reached, or answers 502, 503 or 504 (gateway or Query
  down, overloaded or not ready), the same read goes to the standby at once.
  Any other answer from the primary, 429 included, is final.
- **Retries:** further attempts alternate between the two origins, with the
  waits above, five attempts in all. A timeout costs at most one more
  attempt, on the other origin.
- **Without the standby binding:** behaviour is unchanged. The binding is used
  only together with `ORIGIN_VPC`.
- **Independent indexes:** each host indexes the chain itself, so the two
  answer from independent but equivalent indexes. Start the standby from the
  primary's `pg_dump` and source index to skip the catch-up. Copy only those
  two, never `explorer.json`, which holds the primary's key. Curated labels
  added on the primary after that dump reach the standby only with a newer
  dump.
- **Validator uptime file:** `/data/validators-uptime.v1.json` is in neither
  index. The coordinator publishes it to each explorer host (TESTNET-NODE1.md
  section 7). Give the standby the same `toscan-publish` account and forced
  command, pin its host key in the coordinator's `KNOWN_HOSTS`, and list both
  hosts in `PUBLISH_HOST`, separated by spaces. `publish.sh` sends the file to
  each host, reports a host that fails and still publishes to the others.
  Without this, the Validators page shows no uptime while the standby serves.

**Watch the standby.** A standby that has quietly stopped is found only when
the primary fails. The Worker serves the standby's own health at
`/standby/data/host-health.v1.json` and `/standby/tos-service-api/explorer/status`,
read from the standby alone and never failed over. Set the repository
variable `TOSCAN_MONITOR_STANDBY=1` and the external monitor checks the
standby's freshness and host health on every run, naming any failure as the
standby's. A new host reports its backup as never run until it has run once;
starting `toscan-backup.service` by hand counts.

Only the tunnel token stays on the host. A Cloudflare API token used to create
the tunnel is not needed afterwards; revoke it once the deployment passes.

## 5. Qualify

Before announcing the address:

- `/healthz` through the public host is 200; a write method such as
  `POST /tos-rpc/sendMessage` is 404 and a GET on an RPC path is 405;
- `/tos-service-api/explorer/status` reports a lag of a few blocks, and
  `readyz` on the host is 200;
- a published early block, a recent block and one account's transaction
  history (logical times and hashes) match a reference node;
- the main pages load.
