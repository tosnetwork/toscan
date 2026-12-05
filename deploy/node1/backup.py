#!/usr/bin/env python3
"""Back up the explorer's projection database and source-service state while both run.

PostgreSQL is dumped with pg_dump, which reads one consistent snapshot. The
source service keeps its index in a SQLite file that it writes continuously;
archiving that file directly can capture a half-written page (tar then also
reports "file changed as we read it" and fails). It is instead copied with
SQLite's online backup API, which yields a consistent snapshot, and only the
copy is archived.

A backup is a set: one dump and one source archive with the same UTC stamp.
Both are written under hidden ".part" names, fully verified, and only then
renamed, so a failed run leaves no file that looks like a backup. Retention
counts complete sets only, so a failed run never displaces a good set.
"""

import argparse
import fcntl
import gzip
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import zlib
from datetime import datetime, timezone
from pathlib import Path

DEST = Path("/var/backups/toscan")
SOURCE = Path("/var/lib/toscan-source")
PG_PORT = "18080"
KEEP = 3
# The source service's state: its configuration and its index.
REQUIRED = ("explorer.json", "tosctl-indexer.db")
# SQLite side files; the snapshot already holds their committed content, and a
# rollback journal must never be restored next to a database.
SIDE_SUFFIXES = ("-journal", "-wal", "-shm")
STAGING_PREFIX = ".toscan-staging-"
DUMP = re.compile(r"^toscan-(\d{8}T\d{6}Z)\.dump$")
ARCHIVE = re.compile(r"^toscan-source-(\d{8}T\d{6}Z)\.tar\.gz$")
CHUNK = 1 << 20
# The snapshot is held in memory, which keeps the source's read lock short
# (about 0.1 s for 92 MiB, against about 0.4 s when copied to a file). At its
# retention of 345600 blocks the source index is expected near 340 MiB, and
# the copy peaks at about the database size plus 30 MiB. The unit allows
# MemoryMax=1G; refuse a larger database clearly instead of being killed.
MAX_SNAPSHOT_BYTES = 640 << 20


class BackupError(RuntimeError):
    pass


def _create(path: Path):
    # Exclusive and no-follow: never truncate or write through a planted link.
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    return os.fdopen(descriptor, "wb")


def _fsync_path(path: Path) -> None:
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _trusted_destination(dest: Path) -> None:
    dest.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = os.lstat(dest)
    if not stat.S_ISDIR(info.st_mode):
        raise BackupError(f"{dest} is not a directory")
    if info.st_uid != os.geteuid():
        raise BackupError(f"{dest} is owned by uid {info.st_uid}, not by the user running the backup")
    os.chmod(dest, 0o700)


def _lock(dest: Path):
    handle = _open_lock(dest / ".lock")
    try:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid():
            raise BackupError(f"{dest / '.lock'} is not a regular file owned by the user running the backup")
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        handle.close()
        raise BackupError(f"another backup is running in {dest}") from None
    except BaseException:
        handle.close()
        raise
    return handle


def _open_lock(path: Path):
    descriptor = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    return os.fdopen(descriptor, "r+b")


def clear_leftovers(dest: Path) -> None:
    """Remove what a killed run left behind; called with the lock held.

    That includes half a set: a run stopped between its two renames leaves
    one published file without its partner, which is not a backup.
    """
    for files in sets(dest).values():
        if len(files) == 1:
            for path in files.values():
                path.unlink()
    for entry in dest.iterdir():
        info = os.lstat(entry)
        if entry.name.startswith(STAGING_PREFIX) and stat.S_ISDIR(info.st_mode):
            shutil.rmtree(entry)
        elif entry.name.startswith(".toscan-") and entry.name.endswith(".part") and not stat.S_ISDIR(info.st_mode):
            entry.unlink()


def _verify_dump(part: Path, run) -> None:
    # --list reads only the table of contents; restoring to /dev/null reads and
    # decompresses every entry, including all table data.
    run(["pg_restore", "--list", str(part)], stdout=subprocess.DEVNULL, check=True)
    run(["pg_restore", "--file", "/dev/null", str(part)], stdout=subprocess.DEVNULL, check=True)


