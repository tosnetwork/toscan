# Native testnet explorer on node-1

This is the December testnet deployment, replacing the earlier small-host handoff.
For a host of its own with a full node and a Workers VPC origin, see
[TESTNET-DEDICATED.md](TESTNET-DEDICATED.md).
The application baseline is **60cd8be8c6f40201e70c3a457e3ebb035810dfbf**;
build the reviewed deployment commit containing these artifacts and record that
full commit too. No node binary, validator service, consensus key, election task
or node firewall rule is changed. All commands below are for the **human
operator**; agents preparing this package do not run root or remote commands.

## 1. Gate and budget (coordinator, root on node-1)

Record the approved genesis and current node full block id; check the node's
existing monitoring before and after each phase. Stop deployment if the node is
unhealthy, another service owns a proposed port, or a shared PostgreSQL instance
already exists. This procedure provisions a **fresh dedicated** PostgreSQL 16
cluster, not an upgrade of somebody else's database.

```bash
id -u
free -h
df -h /var/lib
ss -lntup
test -f /sys/fs/cgroup/cgroup.controllers
```

Expect UID 0, about 77 GiB free initially and only loopback access to the node's
existing read-only RPC on 8081. No new inbound firewall rule is required; keep
existing SSH and node ports unchanged. No database or API listens publicly.

Reserve **18080–18085** for this explorer deployment:

| Listener | Protocol / loopback port |
| --- | --- |
| PostgreSQL | TCP 18080 |
| Explorer-only source | TCP 18081 |
| Query | TCP 18082 |
| Read gateway / tunnel ingress | TCP 18083 |
| Native DHT client | UDP 18084 (outbound client/replies) |
| Tunnel metrics | TCP 18085 |

These do not overlap tos-ops `testnet/OPERATOR.md` and `network/profile.json`:
TOS uses 8080, 8081, 8083, 9100, 30001–30003, 30300 and QUIC 31001.
Only the upstream **TOS** RPC connection remains on 8081. The port preflight
below must succeed before installing/starting any explorer units. Each unit
also runs its own `ExecStartPre` check, including PostgreSQL and tunnel metrics;
an occupied TCP or UDP port produces `TOSCAN startup refused` with the service
and port. Inspect the listener; never stop a TOS service to free a port.
Probes release their sockets before startup: an intervening bind race still
fails at the service's real bind, never silently shares a listener.

| Component | MemoryHigh / MemoryMax | CPUQuota |
| --- | --- | --- |
| PostgreSQL | 3072 / 3584 MiB | 150% |
| Query, including native reader children | 768 / 1024 MiB | 100% |
| Explorer-only source index | 384 / 512 MiB | 40% |
| Read gateway | 320 / 384 MiB | 50% |
| Outbound tunnel | 96 / 128 MiB | 10% |
| Archive block cache | 192 / 256 MiB | 25% |
| Aggregate `toscan.slice` | 5120 / 5632 MiB | 250% |
| Backup (daily, outside the slice) | 768 / 1024 MiB | — |
| Host health (every two minutes, outside the slice) | — / 64 MiB | 10% |

PostgreSQL's file cache counts against its own limit, so the limit is sized to
hold the database's working set: at 1280 MiB a 4.6 GB database was evicted
continuously and re-read from the disk it shares with the node.

CPU percentages are fractions of **one** core, and each is a hard CPU-time
ceiling whether or not other work wants the CPU. When the host is contended,
the slice's CPUWeight=10, against `system.slice`'s default 100, favours the
host's other services as a group: the node, and where they run, the DHT and
the wallet index. It sets no particular ratio for the node alone; with three
busy services in `system.slice`, each gets about 3.3 times the explorer's
whole share. The slice leaves at least 3.5 CPUs of CPU time on a six-CPU host,
shared by all other work rather than dedicated to the node, and about 6.1 GiB of 11.6 GiB RAM outside its ceiling; while the daily
backup runs, the explorer's jobs can hold up to 6.6 GiB in all, leaving about
5 GiB. That remainder is not reserved for the node: it is shared by the node,
every other service on the host, the operating system and the file cache.
Before installing on a host, measure the resident memory of everything outside
the explorer (`ps -eo rss=,comm=`, at a busy time) and continue only if it plus
1 GiB for the operating system fits in 5 GiB. Measured on 12-12: 3.0 GiB on the
explorer host (the node 2.7 GiB) and 1.8 GiB on the standby that also runs the
DHT and a wallet index. On a smaller host, lower the PostgreSQL and slice limits
together. All explorer processes have Nice=15 and low CPU/IO weights. These are
conservative **limits, not measured demand or a catch-up time promise**. Node
priority wins over explorer freshness: if readiness cannot keep up, move the
explorer to a dedicated host, not raise these caps on a serving validator
without review. The source SQLite
index is a necessary fifth process; do not run the full operator service instead.

## 2. Build off-host (unprivileged build operator)

Use Node 22 LTS or newer and Corepack, with the pinned package manager. Substitute
only public origins and the reviewed commit; never put a node API key in VITE
variables. The frontend is built here, never on the serving validator.

