"""Host health summary: disk and unit states are faked, systemctl is never run."""

import contextlib
import http.server
import importlib.util
import io
import json
import os
import stat
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location("host_health", Path(__file__).with_name("host_health.py"))
host_health = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host_health)

GIB = 1024**3


def disk(free_gib, total_gib=100):
    return lambda _mount: SimpleNamespace(f_blocks=total_gib * GIB // 4096, f_bavail=free_gib * GIB // 4096, f_frsize=4096)


NOW = 1_800_000_000


def inv(tag):
    """A well-formed invocation id for a short tag."""
    return tag.encode().hex().ljust(32, "0")[:32]


def cache(age_seconds):
    """A stat that reports the block cache as rewritten age_seconds before NOW."""
    return lambda _path: SimpleNamespace(st_mtime=NOW - age_seconds)


def systemctl(states):
    def run(args, **_kwargs):
        if args[0] == "busctl":
            if args[3] == "/org/freedesktop/systemd1/unit/toscan_2dbackup_2eservice":
                assert args[4:6] == ["org.freedesktop.systemd1.Service", "ExecMainStartTimestamp"], args
                value = states.get(("toscan-backup.service", "ExecMainStartTimestamp"), 0)
                return SimpleNamespace(returncode=0, stdout=f"t {value}\n")
            assert args[3] == "/org/freedesktop/systemd1/unit/toscan_2dbackup_2etimer", args
            value = states.get(("toscan-backup.timer", "LastTriggerUSec"), (NOW - 3600) * 1_000_000)
            if value is None:
                return SimpleNamespace(returncode=1, stdout="")
            return SimpleNamespace(returncode=0, stdout=f"t {value}\n")
        unit = args[2]
        unit = unit.removesuffix(".service")
        props = [args[i + 1] for i, a in enumerate(args) if a == "-p"]
        defaults = {"ActiveState": "active", "Result": "success", "NRestarts": "0", "InvocationID": inv("0")}
        if unit == "toscan-backup":
            defaults["ActiveState"] = "inactive"
        if "--value" not in args:
            # One query for several properties, answered together.
            values = {prop: states.get((unit, prop), defaults[prop]) for prop in props}
            if any(value is None for value in values.values()):
                return SimpleNamespace(returncode=1, stdout="")
            return SimpleNamespace(returncode=0, stdout="".join(f"{k}={v}\n" for k, v in values.items()))
        prop = props[0]
        value = states.get((unit, prop), defaults[prop])
        if value is None:
            return SimpleNamespace(returncode=1, stdout="")
        return SimpleNamespace(returncode=0, stdout=f"{value}\n")

    return run


class Collect(unittest.TestCase):
    def collect(self, statvfs=disk(60), states=None, stat=cache(30)):
        return host_health.collect(
            ["/"], 10, 5, statvfs=statvfs, run=systemctl(states or {}), now=lambda: NOW, stat=stat
        )

    def test_healthy_host(self):
        report = self.collect()
        self.assertTrue(report["ok"])
        self.assertEqual(report["problems"], [])
        self.assertEqual(report["generated_at"], 1_800_000_000)
        self.assertEqual(report["disks"], [{"mount": "/", "free_percent": 60, "free_gib": 60}])
        self.assertEqual(report["units"]["toscan-query"], "active")
        self.assertEqual(report["units"]["toscan-backup"], "success")
        self.assertEqual(report["units"]["toscan-backup.timer"], "active")
        self.assertEqual(report["units"]["toscan-backup.last_run_age_hours"], 1)

    def test_low_disk_by_percentage_or_size(self):
        self.assertIn("disk /: 9% / 9 GiB free", self.collect(statvfs=disk(9))["problems"][0])
        # 4 GiB on a 20 GiB disk is 20% free but below the size floor.
        report = self.collect(statvfs=disk(4, total_gib=20))
        self.assertFalse(report["ok"])
        self.assertIn("4 GiB free", report["problems"][0])
        # Exactly at the limits is still fine.
        self.assertTrue(self.collect(statvfs=disk(10))["ok"])

    def test_unreadable_disk(self):
        def broken(_mount):
            raise OSError("gone")

        report = self.collect(statvfs=broken)
        self.assertEqual(report["problems"][0], "disk /: unreadable")
        self.assertEqual(report["disks"], [])

    def test_stopped_service_failed_backup_and_unknown_state(self):
        report = self.collect(
            states={
                ("toscan-source", "ActiveState"): "failed",
                ("toscan-backup", "Result"): "exit-code",
                ("toscan-tunnel", "ActiveState"): None,
            }
        )
        self.assertFalse(report["ok"])
        self.assertIn("toscan-source: failed", report["problems"])
        self.assertIn("toscan-backup: last run exit-code", report["problems"])
        self.assertIn("toscan-tunnel: unknown", report["problems"])

    def test_backup_never_run_overdue_unscheduled_and_running(self):
        for missing in (0, None):
            never = self.collect(states={("toscan-backup.timer", "LastTriggerUSec"): missing})
            self.assertIn("toscan-backup: has never run", never["problems"])
        overdue = self.collect(states={("toscan-backup.timer", "LastTriggerUSec"): (NOW - 27 * 3600) * 1_000_000})
        self.assertIn("toscan-backup: last run 27 h ago (limit 26 h)", overdue["problems"])
        self.assertTrue(self.collect(states={("toscan-backup.timer", "LastTriggerUSec"): (NOW - 25 * 3600) * 1_000_000})["ok"])
        # A backup run by hand counts, on a host whose timer has not fired yet
        # and after an overdue timer run alike; a stale one does not.
        by_hand = self.collect(states={("toscan-backup.timer", "LastTriggerUSec"): 0, ("toscan-backup.service", "ExecMainStartTimestamp"): (NOW - 600) * 1_000_000})
        self.assertTrue(by_hand["ok"], by_hand["problems"])
        after_overdue = self.collect(states={("toscan-backup.timer", "LastTriggerUSec"): (NOW - 27 * 3600) * 1_000_000, ("toscan-backup.service", "ExecMainStartTimestamp"): (NOW - 600) * 1_000_000})
        self.assertTrue(after_overdue["ok"], after_overdue["problems"])
        stale = self.collect(states={("toscan-backup.timer", "LastTriggerUSec"): 0, ("toscan-backup.service", "ExecMainStartTimestamp"): (NOW - 30 * 3600) * 1_000_000})
        self.assertIn("toscan-backup: last run 30 h ago (limit 26 h)", stale["problems"])
        unscheduled = self.collect(states={("toscan-backup.timer", "ActiveState"): "inactive"})
        self.assertEqual(unscheduled["problems"], ["toscan-backup.timer: inactive, so no backup is scheduled"])
        # An ordinary run in progress is fine; a failed one is not.
        running = self.collect(states={("toscan-backup", "ActiveState"): "activating"})
        self.assertTrue(running["ok"])
        self.assertEqual(running["units"]["toscan-backup"], "running")
        failed = self.collect(states={("toscan-backup", "ActiveState"): "failed", ("toscan-backup", "Result"): "timeout"})
        self.assertIn("toscan-backup: last run timeout", failed["problems"])

    def test_block_cache_fresh_stale_missing_and_unreadable(self):
        fresh = self.collect()
        self.assertTrue(fresh["ok"])
        self.assertEqual(fresh["units"]["toscan-archive.cache_age_minutes"], 0)
        self.assertTrue(self.collect(stat=cache(10 * 60))["ok"])
        stale = self.collect(stat=cache(11 * 60))
        self.assertEqual(stale["problems"], ["toscan-archive: block cache not updated for 11 min (limit 10 min)"])
        self.assertEqual(stale["units"]["toscan-archive.cache_age_minutes"], 11)

        def raising(error):
            def stat(_path):
                raise error

            return stat

        missing = self.collect(stat=raising(FileNotFoundError()))
        self.assertEqual(missing["problems"], ["toscan-archive: block cache missing"])
        unreadable = self.collect(stat=raising(PermissionError()))
        self.assertEqual(unreadable["problems"], ["toscan-archive: block cache unreadable"])
        # A stopped importer is reported once, by its state, not again by its file.
        stopped = self.collect(states={("toscan-archive", "ActiveState"): "inactive"}, stat=cache(3600))
        self.assertEqual(stopped["problems"], ["toscan-archive: inactive"])
        self.assertNotIn("toscan-archive.cache_age_minutes", stopped["units"])

    def test_block_cache_path_is_the_rendered_one(self):
        render_spec = importlib.util.spec_from_file_location("render", Path(__file__).with_name("render.py"))
        render = importlib.util.module_from_spec(render_spec)
        render_spec.loader.exec_module(render)
        self.assertEqual(host_health.ARCHIVE_CACHE, render.ARCHIVE_CACHE)

    def restarts(self, state):
        """A sampler: at(seconds, {unit: (count, invocation) or None for unreadable})."""

        def at(seconds, observed):
            states = {}
            for unit, value in observed.items():
                if value is None:
                    states[(unit, "NRestarts")] = None
                else:
                    states[(unit, "NRestarts")] = str(value[0])
                    tag = value[1]
                    states[(unit, "InvocationID")] = tag[4:] if tag.startswith("raw:") else inv(tag)
            return host_health.collect(
                ["/"], 10, 5, statvfs=disk(60), run=systemctl(states), now=lambda: NOW + seconds,
                state_path=state, stat=lambda _path: SimpleNamespace(st_mtime=NOW + seconds - 30),
            )

        return at

    def test_automatic_restarts_are_reported_for_half_an_hour(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "restarts.json"
            at = self.restarts(state)
            restarted = ["toscan-query: restarted automatically within the last 30 min"]
            # First sight only records, even with a count above zero.
            self.assertTrue(at(0, {"toscan-query": (2, "a")})["ok"])
            self.assertEqual(stat.S_IMODE(os.stat(state).st_mode), 0o600)
            self.assertTrue(at(120, {"toscan-query": (2, "a")})["ok"])
            # An automatic restart: new invocation, count up. Reported for 30 minutes.
            self.assertEqual(at(240, {"toscan-query": (3, "b")})["problems"], restarted)
            self.assertFalse(at(240 + 29 * 60, {"toscan-query": (3, "b")})["ok"])
            self.assertTrue(at(240 + 30 * 60, {"toscan-query": (3, "b")})["ok"])
            # The archive cache restarts by design and is not counted.
            at(4000, {"toscan-archive": (0, "x")})
            self.assertTrue(at(4100, {"toscan-archive": (5, "y")})["ok"])

    def test_deliberate_restart_reset_and_reboot(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "restarts.json"
            at = self.restarts(state)
            restarted = ["toscan-query: restarted automatically within the last 30 min"]
            at(0, {"toscan-query": (5, "a")})
            # A deliberate restart: new invocation, count back to zero. Not reported.
            self.assertTrue(at(120, {"toscan-query": (0, "b")})["ok"])
            # From a settled count of 5, a deliberate restart and then a crash
            # between two samples: the next sample sees count 1.
            at(1000, {"toscan-query": (5, "c")})
            self.assertTrue(at(1000 + 31 * 60, {"toscan-query": (5, "c")})["ok"])
            self.assertEqual(at(1000 + 33 * 60, {"toscan-query": (1, "d")})["problems"], restarted)
            # A reset and enough crashes to reach the previous count again.
            at(6000, {"toscan-query": (3, "e")})
            self.assertTrue(at(6000 + 31 * 60, {"toscan-query": (3, "e")})["ok"])
            self.assertEqual(at(6000 + 33 * 60, {"toscan-query": (3, "f")})["problems"], restarted)
            # reset-failed alone lowers the count without a restart.
            self.assertTrue(at(10000, {"toscan-query": (3, "f")})["ok"])
            self.assertTrue(at(10120, {"toscan-query": (0, "f")})["ok"])
            # A reboot with persisted state: new invocation at zero, then a crash.
            self.assertTrue(at(12000, {"toscan-query": (0, "boot2")})["ok"])
            self.assertEqual(at(12120, {"toscan-query": (1, "boot2-crash")})["problems"], restarted)

    def test_unreadable_count_keeps_the_baseline_and_the_alert(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "restarts.json"
            at = self.restarts(state)
            at(0, {"toscan-query": (0, "a")})
            self.assertFalse(at(120, {"toscan-query": (1, "b")})["ok"])
            unreadable = at(240, {"toscan-query": None})
            self.assertFalse(unreadable["ok"])
            self.assertIn("toscan-query: restart count unreadable", unreadable["problems"])
            self.assertIn("toscan-query: restarted automatically within the last 30 min", unreadable["problems"])
            # Read again: the same invocation is not new, and the alert keeps its window.
            again = at(360, {"toscan-query": (1, "b")})
            self.assertEqual(again["problems"], ["toscan-query: restarted automatically within the last 30 min"])
            self.assertTrue(at(120 + 30 * 60, {"toscan-query": (1, "b")})["ok"])

    def test_restart_at_the_read_boundary_and_bad_identity_raise_nothing(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "restarts.json"
            at = self.restarts(state)
            unreadable = "toscan-query: restart count unreadable"
            at(0, {"toscan-query": (5, "a")})
            # Count and invocation are read in one query, so a deliberate
            # restart is seen whole: count 0 with the new invocation.
            self.assertTrue(at(120, {"toscan-query": (0, "b")})["ok"])
            # A failed or malformed identity is unreadable, not a new invocation.
            for bad in ("raw:unknown", "raw:", "raw:" + "g" * 32):
                report = at(240, {"toscan-query": (0, bad)})
                self.assertEqual(report["problems"], [unreadable], bad)
            # On recovery the kept baseline matches: no restart is claimed.
            self.assertTrue(at(360, {"toscan-query": (0, "b")})["ok"])
            saved = json.loads(state.read_text())["toscan-query"]
            self.assertEqual(saved, {"count": 0, "invocation": inv("b"), "rose_at": None})

    def test_both_properties_come_from_one_query(self):
        calls = []

        def run(args, **kwargs):
            calls.append(args)
            return systemctl({})(args, **kwargs)

        self.assertEqual(host_health.restart_observation("toscan-query", run), (0, inv("0")))
        self.assertEqual(len(calls), 1)
        self.assertIn("NRestarts", calls[0])
        self.assertIn("InvocationID", calls[0])

    def test_unreadable_restart_state_is_reported_as_lost_history(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "restarts.json"
            state.write_text("not json")
            at = self.restarts(state)
            lost = "restart history was unreadable and started over: earlier restarts are unknown"
            first = at(0, {})
            self.assertEqual(first["problems"], [lost])
            self.assertEqual(json.loads(state.read_text())["toscan-query"], {"count": 0, "invocation": inv("0"), "rose_at": None})
            self.assertEqual(at(29 * 60, {})["problems"], [lost])
            self.assertTrue(at(30 * 60, {})["ok"])
            # A missing file is a first installation, not lost history.
            state.unlink()
            self.assertTrue(at(4000, {})["ok"])

    def test_summary_carries_no_paths_or_addresses(self):
        text = json.dumps(self.collect(states={("toscan-edge", "ActiveState"): "inactive"}))
        for forbidden in ("/var/", "/etc/", "/opt/", "127.0.0.1", "token", "key"):
            self.assertNotIn(forbidden, text)


class Index(unittest.TestCase):
    """The contract index must move while it is behind the chain."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.state = Path(directory.name) / "index.json"
        self.last = None

    def at(self, minutes, status, states=None):
        """A sample, after the samples every two minutes since the last one."""
        while self.last is not None and minutes - self.last > 2:
            self.sample(self.last + 2, status, states)
        return self.sample(minutes, status, states)

    def sample(self, minutes, status, states=None):
        """A sample; status is (indexed, head[, age of the observation]) or an error."""
        self.last = minutes
        moment = NOW + minutes * 60

        def read():
            if isinstance(status, Exception):
                raise status
            indexed, head, *age = status
            return indexed, head, moment - (age[0] if age else 5)

        return host_health.collect(
            ["/"], 10, 5, statvfs=disk(60), run=systemctl(states or {}), now=lambda: moment,
            stat=lambda _path: SimpleNamespace(st_mtime=moment), index_state_path=self.state, read_index=read,
        )

    def stalled(self, report):
        return [problem for problem in report["problems"] if "contract index" in problem]

    def test_a_stuck_index_is_reported_until_it_moves(self):
        first = self.at(0, (100, 500))
        self.assertTrue(first["ok"])
        self.assertEqual(first["units"]["toscan-source.index_lag_blocks"], 400)
        self.assertTrue(self.at(10, (100, 900))["ok"])
        stuck = self.at(12, (100, 1000))
        self.assertEqual(
            stuck["problems"],
            ["toscan-source: contract index not seen to advance for 12 min, 900 blocks behind (limit 10 min)"],
        )
        self.assertTrue(self.at(14, (101, 1100))["ok"])
        self.assertTrue(self.at(24, (101, 1500))["ok"])

    def test_a_caught_up_index_on_a_halted_chain_is_fine(self):
        for minutes in (0, 20, 40):
            self.assertTrue(self.at(minutes, (500, 500))["ok"])
        self.assertTrue(self.at(42, (500, 501))["ok"])

    def test_a_rebuilt_index_counts_as_moving(self):
        self.at(0, (100, 500))
        self.at(10, (100, 500))
        self.at(11, (3, 500))
        self.assertTrue(self.at(20, (3, 500))["ok"])

    def test_an_unreadable_or_old_status_is_unknown_progress(self):
        for error in (ConnectionRefusedError(), TimeoutError(), ValueError("bad")):
            self.state.unlink(missing_ok=True)
            self.at(0, (100, 500))
            self.assertTrue(self.at(4, error)["ok"])
            self.assertEqual(
                self.stalled(self.at(12, error)),
                ["toscan-source: contract index not seen to advance for 12 min, status unreadable or old (limit 10 min)"],
            )
        self.state.unlink()
        self.at(0, (500, 500))
        self.assertIn("status unreadable or old", self.stalled(self.at(14, (500, 500, 11 * 60)))[0])

    def test_time_without_samples_does_not_count(self):
        self.sample(0, (100, 500))
        self.at(6, (100, 900))
        self.assertTrue(self.sample(11, (100, 900))["ok"], "a reboot counts as one sample")
        self.assertTrue(self.stalled(self.sample(13, (100, 900))))
        self.at(15, (101, 900))
        self.assertTrue(self.sample(60, (101, 900))["ok"])

    def test_a_state_that_cannot_be_saved_does_not_stop_the_report(self):
        self.state.mkdir()
        for states in ({}, {("toscan-query", "ActiveState"): "inactive"}):
            report = self.sample(0, (100, 500), states)
            self.assertIn("toscan-source: contract index progress cannot be saved", report["problems"])
            self.assertIn("disks", report)

    def test_a_stopped_service_is_reported_once_and_its_time_does_not_count(self):
        self.at(0, (100, 500))
        for unit in ("toscan-source", "toscan-query"):
            report = self.at(30, (100, 900), {(unit, "ActiveState"): "inactive"})
            self.assertEqual(self.stalled(report), [])
            self.assertTrue(self.at(32, (100, 900))["ok"])

    def test_a_damaged_state_or_a_clock_set_back_starts_over(self):
        for text in ("", "[]", '{"indexed":100,"moved_at":"x"}', json.dumps({"indexed": 100, "moved_at": NOW + 10**6})):
            self.state.write_text(text)
            self.assertTrue(self.at(0, (100, 500))["ok"])
            self.assertTrue(self.stalled(self.at(11, (100, 500))))

    def test_the_state_file_is_private(self):
        self.at(0, (100, 500))
        self.assertEqual(stat.S_IMODE(os.stat(self.state).st_mode), 0o600)

    def serve(self, status, body):
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(status if self.path == host_health.INDEX_STATUS_PATH else 404)
                self.end_headers()
                with contextlib.suppress(OSError):
                    self.wfile.write(body)

            def log_message(self, *_args):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        return server.server_address[1]

    def test_the_status_is_read_and_checked(self):
        def body(progress):
            return json.dumps({"ok": True, "result": {"contract_index": progress}}).encode()

        good = {"masterchain_indexed": 7, "masterchain_head": 9, "masterchain_lag": 2, "observed_at": NOW}
        self.assertEqual(host_health.index_status(self.serve(200, body(good))), (7, 9, NOW))
        for status, answer in (
            (503, body(good)),
            (200, body(None)),
            (200, body({**good, "masterchain_indexed": "7"})),
            (200, body({**good, "masterchain_head": -1})),
            (200, body({**good, "observed_at": True})),
            (200, b"[]"),
            (200, b"not json"),
            (200, b" " * (host_health.INDEX_STATUS_MAX_BYTES + 1)),
        ):
            with self.subTest(status=status, answer=answer[:60]), self.assertRaises(ValueError):
                host_health.index_status(self.serve(status, answer))

    def test_the_port_is_the_query_service_one(self):
        ports_spec = importlib.util.spec_from_file_location("check_ports", Path(__file__).with_name("check_ports.py"))
        check_ports = importlib.util.module_from_spec(ports_spec)
        ports_spec.loader.exec_module(check_ports)
        self.assertIn(("query", "tcp", host_health.INDEX_STATUS_PORT), check_ports.PORTS["query"])


class Write(unittest.TestCase):
    def test_atomic_world_readable_file_and_cli(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "host-health.v1.json"
            host_health.write_atomic(target, {"ok": True})
            self.assertEqual(json.loads(target.read_text()), {"ok": True})
            self.assertEqual(stat.S_IMODE(os.stat(target).st_mode), 0o644)
            self.assertEqual([p.name for p in Path(directory).iterdir()], ["host-health.v1.json"])

    def test_cli_refuses_bad_limits(self):
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            host_health.main(["/nonexistent/out.json", "--min-free-percent", "101"])


if __name__ == "__main__":
    unittest.main()
