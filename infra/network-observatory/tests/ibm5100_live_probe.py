"""Read one bounded window from the live IBM-5100 job. Never insert synthetic metrics."""
import argparse
import inspect
import json
import math
import subprocess
import time
from collections import defaultdict
from pathlib import Path

BUILD = 302
CATALOG = json.loads((Path(__file__).resolve().parents[1] / "ibm5100/games.json").read_text())
GAME_IDS = {0, *map(int, CATALOG)}


def export_samples():
    import json
    import subprocess
    import sys
    import urllib.parse
    import urllib.request

    container = "amadeus-network-observatory-victoriametrics-1"
    info, = json.loads(subprocess.check_output(["docker", "inspect", container]))
    labels = info["Config"]["Labels"]
    if not (info["State"]["Running"] and labels.get("com.docker.compose.project") == "amadeus-network-observatory"
            and labels.get("com.docker.compose.service") == "victoriametrics"):
        raise RuntimeError("Unexpected VictoriaMetrics target")
    addr = info["NetworkSettings"]["Networks"]["ano_internal"]["IPAddress"]
    start, end = map(int, sys.argv[1:3])
    params = urllib.parse.urlencode({"match[]": '{job="ibm5100",instance="IBM-5100"}', "start": start, "end": end})
    url = "http://" + addr + ":8428/api/v1/export?" + params
    http = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with http.open(url, timeout=10) as response:
        data = response.read(8388609)
    if len(data) > 8388608:
        raise RuntimeError("Unexpected export size")
    sys.stdout.buffer.write(data)


def by_scrape(data):
    snapshots = defaultdict(dict)
    for line in data.splitlines():
        record = json.loads(line)
        labels = record["metric"]
        if labels.get("job") != "ibm5100" or labels.get("instance") != "IBM-5100":
            raise ValueError("Wrong job")
        if set(labels) - {"job", "instance", "target", "source", "__name__"}:
            raise ValueError("Unexpected labels")
        name = labels["__name__"]
        if not name.startswith("ibm5100_"):
            raise ValueError("Unexpected metric namespace")
        key = name.removeprefix("ibm5100_")
        for tag in ("target", "source"):
            if tag in labels:
                key += "_" + labels[tag]
        for stamp, value in zip(record["timestamps"], record["values"]):
            if isinstance(value, (int, float)) and math.isfinite(value) and value >= 0:
                snapshots[stamp][key] = value
    return dict(sorted(snapshots.items()))


def evaluate(samples, now_ms):
    result = {"fresh": False, "hardware": False, "network": False, "build": False, "desktop": False,
              "temperature": False, "amd": False, "frames": False, "returned_to_desktop": False,
              "game": False, "paused": False}
    if not samples:
        return result, {}
    latest = max(samples)
    row = samples[latest]
    if not 0 <= now_ms - latest <= 10000 or row.get("reachable") != 1:
        return result, {}
    result["fresh"] = True
    result["hardware"] = ({"cpu_busy_percent", "gpu_busy_percent", "gpu_temperature_celsius", "memory_used_bytes",
                           "gpu_memory_used_bytes", "collector_cpu_percent", "collector_working_set_bytes"} <= row.keys())
    result["network"] = ({"network_receive_bps", "network_send_bps", "probe_success_gateway",
                           "probe_success_internet", "probe_samples_gateway", "probe_samples_internet"} <= row.keys())
    diagnostic = {key: row[key] for key in ("collector_build", "desktop_connected", "thermal_state",
                  "adlx_state", "adlx_result", "present_state", "game_id", "paused_game_id",
                  "paused_age_seconds", "paused_fps", "paused_source") if key in row}
    if row.get("collector_build") != BUILD:
        return result, diagnostic
    result["build"] = True
    result["desktop"] = (row.get("desktop_connected") == 1 and "desktop_working_set_bytes" in row)
    result["temperature"] = (row.get("thermal_state") == 2 and
                             0 < row.get("thermal_cpu_temperature_celsius", 0) <= 150)
    result["amd"] = (result["desktop"] and row.get("adlx_state") == 1 and
                     "adlx_gpu_hotspot_celsius" in row and "adlx_gpu_fan_rpm" in row)
    # Reject earlier sessions. Require the four frame values in the same
    # scrape, followed by an explicit idle scrape without frame readings.
    earliest = latest - (row.get("collector_uptime_seconds", 0) + 1) * 1000
    keys = ("present_fps", "present_frame_time_ms", "present_low_fps", "present_frame_p99_ms")
    active = []
    for stamp in sorted(samples):
        s = samples[stamp]
        if stamp < earliest or s.get("reachable") != 1 or s.get("collector_build") != BUILD:
            continue
        if s.get("desktop_connected") != 1:
            continue
        if (s.get("present_state") == 2 and all(s.get(k, 0) > 0 for k in keys)
                and "present_cpu_percent" in s and "present_working_set_bytes" in s
                and not any(k.startswith("paused_") for k in s)):
            active.append(stamp)
        if (len(active) >= 3 and s.get("present_state") == 0 and "game_id" not in s
                and all(k not in s for k in (*keys, "adlx_fps"))):
            result["returned_to_desktop"] = True
            if (s.get("paused_game_id") in GAME_IDS and s["paused_game_id"] == samples[active[-1]].get("game_id")
                    and s.get("paused_fps", 0) > 0 and s.get("paused_source") == 1
                    and 0 < s.get("paused_age_seconds", 0) <= (stamp - active[-1]) / 1000 + 3):
                result["paused"] = True
    result["frames"] = len(active) >= 3
    result["game"] = bool(active) and all(samples[stamp].get("game_id") in GAME_IDS for stamp in active)
    diagnostic["present_samples"] = len(active)
    if active:
        diagnostic["last_present_fps"] = round(samples[active[-1]]["present_fps"], 1)
        diagnostic["last_game_id"] = samples[active[-1]].get("game_id")
    return result, diagnostic


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--minutes", type=int, default=10, choices=range(1, 31), metavar="1..30")
    args = parser.parse_args()
    end = int(time.time()) - 2
    reader = inspect.getsource(export_samples) + "\nexport_samples()"
    data = subprocess.check_output(["orb", "-m", "nyannyan", "-u", "root", "python3", "-c", reader,
                                    str(end - 60 * args.minutes), str(end)], timeout=20)
    verified, info = evaluate(by_scrape(data), int(time.time() * 1000))
    print(json.dumps({"checks": verified, "observed": info}, ensure_ascii=False))
    return 0 if all(verified.values()) else 2


if __name__ == "__main__":
    raise SystemExit(main())