```bash
git clone https://github.com/tosnetwork/toscan.git toscan-release
cd toscan-release
git checkout --detach <REVIEWED_DEPLOYMENT_COMMIT>
corepack pnpm@9.15.4 install --frozen-lockfile
corepack pnpm@9.15.4 check
VITE_PUBLIC_ORIGIN=https://<EXPLORER_HOST> sh deploy/node1/build.sh
```

Keep the printed tarball SHA-256 and the full commit from `BUILD-COMMIT` in the
archive. Transfer the archive by the normal authenticated operator channel to
`/srv/toscan-release.tar.gz`. Dependencies are locked and bundled; node-1 needs
no package registry access at runtime. Keep the build's Node version and install
a verified matching runtime. No runtime configuration belongs in this archive.

## 3. Native prerequisites and files (coordinator, root)

Install PostgreSQL from Ubuntu's signed repository. Provision a verified Node
runtime and cloudflared executable through the approved package/release channel,
recording versions and SHA-256. Cloudflared must support `tunnel run --token-file`.
Do not run a convenience installer that places a token in process arguments.

```bash
apt-get update
apt-get install --no-install-recommends postgresql-16 postgresql-client-16 python3 openssh-server
install -d -m 0755 /opt/toscan/releases /opt/toscan/tools
install -d -m 0700 /etc/toscan
install -m 0755 <VERIFIED_NODE_BINARY> /opt/toscan/tools/node
install -m 0755 <VERIFIED_CLOUDFLARED_BINARY> /opt/toscan/tools/cloudflared
/opt/toscan/tools/node --version
/opt/toscan/tools/cloudflared tunnel run --help
```

Use the release-approved TOS build for the source and optional observation tools;
**never copy a validator configuration or key directory**. Shared-library
dependencies must resolve on Ubuntu 24.04 (`ldd` check); a missing optional reader
only removes attribution, not transactions. The required source must work.
`tosctl` and the archive importer must come from the same TOS commit, at or after
`afca526d` (archive replay). An older `tosctl` refuses the `indexer_scan.archive_db`
key in `explorer.json` and the source does not start; upgrade the binary before
adding the key. From TOS `c8e7690c` on, the source also reports in `/explorer/status`
where it finds the `.tos` zone (`dns_zone`), which the domains page explains to readers;
an older `tosctl` omits it and the page simply shows no notice.

```bash
install -m 0755 <APPROVED_TOS_TOOLS_DIR>/tosctl /opt/toscan/tools/tosctl
install -m 0755 <APPROVED_TOS_TOOLS_DIR>/lite-client /opt/toscan/tools/lite-client
install -m 0755 <APPROVED_TOS_TOOLS_DIR>/dht-resolve /opt/toscan/tools/dht-resolve
install -m 0755 <APPROVED_TOS_CHECKOUT>/tosctl/scripts/import-indexer-archive.py /opt/toscan/tools/import-indexer-archive.py
sha256sum /opt/toscan/tools/*
/opt/toscan/tools/tosctl explorer --help
sha256sum /srv/toscan-release.tar.gz
```

Compare the archive hash with the build operator's independent receipt. Extract
to an empty staging directory (never over an active release). systemd runs the
port preflight and the backup from the release as root, so the release must be
owned and writable by root only. `tar` run as root would keep the build
account's ownership, so extract into a root-only staging directory without it,
then check:

```bash
install -d -m 0700 /srv/toscan-stage
tar --no-same-owner --no-same-permissions -xzf /srv/toscan-release.tar.gz -C /srv/toscan-stage
RELEASE=$(cat /srv/toscan-stage/toscan/BUILD-COMMIT)
test "$RELEASE" = '<REVIEWED_DEPLOYMENT_COMMIT>'
test ! -e "/opt/toscan/releases/$RELEASE"
chmod -R go-w,a+rX /srv/toscan-stage/toscan
mv /srv/toscan-stage/toscan "/opt/toscan/releases/$RELEASE"
APP="/opt/toscan/releases/$RELEASE"
test -z "$(find "$APP" \( ! -user root -o -perm /022 \) ! -type l -print -quit)"
```

Create dedicated service identities (non-login, no membership in the node's
accounts). Each command refuses an existing name; inspect rather than reuse an
unknown account. The special publisher has a shell solely for the forced SSH
command, a locked password and a root-owned home/key file.

```bash
for ACCOUNT in toscan toscan-source toscan-edge toscan-tunnel; do
  useradd --system --no-create-home --shell /usr/sbin/nologin "$ACCOUNT"
done
useradd --system --no-create-home --home-dir /var/lib/toscan-publish --shell /bin/sh toscan-publish
install -d -m 0700 -o toscan-source -g toscan-source /var/lib/toscan-source
install -d -m 0755 -o toscan-publish -g toscan-publish /var/lib/toscan-public
install -d -m 0755 /var/lib/toscan-geo /var/lib/toscan-publish /var/lib/toscan-publish/.ssh
```

`/etc/toscan` remains 0700. Install the public config at the separate readable
path selected by the generated query environment:

