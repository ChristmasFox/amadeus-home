import http.client
import json
import threading
import unittest
from http.server import HTTPServer

from service import Workshop, MAX_SOURCE


class Protocol(unittest.TestCase):
    def setUp(self):
        server = HTTPServer(("127.0.0.1", 0), Workshop)
        server.auth = b"Bearer test"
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


if __name__ == "__main__":
    unittest.main()
