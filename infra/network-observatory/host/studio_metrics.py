"""M204 本机用 python3.11 studio_metrics.py 预览，--apply 采集，--install 安装每分钟采集。

停用时用 launchctl bootout gui/$(id -u)/com.amadeus.studio-metrics 并移走对应用户 plist。
保留 ~/.local/state/amadeus/studio-metrics 下的水位，避免再次导入已统计的分钟。
"""
import argparse
from collections import Counter
from datetime import datetime
import fcntl
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import time


HOME = Path.home()
STATE = HOME / ".local/state/amadeus/studio-metrics"
SERVICE = HOME / "Library/Application Support/Amadeus/StickerService"
ORB = ["/opt/homebrew/bin/orb", "-m", "nyannyan", "-u", "root"]
LABEL = "com.amadeus.studio-metrics"
STEPS = {"repair", "redraw", "reletter", "proof_rejected", "sheet_invalid", "generate",
         "generation_failed", "local_failure"}
RESULT = {"sent": "ok", "failed": "failed", "unknown": "unknown", "cancelled": "unknown",
          "submission_timeout": "failed", "submission_rejected": "failed", "not_submitted": "failed"}
IMPORT = """
import subprocess, sys, urllib.request as http
address = subprocess.check_output([
    "docker", "inspect", "amadeus-network-observatory-victoriametrics-1",
    "--format", '{{(index .NetworkSettings.Networks "ano_internal").IPAddress}}',
], text=True).strip()
url = "http://" + address + ":8428/api/v1/import/prometheus"
with http.build_opener(http.ProxyHandler({})).open(url, data=sys.stdin.buffer.read(), timeout=8) as response:
    if response.status != 204:
        raise SystemExit("VictoriaMetrics import failed")
"""


def parse(line):
    try:
        data = json.loads(line)
        if isinstance(data, dict):
            return data
    except (ValueError, RecursionError):
        pass
    return {}


def sticker(event, orders, ts, counts):
    key, stage = event.get("order"), event.get("stage")
    if not isinstance(key, str) or not re.fullmatch("[a-f0-9]{16}", key) or not isinstance(stage, str):
        return
    if stage == "making":
        animated, total = event.get("animated"), event.get("total")
        if type(animated) is bool and type(total) is int and 1 <= total <= (3 if animated else 6):
            orders[key] = ["animated" if animated else "static", total, ts]
    elif stage in STEPS:
        counts[f'steps{{stage="{stage}"}}'] += 1
    elif stage in RESULT:
        kind, total, _ = orders.pop(key, ("untyped", 0, 0))
        counts[f'orders{{kind="{kind}",result="{RESULT[stage]}"}}'] += 1
        if stage == "sent" and total:
            counts[f'pieces{{kind="{kind}"}}'] += total
            ms = event.get("ms")
            if type(ms) is int and 0 <= ms < 86400000:
                counts[f'elapsed_seconds{{kind="{kind}"}}'] += ms / 1000


def plugin(message, orders, ts, counts):
    snapshot = re.fullmatch(r"memory snapshot facts=([1-9][0-9]{0,14}) chunks=([1-9][0-9]{0,14})", message)
    if snapshot:
        counts['lab_memory_snapshot{kind="facts"}'] = int(snapshot[1])
        counts['lab_memory_snapshot{kind="chunks"}'] = int(snapshot[2])
        return
    event = re.fullmatch(r"memory stage=(daily|index|facts|digest|write|lookup|recall|post) result=(ok|empty|retry|pending|error)", message)
    if event:
        stage, result = event.groups()
        job = f'job="LabMemory-{stage}"'
        counts[f'lab_memory_events{{{job},result="{result}"}}'] += 1
        if stage == "recall" and result in ("error", "ok", "empty"):
            return result == "error"
        if stage in ("daily", "index", "facts"):
            counts[f'lab_memory_ready{{{job}}}'] = int(result == "ok")
        return
    if message.startswith("sticker "):
        sticker(parse(message[8:]), orders, ts, counts)
        return
    match = re.fullmatch(r"delegation (animation|image) ([a-z_]+)", message)
    if match and match[2] in RESULT:
        kind = "gif" if match[1] == "animation" else "image"
        counts[f'orders{{kind="{kind}",result="{RESULT[match[2]]}"}}'] += 1
    elif message.startswith("animation ready format=gif "):
        counts['orders{kind="gif",result="ok"}'] += 1
    elif message.startswith("animation failed stage="):
        counts['orders{kind="gif",result="failed"}'] += 1