def dump_database(part: Path, run) -> None:
    with _create(part) as output:
        run(
            ["runuser", "-u", "postgres", "--", "pg_dump", "-p", PG_PORT, "-Fc", "toscan"],
            stdout=output,
            check=True,
        )
    _verify_dump(part, run)


def _regular(path: Path) -> os.stat_result:
    info = os.lstat(path)
    if not stat.S_ISREG(info.st_mode):
        raise BackupError(f"{path} is not a regular file")
    return info


def _too_large(name: str, size: int) -> BackupError:
    return BackupError(
        f"{name} is {size >> 20} MiB, above the {MAX_SNAPSHOT_BYTES >> 20} MiB in-memory snapshot limit; "
        "raise MAX_SNAPSHOT_BYTES in backup.py together with the unit's MemoryMax"
    )


def _snapshot_sqlite(source: Path, target: Path) -> None:
    before = _regular(source)
    # A cheap early refusal; the size that binds is checked below, inside the
    # read transaction the copy uses.
    if before.st_size > MAX_SNAPSHOT_BYTES:
        raise _too_large(source.name, before.st_size)
    # Read-only: the backup never creates a journal in the service's directory.
    # A short lock wait: if the writer holds its lock this long, fail and let
    # the next run try, rather than queue behind it.
    reader = sqlite3.connect(f"{source.resolve().as_uri()}?mode=ro", uri=True, timeout=10, isolation_level=None)
    try:
        memory = sqlite3.connect(":memory:")
    except BaseException:
        reader.close()
        raise
    try:
        # One step into memory: a consistent snapshot, and the source's read
        # lock covers only an in-memory copy, never a disk write or fsync, so
        # the service's writer waits a fraction of its 5 s busy timeout.
        # Size and copy come from one read transaction, so the database cannot
        # grow past the limit between the check and the copy.
        reader.execute("BEGIN")
        logical = reader.execute("PRAGMA page_count").fetchone()[0] * reader.execute("PRAGMA page_size").fetchone()[0]
        if logical > MAX_SNAPSHOT_BYTES:
            raise _too_large(source.name, logical)
        reader.backup(memory)
        reader.execute("COMMIT")
        reader.close()
        after = _regular(source)
        if (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino):
            raise BackupError(f"{source.name} was replaced during the snapshot")
        verdict = memory.execute("PRAGMA integrity_check").fetchone()
        if verdict != ("ok",):
            raise BackupError(f"snapshot of {source.name} failed its integrity check: {verdict}")
        copy = sqlite3.connect(target)
        try:
            memory.backup(copy)
        finally:
            copy.close()
    finally:
        reader.close()
        memory.close()


