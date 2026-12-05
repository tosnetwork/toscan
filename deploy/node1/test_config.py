"""Unprivileged checks: root identity and DB processes are mocked, never invoked."""

import contextlib
import importlib.util
import io
import os
import stat
import sys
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


if __name__ == "__main__":
    unittest.main()
