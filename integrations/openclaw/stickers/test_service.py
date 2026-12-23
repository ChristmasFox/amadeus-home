import http.client
import json
import subprocess
import tempfile
import threading
import unittest
from http.server import HTTPServer
from pathlib import Path
from unittest.mock import patch

from service import Workshop, MAX_SOURCE


class Protocol(unittest.TestCase):
    def setUp(self):
        server = HTTPServer(("127.0.0.1", 0), Workshop)
        server.auth = b"Bearer test"
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.metrics = server.metrics = Path(directory.name) / "metrics.jsonl"
        self.port = server.server_port
        threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

    def post(self, body, **headers):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        self.addCleanup(conn.close)
        conn.request("POST", "/v1/render", body, {"Authorization": "Bearer test", **headers})
        return conn.getresponse()

    def test_auth_and_bounds(self):
        self.assertEqual(self.post(b"", Authorization="").status, 401)
        self.assertEqual(self.post(b"", **{"Content-Length": str(MAX_SOURCE + 4097)}).status, 413)
        for header in ({"path": "/tmp"}, {"text": "字" * 33}, {"animated": 1}, {"style": "other"},
                       {"font": "../font"}, {"fontSize": 500}, {"tilt": True}, {"shadow": 1},
                       {"outlineColor": "red"}, {"curve": -100}):
            self.assertEqual(self.post(json.dumps(header).encode() + b"\nx").status, 400)
        self.assertEqual(self.post(b"{}\ninvalid").status, 422)
        self.assertEqual([(r["kind"], r["result"]) for r in self.records()], [("render", "failed")])

    def records(self):
        rows = [json.loads(line) for line in self.metrics.read_text().splitlines()]
        for row in rows:
            self.assertEqual(set(row), {"ts", "kind", "result", "ms"})
            self.assertIsInstance(row["ms"], int)
            self.assertGreaterEqual(row["ms"], 0)
            self.assertGreater(row["ts"], 0)
        return rows

    def test_complex_background_records_inference_and_render_separately(self):
        from PIL import Image
        from test_render import encode
        source = encode(Image.linear_gradient("L").convert("RGBA"))
        response = self.post(b"{}\n" + source)
        self.assertEqual(response.status, 200)
        mask, render = self.records()
        self.assertEqual(mask["kind"], "isnet")
        self.assertIn(mask["result"], ("ok", "empty"))
        self.assertEqual((render["kind"], render["result"]), ("render", "ok"))

    def test_metrics_rotate_filter_and_fail_open(self):
        self.metrics.write_bytes(b"x" * (1024 * 1024))
        with patch("service.subprocess.run", side_effect=subprocess.TimeoutExpired(
                "render", 15, stderr=b"private text\nisnet failed 123\nisnet unknown 123\n")):
            self.assertEqual(self.post(b"{}\nx").status, 504)
        self.assertTrue(self.metrics.with_name("metrics.jsonl.1").exists())
        self.assertEqual(self.metrics.stat().st_mode & 0o777, 0o600)
        self.assertEqual([(r["kind"], r["result"]) for r in self.records()],
                         [("isnet", "failed"), ("render", "timeout")])
        self.metrics.unlink()
        self.metrics.mkdir()
        self.assertEqual(self.post(b"{}\nx").status, 422)

    def test_proof_and_render(self):
        from PIL import Image
        from test_render import encode
        image = encode(Image.new("RGBA", (64, 64), "orange"))
        header = {"text": "测试", "keepBackground": True, "proofs": True}
        response = self.post(json.dumps(header).encode() + b"\n" + image)
        self.assertEqual(response.status, 200)
        proof = json.loads(response.read())
        self.assertEqual(len(proof["items"]), 6)
        header.update(proof["choices"][0], proofs=False)
        result = self.post(json.dumps(header).encode() + b"\n" + image)
        self.assertEqual(result.status, 200)
        self.assertEqual(result.read()[8:12], b"WEBP")
        self.assertEqual([(r["kind"], r["result"]) for r in self.records()], [("render", "ok")] * 2)


if __name__ == "__main__":
    unittest.main()
