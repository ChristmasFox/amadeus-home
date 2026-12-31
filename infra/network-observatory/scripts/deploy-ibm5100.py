#!/usr/bin/env python3
"""Preview or apply just the IBM-5100 delta to the live Network Observatory."""
import argparse
import inspect
import json
import subprocess
from pathlib import Path

BASE = Path(__file__).resolve().parents[1]
BEGIN = "// BEGIN IBM-5100"
END = "// END IBM-5100"
CONFIG = "alloy/config.alloy"
PROVIDER = "grafana/provisioning/dashboards/ibm5100.yaml"
DATASOURCE = "grafana/provisioning/datasources/ibm5100.yaml"
BOARD = "grafana/provisioning/ibm5100-dashboards/ibm-5100.json"


def remote():
    import datetime
    import fcntl
    import hashlib
    import json
    import os
    import re
    import sqlite3
    import subprocess
    import sys
    import tempfile
    import time
    import urllib.parse
    import urllib.request
    from pathlib import Path

    plan = json.load(sys.stdin)
    stage = plan["stage"]
    paths = list(plan["files"])
    root = Path("/var/lib/casaos/apps/network-observatory")
    data = Path("/DATA/AppData/network-observatory")
    project = "amadeus-network-observatory"
    backup_root = data / "backups"
    http = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    board_uid = "ibm-5100-gaming"
    ds_uid = "ano-ibm5100-vm"

    def docker(*cmd, inp=None):
        return subprocess.run(["docker", *cmd], input=inp, check=True, capture_output=True,
                              timeout=50).stdout.decode()

    def verify(name, mount=None):
        container = f"{project}-{name}-1"
        state, = json.loads(docker("inspect", container))
        labels = state["Config"]["Labels"]
        mounts = {m["Destination"]: m for m in state["Mounts"]}
        if not (state["State"]["Running"] and labels.get("com.docker.compose.project") == project
                and labels.get("com.docker.compose.service") == name):
            raise RuntimeError("Unexpected container " + container)
        if mount:
            target, rel = mount
            if mounts[target]["RW"] or Path(mounts[target]["Source"]).resolve() != (root / rel).resolve():
                raise RuntimeError("Unexpected mount " + target)
        return container, state["NetworkSettings"]["Networks"]["ano_internal"]["IPAddress"]

    alloy, alloy_ip = verify("alloy", ("/etc/alloy/config.alloy", "alloy/config.alloy"))
    grafana, _ = verify("grafana", ("/etc/grafana/provisioning", "grafana/provisioning"))
    _, vm = verify("victoriametrics")
    if plan["apply"]:
        lock = open("/run/lock/ano-habitat-deploy.lock", "a")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def fetch(url):
        with http.open(url, timeout=4) as r:
            return r.read()

    def query(expr):
        url = urllib.parse.urlencode({"query": expr, "latency_offset": "1s", "nocache": "1"})
        return json.loads(fetch(f"http://{vm}:8428/api/v1/query?" + url))["data"]["result"]

    def dashboards():
        db = sqlite3.connect(f"file:{data}/grafana/grafana.db?mode=ro", uri=True, timeout=4)
        try:
            boards = {name: (json.loads(value)["spec"], folder) for name, value, folder in
                      db.execute("SELECT name,value,folder FROM resource WHERE resource='dashboards'")}
            folders = {name: json.loads(value)["spec"]["title"] for name, value in
                       db.execute("SELECT name,value FROM resource WHERE resource='folders'")}
            sources = {uid: (name, json.loads(opts)) for uid, name, opts in
                       db.execute("SELECT uid,name,json_data FROM data_source WHERE org_id=1")}
            return boards, folders, sources
        finally:
            db.close()

    def read():
        files = {}
        for rel in paths:
            p = root / rel
            if not p.resolve().is_relative_to(root) or p.resolve() != p or (p.exists() and not p.is_file()):
                raise RuntimeError("Unexpected path " + rel)
            files[rel] = p.read_bytes() if p.exists() else None
        return files

    def fingerprints(files):
        return {k: hashlib.sha256(v).hexdigest() if v is not None else None for k, v in files.items()}

    def save(rel, content):
        dest = root / rel
        if stage == "alloy":
            # The running container has a single-file bind. Keep the same inode.
            with dest.open("r+b") as f:
                f.write(content)
                f.truncate()
                f.flush()
                os.fsync(f.fileno())
        elif content is None:
            dest.unlink(missing_ok=True)
        else:
            dest.parent.mkdir(exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=dest.parent, prefix=".ibm-", delete=False) as f:
                f.write(content)
                os.fchmod(f.fileno(), 0o644)
                f.flush()
                os.fsync(f.fileno())
            os.replace(f.name, dest)

    def wait(condition, reason, seconds=55):
        for _ in range(seconds):
            try:
                if condition():
                    return
            except urllib.error.HTTPError as exc:
                if 400 <= exc.code < 500:
                    raise
            except (OSError, sqlite3.OperationalError, subprocess.CalledProcessError):
                pass
            time.sleep(1)
        raise RuntimeError(reason)

    def apply_alloy(files):
        path, = paths
        save(path, files[path])
        if docker("exec", alloy, "cat", "/etc/alloy/config.alloy").encode() != files[path]:
            raise RuntimeError("Bind mount did not see update")
        start = int(time.time())
        fetch(f"http://{alloy_ip}:12345/-/reload")
        fetch(f"http://{alloy_ip}:12345/-/ready")
        if plan["begin"].encode() in files[path]:
            def fresh():
                results = query('timestamp(ibm5100_reachable{job="ibm5100",instance="IBM-5100"})')
                return len(results) == 1 and float(results[0]["value"][1]) >= start
            wait(fresh, "No fresh scrape status after reload")
            if query('up{job="ibm5100"}'):
                raise RuntimeError("Unexpected global up metric for a sleeping PC")
        wait(lambda: query('up{job="alloy"} == 1'), "Alloy self-scrape unavailable")

    def healthy():
        return json.loads(docker("exec", grafana, "curl", "-fsS", "--max-time", "3",
                                 "http://localhost:3000/api/health"))["database"] == "ok"

    def apply_grafana(files):
        provider, datasource, board = paths
        current = read()
        only_dashboard = (files[board] is not None and current[board] is not None
                          and current[provider] == files[provider] and current[datasource] == files[datasource])
        if files[board] is None and board_uid in dashboards()[0]:
            # Give the active provider one scan to delete its dashboard.
            save(board, None)
            wait(lambda: board_uid not in dashboards()[0], "Provider did not prune dashboard", 40)
        for k in (board, datasource, provider):
            if current[k] != files[k]:
                save(k, files[k])
        since = datetime.datetime.now(datetime.timezone.utc).isoformat()
        if not only_dashboard:
            docker("restart", grafana)
        wait(healthy, "Grafana database unavailable")
        def ready():
            boards, folders, sources = dashboards()
            if not prior_boards.issubset(boards) or not prior_sources.issubset(sources):
                return False
            if files[board] is None:
                return board_uid not in boards and ds_uid not in sources
            if board_uid not in boards or ds_uid not in sources:
                return False
            spec, folder = boards[board_uid]
            desired = json.loads(files[board])
            def queries(spec):
                return sorted((p["id"], p["title"], [t["expr"] for t in p.get("targets", [])])
                              for p in spec["panels"])
            return (queries(spec) == queries(desired)
                    and folders.get(folder) == "06 游戏电脑" and spec["title"] == desired["title"]
                    and len(spec["panels"]) == len(desired["panels"])
                    and sources[ds_uid][1].get("timeInterval") == "2s")
        wait(ready, "Grafana provisioning incomplete")
        logs = subprocess.run(["docker", "logs", "--since", since, grafana],
                              capture_output=True, timeout=10, text=True, check=True)
        # The live stack does not mount optional plugin provisioning. Check the
        # changed providers and the pre-existing alerting rules specifically.
        if any("level=error" in s and re.search(r"logger=provisioning\.(dashboard|datasource|alerting)", s)
               for s in (logs.stdout + logs.stderr).splitlines()):
            raise RuntimeError("Grafana reported provisioning errors")

    query("vector(1)")
    if not healthy():
        raise RuntimeError("Grafana failed its preflight")
    boards, folders, sources = dashboards()
    prior_boards = set(boards) - {board_uid}
    prior_sources = set(sources) - {ds_uid}
    old = read()
    if plan["rollback"]:
        ident = plan["rollback"]
        if not re.fullmatch("ibm5100-" + stage + "-[a-z0-9_]+", ident):
            raise RuntimeError("Unexpected snapshot name")
        folder = backup_root / ident
        meta = json.loads((folder / "manifest.json").read_text())
        if fingerprints(old) != meta["after"]:
            raise RuntimeError("Live configuration changed since this backup")
        new = {p: (folder / p).read_bytes() if meta["before"][p] else None for p in paths}
        if fingerprints(new) != meta["before"]:
            raise RuntimeError("Backup integrity check failed")
    elif stage == "alloy":
        path, = paths
        text = old[path].decode()
        begin, end = plan["begin"], plan["end"]
        if text.count(begin) != text.count(end) or text.count(begin) > 1:
            raise RuntimeError("Unexpected Alloy markers")
        edit = plan["files"][path]
        if begin in text:
            first, last = text.index(begin), text.index(end) + len(end)
            if last < first:
                raise RuntimeError("Inverted Alloy markers")
            result = text[:first] + edit + text[last:]
        else:
            if '"ibm5100"' in text:
                raise RuntimeError("Unmanaged scrape")
            result = text + "\n" + edit + "\n"
        new = {path: result.encode()}
    else:
        new = {key: value.encode() for key, value in plan["files"].items()}
        if old[paths[0]] is None and (any(old.values()) or board_uid in boards or ds_uid in sources
                                    or any(n == "ANO IBM-5100" for n, _ in sources.values())):
            raise RuntimeError("Unexpected unmanaged dashboard or datasource")
        if old[paths[0]] and (b"name: IBM-5100" not in old[paths[0]] or not old[paths[2]]
                              or json.loads(old[paths[2]])["uid"] != board_uid):
            raise RuntimeError("Unexpected managed provider")
        for panel in json.loads(new[paths[2]])["panels"]:
            for target in panel.get("targets", []):
                query(target["expr"])

    if stage == "alloy":
        path, = paths
        if docker("exec", alloy, "cat", "/etc/alloy/config.alloy").encode() != old[path]:
            raise RuntimeError("Alloy file differs from its bind mount")
        sys.path.insert(0, str(root / "scripts"))
        from alloy_guard import Guard
        guard = Guard()
        if old[path] != guard.files["config.alloy"]:
            raise RuntimeError("Concurrent Alloy edit")
        guard.plan(new[path], guard.files["blackbox.yml"], plan["alloy_review"], plan["apply"])
    summary = {"stage": stage, "boards": len(boards), "sources": len(sources),
               "changed": [p for p in paths if new[p] != old[p]], "before": fingerprints(old)}
    print(json.dumps(summary), flush=True)
    if not plan["apply"] or old == new:
        return
    if read() != old:
        raise RuntimeError("Concurrent configuration change")
    backup = Path(tempfile.mkdtemp(dir=backup_root, prefix="ibm5100-" + stage + "-"))
    for name, content in old.items():
        if content is not None:
            (backup / name).parent.mkdir(parents=True, exist_ok=True)
            (backup / name).write_bytes(content)
    (backup / "manifest.json").write_text(json.dumps({"before": fingerprints(old), "after": fingerprints(new)}))
    print("Backup", backup.name, flush=True)
    change = apply_alloy if stage == "alloy" else apply_grafana
    try:
        change(new)
        if read() != new:
            raise RuntimeError("Post-apply digest mismatch")
        if stage == "alloy":
            guard.finish()
    except BaseException:
        if any(v not in (old[k], new[k]) for k, v in read().items()):
            raise RuntimeError("Concurrent edit detected, preserved backup " + backup.name)
        change(old)
        raise
    print("Verified", stage, flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", choices=["alloy", "grafana"])
    parser.add_argument("--alloy-review", metavar="SHA256")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--rollback", metavar="BACKUP_NAME")
    args = parser.parse_args()
    if args.stage == "alloy":
        text = (BASE / CONFIG).read_text()
        if text.count(BEGIN) != 1 or text.count(END) != 1:
            raise SystemExit("Missing or duplicate IBM block")
        files = {CONFIG: text[text.index(BEGIN):text.index(END) + len(END)]}
    else:
        files = {path: (BASE / path).read_text() for path in (PROVIDER, DATASOURCE, BOARD)}
    payload = dict(vars(args), begin=BEGIN, end=END, files=files)
    command = inspect.getsource(remote) + "\nremote()"
    rc = subprocess.run(["orb", "-m", "nyannyan", "-u", "root", "python3", "-c", command],
                        input=json.dumps(payload), text=True).returncode
    raise SystemExit(rc)


if __name__ == "__main__":
    main()
