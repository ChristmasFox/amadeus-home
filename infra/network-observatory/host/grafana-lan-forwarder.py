#!/usr/bin/env python3
"""TCP pass-through from one M204 LAN address to loopback Grafana."""

from __future__ import annotations

import ipaddress
import json
import logging
import socket
import socketserver
import sys
import threading
from pathlib import Path
from typing import Any


LOG = logging.getLogger("ano-grafana-lan-forwarder")


def copy_stream(source: socket.socket, destination: socket.socket) -> None:
    try:
        while True:
            chunk = source.recv(65536)
            if not chunk:
                break
            destination.sendall(chunk)
    except OSError:
        pass
    finally:
        try:
            destination.shutdown(socket.SHUT_WR)
        except OSError:
            pass


class ForwardHandler(socketserver.BaseRequestHandler):
    def handle(self) -> None:
        server = self.server
        try:
            upstream = socket.create_connection(
                (server.upstream_address, server.upstream_port), timeout=5
            )
        except OSError as exc:
            LOG.warning("Grafana loopback connection failed: %s", exc)
            return

        with upstream:
            upstream.settimeout(None)
            client_to_upstream = threading.Thread(
                target=copy_stream,
                args=(self.request, upstream),
                daemon=True,
            )
            client_to_upstream.start()
            copy_stream(upstream, self.request)
            client_to_upstream.join(timeout=1)


class ForwardServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True
    request_queue_size = 64

    def __init__(self, address: tuple[str, int], config: dict[str, Any]):
        self.upstream_address = config["upstream_address"]
        self.upstream_port = config["upstream_port"]
        self._client_slots = threading.BoundedSemaphore(64)
        super().__init__(address, ForwardHandler)

    def process_request(self, request: socket.socket, client_address: Any) -> None:
        if not self._client_slots.acquire(blocking=False):
            request.close()
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self._client_slots.release()
            raise

    def process_request_thread(self, request: socket.socket, client_address: Any) -> None:
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._client_slots.release()


def read_config(path: Path) -> dict[str, Any]:
    with path.open(encoding="utf-8") as source:
        config = json.load(source)

    bind_address = ipaddress.ip_address(config["bind_address"])
    upstream_address = ipaddress.ip_address(config["upstream_address"])
    if not isinstance(bind_address, ipaddress.IPv4Address) or not bind_address.is_private:
        raise ValueError("LAN bind address must be a private IPv4 address")
    if (
        bind_address.is_unspecified
        or bind_address.is_reserved
        or bind_address.is_loopback
        or bind_address.is_link_local
        or bind_address.is_multicast
    ):
        raise ValueError("LAN bind address must be a routable private IPv4 address")
    if not upstream_address.is_loopback:
        raise ValueError("Grafana upstream must remain on loopback")
    for key in ("bind_port", "upstream_port"):
        port = int(config[key])
        if not 1 <= port <= 65535:
            raise ValueError(f"invalid {key}")
        config[key] = port

    config["bind_address"] = str(bind_address)
    config["upstream_address"] = str(upstream_address)
    return config


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: grafana-lan-forwarder.py CONFIG.json", file=sys.stderr)
        return 2

    try:
        config = read_config(Path(sys.argv[1]))
    except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
        print(f"invalid forwarder configuration: {exc}", file=sys.stderr)
        return 2

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        with ForwardServer(
            (config["bind_address"], config["bind_port"]), config
        ) as server:
            LOG.info(
                "listening on %s:%s; forwarding TLS to loopback Grafana %s:%s",
                config["bind_address"],
                config["bind_port"],
                config["upstream_address"],
                config["upstream_port"],
            )
            server.serve_forever(poll_interval=0.5)
    except OSError as exc:
        LOG.error("could not bind LAN forwarder: %s", exc)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
