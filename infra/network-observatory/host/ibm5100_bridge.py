"""Fetch a single named LAN host for Alloy, which cannot resolve mDNS in Docker."""
from __future__ import annotations

import http.client
import http.server
import ipaddress
import re
import socket
import threading

HOST = "IBM-5100.local"
PORT = 19183
LIMIT = 32768
SAMPLE = re.compile(
    rb'ibm5100_[a-z0-9_]+(?:\{(?:source|target)="(?:hardware|sensors|gateway|internet|network)"\})? '
    rb'[0-9]+(?:\.[0-9]+)?'
)


def resolve(network):
    answers = socket.getaddrinfo(HOST, 19182, socket.AF_INET, socket.SOCK_STREAM)
    candidates = {ipaddress.IPv4Address(row[4][0]) for row in answers}
    valid = {ip for ip in candidates if ip in network.network and ip != network.ip
             and ip not in (network.network.network_address, network.network.broadcast_address)}
    if len(valid) != 1:
        raise ValueError("No unique LAN address")
    return str(valid.pop())


def validate(data):
    if not data or len(data) > LIMIT or not data.endswith(b"\n"):
        raise ValueError("Missing or oversize metrics")
    lines = data.splitlines()
    if len(lines) > 80 or any(not SAMPLE.fullmatch(line) for line in lines):
        raise ValueError("Unexpected metric format")
    if not any(line.startswith(b"ibm5100_cpu_busy_percent ") for line in lines):
        raise ValueError("Missing CPU reading")
    return data


def fetch(network):
    # Resolve each scrape using macOS's native cache. Never follow redirects,
    # use an HTTP proxy or accept a target supplied by the requester.
    conn = http.client.HTTPConnection(resolve(network), 19182, timeout=1.0)
    try:
        conn.request("GET", "/metrics", headers={"Connection": "close"})
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError("Exporter unavailable")
        return validate(response.read(LIMIT + 1))
    finally:
        conn.close()


class Metrics(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path != "/metrics":
            self.send_error(404)
            return
        try:
            data = fetch(self.server.network)
        except (ValueError, OSError, http.client.HTTPException):
            self.send_error(503)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)


class LocalServer(http.server.HTTPServer):
    request_queue_size = 4

    def get_request(self):
        sock, addr = super().get_request()
        sock.settimeout(2)
        return sock, addr

    def handle_error(self, request, client_address):
        # An offline PC or a timed-out scrape must not flood the relay log.
        pass


def start_bridge(bind_address, prefix_length):
    network = ipaddress.IPv4Interface(f"{bind_address}/{prefix_length}")
    if not network.ip.is_private or network.ip.is_loopback or prefix_length < 8:
        raise ValueError("Expected an IPv4 LAN interface")
    loopback = ipaddress.IPv4Address(socket.gethostbyname("localhost"))
    if not loopback.is_loopback:
        raise ValueError("Missing loopback address")
    server = LocalServer((str(loopback), PORT), Metrics)
    server.network = network
    threading.Thread(target=server.serve_forever, name="ibm5100", daemon=True).start()
    return server
