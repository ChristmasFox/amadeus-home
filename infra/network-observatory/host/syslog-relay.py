#!/usr/bin/env python3
"""Source-filter router ingress before OrbStack's Docker port translation."""

from __future__ import annotations

import ipaddress
import json
import re
import socket
import socketserver
import syslog
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional
from zoneinfo import ZoneInfo


RFC3164_RE = re.compile(
    rb"^(?P<priority><\d{1,3}>)(?P<month>Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)"
    rb"[ ]+(?P<day>\d{1,2})[ ]+(?P<clock>\d{2}:\d{2}:\d{2})[ ]+(?P<body>.+)$",
    re.DOTALL,
)
SHANGHAI = ZoneInfo("Asia/Shanghai")
SEVERITY_NAMES = ("emergency", "alert", "critical", "error", "warning", "notice", "info", "debug")


def normalize_rfc3164(message: bytes, now: Optional[datetime] = None) -> Optional[bytes]:
    """Rewrite local-time RFC3164 as RFC5424 with an explicit Asia/Shanghai offset."""
    match = RFC3164_RE.fullmatch(message.strip())
    if match is None:
        return None
    priority = int(match.group("priority")[1:-1])
    if priority > 191:
        return None
    current = now.astimezone(SHANGHAI) if now else datetime.now(SHANGHAI)
    month = match.group("month").decode("ascii")
    day = int(match.group("day"))
    clock = match.group("clock").decode("ascii")
    candidates = []
    for year in (current.year - 1, current.year, current.year + 1):
        try:
            parsed = datetime.strptime(f"{year} {month} {day} {clock}", "%Y %b %d %H:%M:%S").replace(tzinfo=SHANGHAI)
        except ValueError:
            continue
        candidates.append(parsed)
    if not candidates:
        return None
    event_time = min(candidates, key=lambda value: abs((value - current).total_seconds()))
    body = match.group("body").decode("utf-8", errors="replace")
    body = body.replace("\x00", "").replace("\r", " ").replace("\n", " ")
    body = f"severity={SEVERITY_NAMES[priority % 8]} {body}"
    stamp = event_time.isoformat(timespec="seconds")
    return f"{match.group('priority').decode()}1 {stamp} immortalwrt router - - - {body}".encode("utf-8")


def is_router_source(peer: str, router_ip: str) -> bool:
    try:
        parsed = ipaddress.ip_address(peer.split("%", 1)[0])
        if isinstance(parsed, ipaddress.IPv6Address) and parsed.ipv4_mapped:
            parsed = parsed.ipv4_mapped
        return parsed == ipaddress.ip_address(router_ip)
    except ValueError:
        return False


class State:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.counts = {
            "syslog_accepted": 0,
            "syslog_rejected": 0,
            "syslog_parse_rejected": 0,
            "ingest_accepted": 0,
            "ingest_rejected": 0,
        }
        self.last_reject_log = 0.0

    def add(self, key: str) -> int:
        with self.lock:
            self.counts[key] += 1
            return self.counts[key]

    def snapshot(self) -> dict[str, int]:
        with self.lock:
            return dict(self.counts)

    def log_reject(self, message: str) -> None:
        now = time.monotonic()
        if now - self.last_reject_log >= 60:
            self.last_reject_log = now
            syslog.syslog(syslog.LOG_WARNING, message)


def pipe_bytes(source: socket.socket, destination: socket.socket) -> None:
    try:
        while True:
            block = source.recv(65536)
            if not block:
                break
            destination.sendall(block)
    except OSError:
        pass
    finally:
        try:
            destination.shutdown(socket.SHUT_WR)
        except OSError:
            pass


class BoundedTCPServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True
    request_queue_size = 16
    _slots = threading.BoundedSemaphore(16)

    def process_request(self, request, client_address):
        if not self._slots.acquire(blocking=False):
            request.close()
            STATE.add("ingest_rejected")
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self._slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._slots.release()


class TCPHandler(socketserver.BaseRequestHandler):
    def handle(self) -> None:
        peer = self.client_address[0].split("%", 1)[0]
        if not is_router_source(peer, ROUTER_IP):
            STATE.add("ingest_rejected")
            STATE.log_reject(f"ANO ingest TCP rejected source={peer}")
            return
        try:
            upstream = socket.create_connection(("127.0.0.1", INGEST_BACKEND_PORT), timeout=5)
            upstream.settimeout(180)
            self.request.settimeout(180)
        except OSError as exc:
            STATE.log_reject(f"ANO ingest backend unavailable: {type(exc).__name__}")
            return
        STATE.add("ingest_accepted")
        left = threading.Thread(target=pipe_bytes, args=(self.request, upstream), daemon=True)
        right = threading.Thread(target=pipe_bytes, args=(upstream, self.request), daemon=True)
        left.start()
        right.start()
        left.join(timeout=185)
        right.join(timeout=185)
        upstream.close()


