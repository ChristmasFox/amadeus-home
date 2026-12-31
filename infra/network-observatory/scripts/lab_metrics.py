import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

STATE = Path.home() / ".local/state/amadeus"
RELEASE = STATE / "lab-auto-release"
IMPORT = """
import subprocess, sys, urllib.request as http
address = subprocess.check_output([
    "docker", "inspect", "amadeus-network-observatory-victoriametrics-1",
    "--format", '{{(index .NetworkSettings.Networks "ano_internal").IPAddress}}',
], text=True).strip()
url = "http://" + address + ":8428/api/v1/import/prometheus"
with http.build_opener(http.ProxyHandler({})).open(url, data=sys.stdin.buffer.read(), timeout=5) as response:
    if response.status != 204:
        raise SystemExit("Unexpected VictoriaMetrics response")
"""


def sample(metric, value, timestamp, **labels):
    if not all(re.fullmatch("[a-z0-9_-]{1,50}", text) for text in labels.values()):
        raise ValueError("Invalid label")
    attributes = ",".join(f'{name}="{text}"' for name, text in labels.items())
    return f"lab_cicd_{metric}{{{attributes}}} {value} {int(timestamp * 1000)}"


def incidents(root, now):
    active = 0
    for group in ("pending", "archive"):
        for path in (root / group).glob("*.json"):
            try:
                event = json.loads(path.read_bytes())
            except FileNotFoundError:
                continue
            if event.get("drill") or event.get("incident") != event["key"]:
                continue
            start = event["first_seen"]
            labels = {"incident": event["key"]}
            if event.get("resolved_at"):
                end = event["resolved_at"]
                if end < now - 90 * 86400:
                    continue
                yield sample("recovery_seconds", max(0, end - start), end, **labels)
                yield sample("recovery_ack", int(bool(event.get("developer_ack") or event.get("guardian_ack") or event.get("ack"))), end, **labels)
                yield sample("recovery_repeated", int(event.get("attempts", 1) > 1), end, **labels)
            elif group == "pending":
                active += 1
            else:
                continue
            yield sample("incident", 1, start, **labels)
    yield sample("open_incidents", active, now)


def seconds(iso):
    return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()


def delivery(ci, cd, job, main, live, result, log, now):
    for ref, sha in (("main", main), ("live", live)):
        if re.fullmatch("[0-9a-f]{40}", sha):
            yield sample("revision", now, now, ref=ref, sha=sha[:12])
    if job.get("completed_at"):
        now = seconds(job["completed_at"])
    yield sample("runner_seen", now, now)
    if ci["conclusion"] not in ("success", "failure", "timed_out"):
        return
    start = seconds(job["started_at"])
    attempt = f'{cd["id"]}-{cd["run_attempt"]}'
    yield sample("queue_seconds", max(0, start - seconds(cd["run_started_at"])), now, attempt=attempt)
    passed = ci["conclusion"] == "success"
    finished = seconds(ci["updated_at"])
    labels = dict(pipeline="ci", attempt=f'{ci["id"]}-{ci["run_attempt"]}')
    yield sample("success", int(passed), finished, **labels)
    yield sample("duration_seconds", max(0, finished - seconds(ci["run_started_at"])), finished, **labels)
    logged = log.is_file() and start <= log.stat().st_mtime <= now
    if not passed or (ci["head_sha"] != main and not logged):
        return
    labels = dict(pipeline="cd", attempt=attempt)
    yield sample("success", int(result == "success"), now, **labels)
    yield sample("duration_seconds", max(0, now - start), now, **labels)
    if logged:
        body = log.read_text(errors="replace")
        for stage, duration in re.findall(r"^DEPLOY_STAGE=([a-z0-9-]+) seconds=(\d+)$", body, re.M):
            yield sample("stage_seconds", int(duration), now, stage=stage)
        rolled = bool(re.search(r"^CANDIDATE_FAILURE=rollback_started ", body, re.M))
        yield sample("rollback_started", int(rolled), now, attempt=attempt)
        if result == "success" and live == ci["head_sha"]:
            yield sample("deployment", 1, now, attempt=attempt)


def fetch(endpoint):
    command = ["gh", "api", "--hostname", "github.com", "repos/ChristmasFox/" + endpoint]
    # Four independent reads run concurrently. Leave time for the import in the 60s step.
    for attempt in range(1, 4):
        retryable = True
        try:
            data = subprocess.check_output(command, stderr=subprocess.PIPE, timeout=10)
            return json.loads(data)
        except subprocess.TimeoutExpired:
            reason = "timeout"
        except subprocess.CalledProcessError as error:
            status = re.search(rb"\(HTTP ([0-9]{3})\)", error.stderr or b"")
            reason = f"gh exit {error.returncode}"
            if status:
                code = int(status[1])
                reason = f"HTTP {code}"
                retryable = code in (408, 429) or 500 <= code < 600
        except (json.JSONDecodeError, UnicodeDecodeError):
            reason = "invalid JSON"
        # Never publish response bodies, credentials or raw CLI diagnostics in Actions logs.
        print(f"GitHub GET {endpoint} attempt={attempt} failed ({reason})", file=sys.stderr)
        if not retryable or attempt == 3:
            raise RuntimeError(f"GitHub GET failed ({reason})")
        time.sleep(attempt)


def collect(now):
    sha = os.environ["LAB_SHA"]
    run = os.environ["LAB_RUN_ID"]
    cd_id = os.environ["GITHUB_RUN_ID"]
    attempt = os.environ["GITHUB_RUN_ATTEMPT"]
    result = os.environ["LAB_RESULT"]
    if not (re.fullmatch("[0-9a-f]{40}", sha) and all(re.fullmatch("[1-9][0-9]{0,18}", x)
            for x in (run, cd_id, attempt)) and result in ("success", "failure")):
        raise ValueError("Invalid workflow event")
    url = f"amadeus-ops/actions/runs/{cd_id}/attempts/{attempt}"
    with ThreadPoolExecutor(max_workers=4) as pool:
        ci, cd, jobs, branch = pool.map(fetch, (
            f"amadeus-home/actions/runs/{run}", url, url + "/jobs", "amadeus-home/branches/main",
        ))
    if ci["head_sha"] != sha or ci["workflow_id"] != 385519791 or ci["event"] != "push" or ci["head_branch"] != "main":
        raise ValueError("Unexpected CI source")
    job = next(job for job in jobs["jobs"] if job["name"] == "lab")
    live = json.loads((RELEASE / "state.json").read_bytes())["lastCandidateSha"]
    return delivery(ci, cd, job, branch["commit"]["sha"], live, result, RELEASE / "logs" / f"deploy-{sha[:12]}.log", now)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--guardian", action="store_true")
    parser.add_argument("--preview", action="store_true")
    args = parser.parse_args()
    now = time.time()
    points = list(incidents(STATE / "guardian", now))
    if not args.guardian:
        points.extend(collect(now))
    body = "\n".join(points) + "\n"
    if args.preview:
        sys.stdout.write(body)
        return
    subprocess.run(["orb", "-m", "nyannyan", "-u", "root", "python3", "-c", IMPORT],
                   input=body.encode(), timeout=10, check=True)
    print(f"Published {len(points)} Lab metrics")


if __name__ == "__main__":
    main()
