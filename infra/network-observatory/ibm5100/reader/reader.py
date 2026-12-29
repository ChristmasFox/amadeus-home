"""Read bounded IBM-5100 telemetry without exposing the metrics database."""

import http.client
import http.server
import ipaddress
import json
import math
import re
import socket
import sqlite3
from contextlib import closing
from functools import lru_cache
import time
from collections import Counter
from pathlib import Path
from urllib.parse import parse_qsl, urlencode

GAMES = json.loads((Path(__file__).resolve().parent.parent / "games.json").read_text())
METRIC = re.compile("[a-z0-9_]{1,64}")
LABELS = {"source": {"hardware", "sensors", "network"}, "target": {"gateway", "internet"}}
RETENTION = 90 * 86400


def source(alias):
    if alias is None:
        return "ibm5100", "IBM-5100", "ibm5100_"
    if not re.fullmatch("[0-9a-f]{12}", alias):
        raise ValueError("invalid device")
    return "group_pc", "PC-" + alias, "gamepc_"


def read_rows(endpoint, start, end, names=(), alias=None):
    job, instance, prefix = source(alias)
    pattern = "(" + "|".join(names) + ")" if names else "[a-z0-9_]+"
    query = urlencode({
        "match[]": '{job="' + job + '",instance="' + instance + '",__name__=~"' + prefix + pattern + '"}',
        "start": start, "end": end, "max_rows_per_line": 1000, "timeout": "5s",
    })
    conn = http.client.HTTPConnection("victoriametrics", 8428, timeout=5)
    deadline = time.monotonic() + 7
    remaining = 24 * 1024 * 1024
    try:
        conn.request("GET", f"/api/v1/{endpoint}?{query}")
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError("metrics unavailable")
        while line := response.readline(65537):
            remaining -= len(line)
            if len(line) > 65536 or remaining < 0 or time.monotonic() > deadline:
                raise ValueError("metrics limit")
            yield json.loads(line)
    finally:
        conn.close()


def catalog(now):
    row, = read_rows("label/__name__/values", now - RETENTION, now)
    if row["status"] != "success" or not isinstance(row["data"], list):
        raise ValueError("invalid catalog")
    names = sorted(name.removeprefix("ibm5100_") for name in row["data"]
                   if name.startswith("ibm5100_") and METRIC.fullmatch(name.removeprefix("ibm5100_")))
    return {"status": "ok", "metrics": names}


def samples(start, end, names=(), alias=None):
    job, instance, prefix = source(alias)
    for row in read_rows("export", start, end, names, alias):
        labels = row["metric"]
        if labels.get("job") != job or labels.get("instance") != instance:
            continue
        raw = labels["__name__"]
        name = raw.removeprefix(prefix)
        if raw == name or not METRIC.fullmatch(name) or (names and name not in names):
            continue
        extra = labels.keys() - {"__name__", "job", "instance"}
        if len(extra) > 1 or any(labels[k] not in LABELS.get(k, ()) for k in extra):
            continue
        key = name + "".join(f"[{k}={labels[k]}]" for k in extra)
        if len(row["timestamps"]) != len(row["values"]):
            raise ValueError("incomplete series")
        for stamp, value in zip(row["timestamps"], row["values"]):
            if start * 1000 <= stamp < end * 1000 and value is not None and math.isfinite(value):
                yield stamp, key, value


STEAM = Path(__file__).resolve().parent.parent / "steam" / "steam.sqlite"


