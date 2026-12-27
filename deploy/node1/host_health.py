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
import http.client
import json
import os
import re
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
# Services restarted automatically (a crash or a watchdog) within this window
# are reported. The archive cache restarts by design every few days and falls
# back to RPC when absent, so it is not counted.
RESTART_WINDOW_SECONDS = 30 * 60
RESTART_EXEMPT = ("toscan-archive",)

# The daily backup: its timer must be active, must have fired within this
# window (a day plus slack for a late or long run), and the run must not have
# failed. The timer is Persistent=, so its last trigger time survives reboots.
BACKUP = "toscan-backup"
BACKUP_MAX_AGE_SECONDS = 26 * 3600

# The block cache the indexer reads before falling back to the slower live
# scan. Its importer polls the node's archive every 30 seconds and the chain
# never stops producing blocks, so a running importer rewrites the file within
# a minute. A stalled one leaves the service active and the explorer correct
# but slow to catch up, which no other check shows. Only the file's time is
# read; its directory allows traversal, not listing or reading.
ARCHIVE = "toscan-archive"
ARCHIVE_CACHE = "/var/lib/toscan-archive/blocks.sqlite"
ARCHIVE_MAX_AGE_SECONDS = 10 * 60

# The contract index of toscan-source. A stuck indexer stays active and keeps
# answering with old records, and blocks and transactions, which come from the
# node, stay current, so nothing else shows it. The query service reports how
# far the index has come; an index behind the chain must move within this time.
INDEX = "toscan-source"
INDEX_READER = "toscan-query"
INDEX_STATUS_PORT = 18082
INDEX_STATUS_PATH = "/explorer/status"
INDEX_STATUS_MAX_BYTES = 1 << 20
INDEX_STALL_SECONDS = 10 * 60
# Samples come every two minutes. No more than this counts between two of them,
# so the time of a reboot does not.
INDEX_SAMPLE_SECONDS = 150


