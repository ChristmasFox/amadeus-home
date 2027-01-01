#!/usr/bin/env python3
"""Deploy Lab main as candidates; formal SemVer tags only on explicit approval."""

from __future__ import annotations

import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from typing import Any, TextIO

REPOSITORY = "ChristmasFox/amadeus-lab"
REMOTE = "origin"
BRANCH = "main"
STATE_ROOT = Path.home() / ".local/state/amadeus/lab-auto-release"
RELEASE_STATE_ROOT = Path.home() / ".local/state/amadeus/releases"
BACKUP_ROOT = Path("/Volumes/Avalon/backups/operation-skuld")
CHECKPOINT_ROOT = BACKUP_ROOT / "deploy"
WORKTREE_NAME = "release-worktree"
MAX_DEPLOY_ATTEMPTS = 3
STATE_SCHEMA_V1 = "lab-main-auto-release/v1"
STATE_SCHEMA = "lab-main-auto-release/v2"
LAB_PATH_PREFIXES = (
    "plugins/amadeus/",
    "plugins/pubg/",
    "integrations/openclaw/",
    "infra/docker/casaos/openclaw/",
    # Version-pinned OpenClaw/WhatsApp runtime patches and their shared helpers.
    "scripts/patch-openclaw-",
    "scripts/test-patch-openclaw-",
    "scripts/openclaw-voice-",
)
LAB_PATH_FILES = {
    "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
    "scripts/deploy-openclaw.sh", "scripts/openclaw_prepare.py", "scripts/openclaw_telemetry_mount.py",
    "scripts/lab_release_smoke.py",
}



class AutomationError(RuntimeError):
    pass


def git(root: Path, *args: str, check: bool = True, capture: bool = True) -> str:
    result = subprocess.run(
        ["git", "-C", str(root), *args], text=True,
        stdout=subprocess.PIPE if capture else None,
        stderr=subprocess.PIPE if capture else None,
    )
    if check and result.returncode:
        detail = (result.stderr or "").strip()
        raise AutomationError(f"git {args[0]} failed ({result.returncode})" + (f": {detail}" if detail else ""))
    return (result.stdout or "").strip()


def command(args: list[str], *, cwd: Path, env: dict[str, str] | None = None,
            capture: bool = True, timeout: int = 60) -> str:
    result = subprocess.run(
        args, cwd=cwd, env=env, text=True, timeout=timeout,
        stdout=subprocess.PIPE if capture else None,
        stderr=subprocess.PIPE if capture else None,
    )
    if result.returncode:
        raise AutomationError(f"{Path(args[0]).name} failed ({result.returncode})")
    return (result.stdout or "").strip()


def ensure_private_dir(path: Path) -> None:
    if path.is_symlink():
        raise AutomationError(f"protected state path is a symlink: {path}")
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(path, 0o700)
    if path.stat().st_mode & 0o077:
        raise AutomationError(f"protected state directory permissions are too broad: {path}")


def load_state() -> dict[str, Any] | None:
    path = STATE_ROOT / "state.json"
    if not path.exists():
        return None
    if path.is_symlink() or not path.is_file() or path.stat().st_mode & 0o077:
        raise AutomationError("Lab auto-release state must be a regular mode-0600 file")
    data = json.loads(path.read_text(encoding="utf-8"))
    schema = data.get("schema")
    if schema == STATE_SCHEMA_V1:
        pending = data.get("pending")
        if isinstance(pending, dict) and "kind" not in pending:
            pending["kind"] = "formal"
            data["pending"] = pending
        data["schema"] = STATE_SCHEMA
        return data
    if schema != STATE_SCHEMA:
        raise AutomationError("Lab auto-release state schema is unsupported")
    return data


