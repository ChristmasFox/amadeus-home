import hmac
import json
import re
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MAX_SOURCE = 16 * 1024 * 1024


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
        try:
            result = subprocess.run(
                [sys.executable, "-I", str(ROOT / "render.py")], input=body,
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=45 if animated else 15,
            )
        except subprocess.TimeoutExpired:
            return self.reply(504)
        if result.returncode or not 0 < len(result.stdout) <= limit:
            return self.reply(422)
        self.reply(200, result.stdout)


if __name__ == "__main__":
    token = (ROOT.parents[1] / "token").read_bytes().strip()
    if len(token) != 64:
        raise SystemExit("Invalid workshop credential")
    with HTTPServer(("127.0.0.1", 18796), Workshop) as server:
        server.auth = b"Bearer " + token
        server.serve_forever()
