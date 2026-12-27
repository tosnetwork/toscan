#!/usr/bin/env python3
"""Render native testnet units without installing or starting anything."""

import argparse
from pathlib import Path

PIN = "60cd8be8c6f40201e70c3a457e3ebb035810dfbf"


ARCHIVE_CACHE = "/var/lib/toscan-archive/blocks.sqlite"
# Rebuilding from the node's retained packages bounds the cache to this window
# plus the node's own archive retention.
ARCHIVE_REBUILD = "3d"


def render(
    output: Path,
    release: str = f"/opt/toscan/releases/{PIN}",
    tools: str = "/opt/toscan/tools",
    node_dir: str = "/var/lib/tos/fullnode",
    node_user: str = "tos",
) -> None:
    if any(
        not value.startswith("/")
        or any(
            c
            not in "/-._0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
            for c in value
        )
        for value in (release, tools, node_dir)
    ):
        raise ValueError("release, tools and node directory must be simple absolute paths")
    if not node_user or any(
        c not in "-_0123456789abcdefghijklmnopqrstuvwxyz" for c in node_user
    ):
        raise ValueError("node user must be a simple account name")
    node_parent = str(Path(node_dir).parent)
    if node_parent in ("/", "/var", "/usr", "/etc") or ".." in Path(node_dir).parts:
        raise ValueError("node directory must sit in a dedicated parent directory")
    output.mkdir(parents=True, exist_ok=True)
    common = """Restart=on-failure
RestartSec=10
TimeoutStopSec=60
Slice=toscan.slice
Nice=15
CPUWeight=10
IOWeight=10
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true
CapabilityBoundingSet=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
UMask=0077
"""
    units = {
        "query": (
            "toscan",
            f"{tools}/node {release}/services/query/dist/main.js",
            "MemoryHigh=768M\nMemoryMax=1G\nCPUQuota=100%\nEnvironmentFile=/etc/toscan/query.env\n",
        ),
        "source": (
            "toscan-source",
            f"{tools}/tosctl explorer --config /var/lib/toscan-source/explorer.json",
            "MemoryHigh=384M\nMemoryMax=512M\nCPUQuota=40%\nReadWritePaths=/var/lib/toscan-source\n",
        ),
        "edge": (
            "toscan-edge",
            f"{tools}/node {release}/deploy/node1/edge.mjs",
            "MemoryHigh=320M\nMemoryMax=384M\nCPUQuota=50%\nEnvironmentFile=/etc/toscan/edge.env\n",
        ),
        # IPv4 only: on this host the IPv6 path to Cloudflare's edge goes
        # silent, and all IPv6 connections time out together ("no recent
        # network activity"). Over four days 57 of 60 connection failures were
        # IPv6, which carried about 60% of connections, while IPv4 connections
        # stayed up.
        "tunnel": (
            "toscan-tunnel",
            f"{tools}/cloudflared --no-autoupdate tunnel --edge-ip-version 4 --metrics 127.0.0.1:18085 run --token-file /run/credentials/toscan-tunnel.service/tunnel-token",
            "MemoryHigh=96M\nMemoryMax=128M\nCPUQuota=10%\nLoadCredential=tunnel-token:/etc/toscan/tunnel-token\n",
        ),
    }
    for name, (user, command, limits) in units.items():
        content = f"[Unit]\nDescription=TOSCAN {name}\nAfter=network-online.target\nWants=network-online.target\nStartLimitIntervalSec=300\nStartLimitBurst=10\n\n[Service]\nUser={user}\nGroup={user}\nWorkingDirectory={release}\nExecStartPre=/usr/bin/python3 {release}/deploy/node1/check_ports.py {name}\nExecStart={command}\n{common}{limits}\n[Install]\nWantedBy=multi-user.target\n"
        (output / f"toscan-{name}.service").write_text(content)
    # The quotas are hard CPU-time ceilings. Under contention the slice's
    # CPUWeight=10, against system.slice's default 100, favours the host's
    # other services as a group (the node, and on some hosts the DHT and
    # wallet index); it sets no ratio for the node alone. At 60% PostgreSQL
    # was throttled in 71% of its periods, and at 50% and 25% Query and the
    # gateway were throttled under load while the host had cores idle.
    (output / "toscan.slice").write_text(
        "[Unit]\nDescription=Explorer resource ceiling; TOS node has priority\n\n[Slice]\nMemoryHigh=5G\nMemoryMax=5632M\nMemorySwapMax=0\nCPUQuota=250%\nCPUWeight=10\nIOWeight=10\n"
    )
    # Block cache for the source's archive replay. Validator packages are 0600
    # and owned by the node account, so only that account can read them; the
    # cache is written group-readable for the source, which opens it read-only.
    # Running as the node account would let it read every key that account
    # owns, so the view is an allow-list: the directories where node state can
    # live (including the node directory's parent, which holds sibling node
    # databases) are replaced by empty read-only mounts, and only the packages,
    # the importer and the cache are bound back. No network either. Each start
    # rebuilds the cache, and RuntimeMaxSec restarts it periodically, so its
    # size stays bounded.
    hidden = sorted({"/var/lib", "/srv", "/opt", "/mnt", "/media", node_parent})
    (output / "toscan-archive.service").write_text(
        "[Unit]\nDescription=TOSCAN archive block cache\nAfter=local-fs.target\nStartLimitIntervalSec=300\nStartLimitBurst=10\n\n"
        f"[Service]\nUser={node_user}\nGroup=toscan-source\n"
        "StateDirectory=toscan-archive\nStateDirectoryMode=0751\nUMask=0027\n"
        f"ExecStartPre=/bin/rm -f {ARCHIVE_CACHE} {ARCHIVE_CACHE}-journal\n"
        f"ExecStart=/usr/bin/python3 -I {tools}/import-indexer-archive.py {ARCHIVE_CACHE} --watch {node_dir}/archive/packages\n"
        f"Restart=always\nRestartSec=60\nRuntimeMaxSec={ARCHIVE_REBUILD}\nTimeoutStopSec=30\n"
        "Slice=toscan.slice\nNice=19\nIOSchedulingClass=idle\nCPUWeight=10\nIOWeight=10\nCPUQuota=25%\nMemoryHigh=192M\nMemoryMax=256M\nMemorySwapMax=0\n"
        "NoNewPrivileges=true\nProtectSystem=strict\nProtectHome=true\nPrivateTmp=true\nPrivateDevices=true\nPrivateNetwork=true\n"
        "RestrictAddressFamilies=AF_UNIX\nProtectKernelTunables=true\nProtectKernelModules=true\nProtectControlGroups=true\n"
        "RestrictSUIDSGID=true\nLockPersonality=true\nCapabilityBoundingSet=\n"
        f"TemporaryFileSystem={' '.join(f'{path}:ro' for path in hidden)}\n"
        f"BindReadOnlyPaths={node_dir}/archive/packages {tools}/import-indexer-archive.py\n"
        "BindPaths=/var/lib/toscan-archive\n"
        "InaccessiblePaths=-/etc/tos -/etc/toscan -/var/backups\n"
        "\n[Install]\nWantedBy=multi-user.target\n"
    )
    (output / "toscan-backup.service").write_text(
        "[Unit]\nDescription=Daily TOSCAN backup\nAfter=postgresql@16-main.service\n\n"
        f"[Service]\nType=oneshot\nTimeoutStartSec=30min\nExecStart=/usr/bin/python3 {release}/deploy/node1/backup.py\n"
        "Nice=10\nIOSchedulingClass=idle\nCPUWeight=10\nIOWeight=10\nMemoryHigh=768M\nMemoryMax=1G\nMemorySwapMax=0\nNoNewPrivileges=true\n"
        "ProtectSystem=strict\nReadWritePaths=/var/backups\nProtectHome=true\nPrivateTmp=true\n"
    )
    (output / "toscan-backup.timer").write_text(
        "[Unit]\nDescription=Daily TOSCAN backup\n\n[Timer]\nOnCalendar=*-*-* 03:30:00 UTC\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n"
    )
    # Public health summary for the external monitor: free disk space, service
    # states and the last backup result, written where the edge serves
    # /data/. It runs as the account that owns that directory, with nothing
    # writable but that directory and its own state. Its one connection is to
    # the query service on this host, for the contract index's progress; only
    # loopback is reachable, which systemd enforces on a cgroup v2 host.
    (output / "toscan-health.service").write_text(
        "[Unit]\nDescription=TOSCAN host health summary\n\n"
        f"[Service]\nType=oneshot\nUser=toscan-publish\nGroup=toscan-publish\nTimeoutStartSec=60\n"
        f"ExecStart=/usr/bin/python3 -I {release}/deploy/node1/host_health.py /var/lib/toscan-public/host-health.v1.json --mount / --state /var/lib/toscan-health/restarts.json --index-state /var/lib/toscan-health/index.json\n"
        "StateDirectory=toscan-health\nStateDirectoryMode=0700\nNice=10\nCPUQuota=10%\nMemoryMax=64M\nUMask=0022\n"
        "NoNewPrivileges=true\nProtectSystem=strict\nReadWritePaths=/var/lib/toscan-public\nProtectHome=true\nPrivateTmp=true\n"
        "PrivateDevices=true\nIPAddressDeny=any\nIPAddressAllow=127.0.0.1\nRestrictAddressFamilies=AF_UNIX AF_INET\nProtectKernelTunables=true\n"
        "ProtectKernelModules=true\nProtectControlGroups=true\nRestrictSUIDSGID=true\nLockPersonality=true\nCapabilityBoundingSet=\n"
    )
    (output / "toscan-health.timer").write_text(
        "[Unit]\nDescription=TOSCAN host health summary every two minutes\n\n"
        "[Timer]\nOnBootSec=1min\nOnUnitActiveSec=2min\nAccuracySec=10s\n\n[Install]\nWantedBy=timers.target\n"
    )
    # The database's file cache counts against this cgroup. At 1280M the
    # testnet explorer's 4.6 GB database stayed pinned at the limit and
    # re-read about 200 GB from a disk it shares with the node, at the lowest
    # IO weight, so cold list queries took seconds. 3G holds the working set;
    # the node keeps about half the host.
    (output / "postgresql-16-main.conf").write_text(
        f"[Service]\nExecStartPre=/usr/bin/python3 {release}/deploy/node1/check_ports.py database\nRestart=on-failure\nRestartSec=10\nSlice=toscan.slice\nMemoryHigh=3G\nMemoryMax=3584M\nCPUQuota=150%\nCPUWeight=10\nIOWeight=10\nNice=15\n"
    )
    # JIT off: the queries here are short and run often. On the hourly
    # activity refresh, run every projection cycle, compiling 24 functions
    # took 1.1-1.3 s of a query that runs in 0.09-0.2 s without JIT. The
    # cluster serves only the explorer database.
    (output / "postgresql.conf").write_text(
        "listen_addresses = '127.0.0.1'\nport = 18080\npassword_encryption = 'scram-sha-256'\nshared_buffers = 256MB\neffective_cache_size = 3GB\nwork_mem = 4MB\nmaintenance_work_mem = 64MB\nmax_connections = 30\njit = off\n"
    )
    (output / "pg_hba.conf").write_text(
        "local all postgres peer\nlocal all all peer\nhost toscan toscan 127.0.0.1/32 scram-sha-256\n"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--release", default=f"/opt/toscan/releases/{PIN}")
    parser.add_argument("--tools", default="/opt/toscan/tools")
    parser.add_argument("--node-dir", default="/var/lib/tos/fullnode")
    parser.add_argument("--node-user", default="tos")
    args = parser.parse_args()
    render(args.output, args.release, args.tools, args.node_dir, args.node_user)