```bash
install -d -m 0755 /opt/toscan/network
install -m 0644 <APPROVED_PUBLIC_GLOBAL_CONFIG> /opt/toscan/network/global.config.json
```

The public global config may list no lite servers, and the lite client and the
proof verifier both need one. Build a lite-client config that names only the
local node's lite server, from its public key (never the keyring or a private
key). `rpc-config` refuses an existing output, so write to a new path:

```bash
python3 /opt/tos-testnet/scripts/testnet-operator.py rpc-config \
  --global-config /opt/toscan/network/global.config.json \
  --liteserver-pub /var/lib/tos/fullnode/console-client/liteserver.pub \
  --port 30003 --out /opt/toscan/network/lite-client.local.json
chmod 0644 /opt/toscan/network/lite-client.local.json
runuser -u toscan-source -- python3 -c 'import json;d=json.load(open("/opt/toscan/network/lite-client.local.json"));assert d["liteservers"],"no lite server"'
```

Point `QUERY_GLOBAL_CONFIG` at this file in `query.env` (section 4), so Query's
`lite-client` reads blocks from the local node too.

## 4. Database and secret configuration (coordinator, root)

Render only explorer units. This does not start anything:

```bash
python3 "$APP/deploy/node1/check_ports.py" all
python3 "$APP/deploy/node1/render.py" /srv/toscan-units --release "$APP"
install -m 0644 /srv/toscan-units/toscan*.service /srv/toscan-units/toscan*.timer /srv/toscan-units/toscan.slice /etc/systemd/system/
install -d -m 0755 /etc/systemd/system/postgresql@16-main.service.d
install -m 0644 /srv/toscan-units/postgresql-16-main.conf /etc/systemd/system/postgresql@16-main.service.d/toscan.conf
install -m 0644 /srv/toscan-units/postgresql.conf /etc/postgresql/16/main/conf.d/toscan.conf
install -m 0640 -o postgres -g postgres /srv/toscan-units/pg_hba.conf /etc/postgresql/16/main/pg_hba.conf
systemctl daemon-reload
systemctl restart postgresql@16-main.service
runuser -u postgres -- psql -p 18080 -Atc 'SHOW listen_addresses;'
python3 "$APP/deploy/node1/bootstrap-db.py"
```

Expect `127.0.0.1` (with PostgreSQL on 18080) and a success message with **no password**. A random 256-bit
password is saved and fsynced to `/etc/toscan/query.env` (root:root 0600) **before**
role creation; the environment is loaded by systemd before changing identity.
Never cat it or source it with shell tracing. On interrupted setup the file is
retained and rerun refuses: inspect role/database privately, complete the missing
SQL with the saved password through stdin, or remove only these newly created
explorer DB objects and archive the env before a fresh setup. Never overwrite a
saved password automatically. PostgreSQL is not a ledger authority.

Privately edit `query.env` if the node requires `TOS_RPC_API_KEY`, using its
**read-only** key. Retain the supplied
capacity settings. Loopback DB traffic deliberately uses the local host trust
boundary rather than a remote TLS database connection. Create root:root 0600 `/etc/toscan/edge.env` with:

```text
PUBLIC_DIRECTORY=/var/lib/toscan-public
TOS_RPC_API_KEY=<READ_ONLY_NODE_KEY_OR_EMPTY>
```

If a wallet-index RPC (`tos-rpc`) runs beside the node, add
`TOS_WALLET_RPC_UPSTREAM` (a bare origin, and `TOS_WALLET_RPC_API_KEY` if it
requires a key) to both `query.env` and `edge.env`; see "Holdings: read them from the wallet
index" in `TESTNET-DEDICATED.md`. Without it holdings and wallet events are read from the node.

Create `/var/lib/toscan-source/explorer.json` (toscan-source, 0600):

```json
{
  "nodes": {}, "wallets": {}, "pools": {}, "bindings": {},
  "chain_rpc": {"urls": ["http://127.0.0.1:8081/"], "api_key": "<READ_ONLY_NODE_KEY_OR_NULL>"},
  "http": {"bind": "127.0.0.1:18081", "enable_swagger": false},
  "indexer_enabled": true, "indexer_retention_blocks": 345600,
  "indexer_scan": {"archive_db": "/var/lib/toscan-archive/blocks.sqlite", "max_requests_per_second": 30},
  "tick_interval": 10, "elections": null, "voting": null,
  "master_wallet": null, "log": null
}
```

Replace the API-key placeholder with a JSON string or actual `null`, not the text
`"null"`. This profile starts only the read-only indexer, without a vault,
operator/election task or signing key. SQLite is beside this config, in its own
writable state directory; no TOS database write access is granted.

`indexer_scan.archive_db` lets the source catch up from the node's own block
packages instead of reading every old block over RPC (measured on the testnet
explorer host: 7.3 heights/s, against 0.8–3 over RPC). `toscan-archive.service` maintains that cache; see section 8.
Without the cache, or for heights it does not hold yet, the source reads over RPC
as before. Omit the key to turn replay off.

