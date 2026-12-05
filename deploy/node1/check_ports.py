#!/usr/bin/env python3
"""Refuse explorer startup if a chosen TCP or UDP port is already occupied."""

import argparse
import errno
import socket
import sys
from contextlib import ExitStack

PORTS = {
    "database": [("database", "tcp", 18080)],
    "source": [("source", "tcp", 18081)],
    "query": [("query", "tcp", 18082), ("DHT client", "udp", 18084)],
    "edge": [("edge", "tcp", 18083)],
    "tunnel": [("tunnel metrics", "tcp", 18085)],
}


def check_ports(entries: list[tuple[str, str, int]]) -> None:
    # The probe relies on Linux bind rules: a wildcard bind conflicts with an
    # active listener on any address of the same port, and SO_REUSEADDR lets it
    # pass only sockets in TIME_WAIT (or bound, not yet listening, reuse
    # sockets). On BSD-derived kernels such as macOS, SO_REUSEADDR lets a
    # wildcard bind share a port with a specific-address listener, so a busy
    # port would be reported free. Refuse there rather than give a wrong answer.
    if not sys.platform.startswith("linux"):
        raise RuntimeError(
            f"port preflight relies on Linux bind-conflict rules and cannot judge ports reliably on {sys.platform}; run it on the Linux deployment host"
        )
    # Wildcard binds conservatively catch non-loopback listeners too. Check both
    # address families; IPV6_V6ONLY keeps our IPv6 probe separate from IPv4.
    # TCP reuse permits TIME_WAIT restart; a bound listening socket still refuses.
    # Never use SO_REUSEPORT or UDP reuse, which could hide a live listener.
    with ExitStack() as opened:
        for name, protocol, port in entries:
            kind = socket.SOCK_STREAM if protocol == "tcp" else socket.SOCK_DGRAM
            for family, address in (
                (socket.AF_INET, "0.0.0.0"),
                (socket.AF_INET6, "::"),
            ):
                try:
                    probe = opened.enter_context(socket.socket(family, kind))
                    if kind == socket.SOCK_STREAM:
                        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                    if family == socket.AF_INET6:
                        probe.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
                    probe.bind((address, port))
                except OSError as error:
                    if family == socket.AF_INET6 and error.errno in (
                        errno.EAFNOSUPPORT,
                        errno.EPROTONOSUPPORT,
                        errno.EADDRNOTAVAIL,
                    ):
                        continue  # No IPv6 listener can exist when IPv6 is disabled.
                    raise RuntimeError(
                        f"{name} {protocol.upper()} port {port} is already bound or unavailable: {error}; inspect the listener before continuing"
                    ) from error


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("service", choices=["all", *PORTS])
    args = parser.parse_args(argv)
    entries = (
        [entry for ports in PORTS.values() for entry in ports]
        if args.service == "all"
        else PORTS[args.service]
    )
    try:
        check_ports(entries)
    except RuntimeError as error:
        print(f"TOSCAN startup refused: {error}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