def save_state(data: dict[str, Any]) -> None:
    ensure_private_dir(STATE_ROOT)
    destination = STATE_ROOT / "state.json"
    fd, temporary_name = tempfile.mkstemp(prefix=".state.", dir=STATE_ROOT)
    temporary = Path(temporary_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(data, stream, ensure_ascii=False, sort_keys=True, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)


MAIN_TREE_SERVICES = ("com.amadeus.pubg-intelligence-lab",)


def main_worktree(root: Path) -> Path:
    """The primary checkout, whichever worktree this script runs from."""
    common = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir")
    return Path(common).parent


def sync_main_tree_dependencies(root: Path) -> None:
    """Install the main checkout's dependencies when its lockfile / package.json files changed.

    Services run straight from that checkout (the PUBG Intelligence Lab LaunchAgent); a dependency change that was
    pulled but not installed crash-looped it and the public site answered 502. Never blocks a release: a failure is
    reported and the next cycle tries again.
    """
    script = root / "scripts/sync-main-deps.sh"
    if not script.is_file():
        return
    try:
        tree = main_worktree(root)
        args = ["bash", str(script)]
        for label in MAIN_TREE_SERVICES:
            args += ["--restart", label]
        args.append(str(tree))
        result = subprocess.run(args, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=1800)
        for line in (result.stdout or "").splitlines():
            if line.startswith("DEPS_SYNC"):
                print("LAB_" + line)
        if result.returncode:
            print("LAB_DEPS_SYNC=failed detail=" + (result.stdout or "").strip().splitlines()[-1][:300])
    except (AutomationError, OSError, subprocess.TimeoutExpired) as exc:
        print("LAB_DEPS_SYNC=failed detail=" + str(exc))


def fetch_main(root: Path) -> str:
    git(root, "fetch", "--prune", REMOTE, BRANCH, "--tags")
    return git(root, "rev-parse", f"{REMOTE}/{BRANCH}")


def is_ancestor(root: Path, ancestor: str, descendant: str) -> bool:
    return subprocess.run(
        ["git", "-C", str(root), "merge-base", "--is-ancestor", ancestor, descendant],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    ).returncode == 0


def lab_source_changes(root: Path, previous_sha: str, current_sha: str) -> list[str]:
    if previous_sha == current_sha:
        return []
    if not is_ancestor(root, previous_sha, current_sha):
        raise AutomationError("last processed Lab main commit is not an ancestor of current main")
    raw = git(root, "diff", "--name-only", f"{previous_sha}..{current_sha}")
    paths = [path for path in raw.splitlines() if path]
    return [
        path for path in paths
        if path in LAB_PATH_FILES or any(path == prefix or path.startswith(prefix) for prefix in LAB_PATH_PREFIXES)
    ]


def checkout_for_sha(root: Path, sha: str) -> Path:
    ensure_private_dir(STATE_ROOT)
    worktree = STATE_ROOT / WORKTREE_NAME
    if worktree.is_symlink():
        raise AutomationError("managed release worktree path must not be a symlink")
    if worktree.exists():
        if git(root, "-C", str(worktree), "rev-parse", "--is-inside-work-tree") != "true":
            raise AutomationError("managed release worktree path is not a Git worktree")
        if git(worktree, "status", "--porcelain"):
            raise AutomationError("managed release worktree has unexpected changes")
        if git(worktree, "rev-parse", "HEAD") != sha:
            git(worktree, "checkout", "--detach", sha)
    else:
        git(root, "worktree", "add", "--detach", str(worktree), sha)
    return worktree


def release_version_from_commit(root: Path, sha: str) -> str | None:
    subject = git(root, "show", "-s", "--format=%s", sha)
    prefix = "chore(lab): release v"
    if not subject.startswith(prefix):
        return None
    version = subject.removeprefix(prefix)
    if not all(part.isdecimal() for part in version.split(".")) or len(version.split(".")) != 3:
        return None
    return version


def _neutral(text: str) -> str:
    # The owner notice must not name the runtime vendor (amadeus-version check).
    import re
    return re.sub(r"openclaw", "Lab 运行时", text, flags=re.IGNORECASE).strip()


def current_version(tree: Path) -> str:
    return (tree / "VERSION").read_text(encoding="utf-8").strip()


def prepare_candidate(root: Path, source_sha: str, state: dict[str, Any]) -> dict[str, Any]:
    """Queue a candidate deploy of main SHA without bumping VERSION or tagging."""
    tree = checkout_for_sha(root, source_sha)
    version = current_version(tree)
    state["pending"] = {
        "kind": "candidate",
        "sourceSha": source_sha,
        "releaseSha": source_sha,
        "version": version,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "attempts": 0,
        "deployed": False,
    }
    save_state(state)
    return state["pending"]


def prepare_formal(root: Path, sha: str, version: str, state: dict[str, Any]) -> dict[str, Any]:
    parent = git(root, "rev-parse", f"{sha}^")
    if parent != state.get("lastProcessedMainSha"):
        raise AutomationError("formal release base has not completed CD")
    tag = f"lab/v{version}"
    if git(root, "tag", "--list", tag):
        raise AutomationError("formal tag already exists before deployment")
    command(["bash", "scripts/amadeus-version.sh", "check"], cwd=root)
    return {
        "kind": "formal", "sourceSha": parent, "releaseSha": sha, "version": version,
        "createdAt": datetime.now(timezone.utc).isoformat(), "attempts": 0, "deployed": False,
    }


def deployment_environment(sha: str) -> dict[str, str]:
    env = os.environ.copy()
    env.update({
        "ORBSTACK_MACHINE": env.get("ORBSTACK_MACHINE", "nyannyan"),
        "EXTERNAL_STORAGE_ROOT": env.get("EXTERNAL_STORAGE_ROOT", "/Volumes/Avalon"),
        "SKULD_BACKUP_ROOT": env.get("SKULD_BACKUP_ROOT", str(BACKUP_ROOT)),
        "PUBG_TELEMETRY_ARCHIVE_HOST_DIR": env.get(
            "PUBG_TELEMETRY_ARCHIVE_HOST_DIR", str(Path.home() / ".local/share/amadeus/pubg-telemetry-archive")
        ),
        "AMAD_RELEASE_STATE_DIR": str(RELEASE_STATE_ROOT),
        "LAB_AUTOMATION_VERIFIED_MAIN_SHA": sha,
    })
    return env


def live_release_sha(root: Path, release_sha: str) -> str | None:
    """The newest already-deployed release that is an ancestor of this one; the smoke diff base."""
    state = load_state() or {}
    live = [str(state[key]) for key in ("lastCandidateSha", "lastFormalSha")
            if state.get(key) and str(state[key]) != release_sha and is_ancestor(root, str(state[key]), release_sha)]
    if not live:
        return None
    return max(live, key=lambda sha: int(git(root, "show", "-s", "--format=%ct", sha) or 0))


def run_preflight(tree: Path, *, managed: bool = False, verified_ci_sha: str | None = None) -> str | None:
    """Return the first failing script. Only the managed checkout may install dependencies."""
    reuse_core = managed and verified_ci_sha and verified_ci_sha == git(tree, "rev-parse", "HEAD")
    checks = []
    if managed:
        checks.append(["bash", "scripts/sync-main-deps.sh"])
    checks.append(["bash", "-n", "scripts/deploy-openclaw.sh"])
    for patch in ("memory-corpus", "memory-core", "memory-provenance", "heartbeat-silence",
                  "session-history-projection", "whatsapp-voice-lifecycle", "whatsapp-account-session",
                  "whatsapp-status"):
        if patch == "memory-core" and reuse_core:
            print(f"LAB_PREFLIGHT_CI_REUSED=memory-core sha={verified_ci_sha}")
            continue
        checks.append(["node", f"scripts/test-patch-openclaw-{patch}.mjs"])
    for test in ("memory-policy", "prompt-cache-key"):
        checks.append([sys.executable, "-B", f"scripts/test-openclaw-{test}.py"])

    start = time.monotonic()
    for args in checks:
        name = Path(args[-1]).name
        started = time.monotonic()
        try:
            result = subprocess.run(args, cwd=tree, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL if managed else None,
                                    timeout=1800 if name == "sync-main-deps.sh" else 30)
            status = "passed" if result.returncode == 0 else f"failed rc={result.returncode}"
        except subprocess.TimeoutExpired:
            status = "timeout"
        except OSError:
            status = f"cannot_start runtime={Path(args[0]).name}"
        elapsed = round((time.monotonic() - started) * 1000)
        print(f"LAB_PREFLIGHT={status} check={name} elapsed_ms={elapsed}", flush=True)
        if status != "passed":
            if not managed and args[0] == "node" and not (tree / "node_modules/.pnpm").is_dir():
                print("Check Node.js and local OpenClaw dependencies (pnpm install --frozen-lockfile).")
            return name
    print(f"LAB_PREFLIGHT_TOTAL=passed checks={len(checks)} elapsed_ms={round((time.monotonic() - start) * 1000)}")
    return None


def notify_owner_deploy_failure(root: Path, kind: str, release_sha: str, *, attempt: int = 0,
                                final: bool = False, preflight: str | None = None) -> None:
    """Best-effort WhatsApp owner alert when auto-release fails or abandons a deployment."""
    if os.environ.get("LAB_GUARDIAN_MANAGED_SHA") == release_sha:
        print(f"LAB_AUTO_RELEASE=guardian_handles_failure sha={release_sha[:12]}")
        return
    notify_script = root / "scripts/notify-owner.sh"
    if not notify_script.is_file():
        return
    short_sha = release_sha[:12]
    env = deployment_environment(release_sha)
    machine = env.get("ORBSTACK_MACHINE", "nyannyan")
    severity = "error" if final else "warning"
    if preflight:
        stage = f"preflight-{preflight}"
        headline = f"世界线偏移 · Lab 候选预检失败 ({short_sha})"
        summary = (f"检查 {_neutral(preflight)} 未通过（sha={short_sha}）。本轮未启动部署，将自动复检。"
                   "在对应提交运行 python3 scripts/lab-auto-release.py preflight 可查看详情。")
    else:
        log_path = STATE_ROOT / "logs" / f"deploy-{short_sha}.log"
        reason = "unknown failure"
        if log_path.is_file():
            lines = [line.strip() for line in log_path.read_text(encoding="utf-8", errors="replace").splitlines() if line.strip()]
            if lines:
                reason = lines[-1][:240]
        stage = "abandoned" if final else f"attempt-{attempt}"
        status_text = "连续失败已中止" if final else f"第 {attempt} 次尝试失败"
        headline = f"世界线偏移 · Lab 自动部署失败 ({short_sha})"
        summary = f"{kind} 自动部署{status_text}（sha={short_sha}）。最后报错：{reason}。日志：{log_path}"
    res = subprocess.run(
        [
            "bash",
            str(notify_script),
            "--remote-machine", machine,
            "--outbox-dir", "/DATA/AppData/openclaw/notifications",
            "--event-key", f"lab-auto-release:failed:{kind}:{short_sha}:{stage}",
            "--source", "amadeus-release",
            "--headline", headline,
            "--summary", summary,
            "--severity", severity,
            "--significance", "major",
            "--theme", "worldline_divergence",
        ],
        cwd=root,
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=30,
        check=False,
    )
    print(f"LAB_AUTO_RELEASE=owner_failure_notify sha={short_sha} stage={stage} rc={res.returncode}")


def deploy_pending(root: Path, pending: dict[str, Any], *, verified_ci_sha: str | None = None,
                   verified_preflight_sha: str | None = None) -> dict[str, Any]:
    tree = checkout_for_sha(root, str(pending["releaseSha"]))
    env = deployment_environment(str(pending["releaseSha"]))
    env.pop("LAB_VERIFIED_CI_SHA", None)
    env.pop("LAB_VERIFIED_PREFLIGHT_SHA", None)
    base = live_release_sha(root, str(pending["releaseSha"]))
    if base:
        env["LAB_SMOKE_BASE_SHA"] = base
    ensure_private_dir(RELEASE_STATE_ROOT)
    log_dir = STATE_ROOT / "logs"
    ensure_private_dir(log_dir)
    log_path = log_dir / f"deploy-{str(pending['releaseSha'])[:12]}.log"
    kind = str(pending.get("kind") or "formal")
    if verified_ci_sha == pending["releaseSha"] and (
        kind == "candidate" or kind == "formal" and env.get("LAB_FORMAL_SHA") == verified_ci_sha
    ):
        env["LAB_VERIFIED_CI_SHA"] = verified_ci_sha
        if verified_preflight_sha == verified_ci_sha:
            env["LAB_VERIFIED_PREFLIGHT_SHA"] = verified_preflight_sha
    if kind == "candidate":
        deploy_args = ["bash", "scripts/deploy-openclaw.sh", "--apply", "--candidate", "--openclaw-only", "--build-openclaw"]
    elif kind == "formal":
        deploy_args = ["bash", "scripts/deploy-openclaw.sh", "--apply", "--auto-release", "--build-openclaw"]
    else:
        raise AutomationError(f"unknown Lab pending kind: {kind}")
    result = subprocess.run(
        deploy_args,
        cwd=tree, env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=21600,
    )
    log_path.write_text(result.stdout or "", encoding="utf-8")
    os.chmod(log_path, 0o600)
    if result.returncode:
        raise AutomationError(f"Lab deployment failed and rollback was requested; evidence: {log_path}")
    lines = (result.stdout or "").splitlines()
    values: dict[str, str] = {}
    for key in ("CHECKPOINT", "OPENCLAW_IMAGE"):
        for line in reversed(lines):
            if line.startswith(key + "="):
                values[key] = line.split("=", 1)[1]
                break
    if not values.get("CHECKPOINT") or not values.get("OPENCLAW_IMAGE"):
        raise AutomationError(f"Lab deployment succeeded without checkpoint/image evidence: {log_path}")
    return {"image": values["OPENCLAW_IMAGE"], "checkpoint": values["CHECKPOINT"], "log": str(log_path)}


def ensure_release_manifest(root: Path, pending: dict[str, Any], *, recovering: bool = False) -> None:
    deployment = pending.get("deployment") or {}
    checkpoint = str(deployment.get("checkpoint", ""))
    if not checkpoint:
        raise AutomationError("deployed Lab release has no protected checkpoint reference")
    # During catch-up the managed checkout belongs to the newer verified worker.
    # Never change its HEAD underneath the running release.
    tree = root if recovering else checkout_for_sha(root, str(pending["releaseSha"]))
    env = deployment_environment(str(pending["releaseSha"]))
    runtime_path = STATE_ROOT / f"runtime-{str(pending['releaseSha'])[:12]}.json"
    snapshot = command(["python3", "scripts/lab-runtime-snapshot.py", "--service", "openclaw"], cwd=tree,
                       env=env, timeout=120)
    if recovering:
        services = json.loads(snapshot).get("services")
        if not isinstance(services, list) or len(services) != 1 or not isinstance(services[0], dict):
            raise AutomationError("cannot confirm live candidate identity")
        live = services[0]
        if (live.get("service") != "openclaw" or live.get("gitSha") != pending["releaseSha"]
                or live.get("version") != pending["version"] or live.get("state") != "running"
                or live.get("health") != "healthy"):
            raise AutomationError("live candidate does not match pending manifest")
    runtime_path.write_text(snapshot + "\n", encoding="utf-8")
    os.chmod(runtime_path, 0o600)
    kind = str(pending.get("kind") or "formal")
    status = "candidate" if kind == "candidate" else "released"
    suffix = "candidate" if kind == "candidate" else "released"
    manifest_path = RELEASE_STATE_ROOT / f"lab-lab-maintainer-{str(pending['releaseSha'])[:12]}-{suffix}.json"
    if manifest_path.exists():
        deployment["manifest"] = str(manifest_path)
        pending["deployment"] = deployment
        return
    args = [
        "python3", "scripts/release-state.py", "compose",
        "--product", "lab", "--environment", "lab-maintainer", "--status", status,
        "--version", str(pending["version"]), "--git-sha", str(pending["releaseSha"]),
        "--runtime", str(runtime_path), "--checkpoint-ref", checkpoint,
        "--actor", "lab-main-auto-release",
        "--approval-ref", ("main-candidate:" if kind == "candidate" else "main-formal:") + str(pending["releaseSha"])[:12],
        "--validation-ref", checkpoint + "/validation",
        "--output", str(manifest_path), "--apply",
    ]
    if kind == "formal":
        args.extend(["--release-tag", "lab/v" + str(pending["version"])])
    command(args, cwd=tree, env=env, timeout=120)
    deployment["manifest"] = str(manifest_path)
    pending["deployment"] = deployment



def publish_release(root: Path, pending: dict[str, Any], deployment: dict[str, str]) -> None:
    tree = checkout_for_sha(root, str(pending["releaseSha"]))
    tag = f"lab/v{pending['version']}"
    existing = git(tree, "rev-parse", "--verify", f"refs/tags/{tag}", check=False)
    if existing:
        existing_sha = git(tree, "rev-list", "-n", "1", tag)
        if existing_sha != pending["releaseSha"]:
            raise AutomationError(f"refusing to move existing product tag {tag}")
    else:
        git(tree, "tag", "-a", tag, pending["releaseSha"], "-m", f"Lab {pending['version']} release")
    result = subprocess.run(["git", "-C", str(tree), "push", REMOTE, f"refs/tags/{tag}"],
                           text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    # A timed-out push can still have succeeded. Never move an existing product tag.
    target = git(tree, "ls-remote", REMOTE, f"refs/tags/{tag}^{{}}")
    if target.split()[:1] != [pending["releaseSha"]]:
        raise AutomationError(f"Lab remote tag verification failed (push status {result.returncode})")
    title = f"Amadeus Lab {pending['version']}"
    body = command(["bash", "scripts/amadeus-version.sh", "notes"], cwd=tree)
    release_exists = subprocess.run(["gh", "release", "view", tag, "--repo", REPOSITORY],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
    if not release_exists:
        command(["gh", "release", "create", tag, "--verify-tag", "--repo", REPOSITORY,
                 "--title", title, "--notes", body],
                cwd=tree, timeout=120)
    published = json.loads(command(["gh", "release", "view", tag, "--repo", REPOSITORY,
                                    "--json", "name,body,isDraft,isPrerelease"], cwd=tree))
    if (published["isDraft"] or published["isPrerelease"] or
            published["name"] != title or published["body"].strip() != body):
        raise AutomationError("GitHub release does not match the formal release notes")
    pending["deployed"] = True
    pending["deployment"] = deployment
    pending["releasedAt"] = datetime.now(timezone.utc).isoformat()


def should_supersede_candidate(pending: dict[str, Any] | None, main_sha: str) -> bool:
    if not isinstance(pending, dict):
        return False
    if str(pending.get("kind") or "formal") != "candidate" or pending.get("deployed"):
        return False
    source_sha = str(pending.get("sourceSha") or "")
    return bool(source_sha and source_sha != main_sha)


def lab_ci_status(root: Path, sha: str) -> str:
    """Require the latest Lab push run for this exact main commit."""
    endpoint = (f"repos/{REPOSITORY}/actions/workflows/lab-source.yml/runs"
                f"?branch={BRANCH}&event=push&head_sha={sha}&per_page=1")
    try:
        data = json.loads(command(["gh", "api", endpoint], cwd=root, timeout=20))
        runs = data["workflow_runs"]
        if not runs:
            return "missing"
        run = runs[0]
        if (run["head_sha"] != sha or run["head_branch"] != BRANCH
                or run["event"] != "push" or run["head_repository"]["full_name"] != REPOSITORY):
            return "mismatch"
        if run["status"] != "completed":
            return "waiting"
        return "success" if run["conclusion"] == "success" else "blocked"
    except (AutomationError, OSError, subprocess.TimeoutExpired, ValueError, TypeError, KeyError):
        return "unavailable"


def release_lock() -> TextIO | None:
    ensure_private_dir(STATE_ROOT)
    lock_path = STATE_ROOT / ".lock"
    if lock_path.is_symlink():
        raise AutomationError("Lab auto-release lock path must not be a symlink")
    inherited = os.environ.pop("LAB_RELEASE_LOCK_FD", None)
    if inherited is not None:
        descriptor = int(inherited)
        if not os.path.samestat(os.fstat(descriptor), lock_path.stat()):
            raise AutomationError("invalid release lock descriptor")
    else:
        descriptor = os.open(lock_path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
    if os.fstat(descriptor).st_mode & 0o077:
        os.close(descriptor)
        raise AutomationError("Lab auto-release lock must have mode 0600")
    lock = os.fdopen(descriptor, "r+")
    try:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        lock.close()
        if "LAB_EXPECTED_SHA" in os.environ:
            raise AutomationError("Lab auto-release already running")
        print("LAB_AUTO_RELEASE=already_running")
        return
    return lock


def launch_worker(root: Path, lock_fd: int, expected: str) -> None:
    main_sha = fetch_main(root)
    if main_sha != expected:
        print(f"LAB_AUTO_RELEASE=main_advanced sha={expected[:12]}")
        return
    worktree = checkout_for_sha(root, main_sha)
    worker = worktree / "scripts/lab-auto-release.py"
    if not worker.is_file() or git(worktree, "rev-parse", "HEAD") != main_sha:
        raise AutomationError("invalid managed release worker checkout")
    env = dict(os.environ, LAB_AUTO_RELEASE_MANAGED="1", LAB_RELEASE_LOCK_FD=str(lock_fd))
    result = subprocess.run([sys.executable, str(worker), "once"], cwd=worktree, env=env,
                            pass_fds=(lock_fd,), timeout=21600)
    if result.returncode:
        raise AutomationError("managed release worker failed")


def release_once(root: Path) -> None:
    lock = release_lock()
    if lock is None:
        return
    with lock:
        expected = os.environ.get("LAB_EXPECTED_SHA", "")
        if (os.environ.get("GITHUB_REPOSITORY_ID") != "1500125696"
                or os.environ.get("GITHUB_JOB") != "lab"
                or not re.fullmatch("[0-9a-f]{40}", expected)):
            raise AutomationError("once requires the private Lab CD runner and LAB_EXPECTED_SHA")
        if os.environ.get("LAB_AUTO_RELEASE_MANAGED") != "1":
            return launch_worker(root, lock.fileno(), expected)
        source_root = Path(__file__).resolve().parents[1]
        main_sha = git(source_root, "rev-parse", f"{REMOTE}/{BRANCH}")
        if git(source_root, "rev-parse", "HEAD") != expected:
            raise AutomationError("managed worker does not match LAB_EXPECTED_SHA")
        if main_sha != expected:
            print(f"LAB_AUTO_RELEASE=main_advanced sha={expected[:12]}")
            return
        version = release_version_from_commit(source_root, main_sha)
        approved = os.environ.get("LAB_FORMAL_SHA")
        if approved != (expected if version else None):
            raise AutomationError("formal authorization does not match the release commit")
        expected_kind = "formal" if version else "candidate"
        sync_main_tree_dependencies(source_root)
        state = load_state()
        if state is None:
            if version:
                raise AutomationError("missing formal release baseline")
            state = {"schema": STATE_SCHEMA, "baselineSha": main_sha,
                     "lastProcessedMainSha": main_sha, "pending": None}
            save_state(state)
            print("LAB_AUTO_RELEASE=initialized")
            return
        pending = state.get("pending")
        # A verified deployment may lack only its manifest. Once main advances,
        # the old runner cannot restart. Finish that receipt before diffing main.
        if (expected_kind == "candidate" and pending and pending.get("kind") == "candidate"
                and pending.get("deployed") is True and pending.get("releaseSha") != main_sha):
            previous = str(pending["releaseSha"])
            if (not re.fullmatch("[0-9a-f]{40}", previous) or pending.get("sourceSha") != previous
                    or pending.get("ciStatus") != "success" or not is_ancestor(source_root, previous, main_sha)):
                raise AutomationError("unverified pending candidate")
            ensure_release_manifest(source_root, pending, recovering=True)
            state.update(lastProcessedMainSha=previous, lastCandidateSha=previous, pending=None)
            save_state(state)
            pending = None
            print("LAB_AUTO_RELEASE=manifest_recovered sha=" + previous[:12])
        if should_supersede_candidate(pending, main_sha):
            old_sha = str(pending.get("sourceSha") or "")
            state["pending"] = None
            save_state(state)
            pending = None
            print(f"LAB_AUTO_RELEASE=candidate_superseded old={old_sha[:12]} new={main_sha[:12]}")
        if pending is None:
            if version and state.get("lastProcessedMainSha") != main_sha:
                pending = prepare_formal(source_root, main_sha, version, state)
            elif main_sha == state.get("lastProcessedMainSha"):
                print("LAB_AUTO_RELEASE=up_to_date")
                return
            else:
                previous_sha = str(state.get("lastProcessedMainSha", state.get("baselineSha", "")))
                if not lab_source_changes(source_root, previous_sha, main_sha):
                    state["lastProcessedMainSha"] = main_sha
                    save_state(state)
                    print("LAB_AUTO_RELEASE=ignored_no_lab_changes sha=" + main_sha[:12])
                    return
                pending = prepare_candidate(source_root, main_sha, state)
                print(
                    f"LAB_CANDIDATE_QUEUED={pending['releaseSha'][:12]} "
                    f"VERSION={pending['version']} (unchanged; formal tag deferred)"
                )
        release_sha = str(pending["releaseSha"])
        kind = str(pending.get("kind") or "formal")
        if kind != expected_kind or release_sha != expected or (version and pending["version"] != version):
            raise AutomationError("pending release does not match the verified request")
        if not pending.get("deployed"):
            if int(pending.get("attempts", 0)) >= MAX_DEPLOY_ATTEMPTS:
                print(
                    "LAB_AUTO_RELEASE=deployment_stopped_after_rollbacks "
                    f"kind={kind} sha=" + release_sha[:12]
                )
                notify_owner_deploy_failure(source_root, kind, release_sha, attempt=int(pending.get("attempts", 0)), final=True)
                return
            ci = lab_ci_status(source_root, release_sha)
            if pending.get("ciStatus") != ci:
                pending["ciStatus"] = ci
                if kind == "candidate":
                    save_state(state)
            print(f"LAB_CI={ci} sha={release_sha[:12]}")
            if ci != "success":
                return
            verified_ci_sha = release_sha
            failure = run_preflight(checkout_for_sha(source_root, release_sha), managed=True,
                                    verified_ci_sha=verified_ci_sha)
            if failure:
                if pending.get("preflightFailure") != failure:
                    pending["preflightFailure"] = failure
                    notified = pending.setdefault("preflightNotified", [])
                    first_failure = failure not in notified
                    if first_failure:
                        notified.append(failure)
                    if kind == "candidate":
                        save_state(state)
                    if first_failure:
                        notify_owner_deploy_failure(source_root, kind, release_sha, preflight=failure)
                print(f"LAB_AUTO_RELEASE=preflight_failed sha={release_sha[:12]} check={failure}")
                return
            verified_preflight_sha = release_sha
            pending.pop("preflightFailure", None)
            if fetch_main(source_root) != release_sha:
                print(f"LAB_AUTO_RELEASE=main_advanced sha={release_sha[:12]}")
                return
            pending["attempts"] = int(pending.get("attempts", 0)) + 1
            pending["lastAttemptAt"] = datetime.now(timezone.utc).isoformat()
            state["pending"] = pending
            save_state(state)
            try:
                deployment = deploy_pending(source_root, pending, verified_ci_sha=verified_ci_sha,
                                            verified_preflight_sha=verified_preflight_sha)
            except AutomationError as exc:
                print(
                    "LAB_AUTO_RELEASE=deployment_failed kind=" + kind
                    + " sha=" + release_sha[:12] + " detail=" + str(exc)
                )
                if int(pending["attempts"]) == 1:
                    notify_owner_deploy_failure(source_root, kind, release_sha, attempt=1, final=False)
                return
            pending["deployed"] = True
            pending["deployment"] = deployment
            state["pending"] = pending
            save_state(state)
            print("LAB_AUTO_RELEASE=live_verified kind=" + kind + " sha=" + release_sha[:12])
        try:
            ensure_release_manifest(source_root, pending)
            state["pending"] = pending
            save_state(state)
        except AutomationError as exc:
            print("LAB_AUTO_RELEASE=manifest_pending sha=" + release_sha[:12] + " detail=" + str(exc))
            return
        if kind == "formal":
            publish_release(source_root, pending, pending.get("deployment", {}))
            state["lastFormalSha"] = release_sha
            state["lastProcessedMainSha"] = release_sha
            state["pending"] = None
            save_state(state)
            print(f"LAB_AUTO_RELEASE=released sha={release_sha[:12]} version={pending['version']}")
        else:
            state["lastProcessedMainSha"] = release_sha
            state["lastCandidateSha"] = release_sha
            state["pending"] = None
            save_state(state)
            print(
                f"LAB_AUTO_RELEASE=candidate_live sha={release_sha[:12]} "
                f"version={pending['version']} formal=deferred"
            )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "operation",
        choices=("once", "preflight", "status"),
        help="once=private Lab CD runner only; preflight=offline checks; status=read release state",
    )
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    if args.operation == "preflight":
        return int(run_preflight(root) is not None)
    if args.operation == "status":
        state = load_state()
        if state is None:
            print("LAB_AUTO_RELEASE_STATE=missing")
        else:
            pending = state.get("pending") or {}
            print("LAB_AUTO_RELEASE_STATE=ready")
            print("LAB_AUTO_RELEASE_POLICY=candidate_on_main_formal_on_approval")
            print("LAST_PROCESSED_MAIN_SHA=" + str(state.get("lastProcessedMainSha", "unknown"))[:12])
            if state.get("lastCandidateSha"):
                print("LAST_CANDIDATE_SHA=" + str(state.get("lastCandidateSha"))[:12])
            if state.get("lastFormalSha"):
                print("LAST_FORMAL_SHA=" + str(state.get("lastFormalSha"))[:12])
            if pending:
                print("PENDING_KIND=" + str(pending.get("kind", "unknown")))
                print("PENDING_RELEASE_SHA=" + str(pending.get("releaseSha", "unknown"))[:12])
                print("PENDING_RELEASE_VERSION=" + str(pending.get("version", "unknown")))
                print("PENDING_DEPLOYED=" + str(bool(pending.get("deployed"))))
                if pending.get("ciStatus"):
                    print("PENDING_LAB_CI=" + pending["ciStatus"])
                if pending.get("preflightFailure"):
                    print("PENDING_PREFLIGHT_FAILURE=" + pending["preflightFailure"])
    else:
        release_once(root)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (AutomationError, OSError, subprocess.TimeoutExpired, json.JSONDecodeError) as exc:
        print("LAB_AUTO_RELEASE=error detail=" + str(exc), file=sys.stderr)
        raise SystemExit(1)
