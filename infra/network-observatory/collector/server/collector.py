"""M204 collector. Only the /v1 listener belongs behind the HTTPS relay."""
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PAIR_SECONDS = 600
SAMPLE_SECONDS = 600
MAX_BODY = 4096
PUBLIC = {"/v1/pair", "/v1/status", "/v1/confirm", "/v1/push", "/v1/reset"}
PRIVATE = {"/internal/claim", "/internal/query", "/internal/revoke"}
ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
CATALOG = Path(__file__).resolve().parent.parent.parent / "ibm5100" / "games.json"

LIMITS = {
    "cpu_busy_percent": 100, "cpu_busiest_percent": 100,
    "cpu_temperature_celsius": 150, "cpu_power_watts": 3000,
    "gpu_busy_percent": 100, "gpu_temperature_celsius": 150,
    "gpu_power_watts": 3000, "gpu_fan_rpm": 30000,
    "gpu_memory_total_bytes": 2**42, "gpu_memory_used_bytes": 2**42,
    "memory_total_bytes": 2**46, "memory_available_bytes": 2**46, "memory_used_bytes": 2**46,
    "network_receive_bps": 10**13, "network_send_bps": 10**13,
    "network_errors_total": 2**65, "network_discards_total": 2**65,
    "present_frame_time_ms": 60000, "present_frame_p99_ms": 60000,
    "present_low_fps": 100000, "present_fps": 100000,
    "game_id": 2**31,
}


class Failure(Exception):
    def __init__(self, status=400, error="invalid_request"):
        self.status, self.error = status, error


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def person_key(body):
    person = body.get("personId")
    if (not isinstance(person, str) or not 1 <= len(person) <= 256
            or not person.isprintable() or person.strip() != person):
        raise Failure()
    return digest(person)


def metrics_json(metrics, games):
    if not isinstance(metrics, dict) or not metrics:
        raise Failure()
    for key, value in metrics.items():
        if key not in LIMITS or type(value) not in (float, int) or not 0 <= value <= LIMITS[key]:
            raise Failure()
        if key == "game_id" and value not in games:
            raise Failure()
    return json.dumps(metrics, separators=(",", ":"), allow_nan=False)


def pairing(db, device, now, previous=None):
    for _ in range(8):
        raw = "".join(secrets.choice(ALPHABET) for _ in range(8))
        code = raw[:4] + "-" + raw[4:]
        if code == previous:
            continue
        if db.execute("INSERT OR IGNORE INTO devices(device, code, expires) VALUES(?,?,?)",
                      (device, code, now + PAIR_SECONDS)).rowcount:
            return {"state": "pending", "code": code}
    raise Failure(503, "busy")


def status(row):
    if row is None:
        return {"state": "unbound"}
    if row["code"] is None:
        return {"state": "bound"}
    if row["challenge"]:
        return {"state": "claimed", "challenge": row["challenge"]}
    return {"state": "pending", "code": row["code"]}


