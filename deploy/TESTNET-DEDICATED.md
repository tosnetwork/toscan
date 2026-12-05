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
second, less than the chain produces. Query also spends about six to seven node
RPC calls per masterchain block whatever the block contains. On a dedicated
host, raise these keys in `/etc/toscan/query.env` (edit only these keys; the
file holds the database password):

| Key | Shared-host default | Dedicated host |
| --- | --- | --- |
| `QUERY_RPC_REQUESTS_PER_SECOND` | 5 | 100 (the code's maximum) |
| `QUERY_PROJECT_BATCH` | 2 | 64 |
| `QUERY_POLL_MS` | 2000 | 250 |

This gave about 8.8 blocks per second. The limit is then the node's per-IP
JSON-RPC rate limit: some cycles fail with `Rate limit exceeded (per-IP)` and
restart from the same checkpoint, losing time but no data. A chain that is
already about 90,000 blocks old took about 3.5 hours to index. Starting the
explorer together with the chain avoids the catch-up altogether, and a
`pg_dump` backup avoids it on a rebuild.

### Known limitation: holdings need a wallet index

`getAccountTokens` and `getAccountNfts` are served by the separate
`tos-wallet-index` service (the tos-ops `rpc` role), not by the full node's
operator JSON-RPC. That node answers them with JSON-RPC code `-32601`, reason
`METHOD_NOT_FOUND`, "wallet index disabled on this node". Query then pauses the
holdings scan, keeps the accounts pending and logs one warning; blocks,
transactions, accounts and validators are still indexed. Any other error still
fails the cycle.

To show holdings, install the `rpc` role on this host while the node still
holds the archive from block 1. Query itself reads the node at
`TOS_RPC_UPSTREAM` (the operator JSON-RPC by default), so routing only the
public gateway's holdings methods is not enough: Query's holdings calls must
also reach `tos-rpc`. The pending accounts are scanned once they answer.

## 4. Cloudflare: Workers VPC instead of an Access hostname

1. Check the tunnel prerequisites for Workers VPC: `cloudflared` 2025.7.0 or
   later, and outbound UDP 7844 allowed so the tunnel runs over QUIC. A tunnel
   that falls back to HTTP/2 over TCP can show as connected while the Worker's
   origin reads fail with 502. `journalctl -u toscan-tunnel` should report
   `protocol=quic`.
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
