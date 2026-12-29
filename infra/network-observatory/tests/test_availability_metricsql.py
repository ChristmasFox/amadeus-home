"""Run availability expressions against a disposable VictoriaMetrics process in OrbStack.

The process uses a copied binary, loopback-only port and a temporary data directory.
It does not read from or write to the running observability database.
"""

import json
from pathlib import Path
import subprocess
import sys


RULES = Path(__file__).resolve().parents[1] / "grafana/provisioning/alerting/availability.yaml"

REMOTE_TEST = r'''
import json, os, socket, subprocess, sys, tempfile, time, urllib.parse, urllib.request

rules = json.load(sys.stdin)
loopback = socket.gethostbyname("localhost")
with tempfile.TemporaryDirectory(prefix="ano-availability-test-") as root:
    binary = os.path.join(root, "victoria-metrics")
    subprocess.run(["docker", "cp", "amadeus-network-observatory-victoriametrics-1:/victoria-metrics-prod", binary], check=True, stdout=subprocess.DEVNULL)
    os.chmod(binary, 0o700)
    with socket.socket() as sock:
        sock.bind((loopback, 0))
        port = sock.getsockname()[1]
    url = f"http://{loopback}:{port}"
    proc = subprocess.Popen([binary, "-storageDataPath=" + os.path.join(root, "data"), "-httpListenAddr=" + loopback + ":" + str(port), "-search.latencyOffset=0s", "-memory.allowedBytes=67108864"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            try:
                urllib.request.urlopen(url + "/health", timeout=0.5).read()
                break
            except OSError:
                if proc.poll() is not None:
                    raise RuntimeError("disposable VictoriaMetrics exited")
                time.sleep(0.1)
        else:
            raise RuntimeError("disposable VictoriaMetrics did not start")

        now = int(time.time())
        jobs = ["alloy", "victoriametrics", "m204", "tts", "vps", "amadeus-image", "grafana-alerting", "alert-bridge"]
        probes = ["dns_public", "loki_ready", "victoriametrics_health", "openclaw_health", "ninerouter_health", "collector_tcp", "emby_public", "bitwarden_public", "immich_public", "vps_derp_public"]
        def write(rows):
            data = ("\n".join(rows) + "\n").encode()
            req = urllib.request.Request(url + "/api/v1/import/prometheus", data=data, method="POST")
            urllib.request.urlopen(req, timeout=5).read()
            urllib.request.urlopen(url + "/internal/force_flush", timeout=5).read()

        def query(uid, at):
            args = urllib.parse.urlencode({"query": rules[uid], "time": at})
            data = json.load(urllib.request.urlopen(url + "/api/v1/query?" + args, timeout=5))
            if data["status"] != "success":
                raise AssertionError(data)
            return data["data"]["result"]

        def failures(at):
            rows = query("lab-memory-pipeline", at)
            assert len(rows) == 8, rows
            return {r["metric"]["job"] for r in rows if float(r["value"][1]) > .5}

        workers = {"LabMemory-index", "LabMemory-daily", "LabMemory-facts"}
        assert failures(now) == workers
        write([f'lab_memory_ready{{job="{job}"}} 1 {now*1000}' for job in workers] +
              [f'lab_memory_events{{job="LabMemory-recall",result="empty"}} 1 {now*1000}'])
        assert not failures(now+1)
        calls = {"LabMemory-"+name for name in ("write","digest","recall","lookup","post")}
        write([f'lab_memory_events{{job="{job}",result="error"}} 1 {(now+2)*1000}' for job in calls])
        recall = {"LabMemory-recall"}
        assert failures(now+3) == calls - recall
        for i,(attempts,errors,peak,alarm) in enumerate([
                (1,1,1,False), (2,2,2,False), (3,3,3,True), (4,3,2,False),
                (5,2,2,False), (10,3,1,True), (11,3,1,False), (20,3,3,True), (0,0,0,False)]):
            at = now+4+i
            write([f'lab_memory_recall_{name}{{job="LabMemory-recall"}} {value} {at*1000}'
                   for name,value in zip(("attempts","failures","streak"),(attempts,errors,peak))])
            actual = failures(at)
            assert actual == (calls if alarm else calls-recall), (i,actual)
        assert failures(now+660) == workers - {"LabMemory-daily"}
        assert failures(now+1500) == workers
        print("PASS memory stages, abstention, recovery and missing heartbeats")

        stamp = now * 1000
        rows = [f'up{{job="{job}"}} 1 {stamp}' for job in jobs]
        rows += [f'probe_success{{job="integrations/blackbox/{name}"}} 1 {stamp}' for name in probes if name != "openclaw_health"]
        rows += [f'vps_systemd_service_up{{job="vps",service="{name}"}} 1 {stamp}' for name in ("caddy", "xray", "frps", "haproxy")]
        rows += [f'm204_openwrt_outbox_oldest_timestamp_seconds{{job="m204"}} 0 {stamp}', f'm204_service_up{{job="m204",service="ssh"}} 1 {stamp}', f'ano_owner_outbox_oldest_pending_seconds{{job="alert-bridge"}} 0 {stamp}']
        write(rows)
        missing = query("observatory-data-missing", now)
        assert {(x["metric"].get("job"), x["metric"].get("signal"), x["metric"].get("service")) for x in missing} == {("integrations/blackbox/openclaw_health", "blackbox", None), ("m204", "host_snapshot", None), ("m204", "openwrt_probe", None), ("vps", "systemd", "subscription")}, missing
        write([f'probe_success{{job="integrations/blackbox/openclaw_health"}} 1 {stamp}', f'm204_snapshot_timestamp_seconds{{job="m204"}} {now} {stamp}', f'm204_openwrt_probe_unavailable{{job="m204"}} 0 {stamp}', f'vps_systemd_service_up{{job="vps",service="subscription"}} 1 {stamp}'])
        assert not query("observatory-data-missing", now)
        for name in ("emby_public", "bitwarden_public", "immich_public", "vps_derp_public"):
            absent = query("observatory-data-missing", now + 301)
            assert ("integrations/blackbox/" + name, "blackbox") in {(x["metric"].get("job"), x["metric"].get("signal")) for x in absent}, (name, absent)
        for uid in ("m204-snapshot-stale", "openwrt-probe-unavailable", "openwrt-outbox-stuck", "owner-outbox-stuck", "m204-service-down", "vps-service-down"):
            assert not query(uid, now), uid

        failed = (now + 1) * 1000
        write([f'm204_snapshot_timestamp_seconds{{job="m204"}} {now - 181} {failed}', f'm204_openwrt_probe_unavailable{{job="m204"}} 1 {failed}', f'm204_openwrt_outbox_oldest_timestamp_seconds{{job="m204"}} {now - 301} {failed}', f'm204_service_up{{job="m204",service="ssh"}} 0 {failed}', f'ano_owner_outbox_oldest_pending_seconds{{job="alert-bridge"}} 301 {failed}', f'vps_systemd_service_up{{job="vps",service="xray"}} 0 {failed}'])
        for uid in ("m204-snapshot-stale", "openwrt-probe-unavailable", "openwrt-outbox-stuck", "owner-outbox-stuck", "m204-service-down", "vps-service-down"):
            assert len(query(uid, now + 1)) == 1, uid
        restored = (now + 2) * 1000
        write([f'm204_snapshot_timestamp_seconds{{job="m204"}} {now + 2} {restored}', f'm204_openwrt_probe_unavailable{{job="m204"}} 0 {restored}', f'm204_openwrt_outbox_oldest_timestamp_seconds{{job="m204"}} 0 {restored}', f'm204_service_up{{job="m204",service="ssh"}} 1 {restored}', f'ano_owner_outbox_oldest_pending_seconds{{job="alert-bridge"}} 0 {restored}', f'vps_systemd_service_up{{job="vps",service="xray"}} 1 {restored}'])
        for uid in ("m204-snapshot-stale", "openwrt-probe-unavailable", "openwrt-outbox-stuck", "owner-outbox-stuck", "m204-service-down", "vps-service-down"):
            assert not query(uid, now + 2), uid
        print("PASS missing target, healthy baseline, six failure signals, and six recoveries")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
'''


def main():
    ruby = 'require "yaml"; require "json"; puts JSON.generate(YAML.load_file(ARGV[0]))'
    parsed = subprocess.run(["ruby", "-e", ruby, str(RULES)], check=True, text=True, capture_output=True)
    config = json.loads(parsed.stdout)
    rules = {item["uid"]: item["data"][0]["model"]["expr"] for group in config["groups"] for item in group["rules"]}
    expected = {"observatory-data-missing", "m204-snapshot-stale", "openwrt-probe-unavailable", "openwrt-outbox-stuck", "owner-outbox-stuck", "m204-service-down", "vps-service-down"}
    if set(rules) != expected:
        raise AssertionError(f"unexpected rule IDs: {set(rules) ^ expected}")
    memory = subprocess.check_output(["ruby", "-e", ruby, str(RULES.with_name("lab-memory.yaml"))], text=True)
    rule, = json.loads(memory)["groups"][0]["rules"]
    rules[rule["uid"]] = rule["data"][0]["model"]["expr"]
    result = subprocess.run(["orb", "-m", "nyannyan", "-u", "root", "python3", "-c", REMOTE_TEST], input=json.dumps(rules), text=True)
    return result.returncode


if __name__ == "__main__":
    sys.exit(main())
