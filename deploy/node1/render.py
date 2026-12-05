#!/usr/bin/env python3
"""Render native testnet units without installing or starting anything."""

import argparse
from pathlib import Path

PIN = "60cd8be8c6f40201e70c3a457e3ebb035810dfbf"


def render(
    output: Path,
    release: str = f"/opt/toscan/releases/{PIN}",
    tools: str = "/opt/toscan/tools",
) -> None:
    if any(
        not value.startswith("/")
        or any(
            c
            not in "/-._0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
            for c in value
        )
        for value in (release, tools)
    ):
        raise ValueError("release must be a simple absolute path")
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
            "MemoryHigh=768M\nMemoryMax=1G\nCPUQuota=50%\nEnvironmentFile=/etc/toscan/query.env\n",
        ),
        "source": (
            "toscan-source",
            f"{tools}/tosctl explorer --config /var/lib/toscan-source/explorer.json",
            "MemoryHigh=384M\nMemoryMax=512M\nCPUQuota=40%\nReadWritePaths=/var/lib/toscan-source\n",
        ),
        "edge": (
            "toscan-edge",
            f"{tools}/node {release}/deploy/node1/edge.mjs",
            "MemoryHigh=320M\nMemoryMax=384M\nCPUQuota=25%\nEnvironmentFile=/etc/toscan/edge.env\n",
        ),
        "tunnel": (
            "toscan-tunnel",
            f"{tools}/cloudflared --no-autoupdate tunnel --metrics 127.0.0.1:18085 run --token-file /run/credentials/toscan-tunnel.service/tunnel-token",
            "MemoryHigh=96M\nMemoryMax=128M\nCPUQuota=10%\nLoadCredential=tunnel-token:/etc/toscan/tunnel-token\n",
        ),
    }
    for name, (user, command, limits) in units.items():
        content = f"[Unit]\nDescription=TOSCAN {name}\nAfter=network-online.target\nWants=network-online.target\nStartLimitIntervalSec=300\nStartLimitBurst=10\n\n[Service]\nUser={user}\nGroup={user}\nWorkingDirectory={release}\nExecStartPre=/usr/bin/python3 {release}/deploy/node1/check_ports.py {name}\nExecStart={command}\n{common}{limits}\n[Install]\nWantedBy=multi-user.target\n"
        (output / f"toscan-{name}.service").write_text(content)
    (output / "toscan.slice").write_text(
        "[Unit]\nDescription=Explorer resource ceiling; TOS node has priority\n\n[Slice]\nMemoryHigh=3G\nMemoryMax=3584M\nMemorySwapMax=0\nCPUQuota=150%\nCPUWeight=10\nIOWeight=10\n"
    )
    (output / "toscan-backup.service").write_text(
        "[Unit]\nDescription=Daily TOSCAN backup\nAfter=postgresql@16-main.service\n\n"
        f"[Service]\nType=oneshot\nTimeoutStartSec=30min\nExecStart=/usr/bin/python3 {release}/deploy/node1/backup.py\n"
        "Nice=10\nIOSchedulingClass=idle\nCPUWeight=10\nIOWeight=10\nMemoryHigh=384M\nMemoryMax=512M\nMemorySwapMax=0\nNoNewPrivileges=true\n"
        "ProtectSystem=strict\nReadWritePaths=/var/backups\nProtectHome=true\nPrivateTmp=true\n"
    )
    (output / "toscan-backup.timer").write_text(
        "[Unit]\nDescription=Daily TOSCAN backup\n\n[Timer]\nOnCalendar=*-*-* 03:30:00 UTC\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n"
    )
    (output / "postgresql-16-main.conf").write_text(
        f"[Service]\nExecStartPre=/usr/bin/python3 {release}/deploy/node1/check_ports.py database\nRestart=on-failure\nRestartSec=10\nSlice=toscan.slice\nMemoryHigh=1280M\nMemoryMax=1536M\nCPUQuota=60%\nCPUWeight=10\nIOWeight=10\nNice=15\n"
    )
    (output / "postgresql.conf").write_text(
        "listen_addresses = '127.0.0.1'\nport = 18080\npassword_encryption = 'scram-sha-256'\nshared_buffers = 256MB\neffective_cache_size = 1GB\nwork_mem = 4MB\nmaintenance_work_mem = 64MB\nmax_connections = 30\n"
    )
    (output / "pg_hba.conf").write_text(
        "local all postgres peer\nlocal all all peer\nhost toscan toscan 127.0.0.1/32 scram-sha-256\n"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--release", default=f"/opt/toscan/releases/{PIN}")
    parser.add_argument("--tools", default="/opt/toscan/tools")
    args = parser.parse_args()
    render(args.output, args.release, args.tools)
