#!/usr/bin/env python3
"""Send allowlisted 9Router usage and runtime events to the local Loki instance."""

import argparse
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile

MODEL = r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}"
DOCKER_LINE = re.compile(r"^(\S+) .*?\[(COMBO|FALLBACK|AUTH)\]\s+(.*)$")
LOCK = re.compile(rf"locked modelLock_({MODEL}) for (\d+)s \[([1-5]\d{{2}})\]")
NEXT_ACCOUNT = re.compile(r"UNAVAILABLE \(([1-5]\d{2})\)\s*→\s*NEXT ACCOUNT")
TRY_MODEL = re.compile(rf"^Trying model (\d+)/\d+: ({MODEL})(?:\s|$)")
OUTCOMES = {"success", "ok", "error", "failed", "provider_unavailable", "timeout", "rate_limited"}


def utc_timestamp(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)


def nanoseconds(value):
    whole, _, fraction = value.removesuffix("Z").partition(".")
    seconds = int(utc_timestamp(whole + "Z").timestamp())
    return seconds * 1_000_000_000 + int(fraction.ljust(9, "0"))


def iso(value):
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def subprocess_output(*args):
    return subprocess.check_output(args, text=True, stderr=subprocess.STDOUT, timeout=20)


def known_model(value):
    return value if isinstance(value, str) and re.fullmatch(MODEL, value) else "unknown"


def usage_events(database, since, until):
    with sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True, timeout=3) as db:
        rows = db.execute(
            "SELECT rowid, timestamp, provider, model, status FROM usageHistory "
            "WHERE timestamp >= ? AND timestamp < ? ORDER BY timestamp, rowid",
            (since, until),
        )
        for rowid, timestamp, provider, model, outcome in rows:
            yield nanoseconds(timestamp), {
                "event": "request", "sequence": rowid, "provider": known_model(provider),
                "model": known_model(model), "outcome": "success" if outcome in {"ok", "success"} else "other",
            }


def runtime_event(tag, message):
    if tag == "FALLBACK" and (match := NEXT_ACCOUNT.search(message)):
        return {"event": "account_fallback", "status": int(match[1])}
    if tag == "AUTH" and (match := LOCK.search(message)):
        model, duration, status = match.groups()
        return {"event": "cooldown", "model": model, "status": int(status), "duration_seconds": int(duration)}
    if tag == "COMBO" and (match := TRY_MODEL.match(message)) and int(match[1]) > 1:
        return {"event": "combo_fallback", "model": match[2], "attempt": int(match[1])}
    if tag == "COMBO" and message.startswith("{"):
        try:
            data, _ = json.JSONDecoder().raw_decode(message)
        except ValueError:
            return None
        if data.get("event") != "amadeus_cloud_image_attempt":
            return None
        status = data.get("upstreamStatus")
        outcome = data.get("outcome")
        return {
            "event": "image_attempt", "model": known_model(data.get("model")),
            "status": status if type(status) is int and 100 <= status <= 599 else 0,
            "outcome": outcome if isinstance(outcome, str) and outcome in OUTCOMES else "other",
        }
    return None


def runtime_events(since, until):
    logs = subprocess_output("docker", "logs", "--timestamps", "--since", since, "--until", until, "9router")
    start_ns, end_ns = nanoseconds(since), nanoseconds(until)
    for line in logs.splitlines():
        match = DOCKER_LINE.match(line)
        if match:
            timestamp = nanoseconds(match[1])
            if start_ns <= timestamp < end_ns and (event := runtime_event(match[2], match[3])):
                yield timestamp, event


def send_events(streams):
    loki_pid = subprocess_output(
        "docker", "inspect", "--format", "{{.State.Pid}}",
        "amadeus-network-observatory-loki-1",
    ).strip()
    if not loki_pid.isdigit() or int(loki_pid) <= 1:
        raise RuntimeError("Could not locate the internal Loki service")
    subprocess.run(
        ["nsenter", "--target", loki_pid, "--net", "--", "curl", "--noproxy", "*",
         "--fail", "--silent", "--max-time", "8", "--header", "Content-Type: application/json",
         "--data-binary", "@-", "http://127.0.0.1:3100/loki/api/v1/push"],
        input=json.dumps({"streams": streams}).encode(), capture_output=True, timeout=10, check=True,
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("--state-dir", type=Path, required=True)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    until = iso(datetime.now(timezone.utc) - timedelta(seconds=3))
    cursor = args.state_dir / "until"
    backfill_limit = iso(utc_timestamp(until) - timedelta(hours=6))
    since = max(backfill_limit, cursor.read_text().strip()) if cursor.exists() else backfill_limit
    if since >= until:
        return
    streams = []
    for source, events in (
        ("usage", usage_events(args.database, since, until)),
        ("runtime", runtime_events(since, until)),
    ):
        values = [[str(ts), json.dumps(event, separators=(",", ":"))] for ts, event in sorted(events, key=lambda row: row[0])]
        if values:
            streams.append({"stream": {"device": "9router", "component": "gateway-events", "source": source}, "values": values})
        print(f"{source}: {len(values)} events")
    if args.apply:
        streams.append({
            "stream": {"device": "9router", "component": "gateway-events", "source": "collector"},
            "values": [[str(nanoseconds(until)), '{"event":"collected"}']],
        })
        send_events(streams)
        with tempfile.NamedTemporaryFile(mode="w", dir=args.state_dir, delete=False) as temporary:
            temporary.write(until + "\n")
        Path(temporary.name).replace(cursor)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, sqlite3.Error, subprocess.SubprocessError, RuntimeError) as error:
        # Do not log exception bodies or failed subprocess output.
        raise SystemExit(f"9Router collection failed: {type(error).__name__}") from None