`indexer_scan.max_requests_per_second` paces the source's node reads. The node
allows each source IP 600 JSON-RPC requests per 10 s by default, and the source
and Query both call it from loopback, so they share that budget. At the source's
default of 40/s, Query's own reads (about 220 per 10 s at peak on the testnet
explorer host) pushed the total past 600; the node then answered 429 and the
source logged `rpc_error_category=rate_limit` about 90 times an hour, mostly when
re-reading the system accounts that change every block. At 30/s there were none,
and the source still kept within about 50 blocks of the head. A node build with
`--json-rpc-source-budget` can instead give loopback its own budget; raise this
value only together with that budget.

Nominator Pool figures need a proof verifier. The source records a pool only
from a snapshot it has proven; without a `proof_verifier` section it recognises
the pool by code hash, refuses every snapshot ("no authoritative pool snapshot:
no proof_verifier is configured") and retries it indefinitely, so the explorer
shows no pools. To provision it, as root:

1. Build `tos-proof-verify` from the TOS revision the local node runs (its
   `validator-engine -V` commit) and install it as
   `/opt/toscan/tools/tos-proof-verify` (root, 0755).
2. Take the zerostate from the node's `static/` directory, named by the
   upper-case hex of the global config's `zero_state.file_hash`. Check that its
   SHA-256 equals that hash, using the global config published on
   tos.network rather than a local copy.
3. `/opt/toscan/tools/tos-proof-verify anchor --zerostate <file> > /tmp/proof-anchor.json`.
   Continue only if it exits 0 and the file is not empty; confirm the anchor's
   `root_hash` and `file_hash` match the global config, then install it with
   `install -o toscan-source -g toscan-source -m 0400 /tmp/proof-anchor.json /var/lib/toscan-source/proof-anchor.json`.
4. Add to `explorer.json`:

```json
"proof_verifier": {
  "executable": "/opt/toscan/tools/tos-proof-verify",
  "anchor_file": "/var/lib/toscan-source/proof-anchor.json",
  "liteserver_config": "/opt/toscan/network/lite-client.local.json",
  "live_state_file": "/var/lib/toscan-source/proof-live-state.json",
  "live_max_age_seconds": 600
}
```

`liteserver_config` is the local lite-client config built in section 3; the
verifier needs at least one lite server in it. Restart `toscan-source`. The
pool appears in `/explorer/staking` within the next contract sync; until then,
`journalctl -u toscan-source` shows why a pool snapshot was refused.

Keep every file in `/var/lib/toscan-source` directly in that directory.
`backup.py` archives only regular files there and refuses a subdirectory, so a
directory such as `proof/` makes every backup fail and turns host health red.

`render.py` assumes the node runs as `tos` with its data in
`/var/lib/tos/fullnode`; pass `--node-user` and `--node-dir` otherwise. The cache
service runs as the node account because the packages are readable only by it.

## 5. Owner: Cloudflare console and tunnel

Use one **Worker with Static Assets**, the supported Pages-equivalent topology.
It gives one origin for Vue, APIs and the changing public JSON; no per-sample
frontend deployment is required.

1. Zero Trust → Networks → Connectors → Cloudflare Tunnels: create a named
   cloudflared tunnel `toscan-testnet`. Keep its token in the secret manager and
   deliver it privately as `/etc/toscan/tunnel-token` (root:root 0600). Do **not**
   execute the console's token-bearing install command or paste it in a terminal.
2. Add one published application route: `<ORIGIN_HOST>` → HTTP
   `localhost:18083`. This is the read gateway, **not** the node's 8081, source's
   18081, query's 18082 or PostgreSQL. Leave other routes absent.
3. Access controls → Applications: protect the **entire** `<ORIGIN_HOST>` as a
   self-hosted application. Create a **Service Auth** policy including only a new
   service token `toscan-worker`. No bypass or public Allow policy. Copy client
   id/secret into the owner secret manager. This policy must exist before starting
   the connector. Unauthenticated requests must not reach any origin path.
4. Workers & Pages → create/import the repository Worker project. Root directory
   is the repository root. Build command: `corepack pnpm@9.15.4 install
   --frozen-lockfile && corepack pnpm@9.15.4 build`; deploy command:
   `npx wrangler@4.150.0 deploy --config deploy/cloudflare/wrangler.jsonc`. Pin the reviewed
   commit and record the resulting deployment id; use the console's approved
   Wrangler version (the package was dry-bundled with 4.150.0), not an install on node-1.
5. Build variables: `VITE_TOS_NETWORK=testnet`, `VITE_ENABLE_PREVIEW=false`,
   `VITE_PUBLIC_ORIGIN=https://<EXPLORER_HOST>`, `VITE_TOS_RPC_URL=/tos-rpc`,
   `VITE_TOS_RPC_TRANSPORT=rest`, `VITE_TOS_SERVICE_API_URL=/tos-service-api`,
   `VITE_VALIDATORS_UPTIME_URL=/data/validators-uptime.v1.json`. No secrets here.
6. Worker runtime variables/secrets: `ORIGIN=https://<ORIGIN_HOST>`;
   **encrypted secrets** `ACCESS_CLIENT_ID`, `ACCESS_CLIENT_SECRET` from step 3.
   Set the custom domain `<EXPLORER_HOST>`; workers.dev is disabled. The origin
   hostname and frontend hostname must be different. Re-deploy after setting
   variables. Verify the actual custom domain uses the reviewed Worker.
7. Apply a **per-client IP**, not shared-global, rate-limit rule to API/data
   paths: initially 600 requests per 10 seconds, allowing an instantaneous burst
   of at least 68. One page issues 6–7 parallel reads and a navigation can burst
   20; do not configure a four-request or sub-20 burst limit at the edge. Use a
   short block rather than an HTML challenge on JSON paths; tune from measurements.
   The Worker adds no separate request-count limiter and allows 40 seconds for
   the origin (above its 10-second queue wait plus 15-second upstream deadline).
   The origin also has fixed concurrency, body, response and time bounds. Do not
   expose a general JSON-RPC proxy. Worker forwards neither browser cookies nor credentials.

Follow the current vendor guides for [tunnel tokens](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/)
and [Access service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/).
The Access secret and tunnel token are different credentials; rotation of one
must not rotate the other. Tunnel makes only outbound connections. No inbound
TCP listener is added to the firewall. Keep outbound tunnel connectivity and DHT
UDP/replies permitted under existing host policy.

## 6. Start and qualify (coordinator, root)

```bash
stat -c '%U %a' /etc/toscan/query.env /etc/toscan/edge.env /etc/toscan/tunnel-token
systemd-analyze verify /srv/toscan-units/toscan*.service /srv/toscan-units/toscan*.timer /srv/toscan-units/toscan.slice
systemctl enable --now toscan-archive.service
systemctl enable --now toscan-source.service toscan-query.service toscan-edge.service toscan-tunnel.service
systemctl enable --now toscan-backup.timer toscan-health.timer
systemctl is-active toscan-archive toscan-source toscan-query toscan-edge toscan-tunnel
curl --fail http://localhost:18081/explorer/staking
curl --fail http://localhost:18082/healthz
curl --fail http://localhost:18082/readyz
ss -lntp
systemd-cgtop --iterations=3
```

Secrets must be root 600.

The gateway runs at most **four** upstream reads at once and queues up to
**64** waiting requests in FIFO order for at most **10 seconds**. The queue
absorbs 7- and 20-read page bursts without increasing the four-response memory
budget. Waiting request bodies remain paused (at most the stream's receive
buffer, not an accumulated full response); timers and listeners are removed on
grant, timeout or disconnect. Full/expired queues get 503. A permit is held until
the response finishes or closes, so slow clients cannot build an unbounded pile
of completed response buffers. Connections are capped at 72 (four active, 64
waiters, four header readers), with 10-second headers, 20-second request-body and
30-second idle-socket timeouts. Gateway MemoryMax stays at 128 MiB; confirm RSS
under actual page traffic before promotion.

TCP startup probes use SO_REUSEADDR so TIME_WAIT from a stopped service does not
block its restart. They still refuse a live TCP listener; UDP never uses address
reuse. No SO_REUSEPORT is enabled.

Query readiness can be 503 during catch-up; do not open
traffic until it is 200 and a recent block/transaction/address matches the node.
No query metrics, source/operator routes or database should be reachable through
the public Worker. Check node finality, RSS and disk again against phase 1.

From an unprivileged operator workstation (frontend checkout):

```bash
TOSCAN_SMOKE_ORIGIN=https://<EXPLORER_HOST> corepack pnpm@9.15.4 production:smoke
curl -i https://<ORIGIN_HOST>/healthz
curl -i https://<EXPLORER_HOST>/data/validators-uptime.v1.json
```

Expect smoke PASS; the protected origin refuses/redirects without Access service
auth; the data path is a real 404 until publication, then JSON with no-store.
Check `/validators` on mobile and desktop, attribution coverage/unknown states,
protocol version label and chain/tally zero-state agreement. Never seed synthetic
fixtures into the public data path. No start-time/latency claim is made until this
real deployment check is recorded.

## 7. Coordinator uptime publication

The coordinator retains ledger, roster, excuses, standby probes and ceremony
journals privately. Only the allow-listed output is transferable. Install a
**dedicated** SSH public key with this exact forced-command pattern as the only
line in root-owned `/var/lib/toscan-publish/.ssh/authorized_keys` (0644):

```text
restrict,command="/opt/toscan/tools/node /opt/toscan/releases/<REVIEWED_DEPLOYMENT_COMMIT>/deploy/node1/receive-uptime.mjs" <PUBLISH_SSH_PUBLIC_KEY>
```

No forwarding, PTY, agent or general command is permitted. The publisher can
replace only the one public JSON, not query configuration or application code.
The receiver validates the full closed schema, caps input at 8 MiB, writes a
private unique temp file, fsyncs it, renames it and fsyncs the directory. Failure
preserves the old file, except that a failure after rename may already have
published the complete new file; either is safe to retry. Public readers see only
complete generations. Root installs this key; never copy the private key to node-1.

On the coordinator create a private executable `publish-command` whose sole job
is the existing publisher (substitute private paths locally, never commit them):

```bash
#!/bin/sh
set -eu
python3 <TOS_OPS>/testnet/scripts/signer-tally.py publish \
  --ledger <LEDGER> --roster <PUBLIC_ROSTER_INPUT> --ceremony <CEREMONY> \
  --genesis-config <APPROVED_GLOBAL_CONFIG> --from <PERIOD_START> --to <PERIOD_END> \
  --standby-probes <PROBES_JSONL> --excuses <EXCUSES_JSON> \
  --threshold-percent 80 \
  --out <PUBLIC_OUTPUT_DIRECTORY>/validators-uptime.v1.json
```

`--threshold-percent` is the epoch's availability threshold, an integer from 1
to 100 (default 85); Epoch 10, from 2026-12-22 00:00 UTC, uses 80. The value is
written into the file as `threshold_percent`, and the explorer shows it and
checks every published verdict against it. Deploy an explorer build that
accepts thresholds other than 85 on node-1 before the publisher writes 80;
an older receiver refuses such a file and keeps the previous one.

Repeat `--handover <UNIXTIME>` for actual handovers. The public output directory
must not be a ceremony directory. When collection is not yet judged, publish
PENDING; don't delay freshness until a reward decision. Confirm the configured
window includes the 00:00 UTC December 6 first expected sample.

On the **coordinator**, using its reviewed checkout, install only the publisher
and its user units:

```bash
SOURCE=<REVIEWED_TOSCAN_CHECKOUT>
install -d -m 0700 "$HOME/.config/toscan" "$HOME/.local/lib/toscan" "$HOME/.config/systemd/user"
install -m 0700 "$SOURCE/deploy/node1/publish.sh" "$HOME/.local/lib/toscan/publish.sh"
install -m 0644 "$SOURCE/deploy/node1/toscan-uptime-publish.service" "$SOURCE/deploy/node1/toscan-uptime-publish.timer" "$HOME/.config/systemd/user/"
ssh-keygen -t ed25519 -N '' -f <PRIVATE_PUBLISH_KEY>
```

Provision only its `.pub` file in the forced-command line on node-1 through the
human operator. Pin the SSH host key through an independent trusted channel.
Create 0600
`%h/.config/toscan/publish.env` with absolute local paths:

```text
PUBLISH_COMMAND=<PRIVATE_EXECUTABLE>
PUBLICATION=<PUBLIC_OUTPUT_DIRECTORY>/validators-uptime.v1.json
PUBLISH_HOST=toscan-publish@<NODE1_HOST>
PUBLISH_KEY=<PRIVATE_PUBLISH_KEY>
KNOWN_HOSTS=<INDEPENDENTLY_PINNED_KNOWN_HOSTS>
```

Human coordinator commands (systemctl only):

```bash
systemctl --user daemon-reload
systemctl --user start toscan-uptime-publish.service
systemctl --user enable --now toscan-uptime-publish.timer
systemctl --user list-timers toscan-uptime-publish.timer
```

The timer runs at 00/04/08/12/16/20:05 UTC plus at most 30 seconds, persistent
after downtime. The service is serialized and fails on a publishing or SSH error;
alert on failures and the frontend six-hour stale boundary. Run it manually after
late judgements/handovers. Verify downloaded bytes' SHA-256 equals the coordinator
output; there is no Pages redeploy or directory synchronization.

## 8. Offline geo, storage and backup

Optional DB-IP **Lite City** and **Lite ASN** MMDBs go to
`/var/lib/toscan-geo/city.mmdb` and `asn.mmdb` (root-owned 0644). Both are CC BY 4.0;
keep the database date, source, licence and SHA-256 in the deployment inventory.
The page already gives attribution. Download only from the publisher's
[Lite distribution](https://db-ip.com/db/lite.php), never a paid/online lookup.
Both must be present and pass the Lite-family metadata check; absent/invalid files
leave geography unknown and don't stop indexing. Update atomically, then restart
**toscan-query only**. Database size counts against the query's memory cap. Observe
RSS before installing large files; do not raise the node-shared cap blindly.

Monitor `df -P /var/lib`, `systemd-cgtop`, query `/metrics` and `/readyz`, node
finality/head and memory. Warn below **15% free**; act below **10%** by stopping
explorer indexing (query and source), investigate and move/rebuild projection data
on a larger explorer volume. Never prune the node database to save the explorer.
No unmeasured disk-size promise fits a 77 GiB volume. Set a daily alert and inspect
hourly during catch-up. Source retains 345600 blocks; PostgreSQL is not bounded by
that source setting, so the disk alert is mandatory.

`toscan-archive.service` copies block bodies from the node's
`archive/packages` into `/var/lib/toscan-archive/blocks.sqlite` (owner `tos`,
group `toscan-source`, 0640) every 30 seconds, and the source opens it read-only.

- It runs as the node account, which owns the node's keys, so its filesystem
  view is an allow-list. `/var/lib`, `/srv`, `/opt`, `/mnt`, `/media` and the
  node directory's parent (where sibling node databases live) are replaced by
  empty read-only mounts. Only the packages and the importer are bound back,
  read-only, plus the cache directory. `/etc/tos`, `/etc/toscan` and
  `/var/backups` are inaccessible, and it has no network. It writes only the
  cache, at idle IO priority. A probe of the rendered unit on the explorer host
  found synthetic seeds in sibling and selected node directories unreadable.
  The node directory must sit in a dedicated parent, not directly under `/`,
  `/var`, `/usr` or `/etc`; `render.py` refuses otherwise.
- Every start deletes the cache and rebuilds it from the packages the node still
  retains (about 8 minutes for three days of testnet history), and the unit
  restarts itself every three days. The cache therefore stays near the size of
  the node's packages plus three days (measured: about 3 GiB per day). Include it
  in the disk alert above.
- During a rebuild the source finds fewer or no cached blocks and reads over RPC
  until they are imported. Nothing is lost: the cache is derived data and is not
  backed up.
- The cache does not extend recovery beyond the node's own archive retention.
  For that, follow the checkpoint-catalog procedure in the TOS `tosctl`
  README and keep a copy of the cache outside this rebuild cycle.
- Replay still asks the node for each touched account. Those calls count against
  the source's `max_requests_per_second` and the node's per-source budget, which
  the edge's RPC proxy shares, so do not run a second indexer against the same node.

`toscan-health.timer` runs `host_health.py` every two minutes as
`toscan-publish`. It connects only to the query service on this host, and its
unit limits it to 127.0.0.1. systemd enforces that limit with cgroup v2 and
BPF and otherwise ignores it. On a new host this must time out, not connect:
`systemd-run --pipe --wait -p IPAddressDeny=any -p IPAddressAllow=127.0.0.1 curl -m 5 https://1.1.1.1`.
It writes
`/var/lib/toscan-public/host-health.v1.json`, which the edge serves at
`/data/host-health.v1.json` for the external monitor. The file holds:

- free space on `/`, as a percentage and in GiB. It is a problem below 10% or
  5 GiB;
- the state of the node and the explorer services, and any of them that
  systemd restarted automatically (a crash, not a deliberate restart) in the
  last 30 minutes. The archive cache is not counted, since it restarts by
  design. The last restart count and invocation seen for each service are
  kept in `/var/lib/toscan-health` (0700). A count that cannot be read, or a
  state file that cannot be read, is itself reported, rather than shown as
  healthy. Two crashes between samples, two minutes apart, count as one;
- the daily backup. Its timer must be active and must have fired within the
  last 26 hours, and its last run must not have failed; a run in progress is
  fine. The timer is persistent, so its last firing survives a reboot. A run
  that failed before a reboot shows only when the next run fails too;
- the contract index of `toscan-source`: how many blocks it is behind, and a
  problem when it is behind and has not advanced for 10 minutes. A stuck
  indexer stays active, and blocks and transactions stay current without it, so
  no other check shows it. A status that cannot be read, or is old, counts as no
  progress. Time without checks, such as a reboot, does not count. The
  position comes from the query service, which reports no further than its own
  checkpoint: while it rebuilds its database, check `toscan-source` directly.
  The last position is kept in `/var/lib/toscan-health/index.json`;
- the problems found.

It holds no paths other than mount points, no addresses and no configuration.
The external monitor fails when the file is older than 10 minutes or reports a
problem. Its state does not depend on the archive cache's size, but the disk
check covers the cache's growth.

`toscan-backup.timer` runs `backup.py` daily at 03:30 UTC while the explorer
keeps serving. Each run writes one set to `/var/backups/toscan` (root, 0700): a
`toscan-<UTC>.dump` from `pg_dump -Fc`, and a `toscan-source-<UTC>.tar.gz` of the
source service's `explorer.json` and index. Both files are 0600 and the source
archive is sensitive: `explorer.json` can hold the node RPC key.

- The source service writes its SQLite index continuously, so the script never
  archives that file. It copies the database with SQLite's online backup API,
  read-only, straight to a file in the staging directory under one read
  transaction. The index runs in WAL mode, so that transaction never blocks the
  service's writer; it only holds checkpoints back until the copy ends. The
  copy is switched to a plain rollback-journal file, checked with
  `PRAGMA integrity_check`, and archived. Both state files must be present, and
  anything other than regular files and SQLite side files fails the run.
- The copy needs disk, not memory. The index is not bounded by a retention
  window: it was 744 MiB on 2026-12-08, and an earlier in-memory copy capped at
  640 MiB stopped the daily backup. Before copying, the script requires free
  space for twice the index plus 1 GiB (the copy and its archive) and otherwise
  fails with a message naming both sizes. Watch free space on `/var`, not the
  unit's memory.
- The dump is verified by restoring it to `/dev/null`, and the archive by
  reading its whole gzip stream and every member back.
- Both files are written as hidden `.part` files and renamed only once both
  verify. A run that fails before then publishes nothing and leaves older sets
  alone. A failure while cleaning up older sets afterwards fails the unit with
  a message saying the new set was written, and the new set stays.
- Retention keeps the newest three complete sets by stamp, and always the set
  just written (so after the clock goes back there may be four). A lock
  refuses a second run on the same directory, and leftovers of a killed run,
  including half a set, are cleared at the next start.
- A failure, or a run longer than 30 minutes, fails the unit; check with
  `systemctl status toscan-backup`.

Before upgrades, run it once and check the result:

```bash
systemctl start toscan-backup && journalctl -u toscan-backup -n 3 -o cat
```

To keep the daily sets on a separately provisioned backup volume instead of the
root filesystem, add a drop-in for `toscan-backup.service` that clears
`ExecStart=`, repeats it with `--dest <BACKUP_VOLUME>/toscan`, and adds
`ReadWritePaths=<BACKUP_VOLUME>`. The destination must be a directory owned by
root.

To restore the source service's state, run this as one script so it stops at
the first error. It extracts into fresh staging and checks the result before
touching the service, keeps the current state under a unique name, and hands
ownership back (extracted as root, the files are owned by root):

```bash
set -eu
ARCHIVE=<ARCHIVE>
STAGE=$(mktemp -d /root/toscan-restore.XXXXXX)
tar -xzf "$ARCHIVE" -C "$STAGE"
test -f "$STAGE/toscan-source/tosctl-indexer.db"
test -f "$STAGE/toscan-source/explorer.json"
python3 -c 'import sqlite3, sys; sys.exit(sqlite3.connect(sys.argv[1]).execute("PRAGMA journal_mode=WAL").fetchone()[0] != "wal")' "$STAGE/toscan-source/tosctl-indexer.db"
systemctl stop toscan-source
mv -T /var/lib/toscan-source "/var/lib/toscan-source.before-restore-$(date -u +%Y%m%dT%H%M%S.%NZ)"
mv -T "$STAGE/toscan-source" /var/lib/toscan-source
chown -R toscan-source:toscan-source /var/lib/toscan-source
chmod 0700 /var/lib/toscan-source
rmdir "$STAGE"
systemctl start toscan-source
```

The archived index is a rollback-journal file, so the script puts it in WAL mode
in staging. Without that, an older `tosctl` keeps the old mode,
the next backup makes its commits fail, and the index stops.

Record hashes; test `pg_restore` into a separate temporary database before calling
recovery ready. Include root-only envs/tokens in the secret manager, separately
from public data. Preserve the previous release and schema backup.

Schema migrations run when `toscan-query` starts, in one transaction, before it
serves or indexes. Index builds in a migration are not concurrent: they block
writes to their table until the transaction commits, while reads continue.
Schema 13 builds two block-hash prefix indexes and analyzes `explorer_blocks`.
Measured on 450,000 synthetic blocks, that is about 2.6 s of blocked block
writes and about 60 MiB of new index; qualify it on the deployment host. Leave
free space for the indexes and their WAL. A query binary refuses a schema newer
than its own, even one that only added indexes, so rollback is the
pre-migration dump below, not the old binary.

Schema 14 adds the hourly activity totals. It builds an index on block time and
fills the totals from every retained block and transaction in the same
transaction, so block writes stay blocked until the fill commits. Measured on
450,000 blocks and 1,350,000 transactions: about 9.2 s for the whole migration,
of which about 4.1 s is the index and 4.7 s the fill; qualify it on the
deployment host. Stop every older `toscan-query` before starting the new one:
an older process that keeps indexing does not maintain the totals. After the
upgrade, each indexed batch recomputes the hours it touches; on that data a
batch took 207–714 ms (median 271 ms). The cost follows the size of the
affected hours, not the number of new blocks.

## 9. Rollback

Owner switches the Worker to its previous immutable deployment or a maintenance
response. Coordinator stops **only** explorer services:

```bash
systemctl stop toscan-health.timer toscan-backup.timer toscan-backup.service toscan-tunnel toscan-edge toscan-query toscan-source toscan-archive
systemctl disable toscan-health.timer toscan-backup.timer toscan-tunnel toscan-edge toscan-query toscan-source toscan-archive
```

Leave PostgreSQL data intact. If necessary stop the dedicated
`postgresql@16-main` cluster only after confirming it has no other clients. No TOS
node, DHT, alert or election service is part of rollback. To return to an older
query release, restore the matching pre-migration dump into a new database and
point the old query env at it, render its units, reload and start only these
explorer services. Never run an old binary against a newer schema. Re-check
readiness and node health before restoring edge traffic.

## Validation boundary

Local tests cover shared allow-list routing, missing-file 404, schema/size refusal,
atomic public replacement, credential stripping, redirect refusal and unit
rendering. Run `pnpm check` and the PostgreSQL integration/recovery gates on a
private test DB. Also run `python3 -m unittest discover -s deploy/node1` and
`python3 deploy/node1/controls.py` (seven assertion-failing rejection controls)
on Linux; the port preflight and its tests rely on Linux bind rules, so both
refuse or skip elsewhere.
`systemd-analyze verify` checks rendered units with executable
stubs when installation paths are absent; it is not an installation test. Host
resource demand, actual console provisioning, tunnel connectivity and source
compatibility with the selected genesis remain human deployment gates.