def aggregate(start, end, orders, logs, local, ready, recall=None):
    buckets = {}
    if recall is None:
        recall = []

    def minute(ts):
        return buckets.setdefault(int(ts) // 60 * 60 + 60, Counter())

    for line in logs:
        match = re.fullmatch(r"(\S+Z) \S+ \[plugins\] amadeus (.+)", line)
        if not match:
            continue
        try:
            ts = int(datetime.fromisoformat(match[1]).timestamp())
        except ValueError:
            continue
        if start <= ts < end:
            failed = plugin(match[2], orders, ts, minute(ts))
            if failed is not None:
                recall.append([ts, failed])
    for line in local:
        event = parse(line)
        ts, kind, result, ms = (event.get(k) for k in ("ts", "kind", "result", "ms"))
        if (type(ts) not in (float, int) or not start <= ts < end or type(ms) is not int or
                not 0 <= ms < 86400000 or kind not in ("isnet", "render") or
                result not in ("ok", "empty", "failed", "timeout")):
            continue
        counts = minute(ts)
        counts[f'local{{kind="{kind}",result="{result}"}}'] += 1
        counts[f'local_seconds{{kind="{kind}"}}'] += ms / 1000
    current = minute(end - 1)
    # Keep ordered terminal outcomes across collector runs. A retry is not a second turn.
    recall[:] = sorted((item for item in recall if end - 600 <= item[0] < end), key=lambda item: item[0])
    streak = peak = errors = 0
    for _, failed in recall:
        errors += int(failed)
        streak = streak + 1 if failed else 0
        peak = max(peak, streak)
    for name, value in (("attempts", len(recall)), ("failures", errors), ("streak", peak)):
        current[f'lab_memory_recall_{name}{{job="LabMemory-recall"}}'] = value
    current["ready"] = int(ready)
    current["heartbeat"] = 1
    return "".join(f"{name if name.startswith('lab_memory_') else 'studio_' + name} {value} {finish * 1000 - 1}\n"
                   for finish, counts in sorted(buckets.items()) for name, value in sorted(counts.items()))


def local_events():
    for name in ("metrics.jsonl.1", "metrics.jsonl"):
        try:
            with (SERVICE / name).open("rb") as stream:
                yield from stream
        except FileNotFoundError:
            continue


def healthy():
    client = HTTPConnection("localhost", 18796, timeout=5)
    try:
        token = (SERVICE / "token").read_text().strip()
        if not re.fullmatch("[a-f0-9]{64}", token):
            return False
        client.request("GET", "/v1/health", headers={"Authorization": "Bearer " + token})
        with client.getresponse() as response:
            return response.status == 200 and response.read(6) == b"ready"
    except (HTTPException, OSError, ValueError):
        return False
    finally:
        client.close()


def atomic(path, data):
    temp = path.with_suffix(".tmp")
    temp.write_bytes(data)
    temp.replace(path)


def collect(apply):
    cursor = STATE / "cursor.json"
    end = (int(time.time()) - 3) // 60 * 60
    state = json.loads(cursor.read_bytes()) if cursor.exists() else {}
    start = state.get("end", end - 86400)
    if start >= end:
        return
    orders = state.get("orders", {})
    log = subprocess.run([*ORB, "docker", "logs", "--timestamps", "--since", str(start),
                          "--until", str(end), "openclaw"], check=True, timeout=25,
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    recall = state.get("recall", [])
    payload = aggregate(start, end, orders, log.stdout.decode(errors="replace").splitlines(),
                        local_events(), healthy(), recall)
    if not apply:
        print(payload, end="")
        return
    subprocess.run([*ORB, "python3", "-c", IMPORT], input=payload.encode(), check=True, timeout=20)
    pending = {key: value for key, value in orders.items() if value[2] >= end - 86400}
    atomic(cursor, json.dumps({"end": end, "orders": pending, "recall": recall}).encode())


def install():
    target = HOME / ".local/share/amadeus/studio-metrics/studio_metrics.py"
    target.parent.mkdir(parents=True, exist_ok=True)
    plist = HOME / "Library/LaunchAgents" / (LABEL + ".plist")
    plist.parent.mkdir(parents=True, exist_ok=True)
    config = dict(Label=LABEL, ProgramArguments=[sys.executable, "-I", str(target), "--apply"],
                  StartInterval=60, RunAtLoad=True, ProcessType="Background")
    domain = f"gui/{os.getuid()}"
    service = domain + "/" + LABEL
    running = subprocess.run(["launchctl", "print", service], capture_output=True).returncode == 0
    atomic(target, Path(__file__).read_bytes())
    atomic(plist, plistlib.dumps(config))
    if running:
        subprocess.run(["launchctl", "bootout", service], check=True)
    subprocess.run(["launchctl", "bootstrap", domain, str(plist)], check=True)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--install", action="store_true")
    args = parser.parse_args()
    if args.install:
        install()
    elif args.apply:
        STATE.mkdir(parents=True, exist_ok=True)
        with (STATE / "lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            collect(True)
    else:
        collect(False)
