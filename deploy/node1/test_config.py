"""Unprivileged checks: root identity and DB processes are mocked, never invoked."""

import contextlib
import importlib.util
import io
import os
import stat
import tempfile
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
                if "-At" in args:
                    return SimpleNamespace(stdout="f", returncode=0)
                self.assertTrue(path.exists())
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
                self.assertIn("DATABASE_URL=postgresql://toscan:", path.read_text())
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


if __name__ == "__main__":
    unittest.main()
