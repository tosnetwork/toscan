#!/usr/bin/env python3
"""Publish a small public summary of the explorer host's health.

The external monitor cannot see the host: disk space, a stopped service or a
failed backup only show once visitors notice. This writes
`host-health.v1.json` into the public directory, which the edge serves at
`/data/host-health.v1.json`, and the monitor alerts when the file is stale or
reports a problem. It holds no paths beyond mount points, no addresses and no
configuration: only free-space percentages, unit states and short problems.
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

GIB = 1024**3
# Long-running services that must be active.
SERVICES = (
    "tos-testnet-fullnode",
    "toscan-query",
    "toscan-source",
    "toscan-edge",
    "toscan-tunnel",
    "toscan-archive",
)
# One-shot jobs whose last run must have succeeded.
JOBS = ("toscan-backup",)


def disk_status(mount, statvfs=os.statvfs):
    stats = statvfs(mount)
    total = stats.f_blocks * stats.f_frsize
    free = stats.f_bavail * stats.f_frsize
    if total <= 0:
        raise ValueError(f"no size reported for {mount}")
    return {"mount": mount, "free_percent": int(free * 100 // total), "free_gib": int(free // GIB)}


def unit_property(unit, prop, run=subprocess.run):
    result = run(
        ["systemctl", "show", f"{unit}.service", "-p", prop, "--value"],
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    if result.returncode != 0:
        return "unknown"
    return result.stdout.strip() or "unknown"


def collect(mounts, min_free_percent, min_free_gib, statvfs=os.statvfs, run=subprocess.run, now=time.time):
    problems = []
    disks = []
    for mount in mounts:
        try:
            disk = disk_status(mount, statvfs)
        except (OSError, ValueError):
            problems.append(f"disk {mount}: unreadable")
            continue
        disks.append(disk)
        if disk["free_percent"] < min_free_percent or disk["free_gib"] < min_free_gib:
            problems.append(
                f"disk {mount}: {disk['free_percent']}% / {disk['free_gib']} GiB free "
                f"(limit {min_free_percent}% and {min_free_gib} GiB)"
            )
    units = {}
    for unit in SERVICES:
        state = unit_property(unit, "ActiveState", run)
        units[unit] = state
        if state != "active":
            problems.append(f"{unit}: {state}")
    for unit in JOBS:
        result = unit_property(unit, "Result", run)
        units[unit] = result
        if result != "success":
            problems.append(f"{unit}: last run {result}")
    return {
        "schema": 1,
        "generated_at": int(now()),
        "ok": not problems,
        "problems": problems,
        "disks": disks,
        "units": units,
    }


def write_atomic(path, document):
    path = Path(path)
    handle, temporary = tempfile.mkstemp(dir=path.parent, prefix=".host-health.")
    try:
        with os.fdopen(handle, "w") as stream:
            json.dump(document, stream, separators=(",", ":"))
            stream.write("\n")
        os.chmod(temporary, 0o644)
        os.replace(temporary, path)
    except BaseException:
        with_suppressed_unlink(temporary)
        raise


def with_suppressed_unlink(path):
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--mount", action="append", default=None, help="mount point to check; repeatable")
    parser.add_argument("--min-free-percent", type=int, default=10)
    parser.add_argument("--min-free-gib", type=int, default=5)
    args = parser.parse_args(argv)
    if not 0 <= args.min_free_percent <= 100 or args.min_free_gib < 0:
        parser.error("limits must be a percentage and a non-negative size")
    document = collect(args.mount or ["/"], args.min_free_percent, args.min_free_gib)
    write_atomic(args.output, document)
    return 0


if __name__ == "__main__":
    sys.exit(main())