class Store:
    def __init__(self, path, catalog=CATALOG, clock=time.time):
        self.path, self.clock = path, clock
        entries = json.loads(Path(catalog).read_text(encoding="utf-8"))
        self.titles = {int(key): entry["title"] for key, entry in entries.items()}
        self.games = {0, *self.titles}
        with closing(sqlite3.connect(path)) as db:
            db.execute("""CREATE TABLE IF NOT EXISTS devices (
                device TEXT PRIMARY KEY, person TEXT UNIQUE, code TEXT UNIQUE,
                expires INTEGER, challenge TEXT, metrics TEXT, reported INTEGER,
                CHECK ((code IS NULL) = (expires IS NULL)),
                CHECK (code IS NOT NULL OR person IS NOT NULL)
            )""")

    def run(self, path, body, device=None):
        if not isinstance(body, dict):
            raise Failure()
        with closing(sqlite3.connect(self.path, timeout=2)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("BEGIN IMMEDIATE")
            now = int(self.clock())
            db.execute("DELETE FROM devices WHERE expires <= ?", (now,))
            db.execute("UPDATE devices SET metrics=NULL, reported=NULL WHERE reported < ?",
                       (now - SAMPLE_SECONDS,))
            if path is None:
                return
            if path in PRIVATE:
                return self.private(db, path, body, now)
            return self.public(db, path, body, device, now)

    def public(self, db, path, body, device, now):
        row = db.execute("SELECT * FROM devices WHERE device=?", (device,)).fetchone()
        if path == "/v1/push":
            if set(body) != {"metrics"}:
                raise Failure()
            if not row or row["code"] is not None:
                raise Failure(409, "not_bound")
            if row["reported"] == now:
                raise Failure(429, "rate_limit")
            db.execute("UPDATE devices SET metrics=?, reported=? WHERE device=?",
                       (metrics_json(body["metrics"], self.games), now, device))
            return {"state": "bound"}
        if path == "/v1/confirm":
            if (set(body) != {"challenge", "accept"} or type(body["accept"]) is not bool
                    or not isinstance(body["challenge"], str)
                    or not re.fullmatch("[0-9]{6}", body["challenge"])):
                raise Failure()
            if not row or row["challenge"] != body["challenge"]:
                raise Failure(409, "claim_changed")
            if body["accept"]:
                db.execute("UPDATE devices SET code=NULL, expires=NULL, challenge=NULL WHERE device=?",
                           (device,))
                return {"state": "bound"}
            db.execute("DELETE FROM devices WHERE device=?", (device,))
            return pairing(db, device, now, row["code"])
        if body:
            raise Failure()
        if path == "/v1/reset":
            db.execute("DELETE FROM devices WHERE device=?", (device,))
            return {"state": "unbound"}
        if path == "/v1/pair" and not row:
            if db.execute("SELECT count(*) FROM devices WHERE code IS NOT NULL").fetchone()[0] >= 64:
                raise Failure(429, "rate_limit")
            return pairing(db, device, now)
        return status(row)

    def private(self, db, path, body, now):
        person = person_key(body)
        row = db.execute("SELECT * FROM devices WHERE person=?", (person,)).fetchone()
        if path == "/internal/claim":
            code = body.get("code")
            if (set(body) != {"personId", "code"} or not isinstance(code, str)
                    or not re.fullmatch("[A-Z0-9]{4}-[A-Z0-9]{4}", code)):
                raise Failure()
            if row:
                if row["code"] == code:
                    return status(row)
                raise Failure(409, "already_linked")
            challenge = f"{secrets.randbelow(1000000):06d}"
            if db.execute("UPDATE devices SET person=?, challenge=? WHERE code=? AND person IS NULL",
                          (person, challenge, code)).rowcount:
                return {"state": "claimed", "challenge": challenge}
            raise Failure(404, "code_unavailable")
        if set(body) != {"personId"}:
            raise Failure()
        if path == "/internal/revoke":
            db.execute("DELETE FROM devices WHERE person=?", (person,))
            return {"state": "unbound"}
        result = status(row)
        if row and row["metrics"]:
            result.update(metrics=json.loads(row["metrics"]), ageSeconds=max(0, now - row["reported"]))
            game = self.titles.get(result["metrics"].get("game_id"))
            if game:
                result["gameTitle"] = game
        return result


def unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise Failure()
    return result


class Listener(ThreadingHTTPServer):
    def __init__(self, address, store, internal_token=None, monotonic=time.monotonic):
        self.monotonic = monotonic
        self.store, self.token = store, internal_token
        self.slots = threading.BoundedSemaphore(12)
        self.lock = threading.Lock()
        self.window, self.counts = None, {}
        super().__init__(address, Handler)

    def limit(self, key, maximum):
        with self.lock:
            minute = int(self.monotonic()) // 60
            if minute != self.window:
                self.window, self.counts = minute, {}
            self.counts[key] = self.counts.get(key, 0) + 1
            if self.counts[key] > maximum:
                raise Failure(429, "rate_limit")

    def process_request(self, request, client_address):
        if not self.slots.acquire(False):
            self.shutdown_request(request)
            return
        try:
            request.settimeout(5)
            super().process_request(request, client_address)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


class Handler(BaseHTTPRequestHandler):
    def handle(self):
        try:
            super().handle()
        except (ConnectionError, TimeoutError):
            pass

    def log_message(self, *args):
        pass

    def dispatch(self):
        server = self.server
        server.limit("all", 600)
        if self.path not in (PRIVATE if server.token else PUBLIC):
            raise Failure(404, "not_found")
        auth = self.headers.get_all("Authorization", [])
        if len(auth) != 1 or not auth[0].startswith("Bearer "):
            raise Failure(401, "unauthorized")
        token = auth[0][7:]
        device = None
        if server.token:
            if not token.isascii() or not hmac.compare_digest(token, server.token):
                raise Failure(401, "unauthorized")
        else:
            if not re.fullmatch("[0-9a-f]{64}", token):
                raise Failure(401, "unauthorized")
            device = digest(token)
            server.limit(device, 90)
        lengths = self.headers.get_all("Content-Length", [])
        if ("Transfer-Encoding" in self.headers or self.headers.get_content_type() != "application/json"
                or len(lengths) != 1 or not re.fullmatch("[0-9]{1,10}", lengths[0])):
            raise Failure()
        size = int(lengths[0])
        if size > MAX_BODY:
            raise Failure(413, "too_large")
        raw = self.rfile.read(size)
        if len(raw) != size:
            raise Failure()
        body = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields)
        if self.path == "/internal/claim" and isinstance(body, dict):
            server.limit(person_key(body), 8)
        return server.store.run(self.path, body, device)

    def do_POST(self):
        try:
            response = self.dispatch()
            code = 200
        except Failure as error:
            code, response = error.status, {"error": error.error}
        except (ValueError, RecursionError):
            code, response = 400, {"error": "invalid_request"}
        except (sqlite3.Error, OSError):
            code, response = 503, {"error": "busy"}
        data = json.dumps(response, separators=(",", ":")).encode()
        self.send_response(code)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def main():
    os.umask(0o077)
    token = os.getenv("AMADEUS_COLLECTOR_TOKEN", "")
    if not token:
        token = Path("/run/secrets/amadeus_collector_token").read_text(encoding="ascii").strip()
    if not re.fullmatch("[!-~]{32,256}", token):
        raise SystemExit("Set AMADEUS_COLLECTOR_TOKEN to a random private value")
    store = Store(os.getenv("AMADEUS_COLLECTOR_DB", "collector.sqlite3"),
                  os.getenv("COLLECTOR_CATALOG", CATALOG))

    def address(side, port):
        return (os.getenv(f"COLLECTOR_{side}_HOST", "127.0.0.1"),
                int(os.getenv(f"COLLECTOR_{side}_PORT", port)))

    with Listener(address("PUBLIC", 19283), store) as public, \
            Listener(address("PRIVATE", 19284), store, token) as private:
        for listener in (public, private):
            threading.Thread(target=listener.serve_forever, daemon=True).start()
        while True:
            time.sleep(60)
            store.run(None, {})


if __name__ == "__main__":
    main()
