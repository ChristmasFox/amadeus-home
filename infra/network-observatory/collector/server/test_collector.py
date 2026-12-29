import concurrent.futures
import http.client
import json
import secrets
import tempfile
import threading
import unittest
from pathlib import Path

from collector import Failure, Listener, Store, MAX_BODY, PAIR_SECONDS, SAMPLE_SECONDS


class TestCollector(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = Path(tmp.name) / "data.sqlite3"
        self.now = 1000
        self.store = Store(self.db, clock=lambda: self.now)
        self.key = secrets.token_hex(32)
        self.admin = secrets.token_hex(32)
        self.me = {"personId": "person:test-one"}
        self.other = {"personId": "person:test-two"}
        self.public = self.listen(None)
        self.private = self.listen(self.admin)

    def listen(self, token):
        server = Listener(("127.0.0.1", 0), self.store, token, monotonic=lambda: self.now)
        worker = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        worker.start()
        self.addCleanup(server.server_close)
        self.addCleanup(worker.join)
        self.addCleanup(server.shutdown)
        return server

    def post(self, path, body=None, expected=200, *, key=None, server=None):
        private = path.startswith("/internal/")
        server = server or (self.private if private else self.public)
        if key is None:
            key = self.admin if private else self.key
        if body is None:
            body = {}
        raw = body if isinstance(body, bytes) else json.dumps(body).encode()
        client = http.client.HTTPConnection(*server.server_address, timeout=4)
        try:
            client.request("POST", path, raw,
                           {"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
            response = client.getresponse()
            data = json.loads(response.read())
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            self.assertEqual(response.status, expected, data)
            return data
        finally:
            client.close()

    def claim(self):
        code = self.post("/v1/pair")["code"]
        self.assertRegex(code, r"^[A-Z0-9]{4}-[A-Z0-9]{4}$")
        claim = self.post("/internal/claim", dict(self.me, code=code))
        self.assertRegex(claim["challenge"], "^[0-9]{6}$")
        return code, claim

    def bind(self):
        _, claim = self.claim()
        self.assertEqual(self.post("/v1/confirm", {"challenge": claim["challenge"], "accept": True}),
                         {"state": "bound"})

    def test_consent_and_revocation(self):
        data = {"metrics": {"cpu_busy_percent": 55.4, "game_id": 1.0, "gpu_power_watts": 100}}
        self.assertEqual(self.post("/v1/status"), {"state": "unbound"})
        code, claim = self.claim()
        self.assertEqual(self.post("/v1/pair"), claim)
        self.assertEqual(self.post("/v1/status"), claim)
        self.assertEqual(self.post("/internal/claim", dict(self.me, code=code)), claim)
        self.post("/v1/push", data, 409)
        self.post("/internal/claim", dict(self.other, code=code), 404)
        confirm = {"challenge": claim["challenge"], "accept": True}
        self.post("/v1/confirm", confirm, 409, key=secrets.token_hex(32))
        self.post("/v1/confirm", confirm)
        self.post("/v1/confirm", confirm, 409)
        self.assertEqual(self.post("/internal/query", self.me), {"state": "bound"})
        self.assertEqual(self.post("/v1/pair"), {"state": "bound"})
        self.post("/v1/push", data)
        self.post("/v1/push", data, 429)
        self.now += 5
        self.assertEqual(self.post("/internal/query", self.me), dict(data, ageSeconds=5, state="bound", gameTitle="PUBG · 绝地求生"))
        self.assertEqual(self.post("/internal/query", self.other), {"state": "unbound"})
        self.post("/internal/revoke", self.other)
        self.assertEqual(self.post("/v1/status"), {"state": "bound"})
        self.post("/internal/revoke", self.me)
        self.post("/v1/push", data, 409)
        self.assertEqual(self.post("/v1/status"), {"state": "unbound"})

    def test_expiry_rejection_and_wrong_challenge(self):
        code, claim = self.claim()
        wrong = f"{(int(claim['challenge']) + 1) % 1000000:06d}"
        self.post("/v1/confirm", {"challenge": wrong, "accept": True}, 409)
        rejected = self.post("/v1/confirm", {"challenge": claim["challenge"], "accept": False})
        self.assertEqual(rejected["state"], "pending")
        self.assertNotEqual(code, rejected["code"])
        self.post("/internal/claim", dict(self.me, code=code), 404)
        self.assertEqual(self.post("/internal/query", self.me), {"state": "unbound"})
        code, claim = self.claim()
        self.now += PAIR_SECONDS
        self.post("/v1/confirm", {"challenge": claim["challenge"], "accept": True}, 409)
        self.post("/internal/claim", dict(self.me, code=code), 404)
        self.assertEqual(self.post("/v1/status"), {"state": "unbound"})

    def test_one_device_and_reset(self):
        self.bind()
        second = secrets.token_hex(32)
        code = self.post("/v1/pair", key=second)["code"]
        self.post("/internal/claim", dict(self.me, code=code), 409)
        self.post("/v1/reset", key=second)
        self.assertEqual(self.post("/internal/query", self.me), {"state": "bound"})
        self.post("/v1/reset")
        self.assertEqual(self.post("/internal/query", self.me), {"state": "unbound"})

    def test_restart_retains_identity_and_expires_data(self):
        self.bind()
        self.post("/v1/push", {"metrics": {"present_fps": 144}})
        raw = self.db.read_bytes()
        for field in (self.key, self.admin, self.me["personId"]):
            self.assertNotIn(field.encode(), raw)
        self.now += SAMPLE_SECONDS + 1
        restored = Store(self.db, clock=lambda: self.now)
        self.assertEqual(restored.run("/internal/query", self.me), {"state": "bound"})

    def test_validation(self):
        self.bind()
        for value in ({"cpu_busy_percent": True}, {}, {"cpu_busy_percent": 101},
                      {"cpu_busy_percent": float("nan")}, {"game_id": 999},
                      {"cpu_busy_percent": -1.0}, {"gpu_busy_percent": float("inf")},
                      {"process": "secret"}, {"gpu_fan_rpm": [0]}, {"game_id": 1.5}):
            self.post("/v1/push", {"metrics": value}, 400)
        self.post("/v1/push", b'{"metrics":{},"metrics":{"cpu_busy_percent":5}}', 400)
        self.post("/v1/push", b"x" * (MAX_BODY + 1), 413)
        self.post("/v1/status", self.me, 400)
        self.post("/internal/query", dict(self.me, target="someone"), 400)
        self.post("/internal/query", {"personId": " "}, 400)
        self.post("/internal/query", {"personId": "bad\x00value"}, 400)
        self.post("/v1/push", {"metrics": {"present_fps": 60.5}})

    def test_isolation_and_limits(self):
        self.post("/v1/status", expected=404, server=self.private)
        self.post("/internal/query", self.me, 404, server=self.public)
        self.post("/v1/status", expected=401, key="not-a-device")
        self.post("/internal/query", self.me, 401, key=self.key)
        for _ in range(8):
            self.post("/internal/claim", dict(self.me, code="0000-0000"), 404)
        self.post("/internal/claim", dict(self.me, code="0000-0000"), 429)
        self.post("/internal/claim", dict(self.other, code="0000-0000"), 404)
        self.now += 60
        self.post("/internal/claim", dict(self.me, code="0000-0000"), 404)

    def test_concurrent_claim_has_one_winner(self):
        code = self.post("/v1/pair")["code"]
        def claim(person):
            try:
                self.store.run("/internal/claim", dict(person, code=code))
                return 200
            except Failure as error:
                return error.status
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            self.assertEqual(sorted(pool.map(claim, [self.me, self.other])), [200, 404])


if __name__ == "__main__":
    unittest.main()