@lru_cache(maxsize=512)
def steam_game(app):
    try:
        with closing(sqlite3.connect(STEAM.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
            row = db.execute("SELECT title FROM games WHERE id=?", (app,)).fetchone()
            if row:
                return row[0]
    except sqlite3.Error:
        pass
    return f"Steam AppID {app}"


def game(value):
    if 1_000_000_000 < value < 1_010_000_000 and int(value) == value:
        return steam_game(int(value) - 1_000_000_000)
    return GAMES.get(str(int(value)), {}).get("title", "未识别")


def snapshot(now):
    frames = {}
    for stamp, key, value in samples(now - 10, now):
        frames.setdefault(stamp, {})[key] = value
    latest = max((t for t, frame in frames.items() if "reachable" in frame), default=None)
    if latest is None:
        return {"status": "no_data"}
    values = frames[latest]
    if values["reachable"] != 1:
        return {"status": "unreachable", "sampledAt": latest / 1000, "metrics": {"reachable": 0}}
    result = {"status": "ok", "sampledAt": latest / 1000, "metrics": values}
    for key in ("game_id", "paused_game_id"):
        if key in values:
            result[key.removesuffix("_id")] = game(values[key])
    return result


def history(names, start, end, count, alias=None):
    edges = [start + i * (end - start) / count for i in range(count + 1)]
    buckets = [{"start": a, "end": b, "metrics": {}} for a, b in zip(edges, edges[1:])]
    for stamp, key, value in samples(start, end, names, alias):
        index = (stamp - start * 1000) * count // ((end - start) * 1000)
        metrics = buckets[index]["metrics"]
        if key in ("game_id", "paused_game_id"):
            stat = metrics.setdefault(key, {"count": 0, "games": Counter()})
            stat["games"][game(value)] += 1
        else:
            stat = metrics.setdefault(key, {"count": 0, "min": value, "max": value, "avg": 0})
            stat["min"] = min(stat["min"], value)
            stat["max"] = max(stat["max"], value)
            stat["avg"] += (value - stat["avg"]) / (stat["count"] + 1)
        stat["count"] += 1
    for bucket in buckets:
        for stat in bucket["metrics"].values():
            if "avg" in stat:
                stat["avg"] = round(stat["avg"], 4)
    status = "ok" if any(bucket["metrics"] for bucket in buckets) else "no_data"
    return {"status": status, "start": start, "end": end, "buckets": buckets}


def history_params(query, now):
    params = dict(parse_qsl(query, strict_parsing=True, max_num_fields=4))
    if set(params) != {"metrics", "start", "end", "buckets"}:
        raise ValueError
    names = params["metrics"].split(",")
    if not 1 <= len(names) <= 8 or not all(METRIC.fullmatch(name) for name in names):
        raise ValueError
    numeric = [params[k] for k in ("start", "end", "buckets")]
    if not all(re.fullmatch("[0-9]{1,10}", n) for n in numeric):
        raise ValueError
    start, end, count = map(int, numeric)
    if not (now - RETENTION <= start < end <= now and end - start <= 86400 and 1 <= count <= 24):
        raise ValueError
    return names, start, end, count


class Reader(http.server.BaseHTTPRequestHandler):
    timeout = 5

    def log_message(self, *args):
        pass

    def do_GET(self):
        now = int(time.time())
        try:
            if self.path == "/snapshot":
                result = snapshot(now)
            elif self.path == "/catalog":
                result = catalog(now)
            elif len(self.path) <= 1024 and (route := re.fullmatch(r"/(?:devices/([0-9a-f]{12})/)?history[?](.+)", self.path)):
                try:
                    params = history_params(route[2], now)
                except ValueError:
                    return self.reply(400, {"status": "invalid_request"})
                result = history(*params, alias=route[1])
            else:
                return self.reply(404, {"status": "not_found"})
            self.reply(200, result)
        except (OSError, http.client.HTTPException, ValueError, TypeError, KeyError, AttributeError, OverflowError):
            self.reply(503, {"status": "unavailable"})

    def reply(self, code, result):
        payload = json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
        if len(payload) > 65536:
            raise ValueError("response limit")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


class Server(http.server.HTTPServer):
    def verify_request(self, request, client_address):
        peer = client_address[0]
        if ipaddress.ip_address(peer).is_loopback:
            return True
        try:
            addresses = socket.getaddrinfo("openclaw", None, socket.AF_INET, socket.SOCK_STREAM)
        except OSError:
            return False
        return {row[4][0] for row in addresses} == {peer}


if __name__ == "__main__":
    Server(("", 8080), Reader).serve_forever()
