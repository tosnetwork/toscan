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


def systemctl(states):
    def run(args, **_kwargs):
        unit = args[2].removesuffix(".service")
        prop = args[4]
        value = states.get((unit, prop), "active" if prop == "ActiveState" else "success")
        if value is None:
            return SimpleNamespace(returncode=1, stdout="")
        return SimpleNamespace(returncode=0, stdout=f"{value}\n")

    return run


class Collect(unittest.TestCase):
    def collect(self, statvfs=disk(60), states=None):
        return host_health.collect(["/"], 10, 5, statvfs=statvfs, run=systemctl(states or {}), now=lambda: 1_800_000_000)

    def test_healthy_host(self):
        report = self.collect()
        self.assertTrue(report["ok"])
        self.assertEqual(report["problems"], [])
        self.assertEqual(report["generated_at"], 1_800_000_000)
        self.assertEqual(report["disks"], [{"mount": "/", "free_percent": 60, "free_gib": 60}])
        self.assertEqual(report["units"]["toscan-query"], "active")
        self.assertEqual(report["units"]["toscan-backup"], "success")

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
