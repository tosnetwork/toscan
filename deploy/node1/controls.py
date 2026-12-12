#!/usr/bin/env python3
"""Run seven local deployment rejection controls; restore sources on every exit."""

import subprocess
import sys
from pathlib import Path

CONTROLS = (
    (
        "page burst queue",
        "deploy/node1/edge.mjs",
        "if (waiting.length >= WAITING_READS)",
        "if (waiting.length >= 0)",
    ),
    (
        "TIME_WAIT restart",
        "deploy/node1/check_ports.py",
        "probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)",
        "pass  # TCP address reuse removed",
    ),
    (
        "occupied port",
        "deploy/node1/check_ports.py",
        "probe.bind((address, port))",
        "pass  # port check removed",
    ),
    (
        "write route",
        "deploy/node1/routes.mjs",
        "new Set('getMasterchainInfo",
        "new Set('sendMessage getMasterchainInfo",
    ),
    (
        "extra public field",
        "deploy/node1/receive-uptime.mjs",
        "if (!validate(JSON.parse",
        "if (false && !validate(JSON.parse",
    ),
    (
        "credential forwarding",
        "deploy/cloudflare/worker.mjs",
        "if (visitor) headers['X-Toscan-Client-Ip'] = visitor;",
        "headers.Authorization = request.headers.get('Authorization'); if (visitor) headers['X-Toscan-Client-Ip'] = visitor;",
    ),
    ("query memory ceiling", "deploy/node1/render.py", "MemoryMax=1G\\nCPUQuota=100%", "MemoryMax=2G\\nCPUQuota=100%"),
)


def main() -> None:
    # The port controls are caught only by tests that exercise the real probe,
    # which run on Linux alone; elsewhere they would be reported as missed.
    if not sys.platform.startswith("linux"):
        raise SystemExit(f"controls need Linux (the port preflight tests run only there), not {sys.platform}")
    for label, name, before, after in CONTROLS:
        path = Path(name)
        original = path.read_text()
        if original.count(before) != 1:
            raise SystemExit(f"invalid control pattern: {label}")
        try:
            path.write_text(original.replace(before, after))
            result = subprocess.run(
                [
                    "corepack",
                    "pnpm@9.15.4",
                    "exec",
                    "vitest",
                    "run",
                    "deploy/node1/deploy.test.ts",
                ],
                check=False,
                capture_output=True,
                text=True,
            )
            if (
                result.returncode != 1
                or "AssertionError" not in result.stdout + result.stderr
            ):
                raise SystemExit(
                    f"control did not produce an assertion failure: {label}\n{result.stdout}{result.stderr}"
                )
            print(f"RED: {label}")
        finally:
            path.write_text(original)


if __name__ == "__main__":
    main()