def disk_status(mount, statvfs=os.statvfs):
    stats = statvfs(mount)
    total = stats.f_blocks * stats.f_frsize
    free = stats.f_bavail * stats.f_frsize
    if total <= 0:
        raise ValueError(f"no size reported for {mount}")
    return {"mount": mount, "free_percent": int(free * 100 // total), "free_gib": int(free // GIB)}


def last_trigger_seconds(timer, run=subprocess.run):
    """When the timer last fired, in Unix seconds, or None if it never has."""
    return unit_timestamp_seconds(timer, "org.freedesktop.systemd1.Timer", "LastTriggerUSec", run)


def last_start_seconds(service, run=subprocess.run):
    """When the service's main process last started, by its timer or by hand."""
    return unit_timestamp_seconds(service, "org.freedesktop.systemd1.Service", "ExecMainStartTimestamp", run)


def unit_timestamp_seconds(unit, interface, prop, run=subprocess.run):
    """A unit's timestamp property in Unix seconds, or None if it is unset.

    Read over D-Bus, which reports microseconds; `systemctl show --value`
    prints a local date with a zone abbreviation that cannot be parsed
    reliably.
    """
    escaped = "".join(c if c.isalnum() else f"_{ord(c):02x}" for c in unit)
    result = run(
        ["busctl", "get-property", "org.freedesktop.systemd1", f"/org/freedesktop/systemd1/unit/{escaped}",
         interface, prop],
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    match = re.fullmatch(r"t (\d+)", result.stdout.strip()) if result.returncode == 0 else None
    if not match or int(match.group(1)) == 0:
        return None
    return int(match.group(1)) // 1_000_000


def unit_property(unit, prop, run=subprocess.run, kind="service"):
    result = run(
        ["systemctl", "show", f"{unit}.{kind}", "-p", prop, "--value"],
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    if result.returncode != 0:
        return "unknown"
    return result.stdout.strip() or "unknown"


def restart_observation(unit, run=subprocess.run):
    """(automatic restart count, invocation id) from one query, or None.

    Both come from a single `systemctl show`, which reads them in one manager
    call, so they describe the same invocation. Anything not well formed is
    treated as unreadable rather than as a new identity.
    """
    result = run(
        ["systemctl", "show", f"{unit}.service", "-p", "NRestarts", "-p", "InvocationID"],
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    if result.returncode != 0:
        return None
    values = dict(line.split("=", 1) for line in result.stdout.splitlines() if "=" in line)
    count, invocation = values.get("NRestarts", ""), values.get("InvocationID", "")
    if not count.isdigit() or not re.fullmatch(r"[0-9a-f]{32}", invocation):
        return None
    return int(count), invocation


def restart_problems(run, now, state_path):
    """Report services that systemd restarted automatically in the recent past.

    NRestarts counts automatic restarts only, but a deliberate restart,
    `reset-failed` or a reboot sets it back to zero, so its value alone does
    not show a new restart. Each restart, of either kind, starts a new
    invocation, so a sample that sees a new invocation (or a changed count)
    with a count above zero has seen an automatic restart since the previous
    sample. A deliberate restart leaves the count at zero and is not
    reported. Restarts are reported for RESTART_WINDOW_SECONDS after they are
    first seen; the last observations are kept in a private state file.
    """
    moment = int(now())
    previous, lost = {}, False
    if state_path:
        try:
            previous = json.loads(Path(state_path).read_text())
            if not isinstance(previous, dict):
                raise ValueError("not an object")
        except FileNotFoundError:
            previous = {}
        except (OSError, ValueError):
            previous, lost = {}, True
    history_lost_at = previous.get("_history_lost_at")
    if lost:
        history_lost_at = moment
    current = {"_history_lost_at": history_lost_at} if isinstance(history_lost_at, int) else {}
    problems = []
    if isinstance(history_lost_at, int) and moment - history_lost_at < RESTART_WINDOW_SECONDS:
        problems.append("restart history was unreadable and started over: earlier restarts are unknown")
    for unit in SERVICES:
        if unit in RESTART_EXEMPT:
            continue
        seen = previous.get(unit) if isinstance(previous.get(unit), dict) else {}
        rose_at = seen.get("rose_at") if isinstance(seen.get("rose_at"), int) else None
        observation = restart_observation(unit, run)
        if observation is None:
            # Keep what was known, including an alert still in its window.
            if seen:
                current[unit] = seen
            problems.append(f"{unit}: restart count unreadable")
        else:
            count, invocation = observation
            if "count" in seen and count > 0 and (invocation != seen.get("invocation") or count != seen.get("count")):
                rose_at = moment
            current[unit] = {"count": count, "invocation": invocation, "rose_at": rose_at}
        if isinstance(rose_at, int) and moment - rose_at < RESTART_WINDOW_SECONDS:
            problems.append(f"{unit}: restarted automatically within the last {RESTART_WINDOW_SECONDS // 60} min")
    if state_path:
        write_atomic(state_path, current, mode=0o600)
    return problems


def collect(
    mounts,
    min_free_percent,
    min_free_gib,
    statvfs=os.statvfs,
    run=subprocess.run,
    now=time.time,
    state_path=None,
    stat=os.stat,
    index_state_path=None,
    read_index=None,
):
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
    problems.extend(restart_problems(run, now, state_path))
    problems.extend(backup_problems(units, run, now))
    problems.extend(archive_problems(units, now, stat))
    problems.extend(index_problems(units, now, read_index or index_status, index_state_path))
    return {
        "schema": 1,
        "generated_at": int(now()),
        "ok": not problems,
        "problems": problems,
        "disks": disks,
        "units": units,
    }


def backup_problems(units, run, now):
    timer = unit_property(BACKUP, "ActiveState", run, kind="timer")
    units[f"{BACKUP}.timer"] = timer
    if timer != "active":
        return [f"{BACKUP}.timer: {timer}, so no backup is scheduled"]
    problems = []
    # A backup started by hand (the first one on a new host, say) counts as
    # well as one the timer started.
    runs = [at for at in (last_trigger_seconds(f"{BACKUP}.timer", run), last_start_seconds(f"{BACKUP}.service", run)) if at is not None]
    triggered = max(runs) if runs else None
    if triggered is None:
        problems.append(f"{BACKUP}: has never run")
    else:
        age = int(now()) - triggered
        units[f"{BACKUP}.last_run_age_hours"] = max(age, 0) // 3600
        if age > BACKUP_MAX_AGE_SECONDS:
            problems.append(f"{BACKUP}: last run {age // 3600} h ago (limit {BACKUP_MAX_AGE_SECONDS // 3600} h)")
    # A run in progress has had its result reset; a finished run keeps it.
    state = unit_property(BACKUP, "ActiveState", run)
    result = unit_property(BACKUP, "Result", run)
    units[BACKUP] = "running" if state == "activating" else result
    if state == "failed" or (state != "activating" and result != "success"):
        problems.append(f"{BACKUP}: last run {result}")
    return problems


def archive_problems(units, now, stat):
    # A stopped importer is already reported by its unit state.
    if units.get(ARCHIVE) != "active":
        return []
    try:
        updated = int(stat(ARCHIVE_CACHE).st_mtime)
    except FileNotFoundError:
        return [f"{ARCHIVE}: block cache missing"]
    except OSError:
        return [f"{ARCHIVE}: block cache unreadable"]
    age = max(int(now()) - updated, 0)
    units[f"{ARCHIVE}.cache_age_minutes"] = age // 60
    if age > ARCHIVE_MAX_AGE_SECONDS:
        return [f"{ARCHIVE}: block cache not updated for {age // 60} min (limit {ARCHIVE_MAX_AGE_SECONDS // 60} min)"]
    return []


def index_status(port=INDEX_STATUS_PORT):
    """The query service's (indexed, head, observed_at) for the contract index.

    Raises OSError or ValueError when it cannot be read or is not complete.
    """
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request("GET", INDEX_STATUS_PATH)
        response = connection.getresponse()
        body = response.read(INDEX_STATUS_MAX_BYTES + 1)
        if response.status != 200 or len(body) > INDEX_STATUS_MAX_BYTES:
            raise ValueError("no usable status")
    except http.client.HTTPException as error:
        raise ValueError("no usable status") from error
    finally:
        connection.close()
    document = json.loads(body)
    result = document.get("result") if isinstance(document, dict) else None
    progress = result.get("contract_index") if isinstance(result, dict) else None
    if not isinstance(progress, dict):
        raise ValueError("no index progress")
    values = tuple(progress.get(key) for key in ("masterchain_indexed", "masterchain_head", "observed_at"))
    if any(type(value) is not int or value < 0 for value in values):
        raise ValueError("malformed index progress")
    return values


def index_problems(units, now, read_index, state_path):
    """Report an index that is behind the chain and has not moved for a while.

    The last position, when it was reached and when it was last checked are kept
    in a private state file. An unreadable or old report is no movement, so a
    short gap, such as a restart, raises nothing and a lasting one is reported.
    Time without checks, such as a reboot, does not count.
    """
    if not state_path:
        return []
    # A stopped service is already reported, and its time does not count.
    if units.get(INDEX) != "active" or units.get(INDEX_READER) != "active":
        return remember_index(state_path, {})
    moment = int(now())
    try:
        previous = json.loads(Path(state_path).read_text())
    except (OSError, ValueError):
        previous = None
    if not isinstance(previous, dict):
        previous = {}
    position = previous.get("indexed")
    moved_at = previous.get("moved_at")
    checked_at = previous.get("checked_at")
    # A clock set back must not hide a stall behind a time still to come.
    if (
        type(moved_at) is not int
        or type(checked_at) is not int
        or not moved_at <= checked_at <= moment
    ):
        moved_at = checked_at = moment
    moved_at += max(moment - checked_at - INDEX_SAMPLE_SECONDS, 0)
    detail = "status unreadable or old"
    try:
        indexed, head, observed_at = read_index()
    except (OSError, ValueError):
        pass
    else:
        lag = max(head - indexed, 0)
        units[f"{INDEX}.index_lag_blocks"] = lag
        if moment - observed_at <= INDEX_STALL_SECONDS:
            detail = f"{lag} blocks behind"
            if indexed != position or lag == 0:
                position, moved_at = indexed, moment
    problems = remember_index(state_path, {"indexed": position, "moved_at": moved_at, "checked_at": moment})
    still = moment - moved_at
    if still > INDEX_STALL_SECONDS:
        problems.append(f"{INDEX}: contract index not seen to advance for {still // 60} min, {detail} (limit {INDEX_STALL_SECONDS // 60} min)")
    return problems


def remember_index(state_path, document):
    """Save the state; a failure is a problem, not the end of the whole report."""
    try:
        write_atomic(state_path, document, mode=0o600)
    except OSError:
        return [f"{INDEX}: contract index progress cannot be saved"]
    return []


def write_atomic(path, document, mode=0o644):
    path = Path(path)
    handle, temporary = tempfile.mkstemp(dir=path.parent, prefix=".host-health.")
    try:
        with os.fdopen(handle, "w") as stream:
            json.dump(document, stream, separators=(",", ":"))
            stream.write("\n")
        os.chmod(temporary, mode)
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
    parser.add_argument("--state", type=Path, help="private file remembering restart counts")
    parser.add_argument("--index-state", type=Path, help="private file remembering the contract index's progress")
    args = parser.parse_args(argv)
    if not 0 <= args.min_free_percent <= 100 or args.min_free_gib < 0:
        parser.error("limits must be a percentage and a non-negative size")
    document = collect(args.mount or ["/"], args.min_free_percent, args.min_free_gib, state_path=args.state, index_state_path=args.index_state)
    write_atomic(args.output, document)
    return 0


if __name__ == "__main__":
    sys.exit(main())
