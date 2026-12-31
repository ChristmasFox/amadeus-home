"""Loopback-only game and power control for one configured Windows host."""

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
import sys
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
READ_SLOT = threading.BoundedSemaphore(2)
GAMES = r'py -3.12 -I "%LOCALAPPDATA%\Amadeus\Games\games.py"'
GAME_PATH = re.compile(r"/v1/(launch|update|close|boost|boost_open|boost_pause|boost_exit|boost_status)/(0|[1-9][0-9]{0,9})")
STEAM_WAIT = {"steam_starting", "steam_login"}
DESKTOP_RESULTS = {"locked", "no_desktop", "not_installed", "busy", "unavailable"}
BOOST_RESULTS = {"obstructed", "unconfirmed", "game_running", "accelerated", "not_accelerated", "other_game", "needs_attention", "unsupported"}
GAME_RESULTS = {
    "update": STEAM_WAIT | {"update_requested", "updating", "manual_update", "no_update_pending", "game_running"},
    "launch": STEAM_WAIT | {"launch_requested", "running", "update_required", "updating"},
    "close": {"close_requested", "not_running", "ambiguous", "no_window"},
    "boost_open": BOOST_RESULTS | {"ready", "client_starting", "client_running"},
    "boost_pause": BOOST_RESULTS | {"paused", "already_paused", "pause_required", "target_not_confirmed", "client_not_running"},
    "boost_exit": BOOST_RESULTS | {"booster_exited", "paused_exit_unconfirmed", "pause_required", "client_not_running"},
    "boost": BOOST_RESULTS | {"boost_requested", "client_starting"},
    "boost_status": BOOST_RESULTS | {"boost_requested", "client_starting"},
}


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


def booster_request(action, app_id):
    operation = {"boost": "start", "boost_open": "open", "boost_pause": "pause", "boost_exit": "exit", "boost_status": "status"}[action]
    args = [sys.executable, "-I", "-B", str(ROOT / "windows" / "leigod.py"), str(app_id), operation]
    if operation == "start":
        args.append("--allow-time")
    result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=70)
    if result.returncode not in (0, 1) or len(result.stdout) > 512:
        return "unconfirmed"
    data = json.loads(result.stdout)
    status = data.get("status") if isinstance(data, dict) else None
    if operation == "status" and status == "client_not_running":
        return "not_accelerated"
    if operation == "open" and status == "detail_requested":
        return "ready"
    if status == "reset_unconfirmed":
        return "unconfirmed"
    return status if isinstance(status, str) else "unconfirmed"


def valid_target(action, app_id):
    minimum = 0 if action in ("boost_open", "boost_status", "boost_pause", "boost_exit") else 1
    return action in GAME_RESULTS and type(app_id) is int and minimum <= app_id < 2**32


def game_request(action, app_id=None):
    if valid_target(action, app_id):
        if action in ("boost_status", "boost", "boost_open", "boost_pause", "boost_exit"):
            status = booster_request(action, app_id)
            return status if status in DESKTOP_RESULTS | GAME_RESULTS[action] else "needs_attention"
        command = f"{GAMES} {action} {app_id}"
    elif action in ("steam", "list") and app_id is None:
        command = f"{GAMES} {action}"
    else:
        raise ValueError("invalid game operation")
    result = subprocess.run(SSH + [command], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=12 if app_id else 7)
    if result.returncode or len(result.stdout) > 1_000_000:
        raise ValueError("game service unavailable")
    data = json.loads(result.stdout)
    if not isinstance(data, dict):
        raise ValueError("invalid game response")
    if action == "steam":
        status = data.get("status")
        return status if isinstance(status, str) and status in STEAM_WAIT | {"ready"} else "unavailable"
    if app_id is not None:
        status = data.get("status")
        return status if isinstance(status, str) and status in DESKTOP_RESULTS | GAME_RESULTS[action] else "unavailable"
    games = data.get("games")
    if data.get("status") != "ok" or not isinstance(games, list):
        raise ValueError("invalid game list")
    fields = ("appId", "name", "state", "buildId", "downloaded", "total")
    if not all(isinstance(game, dict) for game in games):
        raise ValueError("invalid game")
    return {"status": "ok", "games": [{k: game[k] for k in fields if k in game} for game in games]}


