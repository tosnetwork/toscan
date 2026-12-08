"""Unprivileged checks: root identity and DB processes are mocked, never invoked."""

import contextlib
import importlib.util
import io
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "bootstrap", Path(__file__).with_name("bootstrap-db.py")
)
bootstrap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bootstrap)


class Credentials(unittest.TestCase):
    def test_unprivileged_setup_refuses_without_touching_files(self):
        with (
            patch.object(bootstrap.os, "geteuid", return_value=1000),
            self.assertRaisesRegex(SystemExit, "root required"),
        ):
            bootstrap.main()

    def test_credentials_are_private_durable_before_sql_and_never_printed(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "query.env"
            calls = []

            def database(args, **kwargs):
                calls.append(args)
                self.assertEqual(args[args.index("-p") + 1], "18080")
                if "-At" in args:
                    return SimpleNamespace(stdout="f", returncode=0)
                self.assertTrue(path.exists())
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
                self.assertIn("DATABASE_URL=postgresql://toscan:", path.read_text())
                for expected in (
                    ":18080/toscan",
                    "QUERY_PORT=18082",
                    "TOS_SOURCE_EXPLORER=http://127.0.0.1:18081",
                    "QUERY_DHT_PORT=18084",
                ):
                    self.assertIn(expected, path.read_text())
                self.assertNotIn("private-test-password", str(args))
                self.assertIn("private-test-password", kwargs["input"])
                return SimpleNamespace(returncode=0)

            output = io.StringIO()
            with (
                patch.object(bootstrap.os, "geteuid", return_value=0),
                patch.object(bootstrap, "Path", return_value=path),
                patch.object(
                    bootstrap.secrets, "token_hex", return_value="private-test-password"
                ),
                patch.object(bootstrap.subprocess, "run", side_effect=database),
                contextlib.redirect_stdout(output),
            ):
                bootstrap.main()
                with self.assertRaisesRegex(SystemExit, "exists"):
                    bootstrap.main()
            self.assertEqual(len(calls), 2)
            self.assertNotIn("private-test-password", output.getvalue())
            self.assertEqual(os.stat(path).st_uid, os.getuid())


# These exercise the real probe, whose answers are defined only on Linux; the
# deployment hosts and CI run Linux, so they always run there.
LINUX_ONLY = "the port probe relies on Linux bind-conflict rules"


class PortPreflight(unittest.TestCase):
    def test_other_kernels_are_refused_rather_than_reported_free(self):
        import check_ports

        for platform in ("darwin", "freebsd14", "win32"):
            with (
                patch.object(check_ports.sys, "platform", platform),
                self.assertRaisesRegex(RuntimeError, f"Linux bind-conflict rules.*{platform}"),
            ):
                check_ports.check_ports([("fixture", "tcp", 1)])

    @unittest.skipUnless(sys.platform.startswith("linux"), LINUX_ONLY)
    def test_occupied_tcp_and_udp_refuse_with_the_service_and_port(self):
        import socket

        import check_ports

        for protocol, kind in (("tcp", socket.SOCK_STREAM), ("udp", socket.SOCK_DGRAM)):
            with socket.socket(socket.AF_INET, kind) as occupied:
                occupied.bind(("127.0.0.1", 0))
                port = occupied.getsockname()[1]
                if protocol == "tcp":
                    occupied.listen()
                with self.assertRaisesRegex(
                    RuntimeError, f"fixture.*{protocol.upper()}.*{port}"
                ):
                    check_ports.check_ports([("fixture", protocol, port)])

    @unittest.skipUnless(sys.platform.startswith("linux"), LINUX_ONLY)
    def test_all_ports_are_available_after_the_check(self):
        import socket

        import check_ports

        with socket.socket() as candidate:
            candidate.bind(("127.0.0.1", 0))
            port = candidate.getsockname()[1]
        check_ports.check_ports([("fixture", "tcp", port)])
        with socket.socket() as released:
            released.bind(("127.0.0.1", port))

    @unittest.skipUnless(sys.platform.startswith("linux"), LINUX_ONLY)
    def test_time_wait_allows_restart_but_a_live_reusable_listener_refuses(self):
        import socket

        import check_ports

        with socket.socket() as listener:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
            listener.listen()
            with socket.create_connection(("127.0.0.1", port)) as client:
                accepted, _ = listener.accept()
                with accepted:
                    accepted.shutdown(socket.SHUT_WR)
                    self.assertEqual(client.recv(1), b"")
                # The server closes first, so its local port enters TIME_WAIT.
            with self.assertRaisesRegex(RuntimeError, "fixture.*TCP"):
                check_ports.check_ports([("fixture", "tcp", port)])
        rows = Path("/proc/net/tcp").read_text().splitlines()[1:]
        self.assertTrue(
            any(
                row.split()[1].endswith(f":{port:04X}") and row.split()[3] == "06"
                for row in rows
            )
        )
        try:
            check_ports.check_ports([("fixture", "tcp", port)])
        except RuntimeError as error:
            self.fail(f"TIME_WAIT must allow a valid restart: {error}")

    def test_cli_refusal_is_clear_and_nonzero(self):
        import check_ports

        output = io.StringIO()
        with (
            patch.object(
                check_ports,
                "check_ports",
                side_effect=RuntimeError("edge TCP port 18083 is already bound"),
            ),
            contextlib.redirect_stderr(output),
        ):
            self.assertEqual(check_ports.main(["all"]), 2)
        self.assertIn("TOSCAN startup refused: edge TCP port 18083", output.getvalue())

    def test_reserved_range_avoids_node_ports(self):
        import check_ports

        ports = [port for rows in check_ports.PORTS.values() for _, _, port in rows]
        self.assertEqual(sorted(ports), list(range(18080, 18086)))
        self.assertFalse(
            set(ports) & {8080, 8081, 8083, 9100, 30001, 30002, 30003, 30300, 31001}
        )

    @unittest.skipUnless(sys.platform.startswith("linux"), LINUX_ONLY)
    def test_ipv4_only_hosts(self):
        import errno
        import socket

        import check_ports

        original = socket.socket
        with original() as candidate:
            candidate.bind(("127.0.0.1", 0))
            port = candidate.getsockname()[1]

        def ipv4_only(family, kind):
            if family == socket.AF_INET6:
                raise OSError(errno.EAFNOSUPPORT, "IPv6 disabled")
            return original(family, kind)

        with patch.object(check_ports.socket, "socket", side_effect=ipv4_only):
            check_ports.check_ports([("fixture", "tcp", port)])


backup_spec = importlib.util.spec_from_file_location(
    "toscan_backup", Path(__file__).with_name("backup.py")
)
backup = importlib.util.module_from_spec(backup_spec)
backup_spec.loader.exec_module(backup)


class Backup(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        root = Path(self.directory.name)
        self.source = root / "source"
        self.dest = root / "backups"
        self.source.mkdir()
        (self.source / "explorer.json").write_text('{"listen":"127.0.0.1:18081"}')
        with contextlib.closing(sqlite3.connect(self.source / "tosctl-indexer.db")) as db, db:
            db.execute("CREATE TABLE pairs(id INTEGER PRIMARY KEY, side TEXT)")
            db.execute("INSERT INTO pairs(side) VALUES ('a'), ('b')")
        self.addCleanup(os.chmod, self.source, 0o700)
        self.addCleanup(os.umask, os.umask(0o022))

    def postgres(self, fail=None):
        def run(args, **kwargs):
            if fail and fail in args:
                raise subprocess.CalledProcessError(1, args)
            if "pg_dump" in args:
                kwargs["stdout"].write(b"PGDMP fixture")
            return SimpleNamespace(returncode=0)

        return run

    def at(self, day, hour=0):
        return backup.datetime(2026, 12, day, hour, tzinfo=backup.timezone.utc)

    def restored_rows(self, archive):
        out = Path(self.directory.name) / f"restored-{archive.name}"
        with tarfile.open(archive, "r:gz") as handle:
            handle.extractall(out, filter="data")
        restored = out / "toscan-source"
        self.assertEqual(sorted(path.name for path in restored.iterdir()), ["explorer.json", "tosctl-indexer.db"])
        with contextlib.closing(sqlite3.connect(restored / "tosctl-indexer.db")) as db:
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchone(), ("ok",))
            return db.execute("SELECT count(*) FROM pairs").fetchone()[0]

    def test_snapshots_are_consistent_while_the_service_writes(self):
        # Every committed transaction adds a pair of rows, so a consistent
        # snapshot holds an even count; the writer must keep committing
        # throughout and never hit a busy error.
        stop, committed, failures = threading.Event(), [0], []

        def writer():
            try:
                with contextlib.closing(sqlite3.connect(self.source / "tosctl-indexer.db", timeout=5)) as db:
                    # Durability is not under test, and an fsync per commit
                    # makes this test slow on shared CI disks.
                    db.execute("PRAGMA synchronous=OFF")
                    while not stop.is_set():
                        with db:
                            db.execute("INSERT INTO pairs(side) VALUES ('a')")
                            db.execute("INSERT INTO pairs(side) VALUES ('b')")
                        committed[0] += 1
            except Exception as error:  # reported by the assertion below
                failures.append(error)

        thread = threading.Thread(target=writer)
        thread.start()
        try:
            counts, seen = [], 0
            for hour in range(5):
                # Wait for commits made after the previous snapshot finished,
                # so each snapshot must hold more rows than the one before.
                while committed[0] < seen + 10 and thread.is_alive():
                    time.sleep(0.001)
                written = backup.backup(self.dest, self.source, now=self.at(1, hour), run=self.postgres())
                seen = committed[0]
                counts.append(self.restored_rows(written[1]))
        finally:
            stop.set()
            thread.join()
        self.assertEqual(failures, [])
        self.assertTrue(all(count % 2 == 0 for count in counts), counts)
        self.assertTrue(all(earlier < later for earlier, later in zip(counts, counts[1:])), counts)
        self.assertGreater(counts[0], 2)

    def test_snapshot_creates_nothing_in_the_service_directory(self):
        before = sorted(path.name for path in self.source.iterdir())
        created = []
        original = backup.sqlite3.connect

        def watched(*args, **kwargs):
            connection = original(*args, **kwargs)
            created.extend(set(os.listdir(self.source)) - set(before))
            return connection

        os.chmod(self.source, 0o500)
        with patch.object(backup.sqlite3, "connect", side_effect=watched):
            if os.geteuid() == 0:
                self.skipTest("root ignores the read-only directory this test relies on")
            backup.backup(self.dest, self.source, now=self.at(1), run=self.postgres())
        os.chmod(self.source, 0o700)
        self.assertEqual(created, [])
        self.assertEqual(sorted(path.name for path in self.source.iterdir()), before)

    def test_missing_unexpected_or_linked_state_fails_without_a_backup(self):
        (self.source / "nested").mkdir()
        self.assertRaisesRegex(backup.BackupError, "unexpected entry.*nested", backup.backup, self.dest, self.source, now=self.at(1), run=self.postgres())
        (self.source / "nested").rmdir()
        for index, name in enumerate(("explorer.json", "tosctl-indexer.db")):
            held, spare = self.source / name, Path(self.directory.name) / name
            held.rename(spare)
            self.assertRaisesRegex(backup.BackupError, f"lacks {name}", backup.backup, self.dest, self.source, now=self.at(2 + index), run=self.postgres())
            spare.rename(held)
        (self.source / "explorer.json").unlink()
        os.symlink("/etc/hostname", self.source / "explorer.json")
        self.assertRaisesRegex(backup.BackupError, "unexpected entry.*explorer.json", backup.backup, self.dest, self.source, now=self.at(5), run=self.postgres())
        self.assertEqual(sorted(path.name for path in self.dest.iterdir()), [".lock"])

    def test_a_failure_at_any_step_keeps_older_sets_and_publishes_nothing(self):
        older = backup.backup(self.dest, self.source, now=self.at(1), run=self.postgres())
        steps = [("pg_dump", None), ("--list", None), ("/dev/null", None), (None, "source")]
        for hour, (step, where) in enumerate(steps, start=1):
            if where == "source":
                (self.source / "nested").mkdir()
            with self.assertRaises((subprocess.CalledProcessError, backup.BackupError)):
                backup.backup(self.dest, self.source, now=self.at(2, hour), run=self.postgres(fail=step))
            if where == "source":
                (self.source / "nested").rmdir()
            self.assertEqual(sorted(path.name for path in self.dest.iterdir()), sorted([".lock", *[path.name for path in older]]))
        renames = []

        def rename_once(source, target):
            if renames:
                raise OSError("disk full")
            os.replace(source, target)
            renames.append(target)

        with patch.object(backup.os, "rename", side_effect=rename_once):
            with self.assertRaisesRegex(OSError, "disk full"):
                backup.backup(self.dest, self.source, now=self.at(3), run=self.postgres())
        self.assertEqual(len(renames), 1)
        self.assertFalse(renames[0].exists())
        self.assertEqual(sorted(path.name for path in self.dest.iterdir()), sorted([".lock", *[path.name for path in older]]))

    def test_retention_counts_complete_sets_by_stamp_and_clears_leftovers(self):
        self.dest.mkdir(mode=0o700)
        (self.dest / ".toscan-staging-killed").mkdir()
        (self.dest / ".toscan-20261130T000000Z.dump.part").write_bytes(b"x")
        (self.dest / "toscan-20261231T000000Z.dump").write_bytes(b"a stray half from a newer stamp")
        (self.dest / "unrelated.txt").write_bytes(b"kept")
        for day in range(1, 6):
            written = backup.backup(self.dest, self.source, now=self.at(day), run=self.postgres())
            # Retention must follow stamps, not timestamps a file may carry.
            os.utime(written[0], (10_000 - day, 10_000 - day))
        self.assertEqual(
            sorted(path.name for path in self.dest.iterdir()),
            [".lock", "toscan-20261203T000000Z.dump", "toscan-20261204T000000Z.dump", "toscan-20261205T000000Z.dump",
             "toscan-source-20261203T000000Z.tar.gz", "toscan-source-20261204T000000Z.tar.gz",
             "toscan-source-20261205T000000Z.tar.gz", "unrelated.txt"],
        )
        self.assertEqual(stat.S_IMODE(self.dest.stat().st_mode), 0o700)
        for path in self.dest.glob("toscan-*"):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600, path.name)
        with self.assertRaisesRegex(backup.BackupError, "already exists"):
            backup.backup(self.dest, self.source, now=self.at(5), run=self.postgres())

    def test_a_truncated_archive_is_refused(self):
        self.dest.mkdir(mode=0o700)
        part = self.dest / "probe.tar.gz"
        backup.archive_source(self.source, part, self.dest)
        part.write_bytes(part.read_bytes()[:-8])
        with self.assertRaises((tarfile.TarError, EOFError, OSError, backup.BackupError)):
            backup._verify_archive(part, ["explorer.json", "tosctl-indexer.db"])

    def test_untrusted_destination_and_concurrent_runs_are_refused(self):
        link = Path(self.directory.name) / "link"
        os.symlink(self.source, link)
        self.assertRaisesRegex(backup.BackupError, "not a directory", backup.backup, link, self.source, now=self.at(1), run=self.postgres())
        self.dest.mkdir(mode=0o700)
        with patch.object(backup.os, "geteuid", return_value=os.geteuid() + 1):
            self.assertRaisesRegex(backup.BackupError, "owned by uid", backup.backup, self.dest, self.source, now=self.at(1), run=self.postgres())
        with backup._lock(self.dest):
            # The running backup's files must survive a refused second run.
            active = self.dest / ".toscan-20261201T000000Z.dump.part"
            active.write_bytes(b"in progress")
            (self.dest / ".toscan-staging-active").mkdir()
            self.assertRaisesRegex(backup.BackupError, "another backup is running", backup.backup, self.dest, self.source, now=self.at(1), run=self.postgres())
            self.assertTrue(active.exists())
            self.assertTrue((self.dest / ".toscan-staging-active").is_dir())
        (self.dest / ".lock").unlink()
        os.symlink(self.source / "explorer.json", self.dest / ".lock")
        with self.assertRaises(OSError):
            backup.backup(self.dest, self.source, now=self.at(1), run=self.postgres())
        (self.dest / ".lock").unlink()
        (self.dest / ".lock").mkdir()
        with self.assertRaises((OSError, backup.BackupError)):
            backup.backup(self.dest, self.source, now=self.at(1), run=self.postgres())

    def test_a_half_set_left_by_a_killed_run_is_cleared_and_the_new_set_is_always_kept(self):
        self.dest.mkdir(mode=0o700)
        orphan = self.dest / "toscan-20261130T000000Z.dump"
        orphan.write_bytes(b"killed between its two renames")
        for day in (10, 11, 12):
            for name in (f"toscan-202612{day}T000000Z.dump", f"toscan-source-202612{day}T000000Z.tar.gz"):
                (self.dest / name).write_bytes(b"newer set")
        written = backup.backup(self.dest, self.source, now=self.at(1), run=self.postgres())
        self.assertFalse(orphan.exists())
        # Three newer sets exist (a clock that went back), yet the set just
        # written is kept and reported.
        self.assertTrue(all(path.exists() for path in written))

    def test_cleanup_continues_when_withdrawing_one_file_fails(self):
        def rename(source, target):
            if target.name.startswith("toscan-source-"):
                raise OSError("disk full")
            os.replace(source, target)

        original = Path.unlink

        def unlink(path, missing_ok=False):
            if path.name == "toscan-20261201T000000Z.dump":
                raise PermissionError("cannot withdraw")
            original(path, missing_ok=missing_ok)

        with (
            patch.object(backup.os, "rename", side_effect=rename),
            patch.object(Path, "unlink", unlink),
            self.assertRaisesRegex(OSError, "disk full"),
        ):
            backup.backup(self.dest, self.source, now=self.at(1), run=self.postgres())
        self.assertEqual([path.name for path in self.dest.glob(".toscan-*.part")], [])
        # The orphaned half is cleared by the next run.
        backup.backup(self.dest, self.source, now=self.at(2), run=self.postgres())
        self.assertEqual(sorted(backup.sets(self.dest)), ["20261202T000000Z"])

    def test_too_little_free_space_is_refused_before_copying(self):
        usage = shutil.disk_usage(self.directory.name)
        short = usage._replace(free=backup.FREE_MARGIN_BYTES)
        with (
            patch.object(backup.shutil, "disk_usage", return_value=short),
            self.assertRaisesRegex(backup.BackupError, "tosctl-indexer.db needs .* MiB free for its copy and archive, but only 1024 MiB is free"),
        ):
            backup.backup(self.dest, self.source, now=self.at(1), run=self.postgres())
        self.assertEqual(backup.sets(self.dest), {})
        backup.backup(self.dest, self.source, now=self.at(2), run=self.postgres())

    def test_a_large_wal_index_is_copied_to_one_self_contained_file(self):
        # No memory or size cap: an index well above the old in-memory limit
        # is copied, and the copy is a plain rollback-journal file even though
        # the source runs in WAL mode with a live writer connection open.
        index = self.source / "tosctl-indexer.db"
        writer = sqlite3.connect(index)
        try:
            writer.execute("PRAGMA journal_mode=WAL")
            writer.execute("CREATE TABLE IF NOT EXISTS bulk (payload BLOB)")
            writer.executemany("INSERT INTO bulk VALUES (?)", ((os.urandom(4096),) for _ in range(2000)))
            writer.commit()
            target = Path(self.directory.name) / "copy.db"
            backup._snapshot_sqlite(index, target)
            # The writer can still commit after the snapshot.
            writer.execute("INSERT INTO bulk VALUES (x'00')")
            writer.commit()
        finally:
            writer.close()
        self.assertEqual(sorted(p.name for p in target.parent.glob("copy.db*")), ["copy.db"])
        copy = sqlite3.connect(target)
        try:
            self.assertEqual(copy.execute("PRAGMA journal_mode").fetchone(), ("delete",))
            self.assertEqual(copy.execute("SELECT count(*) FROM bulk").fetchone(), (2000,))
        finally:
            copy.close()

    def test_housekeeping_failure_after_publication_keeps_the_new_set(self):
        with patch.object(backup, "prune", side_effect=PermissionError("read-only")):
            with self.assertRaisesRegex(backup.BackupError, "was written, but cleaning up older backups failed"):
                backup.backup(self.dest, self.source, now=self.at(1), run=self.postgres())
        self.assertEqual(len(backup.sets(self.dest)["20261201T000000Z"]), 2)

    def test_cli_refuses_without_root_and_maps_every_failure_to_exit_1(self):
        output = io.StringIO()
        with patch.object(backup.os, "geteuid", return_value=1000), contextlib.redirect_stderr(output):
            self.assertEqual(backup.main(["--dest", str(self.dest), "--source", str(self.source)]), 2)
        self.assertIn("root required", output.getvalue())
        self.assertFalse(self.dest.exists())
        for failure in (
            subprocess.CalledProcessError(1, ["runuser"]),
            EOFError("Compressed file ended before the end-of-stream marker was reached"),
            backup.zlib.error("invalid stored block lengths"),
            backup.BackupError("lacks explorer.json"),
            OSError("No space left on device"),
        ):
            output = io.StringIO()
            with (
                patch.object(backup.os, "geteuid", return_value=0),
                patch.object(backup, "backup", side_effect=failure),
                contextlib.redirect_stderr(output),
            ):
                self.assertEqual(backup.main(["--dest", str(self.dest)]), 1, repr(failure))
            self.assertIn("TOSCAN backup failed", output.getvalue())
        self.assertEqual(os.umask(0o022), 0o022)


if __name__ == "__main__":
    unittest.main()
