#!/usr/bin/env python3
"""Stage Habitat probes or Grafana provisioning in the live Observatory."""

import argparse
import json
import re
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
BEGIN = "// BEGIN HABITAT OBSERVABILITY"
END = "// END HABITAT OBSERVABILITY"
ALLOY_FILE = "alloy/config.alloy"
ALERT_FILE = "grafana/provisioning/alerting/habitat.yaml"
PROVIDER_FILE = "grafana/provisioning/dashboards/habitat.yaml"
DASHBOARD_FILE = "grafana/provisioning/habitat-dashboards/habitat-overview.json"

REMOTE = r'''
import datetime, fcntl, hashlib, json, os, pathlib, stat, subprocess, sys, tempfile, time
import urllib.parse, urllib.request

args = json.load(sys.stdin)
stage = args["stage"]
expected_dashboard = args["update_dashboard_from"]
paths = args["paths"]
project = "amadeus-network-observatory"
root = pathlib.Path("/var/lib/casaos/apps/network-observatory")
backup_root = pathlib.Path("/DATA/AppData/network-observatory/backups")
alloy = project + "-alloy-1"
grafana = project + "-grafana-1"
victoria = project + "-victoriametrics-1"

def docker(*command, data=None, timeout=20, include_stderr=False):
    return subprocess.run(
        ["docker", *command], input=data, check=True, timeout=timeout, stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT if include_stderr else subprocess.PIPE,
    ).stdout.decode()

def verify_target(name, service, mounts):
    state, = json.loads(docker("inspect", name))
    labels = state["Config"]["Labels"]
    actual = {mount["Destination"]: mount["Source"] for mount in state["Mounts"]}
    if (
        not state["State"]["Running"]
        or labels.get("com.docker.compose.project") != project
        or labels.get("com.docker.compose.service") != service
        or any(pathlib.Path(actual.get(destination, "/")).resolve() != (root / relative).resolve()
               for destination, relative in mounts.items())
    ):
        raise RuntimeError("Unexpected Observatory container or bind mounts: " + name)

def read(relative):
    path = root / relative
    if path.is_symlink():
        raise RuntimeError("Unsafe configuration path: " + relative)
    return path.read_bytes() if path.exists() else None

def atomic(relative, payload):
    path = root / relative
    if payload is None:
        path.unlink(missing_ok=True)
        return
    path.parent.mkdir(exist_ok=True)
    mode = stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o644
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix="."+path.name+".", delete=False) as tmp:
        temporary = pathlib.Path(tmp.name)
        try:
            os.fchmod(tmp.fileno(), mode)
            tmp.write(payload)
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)

def vm_query(query):
    address = docker("inspect", victoria, "--format",
                     '{{(index .NetworkSettings.Networks "ano_internal").IPAddress}}').strip()
    url = "http://" + address + ":8428/api/v1/query?" + urllib.parse.urlencode({"query": query})
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(url, timeout=5) as response:
        return json.load(response)["data"]["result"]

def signals_ready(after=0):
    for metric, job in (
        ("habitat_probe_success", "integrations/blackbox/habitat_ready"),
        ("habitat_probe_success", "integrations/blackbox/habitat_ha_ingress"),
        ("habitat_ha_ready", "habitat"),
        ("up", "habitat"),
    ):
        selector = f'{metric}{{job="{job}"}}'
        results = vm_query(f"timestamp({selector}) and ({selector} == 1)")
        if not results or not all(float(series["value"][1]) >= after for series in results):
            return False
    return True

def wait_probe_series(after):
    for _ in range(65):
        try:
            if signals_ready(after):
                return
        except OSError:
            pass
        time.sleep(2)
    raise RuntimeError("Missing healthy Habitat probes or metrics after Alloy restart")

def wait_grafana(after):
    for _ in range(25):
        try:
            health = json.loads(docker("exec", grafana, "curl", "-fsS", "--max-time", "3",
                                      "http://localhost:3000/api/health"))
            lines = docker("logs", "--since", after, grafana, include_stderr=True)
            for kind in ("alerting", "dashboard"):
                matching = [line for line in lines.splitlines() if "logger=provisioning." + kind in line]
                if any("level=error" in line for line in matching):
                    raise RuntimeError("Grafana " + kind + " provisioning failed")
                if not any("finished to provision" in line for line in matching):
                    break
            else:
                if health.get("database") == "ok":
                    return
        except subprocess.CalledProcessError:
            pass
        time.sleep(2)
    raise RuntimeError("Grafana did not finish provisioning")

def restart_grafana():
    after = datetime.datetime.now(datetime.timezone.utc).isoformat()
    docker("restart", grafana, timeout=45)
    wait_grafana(after)

verify_target(alloy, "alloy", {"/etc/alloy/config.alloy": paths["alloy"]})
verify_target(grafana, "grafana", {"/etc/grafana/provisioning": "grafana/provisioning"})

# Only applying changes holds the lock. A preview never writes production files.
if args["apply"]:
    lock = open("/run/lock/ano-habitat-deploy.lock", "a", encoding="ascii")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)

def probe_check(url):
    docker("exec", grafana, "curl", "-fsS", "--max-time", "4", url)
alloy_path = paths["alloy"]
grafana_paths = [paths[k] for k in ("alert", "provider", "dashboard")]

if args["remove"]:
    if stage == "probes":
        if read(paths["alert"]) is not None:
            raise RuntimeError("Remove the Habitat Grafana alert before removing probes")
        original = read(alloy_path)
        start, installed, end = original.partition(b"\n\n" + args["fragment"].encode())
        if not installed:
            raise RuntimeError("Installed Habitat Alloy block does not match source")
        replacement = start + end
    else:
        for relative in grafana_paths:
            if read(relative) != args["files"][relative].encode():
                raise RuntimeError("Habitat Grafana file changed: " + relative)
else:
    if stage == "probes":
        original = read(alloy_path)
        fragment = args["fragment"].encode()
        if fragment in original:
            replacement = original
        elif b"BEGIN HABITAT OBSERVABILITY" in original or b"END HABITAT OBSERVABILITY" in original:
            raise RuntimeError("Another Habitat Alloy block is present")
        else:
            replacement = original + b"\n\n" + fragment
        for url in ("http://host.docker.internal:8123/manifest.json",
                    "http://host.orb.internal:18812/healthz",
                    "http://host.orb.internal:18812/metrics"):
            probe_check(url)
    else:
        if not signals_ready():
            raise RuntimeError("Apply Habitat probes and verify all signals before provisioning alerts")
        if "HabitatUnavailable" not in docker(
            "exec", project + "-alert-bridge-1", "grep", "-m", "1", "HabitatUnavailable", "/app/alert_bridge.py"
        ):
            raise RuntimeError("Deploy the Habitat notification copy to the alert bridge first")
        for relative in grafana_paths:
            original = read(relative)
            if expected_dashboard and relative == paths["dashboard"]:
                if original is None:
                    raise RuntimeError("Install the Habitat dashboard before updating it")
                if original != args["files"][relative].encode() and hashlib.sha256(original).hexdigest() != expected_dashboard:
                    raise RuntimeError("Live Habitat dashboard does not match the expected SHA-256")
            elif original != args["files"][relative].encode() and (expected_dashboard or original is not None):
                raise RuntimeError("Existing Habitat Grafana file differs: " + relative)

if stage == "probes":
    sys.path.insert(0, str(root / "scripts"))
    from alloy_guard import Guard
    guard = Guard()
    if original != guard.files["config.alloy"]:
        raise RuntimeError("Concurrent Alloy edit")
    guard.plan(replacement, guard.files["blackbox.yml"], args["alloy_review"], args["apply"])
    before = {alloy_path: original}
else:
    before = {relative: read(relative) for relative in ([paths["dashboard"]] if expected_dashboard else grafana_paths)}

operation = "UPDATE DASHBOARD" if expected_dashboard else "REMOVE" if args["remove"] else "INSTALL"
print(f"{operation} PREFLIGHT {stage} ready", flush=True)
if not args["apply"]:
    sys.exit(0)

backup = pathlib.Path(tempfile.mkdtemp(prefix="habitat-" + stage + "-", dir=backup_root))
for relative, content in before.items():
    if content is not None:
        saved = backup / relative
        saved.parent.mkdir(parents=True, exist_ok=True)
        saved.write_bytes(content)

delete_rule = b'{"apiVersion":1,"deleteRules":[{"orgId":1,"uid":"habitat-unavailable"}]}\n'
try:
    if stage == "probes":
        if original == replacement and not args["remove"] and not signals_ready():
            raise RuntimeError("Installed Habitat probes are not healthy")
        if original != replacement:
            atomic(alloy_path, replacement)
            after = time.time()
            docker("restart", alloy, timeout=45)
            if docker("exec", alloy, "cat", "/etc/alloy/config.alloy").encode() != replacement:
                raise RuntimeError("Alloy is not using the staged configuration")
            if not args["remove"]:
                wait_probe_series(after)
            guard.finish()
    elif expected_dashboard:
        relative = paths["dashboard"]
        payload = args["files"][relative].encode()
        if before[relative] != payload:
            atomic(relative, payload)
        mounted = docker("exec", grafana, "cat", "/etc/" + relative)
        if mounted.encode() != payload:
            raise RuntimeError("Grafana did not receive the updated dashboard file")
    elif args["remove"]:
        # Keep the dedicated provider for one provisioning pass so it deletes its dashboard.
        atomic(paths["dashboard"], None)
        atomic(paths["alert"], delete_rule)
        restart_grafana()
        atomic(paths["alert"], None)
        atomic(paths["provider"], None)
    else:
        for relative in grafana_paths:
            atomic(relative, args["files"][relative].encode())
        restart_grafana()
except BaseException:
    if stage == "probes":
        if original != replacement:
            atomic(alloy_path, original)
            docker("restart", alloy, timeout=45)
    elif expected_dashboard:
        atomic(paths["dashboard"], before[paths["dashboard"]])
    elif before[paths["alert"]] is None:
        atomic(paths["dashboard"], before[paths["dashboard"]])
        atomic(paths["alert"], delete_rule)
        restart_grafana()
        atomic(paths["alert"], None)
        atomic(paths["provider"], before[paths["provider"]])
    else:
        for relative, content in before.items():
            atomic(relative, content)
        restart_grafana()
    raise
finally:
    print("Checkpoint:", backup, flush=True)
'''

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", choices=("probes", "grafana"))
    parser.add_argument("--alloy-review", metavar="SHA256")
    parser.add_argument("--apply", action="store_true", help="apply after preflight")
    parser.add_argument("--remove", action="store_true", help="remove only unchanged Habitat configuration")
    parser.add_argument("--update-dashboard-from", metavar="SHA256",
                        help="update only the installed dashboard with a matching digest")
    arguments = parser.parse_args()
    if arguments.update_dashboard_from and (
        arguments.stage != "grafana" or arguments.remove
        or not re.fullmatch(r"[0-9a-f]{64}", arguments.update_dashboard_from)
    ):
        parser.error("--update-dashboard-from requires grafana, a SHA-256 digest and no --remove")

    source = (ROOT / ALLOY_FILE).read_text()
    if source.count(BEGIN) != 1 or source.count(END) != 1:
        raise ValueError("Expected exactly one Habitat Alloy block")
    fragment = BEGIN + source.split(BEGIN, 1)[1].split(END, 1)[0] + END + "\n"
    paths = {"alloy": ALLOY_FILE, "alert": ALERT_FILE, "provider": PROVIDER_FILE, "dashboard": DASHBOARD_FILE}
    files = {path: (ROOT / path).read_text() for path in (ALERT_FILE, PROVIDER_FILE, DASHBOARD_FILE)}
    return subprocess.run(
        ["orb", "-m", "nyannyan", "-u", "root", "python3", "-c", REMOTE],
        text=True,
        input=json.dumps(vars(arguments) | {"fragment": fragment, "paths": paths, "files": files}),
    ).returncode


if __name__ == "__main__":
    raise SystemExit(main())
