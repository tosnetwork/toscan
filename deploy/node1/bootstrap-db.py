#!/usr/bin/env python3
"""Root-only one-time DB setup. Secrets go to a 0600 file, never stdout/argv."""

import os
import secrets
import subprocess
from pathlib import Path


def main() -> None:
    if os.geteuid() != 0:
        raise SystemExit("root required on the deployment host")
    path = Path("/etc/toscan/query.env")
    if path.exists():
        raise SystemExit(
            "query.env exists: refuse credential rotation; use the recovery runbook"
        )
    # Check names before creating secrets. Never adopt an unrelated database/role.
    query = "SELECT EXISTS(SELECT FROM pg_roles WHERE rolname='toscan') OR EXISTS(SELECT FROM pg_database WHERE datname='toscan');"
    result = subprocess.run(
        ["runuser", "-u", "postgres", "--", "psql", "-p", "18080", "-At", "-c", query],
        check=True,
        capture_output=True,
        text=True,
    )
    if result.stdout.strip() != "f":
        raise SystemExit("database or role exists: inspect before continuing")
    password = secrets.token_hex(32)
    env = (
        f"DATABASE_URL=postgresql://toscan:{password}@127.0.0.1:18080/toscan\n"
        + """NODE_OPTIONS=--max-old-space-size=384
QUERY_HOST=127.0.0.1
QUERY_PORT=18082
TOS_RPC_UPSTREAM=http://127.0.0.1:8081
TOS_SOURCE_EXPLORER=http://127.0.0.1:18081
QUERY_DB_POOL_SIZE=5
QUERY_PROJECT_BATCH=2
QUERY_POLL_MS=2000
QUERY_ASSET_SCAN_BATCH=2
QUERY_CONTRACT_SYNC_MS=60000
QUERY_RPC_REQUESTS_PER_SECOND=5
QUERY_READY_MAX_LAG=4
QUERY_READY_MAX_STALE_SECONDS=90
QUERY_GLOBAL_CONFIG=/opt/toscan/network/global.config.json
QUERY_LITE_CLIENT=/opt/toscan/tools/lite-client
QUERY_DHT_RESOLVE=/opt/toscan/tools/dht-resolve
QUERY_DHT_PORT=18084
QUERY_GEO_CITY_DATABASE=/var/lib/toscan-geo/city.mmdb
QUERY_GEO_ASN_DATABASE=/var/lib/toscan-geo/asn.mmdb
"""
    )
    # Save first so an interrupted role creation always has its original password.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as file:
        file.write(env)
        file.flush()
        os.fsync(file.fileno())
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)
    sql = f"SET log_statement = 'none'; SET log_min_error_statement = 'panic'; CREATE ROLE toscan LOGIN PASSWORD '{password}'; CREATE DATABASE toscan OWNER toscan; REVOKE ALL ON DATABASE toscan FROM PUBLIC;\n"
    result = subprocess.run(
        [
            "runuser",
            "-u",
            "postgres",
            "--",
            "psql",
            "-p",
            "18080",
            "-v",
            "ON_ERROR_STOP=1",
        ],
        check=False,
        input=sql,
        capture_output=True,
        text=True,
    )
    if result.returncode:
        raise SystemExit(
            "database setup failed; saved credentials retained, inspect role/database before recovery"
        )
    print("Database initialized; credentials saved without display")


if __name__ == "__main__":
    main()