def compatible(path, previous, result):
    if path.startswith(("/v1/boost_pause/", "/v1/boost_exit/")):
        target = path.rsplit("/", 1)[1]
        if previous == "/v1/close/" + target or (target == "0" and previous.startswith("/v1/close/")):
            return result in ("close_requested", "not_running")
        if path.startswith("/v1/boost_exit/") and previous == "/v1/boost_pause/" + target:
            return result in ("paused", "already_paused")
    if path.startswith("/v1/boost_pause/"):
        return previous == "/v1/wake" or previous in (path.replace("/boost_pause/", "/boost/"),
                                                       path.replace("/boost_pause/", "/boost_open/"))
    if path.startswith("/v1/boost/") and previous == path.replace("/boost/", "/boost_open/"):
        return result in ("ready", "accelerated")
    if previous == "/v1/wake" and result in ("wake_sent", "already_online"):
        return path.startswith(("/v1/boost/", "/v1/boost_open/", "/v1/launch/", "/v1/update/"))
    if previous.startswith("/v1/update/") and result in ("update_requested", "updating", "no_update_pending"):
        return path in (previous.replace("/update/", "/boost/"), previous.replace("/update/", "/boost_open/"),
                        previous.replace("/update/", "/launch/"))
    if path.startswith("/v1/boost/") and path == previous:
        return result == "client_starting"
    if path.startswith("/v1/launch/") and previous == path.replace("/launch/", "/boost/"):
        return result in ("accelerated", "boost_requested", "client_starting")
    if path.startswith("/v1/launch/") and previous == path.replace("/launch/", "/boost_open/"):
        return result in ("ready", "accelerated")
    return False


def dispatch(path, request_id, timestamp):
    game = GAME_PATH.fullmatch(path)
    if game:
        if game[1] == "boost_status" or not valid_target(game[1], int(game[2])):
            return "unavailable"
    elif path not in ("/v1/wake", "/v1/shutdown"):
        return "unavailable"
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
            recent = db.execute("SELECT path, result FROM requests WHERE id != ? AND created >= ? AND result != 'busy'",
                                (request_id, now - 30))
            if LOCK.locked() or any(not compatible(path, prior, result) for prior, result in recent):
                db.execute("UPDATE requests SET result='busy' WHERE id=?", (request_id,))
                return "busy"
        with LOCK:
            try:
                if game:
                    status = game_request(game[1], int(game[2]))
                elif path == "/v1/wake":
                    status = wake(MAC)
                else:
                    status = shutdown()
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
        game = GAME_PATH.fullmatch(self.path)
        if ((self.path not in ("/v1/wake", "/v1/shutdown", "/v1/games", "/v1/steam")
             and (not game or not valid_target(game[1], int(game[2])))) or self.headers.get("Transfer-Encoding")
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
        if self.path in ("/v1/games", "/v1/steam") or (game and game[1] == "boost_status"):
            if not READ_SLOT.acquire(blocking=False):
                return self.reply(200, "busy")
            try:
                if game:
                    data = game_request(game[1], int(game[2]))
                else:
                    data = game_request("steam" if self.path == "/v1/steam" else "list")
            except (OSError, ValueError, subprocess.SubprocessError):
                data = "unavailable"
            finally:
                READ_SLOT.release()
            return self.reply(200, data)
        try:
            status = dispatch(self.path, rid, stamp)
        except sqlite3.Error:
            status = "unavailable"
        self.reply(200, status)

    def reply(self, code, status):
        body = json.dumps(status if isinstance(status, dict) else {"status": status}).encode("ascii")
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
