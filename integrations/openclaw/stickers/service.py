import hmac
import json
import os
import re
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MAX_SOURCE = 16 * 1024 * 1024


def record(path, kind, result, ms):
    if path is None:
        return
    line = json.dumps(dict(ts=time.time(), kind=kind, result=result, ms=ms)) + "\n"
    try:
        if path.exists() and path.lstat().st_size + len(line) > 1024 * 1024:
            path.replace(path.with_name(path.name + ".1"))
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        try:
            os.write(fd, line.encode())
        finally:
            os.close(fd)
    except OSError:
        pass


class Workshop(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def setup(self):
        self.request.settimeout(5)
        super().setup()

    def reply(self, status, body=b""):
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def authorized(self):
        return hmac.compare_digest(self.headers.get("Authorization", "").encode(), self.server.auth)

    def do_GET(self):
        if not self.authorized():
            return self.reply(401)
        if self.path != "/v1/health":
            return self.reply(404)
        self.reply(200, b"ready")

    def do_POST(self):
        if not self.authorized():
            return self.reply(401)
        if self.path != "/v1/render":
            return self.reply(404)
        try:
            size = int(self.headers.get("Content-Length", ""))
            if self.headers.get("Transfer-Encoding") or not 0 < size <= MAX_SOURCE + 4096:
                return self.reply(413)
            body = self.rfile.read(size)
            header, sep, source = body.partition(b"\n")
            if len(body) != size or not sep or len(header) >= 4096 or not 0 < len(source) <= MAX_SOURCE:
                return self.reply(400)
            opts = json.loads(header.decode())
            flags = {"proofs", "animated", "keepBackground", "shadow"}
            colors = {"color", "outlineColor"}
            ranges = {"fontSize": (24, 100), "outlineWidth": (0, 10), "tilt": (-25, 25), "curve": (-48, 48)}
            if (not isinstance(opts, dict) or opts.keys() - flags - colors - ranges.keys() - {"text", "font", "style", "layout"}
                    or any(type(opts[k]) is not int or not lo <= opts[k] <= hi
                           for k, (lo, hi) in ranges.items() if k in opts)
                    or any(not isinstance(opts[k], str) or not re.fullmatch("#[0-9a-fA-F]{6}", opts[k])
                           for k in colors & opts.keys())
                    or not isinstance(opts.get("font", "auto"), str)
                    or not re.fullmatch("[a-z]{1,16}", opts.get("font", "auto"))
                    or any(type(opts[k]) is not bool for k in flags & opts.keys())
                    or not isinstance(opts.get("text", ""), str) or len(opts.get("text", "")) > 32
                    or opts.get("style", "auto") not in ("auto", "cute", "bold", "ink")
                    or opts.get("layout", "auto") not in ("auto", "top", "bottom", "left", "right")):
                return self.reply(400)
        except (ValueError, RecursionError):
            return self.reply(400)
        animated = opts.get("animated")
        limit = 3_000_000 if opts.get("proofs") else 500_000 if animated else 100_000
        output = b""
        started = time.monotonic()
        try:
            result = subprocess.run(
                [sys.executable, "-I", str(ROOT / "render.py")], input=body,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=45 if animated else 15,
            )
            diagnostics = result.stderr
            if not result.returncode and 0 < len(result.stdout) <= limit:
                output = result.stdout
            status = 200 if output else 422
        except subprocess.TimeoutExpired as error:
            diagnostics = error.stderr or b""
            status = 504
        except OSError:
            diagnostics = b""
            status = 503
        elapsed = round((time.monotonic() - started) * 1000)
        path = getattr(self.server, "metrics", None)
        for outcome, ms in re.findall(rb"(?m)^isnet (ok|failed|empty|timeout) ([0-9]{1,8})$", diagnostics):
            record(path, "isnet", outcome.decode(), int(ms))
        record(path, "render", {200: "ok", 504: "timeout"}.get(status, "failed"), elapsed)
        self.reply(status, output)


if __name__ == "__main__":
    token = (ROOT.parents[1] / "token").read_bytes().strip()
    if len(token) != 64:
        raise SystemExit("Invalid workshop credential")
    with HTTPServer(("127.0.0.1", 18796), Workshop) as server:
        server.auth = b"Bearer " + token
        server.metrics = ROOT.parents[1] / "metrics.jsonl"
        server.serve_forever()