def _copy_plain(source: Path, target: Path) -> None:
    descriptor = os.open(source, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(descriptor, "rb") as reader, _create(target) as writer:
        if not stat.S_ISREG(os.fstat(reader.fileno()).st_mode):
            raise BackupError(f"{source} is not a regular file")
        shutil.copyfileobj(reader, writer)


def archive_source(source: Path, part: Path, staging_root: Path) -> list[str]:
    names = sorted(entry.name for entry in source.iterdir())
    missing = [name for name in REQUIRED if name not in names]
    if missing:
        raise BackupError(f"{source} lacks {', '.join(missing)}")
    work = Path(tempfile.mkdtemp(prefix=STAGING_PREFIX, dir=staging_root))
    try:
        staging = work / "toscan-source"
        staging.mkdir(mode=0o700)
        archived = []
        for name in names:
            if name.endswith(SIDE_SUFFIXES):
                continue
            entry = source / name
            if name.endswith(".db"):
                _snapshot_sqlite(entry, staging / name)
            elif stat.S_ISREG(os.lstat(entry).st_mode):
                _copy_plain(entry, staging / name)
            else:
                raise BackupError(f"unexpected entry in {source}: {name}")
            os.chmod(staging / name, 0o600)
            archived.append(name)
        with _create(part) as output, tarfile.open(fileobj=output, mode="w:gz") as archive:
            archive.add(staging, arcname="toscan-source")
    finally:
        shutil.rmtree(work)
    _verify_archive(part, archived)
    return archived


def _verify_archive(part: Path, names: list[str]) -> None:
    # tarfile stops at the end-of-archive blocks and never reaches the gzip
    # trailer, so first read the whole stream: that checks its CRC and length.
    with gzip.open(part, "rb") as stream:
        while stream.read(CHUNK):
            pass
    stored = []
    with tarfile.open(part, "r:gz") as archive:
        for member in archive:
            if member.isfile():
                handle = archive.extractfile(member)
                if handle is None:
                    raise BackupError(f"cannot read {member.name} back from the archive")
                while handle.read(CHUNK):
                    pass
                stored.append(member.name)
    if sorted(stored) != sorted(f"toscan-source/{name}" for name in names):
        raise BackupError("source archive does not hold every file")


def sets(dest: Path) -> dict[str, dict[str, Path]]:
    found: dict[str, dict[str, Path]] = {}
    for entry in dest.iterdir():
        for kind, pattern in (("dump", DUMP), ("archive", ARCHIVE)):
            match = pattern.match(entry.name)
            if match and stat.S_ISREG(os.lstat(entry).st_mode):
                found.setdefault(match.group(1), {})[kind] = entry
    return found


def prune(dest: Path, keep: int = KEEP, current: str | None = None) -> None:
    """Keep the newest complete sets by stamp, and always the set just written."""
    found = sets(dest)
    complete = sorted((stamp for stamp, files in found.items() if len(files) == 2), reverse=True)
    kept = set(complete[:keep]) | ({current} if current else set())
    for stamp, files in found.items():
        if stamp not in kept:
            for path in files.values():
                path.unlink()


def backup(dest: Path, source: Path, now: datetime | None = None, run=None) -> list[Path]:
    run = run or subprocess.run
    stamp = (now or datetime.now(timezone.utc)).strftime("%Y%m%dT%H%M%SZ")
    _trusted_destination(dest)
    with _lock(dest):
        clear_leftovers(dest)
        if stamp in sets(dest):
            raise BackupError(f"a backup stamped {stamp} already exists")
        finals = [dest / f"toscan-{stamp}.dump", dest / f"toscan-source-{stamp}.tar.gz"]
        parts = [dest / f".toscan-{stamp}.dump.part", dest / f".toscan-source-{stamp}.tar.gz.part"]
        published: list[Path] = []
        try:
            dump_database(parts[0], run)
            archive_source(source, parts[1], dest)
            for part in parts:
                _fsync_path(part)
            for part, final in zip(parts, finals):
                os.rename(part, final)
                published.append(final)
            _fsync_path(dest)
        except BaseException:
            # Half a set is not a backup: withdraw anything this run published,
            # and its unpublished parts. On success the parts are already gone.
            # Try every file even if one cannot be removed; the original error
            # is the one reported, and the next run clears what is left.
            for path in [*published, *parts]:
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    pass
            raise
        # The set is published and complete. Housekeeping failures from here
        # on are reported as such and never withdraw it; the next run, under
        # the same lock, clears whatever is left.
        try:
            clear_leftovers(dest)
            prune(dest, current=stamp)
        except OSError as error:
            raise BackupError(f"backup {stamp} was written, but cleaning up older backups failed: {error}") from error
    return finals


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dest", type=Path, default=DEST)
    parser.add_argument("--source", type=Path, default=SOURCE)
    args = parser.parse_args(argv)
    if os.geteuid() != 0:
        print("TOSCAN backup refused: root required", file=sys.stderr)
        return 2
    previous = os.umask(0o077)
    try:
        for path in backup(args.dest, args.source):
            print(f"wrote {path} ({path.stat().st_size} bytes)")
    except (OSError, EOFError, zlib.error, BackupError, sqlite3.Error, subprocess.CalledProcessError, tarfile.TarError) as error:
        print(f"TOSCAN backup failed: {error}", file=sys.stderr)
        return 1
    finally:
        os.umask(previous)
    return 0


if __name__ == "__main__":
    sys.exit(main())
