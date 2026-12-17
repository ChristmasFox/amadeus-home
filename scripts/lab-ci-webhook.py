#!/usr/bin/env python3
"""Signed GitHub workflow_run wakeups. No request data is executed or logged."""
import hashlib
import hmac
import json
import os
import queue
import subprocess
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

MAX_BODY = 1024 * 1024
TARGET = f"gui/{os.getuid()}/com.amadeus.lab-auto-release"
WAKE = queue.Queue(maxsize=1)
SEEN = deque(maxlen=512)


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
                or run["event"] != "push" or run["conclusion"] != "success"
                or run["head_repository"]["id"] != data["repository"]["id"]):
            return 204, None
        return 202, (int(run["id"]), int(run["run_attempt"]))
    except (KeyError, TypeError, ValueError, RecursionError):
        return 400, None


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
        if delivery and delivery not in SEEN:
            SEEN.append(delivery)
            try:
                WAKE.put_nowait(True)
            except queue.Full:
                pass  # A queued wakeup already fetches the newest main.
            print(f"LAB_WEBHOOK=accepted run={delivery[0]} attempt={delivery[1]}", flush=True)
        self.send_response(code)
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
