"""Host health summary: disk and unit states are faked, systemctl is never run."""

import contextlib
import importlib.util
import io
import json
import os
import stat
import tempfile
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


def systemctl(states):
    def run(args, **_kwargs):
        if args[0] == "busctl":
            assert args[3] == "/org/freedesktop/systemd1/unit/toscan_2dbackup_2etimer", args
            value = states.get(("toscan-backup.timer", "LastTriggerUSec"), (NOW - 3600) * 1_000_000)
            if value is None:
                return SimpleNamespace(returncode=1, stdout="")
            return SimpleNamespace(returncode=0, stdout=f"t {value}\n")
        unit = args[2]
        unit = unit.removesuffix(".service")
        prop = args[4]
        defaults = {"ActiveState": "active", "Result": "success", "NRestarts": "0"}
        if unit == "toscan-backup" and prop == "ActiveState":
            defaults["ActiveState"] = "inactive"
        value = states.get((unit, prop), defaults[prop])
        if value is None:
            return SimpleNamespace(returncode=1, stdout="")
        return SimpleNamespace(returncode=0, stdout=f"{value}\n")

    return run


class Collect(unittest.TestCase):
    def collect(self, statvfs=disk(60), states=None):
        return host_health.collect(["/"], 10, 5, statvfs=statvfs, run=systemctl(states or {}), now=lambda: NOW)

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
        unscheduled = self.collect(states={("toscan-backup.timer", "ActiveState"): "inactive"})
        self.assertEqual(unscheduled["problems"], ["toscan-backup.timer: inactive, so no backup is scheduled"])
        # An ordinary run in progress is fine; a failed one is not.
        running = self.collect(states={("toscan-backup", "ActiveState"): "activating"})
        self.assertTrue(running["ok"])
        self.assertEqual(running["units"]["toscan-backup"], "running")
        failed = self.collect(states={("toscan-backup", "ActiveState"): "failed", ("toscan-backup", "Result"): "timeout"})
        self.assertIn("toscan-backup: last run timeout", failed["problems"])

    def test_automatic_restarts_are_reported_for_half_an_hour(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "restarts.json"

            def at(seconds, counts):
                states = {(unit, "NRestarts"): str(n) for unit, n in counts.items()}
                return host_health.collect(["/"], 10, 5, statvfs=disk(60), run=systemctl(states), now=lambda: NOW + seconds, state_path=state)

            # First sight only records the counts, even if they are not zero.
            self.assertTrue(at(0, {"toscan-query": 2})["ok"])
            self.assertEqual(stat.S_IMODE(os.stat(state).st_mode), 0o600)
            self.assertTrue(at(120, {"toscan-query": 2})["ok"])
            # The count rises: reported now and for the next 30 minutes.
            rose = at(240, {"toscan-query": 3})
            self.assertEqual(rose["problems"], ["toscan-query: restarted automatically within the last 30 min"])
            self.assertFalse(at(240 + 29 * 60, {"toscan-query": 3})["ok"])
            self.assertTrue(at(240 + 30 * 60, {"toscan-query": 3})["ok"])
            # The archive cache restarts by design and is not counted.
            at(4000, {"toscan-archive": 0})
            self.assertTrue(at(4100, {"toscan-archive": 5})["ok"])
            # A deliberate restart resets nothing upward: the count may fall.
            self.assertTrue(at(4200, {"toscan-query": 0})["ok"])
            self.assertTrue(at(4300, {"toscan-query": 0})["ok"])

    def test_unreadable_restart_state_starts_over(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "restarts.json"
            state.write_text("not json")
            report = host_health.collect(["/"], 10, 5, statvfs=disk(60), run=systemctl({}), now=lambda: NOW, state_path=state)
            self.assertTrue(report["ok"])
            self.assertEqual(json.loads(state.read_text())["toscan-query"], {"count": 0, "rose_at": None})

    def test_summary_carries_no_paths_or_addresses(self):
        text = json.dumps(self.collect(states={("toscan-edge", "ActiveState"): "inactive"}))
        for forbidden in ("/var/", "/etc/", "/opt/", "127.0.0.1", "token", "key"):
            self.assertNotIn(forbidden, text)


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
