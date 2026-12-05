#!/usr/bin/env python3
"""Back up the explorer's projection database and source-service state while both run.

PostgreSQL is dumped with pg_dump, which reads one consistent snapshot. The
source service keeps its index in SQLite files that it writes continuously;
archiving those files directly can capture a half-written page (tar then also
reports "file changed as we read it" and fails). Each database file is instead
copied with SQLite's online backup API, which yields a consistent snapshot, and
only those snapshots are archived.

Every output is written under a hidden ".part" name, verified, flushed and only
then renamed, so a failed run never leaves a file that looks like a backup and
never removes an older good one.
"""

import argparse
import os
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
from datetime import datetime, timezone
from pathlib import Path

DEST = Path("/var/backups/toscan")
SOURCE = Path("/var/lib/toscan-source")
PG_PORT = "18080"
KEEP = 3
# SQLite side files of a database; the online-backup snapshot already holds
# their committed content, and a rollback journal must not be restored.
SIDE_SUFFIXES = ("-journal", "-wal", "-shm")


def _publish(part: Path, final: Path) -> None:
    with open(part, "rb") as handle:
        os.fsync(handle.fileno())
    os.replace(part, final)
    directory = os.open(final.parent, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def dump_database(dest: Path, stamp: str, run=subprocess.run) -> Path:
    part = dest / f".toscan-{stamp}.dump.part"
    final = dest / f"toscan-{stamp}.dump"
    try:
        with open(part, "wb") as output:
            run(
                ["runuser", "-u", "postgres", "--", "pg_dump", "-p", PG_PORT, "-Fc", "toscan"],
                stdout=output,
                check=True,
            )
        run(["pg_restore", "--list", str(part)], stdout=subprocess.DEVNULL, check=True)
        _publish(part, final)
    finally:
        part.unlink(missing_ok=True)
    return final


def _snapshot_sqlite(source: Path, target: Path) -> None:
    # Read-only: the backup must never create a journal or change ownership of
    # anything in the service's directory. The timeout waits out a writer's
    # transaction instead of failing on a busy lock.
    reader = sqlite3.connect(f"{source.resolve().as_uri()}?mode=ro", uri=True, timeout=60)
    try:
        copy = sqlite3.connect(target)
        try:
            # One step copies every page under a single read lock: a consistent
            # snapshot, held for well under a second at the current size.
            reader.backup(copy)
            verdict = copy.execute("PRAGMA integrity_check").fetchone()
            if verdict != ("ok",):
                raise RuntimeError(f"snapshot of {source.name} failed its integrity check: {verdict}")
        finally:
            copy.close()
    finally:
        reader.close()


def archive_source(source: Path, dest: Path, stamp: str) -> Path:
    part = dest / f".toscan-source-{stamp}.tar.gz.part"
    final = dest / f"toscan-source-{stamp}.tar.gz"
    try:
        with tempfile.TemporaryDirectory(prefix=".toscan-source-", dir=dest) as work:
            staging = Path(work) / "toscan-source"
            staging.mkdir(mode=0o700)
            names = []
            for entry in sorted(source.iterdir()):
                if entry.name.endswith(SIDE_SUFFIXES):
                    continue
                if entry.is_symlink() or not entry.is_file():
                    raise RuntimeError(f"unexpected entry in {source}: {entry.name}")
                target = staging / entry.name
                if entry.suffix == ".db":
                    _snapshot_sqlite(entry, target)
                else:
                    target.write_bytes(entry.read_bytes())
                os.chmod(target, 0o600)
                names.append(entry.name)
            if not any(name.endswith(".db") for name in names):
                raise RuntimeError(f"no database found in {source}")
            with tarfile.open(part, "w:gz") as archive:
                archive.add(staging, arcname="toscan-source")
        with tarfile.open(part, "r:gz") as archive:
            stored = sorted(member.name for member in archive.getmembers() if member.isfile())
        if stored != sorted(f"toscan-source/{name}" for name in names):
            raise RuntimeError("source archive does not hold every snapshot")
        _publish(part, final)
    finally:
        part.unlink(missing_ok=True)
    return final


def prune(dest: Path, keep: int = KEEP) -> None:
    for pattern in ("toscan-2*.dump", "toscan-source-*.tar.gz"):
        files = sorted(dest.glob(pattern), key=lambda path: path.stat().st_mtime, reverse=True)
        for old in files[keep:]:
            old.unlink()
    # Leftovers of runs that were killed before their cleanup ran.
    for stale in dest.glob(".toscan-*"):
        if stale.is_dir() and not stale.is_symlink():
            shutil.rmtree(stale)
        elif stale.name.endswith(".part"):
            stale.unlink()


def backup(dest: Path, source: Path, now: datetime | None = None, run=subprocess.run) -> list[Path]:
    stamp = (now or datetime.now(timezone.utc)).strftime("%Y%m%dT%H%M%SZ")
    dest.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(dest, 0o700)
    written = [dump_database(dest, stamp, run), archive_source(source, dest, stamp)]
    prune(dest)
    return written


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dest", type=Path, default=DEST)
    parser.add_argument("--source", type=Path, default=SOURCE)
    args = parser.parse_args(argv)
    if os.geteuid() != 0:
        print("TOSCAN backup refused: root required", file=sys.stderr)
        return 2
    os.umask(0o077)
    try:
        for path in backup(args.dest, args.source):
            print(f"wrote {path} ({path.stat().st_size} bytes)")
    except (OSError, RuntimeError, sqlite3.Error, subprocess.CalledProcessError, tarfile.TarError) as error:
        print(f"TOSCAN backup failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