class UDPRelay(socketserver.UDPServer):
    allow_reuse_address = False

    def __init__(self):
        super().__init__((HOST_IP, SYSLOG_LISTEN_PORT), UDPHandler)
        self.forwarder = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)


class UDPHandler(socketserver.DatagramRequestHandler):
    def handle(self) -> None:
        message = self.rfile.read(65536)
        peer = self.client_address[0].split("%", 1)[0]
        if not is_router_source(peer, ROUTER_IP) or not message or len(message) > 8192:
            STATE.add("syslog_rejected")
            STATE.log_reject(f"ANO Syslog UDP rejected source={peer}")
            return
        normalized = normalize_rfc3164(message)
        if normalized is None:
            STATE.add("syslog_rejected")
            STATE.add("syslog_parse_rejected")
            STATE.log_reject("ANO Syslog datagram was not valid RFC3164")
            return
        try:
            self.server.forwarder.sendto(normalized, ("127.0.0.1", SYSLOG_BACKEND_PORT))
            STATE.add("syslog_accepted")
        except OSError as exc:
            STATE.log_reject(f"ANO Syslog backend unavailable: {type(exc).__name__}")


def send_health() -> None:
    sender = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    while True:
        time.sleep(60)
        counts = STATE.snapshot()
        stamp = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
        line = (
            f"<134>1 {stamp} amadeus-m204 ano-syslog-relay - HEALTH - "
            "severity=info "
            f"syslog_accepted={counts['syslog_accepted']} "
            f"syslog_rejected={counts['syslog_rejected']} "
            f"syslog_parse_rejected={counts['syslog_parse_rejected']} "
            f"ingest_accepted={counts['ingest_accepted']} "
            f"ingest_rejected={counts['ingest_rejected']}"
        ).encode()
        try:
            sender.sendto(line, ("127.0.0.1", RELAY_HEALTH_BACKEND_PORT))
        except OSError:
            pass


def main() -> None:
    global HOST_IP, ROUTER_IP, SYSLOG_LISTEN_PORT, SYSLOG_BACKEND_PORT, INGEST_LISTEN_PORT, INGEST_BACKEND_PORT, RELAY_HEALTH_BACKEND_PORT, STATE
    if len(sys.argv) != 2:
        raise SystemExit("usage: syslog-relay.py runtime-config.json")
    config = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    HOST_IP = str(ipaddress.ip_address(config["host_address"]))
    ROUTER_IP = str(ipaddress.ip_address(config["router_address"]))
    if ":" in HOST_IP or ":" in ROUTER_IP:
        raise SystemExit("this candidate relay currently requires IPv4")
    SYSLOG_LISTEN_PORT = int(config.get("syslog_listen_port", 5514))
    SYSLOG_BACKEND_PORT = int(config.get("syslog_backend_port", 15514))
    INGEST_LISTEN_PORT = int(config.get("ingest_listen_port", 8443))
    INGEST_BACKEND_PORT = int(config.get("ingest_backend_port", 18444))
    RELAY_HEALTH_BACKEND_PORT = int(config.get("relay_health_backend_port", 15515))
    STATE = State()

    udp = UDPRelay()
    tcp = BoundedTCPServer((HOST_IP, INGEST_LISTEN_PORT), TCPHandler)
    threading.Thread(target=udp.serve_forever, name="ano-syslog-udp", daemon=True).start()
    threading.Thread(target=tcp.serve_forever, name="ano-ingest-tcp", daemon=True).start()
    threading.Thread(target=send_health, name="ano-relay-health", daemon=True).start()
    syslog.openlog("ano-ingress-relay", syslog.LOG_PID, syslog.LOG_DAEMON)
    syslog.syslog(syslog.LOG_NOTICE, f"listening on {HOST_IP}:{SYSLOG_LISTEN_PORT}/udp and {HOST_IP}:{INGEST_LISTEN_PORT}/tcp; source={ROUTER_IP}")
    threading.Event().wait()


STATE = State()
HOST_IP = "127.0.0.1"
ROUTER_IP = "127.0.0.1"
SYSLOG_LISTEN_PORT = 5514
SYSLOG_BACKEND_PORT = 15514
INGEST_LISTEN_PORT = 8443
INGEST_BACKEND_PORT = 18444
RELAY_HEALTH_BACKEND_PORT = 15515


if __name__ == "__main__":
    main()
