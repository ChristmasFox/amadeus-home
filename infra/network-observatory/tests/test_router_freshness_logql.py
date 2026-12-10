"""Exercise router freshness queries in a disposable, loopback-only Loki process."""

import json
from pathlib import Path
import subprocess
import sys


RULES = Path(__file__).resolve().parents[1] / "grafana/provisioning/alerting/router-freshness.yaml"

REMOTE_TEST = r"""
import json, os, socket, subprocess, sys, tempfile, time, urllib.parse, urllib.request
rules = json.load(sys.stdin)
loopback = socket.gethostbyname("localhost")
with tempfile.TemporaryDirectory(prefix="ano-router-test-") as root:
    binary = os.path.join(root, "loki")
    subprocess.run(["docker", "cp", "amadeus-network-observatory-loki-1:/usr/bin/loki", binary], check=True, stdout=subprocess.DEVNULL)
    os.chmod(binary, 0o700)
    with socket.socket() as sock:
        sock.bind((loopback, 0))
        port = sock.getsockname()[1]
        with socket.socket() as grpc_sock:
            grpc_sock.bind((loopback, 0))
            grpc_port = grpc_sock.getsockname()[1]
    config = os.path.join(root, "config.yaml")
    with open(config, "w") as stream:
        stream.write(f'''auth_enabled: false
server:
  http_listen_address: {loopback}
  http_listen_port: {port}
  grpc_listen_address: {loopback}
  grpc_listen_port: {grpc_port}
  log_level: info
common:
  path_prefix: {root}
  replication_factor: 1
  ring:
    instance_addr: {loopback}
    kvstore:
      store: inmemory
  storage:
    filesystem:
      chunks_directory: {root}/chunks
      rules_directory: {root}/rules
schema_config:
  configs:
    - from: "2024-04-01"
      store: tsdb
      object_store: filesystem
      schema: v13
      index:
        prefix: index_
        period: 24h
analytics:
  reporting_enabled: false
''')
    log = open(os.path.join(root, "loki.log"), "w+")
    proc = subprocess.Popen([binary, "-config.file=" + config, "-frontend.instance-addr=" + loopback], stdout=log, stderr=log)
    url = f"http://{loopback}:{port}"
    try:
        for _ in range(200):
            try:
                urllib.request.urlopen(url + "/ready", timeout=0.5).read()
                break
            except OSError:
                if proc.poll() is not None:
                    raise RuntimeError("disposable Loki exited")
                time.sleep(0.1)
        else:
            raise RuntimeError("disposable Loki did not become ready")

        sockets = subprocess.run(["ss", "-H", "-lntp"], check=True, text=True, capture_output=True).stdout
        listeners = [line.split()[3] for line in sockets.splitlines() if f"pid={proc.pid}," in line]
        assert len(listeners) >= 2 and all(address.startswith(loopback + ":") for address in listeners), listeners

        now = int(time.time())
        def query(uid, when):
            args = urllib.parse.urlencode({"query": rules[uid], "time": when})
            result = json.load(urllib.request.urlopen(url + "/loki/api/v1/query?" + args, timeout=10))
            assert result["status"] == "success", result
            return result["data"]["result"]

        assert len(query("router-route-summary-missing", now)) == 1
        assert len(query("router-snapshot-missing", now)) == 1
        assert not query("router-route-snapshot-stale", now)
        entries = [[str((now - offset) * 1_000_000_000), '{"event":"route_sampler_summary","snapshot_fresh":false}'] for offset in (180, 120, 60)]
        entries.append([str((now - 30) * 1_000_000_000), "snapshot_verified"])
        payload = json.dumps({"streams": [{"stream": {"device": "immortalwrt"}, "values": entries}]}).encode()
        req = urllib.request.Request(url + "/loki/api/v1/push", data=payload, headers={"Content-Type": "application/json"}, method="POST")
        urllib.request.urlopen(req, timeout=10).read()
        assert not query("router-route-summary-missing", now)
        assert not query("router-snapshot-missing", now)
        assert len(query("router-route-snapshot-stale", now)) == 1
        assert not query("router-route-snapshot-stale", now + 301)
        assert len(query("router-route-summary-missing", now + 301)) == 1
        healthy = {"streams": [{"stream": {"device": "immortalwrt"}, "values": [[str((now + 300) * 1_000_000_000), '{"event":"route_sampler_summary","snapshot_fresh":true}']]}]}
        req = urllib.request.Request(url + "/loki/api/v1/push", data=json.dumps(healthy).encode(), headers={"Content-Type": "application/json"}, method="POST")
        urllib.request.urlopen(req, timeout=10).read()
        assert not query("router-route-summary-missing", now + 301)
        assert not query("router-route-snapshot-stale", now + 301)
        print("PASS missing logs, three stale samples, window expiry, and healthy recovery")
    except Exception:
        log.flush()
        log.seek(0)
        print(log.read()[-4000:], file=sys.stderr)
        raise
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        log.close()
"""


def main():
    ruby = 'require "yaml"; require "json"; puts JSON.generate(YAML.load_file(ARGV[0]))'
    parsed = subprocess.run(["ruby", "-e", ruby, str(RULES)], check=True, text=True, capture_output=True)
    config = json.loads(parsed.stdout)
    rules = {item["uid"]: item["data"][0]["model"]["expr"] for group in config["groups"] for item in group["rules"]}
    expected = {"router-route-summary-missing", "router-snapshot-missing", "router-route-snapshot-stale"}
    if set(rules) != expected:
        raise AssertionError(f"unexpected rule IDs: {set(rules) ^ expected}")
    return subprocess.run(["orb", "-m", "nyannyan", "-u", "root", "python3", "-c", REMOTE_TEST], input=json.dumps(rules), text=True).returncode


if __name__ == "__main__":
    sys.exit(main())
