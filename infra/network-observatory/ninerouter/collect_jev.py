#!/usr/bin/env python3
"""Collect only the structured Jev intent telemetry emitted by Lab."""

import argparse
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import subprocess
import tempfile

from collect import iso, nanoseconds, send_events, subprocess_output, utc_timestamp

LINE = re.compile(r"^(\S+) \S+ \[plugins\] amadeus intent (\{.*\})$")
VALUES = {
    "surface": {"whatsapp_group", "whatsapp_dm"},
    "mode": {"active", "shadow", "off"},
    "outcome": {"classified", "unavailable", "skipped"},
    "reason": {"missing_auth", "timeout", "http_error", "invalid_payload", "off", "non_human", "deterministic", "empty"},
    "art": {"none", "create_sticker_static", "create_sticker_animated", "create_image", "create_animation"},
    "rel": {"new", "continue", "revise", "status_query", "cancel", "uncertain"},
    "modality": {"voice", "text", "any"},
    "responder": {"any", "kurisu", "okabe", "mayuri", "none"},
    "tool_domain": {"none", "pubg", "steam", "market", "web_search", "homelab_ops", "media_nas", "memory", "art"},
    "route": {"chat", "silent", "direct_art_group", "workshop_model_turn", "clarify_sticker_continuation"},
}


def intent_events(logs, start_ns, end_ns):
    for line in logs.splitlines():
        if not (match := LINE.fullmatch(line)):
            continue
        try:
            timestamp = nanoseconds(match[1])
            data = json.loads(match[2])
        except ValueError:
            continue
        if not start_ns <= timestamp < end_ns:
            continue
        event = {
            key: value for key, allowed in VALUES.items()
            if isinstance(value := data.get(key), str) and value in allowed
        }
        if not {"surface", "mode", "outcome"} <= event.keys():
            continue
        if type(ms := data.get("ms")) is int and 0 <= ms <= 120_000:
            event["ms"] = ms
        for key in ("art_p", "rel_p", "modality_p", "silence_p", "responder_p", "tool_domain_p"):
            if type(score := data.get(key)) in (int, float) and 0 <= score <= 1:
                event[key] = score
        yield timestamp, event


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--state-dir", type=Path, required=True)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    cursor = args.state_dir / "until"
    end = datetime.now(timezone.utc) - timedelta(seconds=3)
    until = iso(end)
    backfill = iso(end - timedelta(hours=6))
    since = max(backfill, iso(utc_timestamp(cursor.read_text().strip()))) if cursor.exists() else backfill
    if since >= until:
        return
    start_ns, end_ns = nanoseconds(since), nanoseconds(until)
    logs = subprocess_output("docker", "logs", "--timestamps", "--since", since, "--until", until, "openclaw")
    values = [[str(ts), json.dumps(event, separators=(",", ":"))]
              for ts, event in sorted(intent_events(logs, start_ns, end_ns), key=lambda row: row[0])]
    print(f"Jev events: {len(values)}")
    if args.apply:
        labels = {"device": "openclaw", "component": "jev-intent"}
        streams = [{"stream": {**labels, "source": "collector"}, "values": [[str(end_ns - 1), '{"event":"collected"}']]}]
        if values:
            streams.append({"stream": {**labels, "source": "runtime"}, "values": values})
        send_events(streams)
        with tempfile.NamedTemporaryFile(mode="w", dir=args.state_dir, delete=False) as temporary:
            temporary.write(until + "\n")
        Path(temporary.name).replace(cursor)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.SubprocessError, RuntimeError) as error:
        raise SystemExit(f"Jev collection failed: {type(error).__name__}") from None
