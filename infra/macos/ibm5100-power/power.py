"""Loopback-only power control for one configured Windows host."""

import base64
import hmac
import ipaddress
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import stat
import subprocess
import threading
import time
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path.home() / "Library/Application Support/Amadeus/ibm5100-power"
SSH = [
    "/usr/bin/ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", "ConnectTimeout=4", "-o", "ClearAllForwardings=yes", "IBM-5100",
]
SHUTDOWN = """
$ErrorActionPreference = 'Stop'
if ((hostname.exe) -cne 'IBM-5100') { exit 2 }
shutdown.exe /s /t 0
exit $LASTEXITCODE
"""
LOCK = threading.Lock()


def private_value(name, pattern):
    with (ROOT / name).open("r", encoding="ascii") as f:
        info = os.fstat(f.fileno())
        if info.st_uid != os.getuid() or info.st_mode & 0o077 or not stat.S_ISREG(info.st_mode):
            raise PermissionError("unsafe file permissions")
        value = f.read(128).strip()
        if f.read(1) or not re.fullmatch(pattern, value):
            raise ValueError("invalid power service configuration")
        return value


def wake(mac):
    result = subprocess.run(SSH + ["hostname"], stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=6)
    if result.returncode == 0:
        return "already_online" if result.stdout.strip() == b"IBM-5100" else "unavailable"
    output = subprocess.check_output(["/sbin/ifconfig", "en0"], text=True, timeout=2)
    rows = re.findall(r"^\s*inet ([\d.]+) netmask (0x[\da-f]+) broadcast ([\d.]+)", output, re.M)
    (address, mask, broadcast), = rows
    netmask = str(ipaddress.IPv4Address(int(mask, 16)))
    network = ipaddress.IPv4Network((address, netmask), strict=False)
    if not network.is_private or network.prefixlen not in range(8, 31) or str(network.broadcast_address) != broadcast:
        return "unavailable"
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        sock.bind((address, 0))
        sock.sendto(b"\xff" * 6 + mac * 16, (broadcast, 9))
    return "wake_sent"


def shutdown():
    encoded = base64.b64encode(SHUTDOWN.encode("utf-16le")).decode("ascii")
    command = "powershell.exe -NoProfile -NonInteractive -EncodedCommand " + encoded
    result = subprocess.run(SSH + [command], stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=8)
    return "shutdown_requested" if result.returncode == 0 else "unavailable"


def dispatch(path, request_id, timestamp):
    with closing(sqlite3.connect(ROOT / "audit.sqlite3", timeout=1)) as db:
        with db:
            db.execute("BEGIN IMMEDIATE")
            now = int(time.time())
            if abs(now - int(timestamp)) > 30:
                return "unavailable"
            db.execute("DELETE FROM requests WHERE created < ?", (now - 90 * 86400,))
            added = db.execute("INSERT OR IGNORE INTO requests VALUES (?, ?, ?, 'pending')",
                               (request_id, now, path))
            if not added.rowcount:
                return "duplicate"
            recent = db.execute("SELECT 1 FROM requests WHERE id != ? AND created >= ? AND result != 'busy'",
                                (request_id, now - 30)).fetchone()
            if recent or LOCK.locked():
                db.execute("UPDATE requests SET result='busy' WHERE id=?", (request_id,))
                return "busy"
        with LOCK:
            try:
                status = wake(MAC) if path == "/v1/wake" else shutdown()
            except (OSError, ValueError, subprocess.SubprocessError):
                status = "unavailable"
            with db:
                db.execute("UPDATE requests SET result=? WHERE id=?", (status, request_id))
            return status


class Handler(BaseHTTPRequestHandler):
    timeout = 3

    def log_message(self, *args):
        pass

    def do_POST(self):
        if (self.path not in ("/v1/wake", "/v1/shutdown") or self.headers.get("Transfer-Encoding")
                or self.headers.get_all("Content-Length", ["0"]) != ["0"]):
            return self.reply(400, "unavailable")
        fields = ("X-Timestamp", "X-Request-Id", "X-Signature")
        if any(len(self.headers.get_all(key, [])) != 1 for key in fields):
            return self.reply(403, "unavailable")
        stamp, rid, signature = (self.headers[key] for key in fields)
        if (not re.fullmatch("[0-9]{10}", stamp) or abs(time.time() - int(stamp)) > 30
                or not re.fullmatch("[a-f0-9]{64}", rid) or not re.fullmatch("[a-f0-9]{64}", signature)):
            return self.reply(403, "unavailable")
        message = f"{stamp}\n{rid}\n{self.path}".encode("ascii")
        if not hmac.compare_digest(hmac.digest(KEY, message, "sha256").hex(), signature):
            return self.reply(403, "unavailable")
        try:
            status = dispatch(self.path, rid, stamp)
        except sqlite3.Error:
            status = "unavailable"
        self.reply(200, status)

    def reply(self, code, status):
        body = json.dumps({"status": status}).encode("ascii")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    os.umask(0o077)
    folder = ROOT.stat()
    if folder.st_uid != os.getuid() or folder.st_mode & 0o077:
        raise PermissionError("unsafe power service directory")
    KEY = private_value("key", "[a-f0-9]{64}").encode("ascii")
    MAC = bytes.fromhex(private_value("mac", "[a-fA-F0-9]{12}"))
    if MAC[0] & 1 or not any(MAC):
        raise ValueError("expected unicast address")
    with closing(sqlite3.connect(ROOT / "audit.sqlite3")) as db:
        db.execute("CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, created INTEGER, path TEXT, result TEXT)")
    loopback = socket.gethostbyname("localhost")
    if not ipaddress.ip_address(loopback).is_loopback:
        raise ValueError("expected loopback")
    ThreadingHTTPServer((loopback, 18816), Handler).serve_forever()
