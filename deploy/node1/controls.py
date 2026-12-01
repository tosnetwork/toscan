#!/usr/bin/env python3
"""Run five local deployment rejection controls; restore sources on every exit."""

import subprocess
from pathlib import Path

CONTROLS = (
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
        "const upstream = await fetch",
        "headers.Authorization = request.headers.get('Authorization'); const upstream = await fetch",
    ),
    ("query memory ceiling", "deploy/node1/render.py", "MemoryMax=1G", "MemoryMax=2G"),
)


def main() -> None:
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
