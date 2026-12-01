#!/usr/bin/env python3
"""Extract the release unprivileged and prove its dependency links are portable."""

import json
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="toscan-package-") as directory:
        with tarfile.open(sys.argv[1], "r:gz") as archive:
            if any(
                "/.bin/" in item.name or item.name.endswith("/.modules.yaml")
                for item in archive.getmembers()
            ):
                raise ValueError(
                    "build-machine dependency metadata must not be shipped"
                )
            archive.extractall(directory, filter="data")
        root = Path(directory) / "toscan"
        modules = [
            "deploy/node1/receive-uptime.mjs",
            "deploy/node1/edge.mjs",
            "services/query/dist/db.js",
        ]
        code = ";".join(
            f"await import({json.dumps((root / name).as_uri())})" for name in modules
        )
        subprocess.run(["node", "--input-type=module", "-e", code], check=True)
    print("Extracted release dependency check PASS")


if __name__ == "__main__":
    main()
