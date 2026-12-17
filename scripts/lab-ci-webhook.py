#!/usr/bin/env python3
"""Route signed GitHub workflow_run events to the release agent or owner outbox."""
import hashlib
import hmac
import json
import os
import queue
import re
import subprocess
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import NamedTuple

MAX_BODY = 1024 * 1024
TARGET = f"gui/{os.getuid()}/com.amadeus.lab-auto-release"
WAKE = queue.Queue(maxsize=1)
SEEN = deque(maxlen=512)


class Delivery(NamedTuple):
    run_id: int
    attempt: int
    sha: str
    conclusion: str


def classify(body, signature, event, key):
    expected = "sha256=" + hmac.new(key, body, hashlib.sha256).hexdigest()
    if not signature.isascii() or not hmac.compare_digest(expected, signature):
        return 403, None
    try:
        data = json.loads(body)
        if data["repository"]["full_name"] != "ChristmasFox/amadeus-home":
            return 403, None
        if event == "ping":
            return 200, None
        if event != "workflow_run" or data["action"] != "completed":
            return 204, None
        run = data["workflow_run"]
        if (run["workflow_id"] != 385519791 or run["head_branch"] != "main"
                or run["event"] != "push" or run["conclusion"] not in ("success", "failure", "timed_out")
                or run["head_repository"]["id"] != data["repository"]["id"]):
            return 204, None
        if (not re.fullmatch("[a-f0-9]{40}", run["head_sha"])
                or any(type(n) is not int or n <= 0 for n in (run["id"], run["run_attempt"]))):
            return 400, None
        return 202, Delivery(run["id"], run["run_attempt"], run["head_sha"], run["conclusion"])
    except (KeyError, TypeError, ValueError, RecursionError):
        return 400, None


def notify_owner(delivery):
    reason = "超时" if delivery.conclusion == "timed_out" else "失败"
    link = f"https://github.com/ChristmasFox/amadeus-home/actions/runs/{delivery.run_id}/attempts/{delivery.attempt}"
    subprocess.run([
        "bash", str(Path(__file__).with_name("notify-owner.sh")), "--strict",
        "--remote-machine", "nyannyan", "--outbox-dir", "/DATA/AppData/openclaw/notifications",
        "--event-key", f"lab-ci:{delivery.run_id}:{delivery.attempt}", "--source", "amadeus-release",
        "--headline", f"世界线偏移 · Lab CI {reason}",
        "--summary", f"main 的提交 {delivery.sha[:12]} 回归测试{reason}，本次未启动部署。\n{link}",
        "--severity", "error", "--significance", "major", "--theme", "worldline_divergence",
    ], check=True, timeout=5, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def dispatch(delivery):
    identity = (delivery.run_id, delivery.attempt)
    if identity in SEEN:
        return 202
    if delivery.conclusion == "success":
        try:
            WAKE.put_nowait(True)
        except queue.Full:
            pass  # A queued wakeup already fetches the newest main.
    else:
        try:
            notify_owner(delivery)
        except (OSError, subprocess.SubprocessError):
            print(f"LAB_WEBHOOK=alert_failed run={delivery.run_id} attempt={delivery.attempt}", flush=True)
            return 503
    SEEN.append(identity)
    print(f"LAB_WEBHOOK=accepted run={delivery.run_id} attempt={delivery.attempt} result={delivery.conclusion}", flush=True)
    return 202


def worker():
    while True:
        WAKE.get()
        # Preserve a wakeup received during a previous build. Never interrupt it.
        try:
            while True:
                info = subprocess.check_output(["launchctl", "print", TARGET], text=True, timeout=10)
                if "state = running" not in info:
                    break
                time.sleep(5)
            subprocess.run(["launchctl", "kickstart", TARGET], check=True, timeout=15)
            print("LAB_WEBHOOK=woke_release", flush=True)
        except (OSError, subprocess.SubprocessError):
            print("LAB_WEBHOOK=wakeup_failed", flush=True)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/hooks/lab-ci" or self.headers.get("Transfer-Encoding"):
            return self.send_error(400)
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return self.send_error(400)
        if not 0 < size <= MAX_BODY:
            return self.send_error(413)
        code, delivery = classify(self.rfile.read(size), self.headers.get("X-Hub-Signature-256", ""),
                                  self.headers.get("X-GitHub-Event"), self.server.key)
        self.send_response(dispatch(delivery) if delivery else code)
        self.send_header("Content-Length", "0")
        self.end_headers()


class Server(HTTPServer):
    def verify_request(self, request, address):
        request.settimeout(8)
        return address[0] == os.environ["LAB_GATEWAY_PEER"]


if __name__ == "__main__":
    with Server((os.environ["LAB_HOOK_BIND"], 18941), Handler) as server:
        server.key = Path(os.environ["LAB_HOOK_KEY"]).read_bytes().strip()
        if len(server.key) < 32:
            raise ValueError("missing webhook secret")
        threading.Thread(target=worker, daemon=True).start()
        while True:
            server.handle_request()
