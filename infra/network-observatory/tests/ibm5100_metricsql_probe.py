"""Exercise the IBM-5100 dashboard against a disposable loopback-only VM database."""
import argparse
import importlib.util
import inspect
import os
import json
import subprocess
from pathlib import Path


def probe():
    import json
    import os
    import socket
    import subprocess
    import sys
    import tempfile
    import time
    import urllib.parse
    import urllib.request

    dashboard, complete, paused = json.load(sys.stdin)
    loopback = socket.gethostbyname("localhost")
    http = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with tempfile.TemporaryDirectory(prefix="ibm5100-test-") as root:
        binary = os.path.join(root, "vm")
        subprocess.run(["docker", "cp", "amadeus-network-observatory-victoriametrics-1:/victoria-metrics-prod",
                        binary], check=True, stdout=subprocess.DEVNULL)
        os.chmod(binary, 0o700)
        with socket.socket() as sock:
            sock.bind((loopback, 0))
            host = f"{loopback}:{sock.getsockname()[1]}"
        base = f"http://{host}"
        process = subprocess.Popen([binary, "-storageDataPath=" + root + "/data", "-httpListenAddr=" + host,
                                    "-memory.allowedBytes=67108864"], stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, env=dict(os.environ, GOMAXPROCS="1"))
        try:
            for _ in range(80):
                try:
                    http.open(base + "/health", timeout=.5).read()
                    break
                except OSError:
                    time.sleep(.1)
            else:
                raise RuntimeError("Disposable VM failed")
            t0 = int(time.time()) - 180
            rows = []

            def put(metric, value, t):
                rows.append(f'ibm5100_{metric}{{job="ibm5100",instance="IBM-5100"}} {value} {(t+t0)*1000}')

            for t in range(0, 80, 2):
                if t < 30 or t >= 56:
                    put("reachable", 1, t)
                    put("cpu_busy_percent", 45 if t < 30 else 8, t)
                    put("gpu_temperature_celsius", 48, t)
                    put("memory_total_bytes", 2000, t)
                    put("memory_used_bytes", 600, t)
                elif t < 40:
                    put("reachable", 0, t)
                if t < 28:
                    put("amd_fps", 123, t)
                    put("amd_gpu_fan_rpm", 0, t)
                    put("amd_cpu_temperature_celsius", 65, t)
                    put("amd_gpu_hotspot_celsius", 78, t)
                if t < 14:
                    put("adlx_fps", 155, t)
                    put("adlx_gpu_hotspot_celsius", 77, t)
                if t >= 62:
                    put("desktop_connected", 1, t)
                    put("thermal_state", 2 if t < 72 else 1, t)
                    put("amd_cpu_temperature_celsius", 52, t)
                    put("present_state", 2 if t < 72 else 0, t)
                    put("adlx_fps", 180, t)
                    put("amd_fps", 166, t)
                    put("amd_frame_time_ms", 9, t)
                    if t < 72:
                        put("thermal_cpu_temperature_celsius", 56, t)
                        put("present_fps", 200, t)
                        put("present_low_fps", 100, t)
                        put("present_frame_time_ms", 5, t)
                        put("present_frame_p99_ms", 12, t)
            if complete:
                for t in range(92, 112, 2):
                    put("reachable", 1, t)
                    for sample in (complete if t < 110 else paused).splitlines():
                        metric, value = sample.split()
                        name, _, labels = metric.partition("{")
                        tags = 'job="ibm5100",instance="IBM-5100"'
                        if labels:
                            tags += "," + labels[:-1]
                        if name == "ibm5100_sample_timestamp_seconds":
                            value = str(t0 + t)
                        rows.append(f"{name}{{{tags}}} {value} {(t0+t)*1000}")
                for t in range(112, 142, 2):
                    put("reachable", int(t != 112), t)
                    put("collector_uptime_seconds", t, t)
                    put("desktop_connected", int(t not in (114, 138)), t)
                    put("present_state", {114:5, 116:0, 118:1, 120:2, 122:2, 124:2, 126:2,
                                          134:1, 138:5}.get(t, 0), t)
                    if 118 <= t <= 126 or t == 134:
                        put("game_id", 2 if t < 126 else 0, t)
                    if 120 <= t <= 126:
                        put("present_fps", 81, t)
                        put("present_frame_time_ms", 12.35, t)
                    if t in (122,124):
                        put("present_low_fps", 60, t)
                        put("present_frame_p99_ms", 16, t)
                    if t in (128,130):
                        put("paused_game_id", 0, t)
                        put("paused_source", 1, t)
                        put("paused_fps", 81, t)
                        put("paused_age_seconds", t - 126, t)
            http.open(base + "/api/v1/import/prometheus", data=("\n".join(rows) + "\n").encode()).read()
            http.open(base + "/internal/force_flush").read()
            panels = {p["title"]: p["targets"] for p in dashboard["panels"] if p.get("targets")}

            def query(expr, t, label=None):
                params = urllib.parse.urlencode({"query": expr, "time": t0+t, "nocache": "1", "latency_offset": "1s"})
                result = json.load(http.open(base + "/api/v1/query?" + params, timeout=4))
                if label:
                    return [series["metric"].get(label) for series in result["data"]["result"]]
                return [float(series["value"][1]) for series in result["data"]["result"]]

            def values(title, t):
                return query(panels[title][0]["expr"], t)

            def timeline(title, index):
                expr = panels[title][index]["expr"]
                params = urllib.parse.urlencode({"query": expr, "start": t0, "end": t0 + 78, "step": "2s",
                                                 "nocache": "1", "latency_offset": "1s"})
                result = json.load(http.open(base + "/api/v1/query_range?" + params, timeout=4))
                series = result["data"]["result"]
                assert len(series) == 1, (title, index, "duplicate legend on source change", len(series))
                return {int(stamp) - t0: float(v) for stamp, v in series[0]["values"]}

            fps = timeline("帧率与低帧表现", 0)
            assert (fps[10], fps[26], fps[68]) == (155, 123, 200)
            assert all(t not in fps for t in (32, 52, 60, 74))
            cpu = timeline("核心温度与热点", 0)
            assert (cpu[26], cpu[68], cpu[74]) == (65, 56, 52)
            hotspot = timeline("核心温度与热点", 2)
            assert (hotspot[10], hotspot[26]) == (77, 78)

            for targets in panels.values():
                for target in targets:
                    query(target["expr"], 10)
            assert values("最新帧率", 10) == [155]
            assert values("GPU 热点", 10) == [77]
            assert values("最新帧率", 26) == [123]
            assert values("GPU 热点", 26) == [78]
            assert values("GPU 风扇", 26) == [0]
            assert values("内存占用", 26) == [30]
            assert values("采集状态", 32) == [0]
            for title in ("最新帧率", "GPU 核心", "CPU 占用", "CPU 温度"):
                assert values(title, 32) == [], title
            assert values("采集状态", 52) == []
            assert values("CPU 占用", 60) == [8]
            assert values("最新帧率", 60) == []
            assert values("CPU 温度", 60) == []
            assert values("帧率来源", 10) == [2]
            assert values("帧率来源", 26) == [3]
            assert values("帧率来源", 68) == [1]
            assert values("最新帧率", 68) == [200]
            assert values("1% Low", 68) == [100]
            assert values("平均帧时间", 68) == [5]
            assert values("P99 帧时间", 68) == [12]
            assert values("CPU 温度", 68) == [56]
            assert values("CPU 温度", 74) == [52]
            for title in ("最新帧率", "帧率来源", "1% Low", "平均帧时间", "P99 帧时间"):
                assert values(title, 74) == [], title
            if complete:
                checked = 0
                for title, targets in panels.items():
                    for target in targets:
                        got = query(target["expr"], 108)
                        assert len(got) == 1, (title, target["legendFormat"], got)
                        checked += 1
                assert values("最新帧率", 108) == [200]
                assert values("CPU 温度", 108) == [58.25]
                assert values("GPU 热点", 108) == [74]
                identity = ("游戏名称","帧率采集","帧率来源","最新帧率","采样距今","1% Low","平均帧时间","P99 帧时间")
                def expect(t, *wanted):
                    for key, n in zip(identity, wanted, strict=True):
                        actual = values(key, t)
                        assert actual == ([] if n is None else [n]), (key, t, n, actual)
                expect(108, 1, 2, 1, 200, 0, 200, 5, 5)
                expect(110, 1, 6, 11, 200, 2, 200, 5, 5)
                expect(111, 1, 6, 11, 200, 3, 200, 5, 5)
                expect(112, *([None]*8))
                expect(114, None, 5, None, None, None, None, None, None)
                expect(116, None, 0, None, None, None, None, None, None)
                expect(118, 2, 1, None, None, None, None, None, None)
                expect(120, 2, 2, 1, 81, 0, None, 12.35, None)
                expect(124, 2, 2, 1, 81, 0, 60, 12.35, 16)
                expect(126, 0, 2, 1, 81, 0, None, 12.35, None)
                expect(130, 0, 6, 11, 81, 4, None, None, None)
                expect(132, None, 0, None, None, None, None, None, None)
                expect(134, 0, 1, None, None, None, None, None, None)
                expect(136, 0, 6, 11, 81, 10, None, None, None)
                expect(138, None, 5, None, None, None, None, None, None)
                expect(140, None, 0, None, None, None, None, None, None)
                for title in ("最新帧率","1% Low","平均帧时间","P99 帧时间"):
                    q = panels[title][0]["expr"]
                    assert query(q, 108, "reading") == ["实时"]
                    assert query(q, 110, "reading") == ["上次 · 已暂停"]
                for title in ("帧率与低帧表现","平均与 P99 帧时间"):
                    for target in panels[title]:
                        assert not query(target["expr"], 110), title
                print("PASS active, paused, age, offline, restart, new game, unknown, low frame warm-up, no held values in graphs")
                print(f"PASS {checked} panel queries on {len(complete.splitlines())} native exporter lines")
            print("PASS PresentMon, foreground loss, driver and AMD fallbacks, queries, sensor priority, genuine zero RPM, sleep, expiry, reconnect")
        finally:
            process.terminate()
            process.wait(timeout=15)


def synthetic_scrape(base, state="1"):
    spec = importlib.util.spec_from_file_location("relay", base / "host/ibm5100_bridge.py")
    relay = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(relay)
    result = subprocess.run(["go", "test", "-count=1", "-v", "-run", "^TestCompleteScrape$"],
                            cwd=base / "ibm5100", env=dict(os.environ, ANO_SYNTHETIC_STDOUT=state),
                            check=True, capture_output=True, timeout=100)
    data = b"".join(line for line in result.stdout.splitlines(keepends=True) if line.startswith(b"ibm5100_"))
    return relay.validate(data).decode()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--full", action="store_true", help="Also exercise the Go exporter and macOS relay")
    args = parser.parse_args()
    base = Path(__file__).resolve().parents[1]
    board = base / "grafana/provisioning/ibm5100-dashboards/ibm-5100.json"
    command = inspect.getsource(probe) + "\nprobe()"
    payload = [json.loads(board.read_bytes()), synthetic_scrape(base) if args.full else "",
               synthetic_scrape(base, "paused") if args.full else ""]
    subprocess.run(["orb", "-m", "nyannyan", "-u", "root", "python3", "-c", command],
                   input=json.dumps(payload).encode(), check=True, timeout=60)
