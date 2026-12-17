#!/usr/bin/env python3
"""Deploy Lab main as candidates; formal SemVer tags only on explicit approval."""

from __future__ import annotations

import argparse
import fcntl
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from typing import Any, TextIO

REPOSITORY = "ChristmasFox/amadeus-home"
REMOTE = "origin"
BRANCH = "main"
LABEL = "com.amadeus.lab-auto-release"
STATE_ROOT = Path.home() / ".local/state/amadeus/lab-auto-release"
RELEASE_STATE_ROOT = Path.home() / ".local/state/amadeus/releases"
BACKUP_ROOT = Path("/Volumes/Avalon/backups/operation-skuld")
CHECKPOINT_ROOT = BACKUP_ROOT / "deploy"
WORKTREE_NAME = "release-worktree"
DEFAULT_CANDIDATE_DEBOUNCE_SECONDS = 0  # CI completion is the wakeup, with no periodic retry.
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


def managed_worktree(root: Path, *, refresh: bool, sha: str | None = None) -> Path:
    ensure_private_dir(STATE_ROOT)
    worktree = STATE_ROOT / WORKTREE_NAME
    if worktree.is_symlink():
        raise AutomationError("managed release worktree path must not be a symlink")
    if worktree.exists():
        if git(root, "-C", str(worktree), "rev-parse", "--is-inside-work-tree") != "true":
            raise AutomationError("managed release worktree path is not a Git worktree")
        if git(worktree, "status", "--porcelain"):
            raise AutomationError("managed release worktree has unexpected changes")
        if refresh:
            git(worktree, "checkout", "--detach", f"{REMOTE}/{BRANCH}")
        return worktree
    git(root, "worktree", "add", "--detach", str(worktree), sha or f"{REMOTE}/{BRANCH}")
    return worktree


def checkout_for_sha(root: Path, sha: str) -> Path:
    worktree = managed_worktree(root, refresh=False, sha=sha)
    current = git(worktree, "rev-parse", "HEAD")
    if current != sha:
        if git(worktree, "status", "--porcelain"):
            raise AutomationError("release worktree is dirty; refusing to reset it")
        git(worktree, "checkout", "--detach", sha)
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


def release_note_summary(paths: list[str]) -> str:
    if any(path.startswith(("apps/pubg-intelligence-lab/", "docs/research/pubg-intelligence/")) for path in paths):
        return "PUBG Intelligence Lab 研究体验与证据链更新。"
    if any(path.startswith(("plugins/pubg/",)) for path in paths):
        return "PUBG 查询与比赛数据分析能力更新。"
    if any(path.startswith(("plugins/amadeus/", "integrations/openclaw/")) for path in paths):
        return "Lab 对话与工具运行能力更新。"
    return "Lab 发布流程与运行可靠性更新。"


RELEASE_SUBJECT_PREFIX = "chore(lab): release v"
RELEASE_NOTE_TRAILER = "release-note:"
NOTE_SECTIONS = (("feat", "✨ **新功能**"), ("fix", "🛠️ **修复**"), ("other", "📦 **其它变更**"))
SCOPE_LABELS = {
    "lab": "", "9router": "生图路由", "presentation": "消息排版", "pubg": "PUBG",
    "pubg-intelligence-lab": "PUBG Intelligence Lab", "agents": "协作流程", "gate": "Gate",
}
_CONVENTIONAL = __import__("re").compile(r"^(?P<type>[a-z]+)(?:\((?P<scope>[^)]*)\))?(?P<bang>!)?:\s*(?P<desc>.+)$")
_PR_SUFFIX = __import__("re").compile(r"\s*\(#(?P<pr>\d+)\)\s*$")
_MERGE = __import__("re").compile(r"^Merge pull request #(?P<pr>\d+) from \S+")


def _neutral(text: str) -> str:
    # The owner notice must not name the runtime vendor (amadeus-version check).
    import re
    return re.sub(r"openclaw", "Lab 运行时", text, flags=re.IGNORECASE).strip()


SUMMARY_MODEL = "arthur-combo"
SUMMARY_TIMEOUT_SECONDS = 45
SUMMARY_BUDGET_SECONDS = 180
# Runs inside the Lab runtime container through its own 9Router provider
# (baseUrl + OPENCLAW_9ROUTER_API_KEY), so no credential leaves the container.
_SUMMARY_NODE = r"""
const req = JSON.parse(Buffer.from(REQUEST, 'base64').toString('utf8'));
fetch('http://9router:20128/v1/chat/completions', {
  method: 'POST', signal: AbortSignal.timeout(req.timeoutMs),
  headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPENCLAW_9ROUTER_API_KEY}` },
  body: JSON.stringify({ model: req.model, stream: false, temperature: 0.2, max_tokens: 160, messages: req.messages }),
}).then(async (r) => {
  if (!r.ok) throw new Error('http ' + r.status);
  const raw = await r.text();
  // Some combo routes answer as SSE even with stream:false.
  const chunks = raw.trimStart().startsWith('data:')
    ? raw.split('\n').filter((l) => l.startsWith('data:') && !l.includes('[DONE]')).map((l) => JSON.parse(l.slice(5)))
    : [JSON.parse(raw)];
  if (chunks.some((j) => j.choices?.[0]?.finish_reason === 'length')) {
    process.stderr.write('truncated');
    process.exit(2);
  }
  process.stdout.write(chunks.map((j) => j.choices?.[0]?.message?.content ?? j.choices?.[0]?.delta?.content ?? '').join(''));
})
  .catch((e) => { process.stderr.write(String(e?.message ?? e)); process.exit(1); });
"""
_CJK = __import__("re").compile(r"[\u4e00-\u9fff]")


def _clean_summary(text: str) -> str | None:
    import re
    text = re.sub(r"<think>.*?</think>", "", text or "", flags=re.S).strip()
    line = next((item.strip() for item in text.splitlines() if item.strip()), "")
    line = re.sub(r"^(?:[-*•]\s*|release-note:\s*)", "", line, flags=re.I).strip().strip("\"'“”「」`").strip()
    if not line or len(line) > 80 or not _CJK.search(line):
        return None
    return line if line.endswith(("。", "！", "？")) else line.rstrip("，,.;；") + "。"


def summarize_commit_zh(subject: str, body: str, *, run=subprocess.run) -> str | None:
    """One Chinese sentence for an owner notice; None on any failure (never raises)."""
    import base64
    try:
        request = {"model": SUMMARY_MODEL, "timeoutMs": (SUMMARY_TIMEOUT_SECONDS - 5) * 1000, "messages": [
            {"role": "system", "content": "你为家庭实验室发布通知写条目。用一句简短中文（不超过40字）概括这次提交对使用者的变化，"
                                          "不要提 OpenClaw、模型或供应商名称，不要编号、引号或解释，只输出这一句。"},
            {"role": "user", "content": f"{subject}\n\n{body[:1500]}"},
        ]}
        encoded = base64.b64encode(json.dumps(request, ensure_ascii=False).encode()).decode()
        script = _SUMMARY_NODE.replace("REQUEST", json.dumps(encoded))
        result = run(["orb", "-m", os.environ.get("ORBSTACK_MACHINE", "nyannyan"), "-u", "root",
                      "docker", "exec", "-i", "openclaw", "node", "-"], input=script, text=True,
                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=SUMMARY_TIMEOUT_SECONDS)
        if result.returncode != 0:
            return None
        return _clean_summary(result.stdout)
    except Exception:
        return None


def budgeted(summarize, budget_seconds: float = SUMMARY_BUDGET_SECONDS, clock=None):
    """Stop calling the model once the per-release budget is spent."""
    clock = clock or time.monotonic
    deadline = clock() + budget_seconds
    def call(subject: str, body: str) -> str | None:
        return summarize(subject, body) if clock() < deadline else None
    return call


def classify_commit(subject: str, body: str, summarize=None) -> dict[str, Any] | None:
    """Turn one first-parent commit into a release-note entry, or None to skip."""
    lines = [line.strip() for line in body.splitlines()]
    pr = None
    merge = _MERGE.match(subject)
    if merge:
        pr = merge.group("pr")
        title = next((line for line in lines if line), "")
        subject, lines = title, lines[lines.index(title) + 1:] if title else []
    suffix = _PR_SUFFIX.search(subject)
    if suffix:
        pr = pr or suffix.group("pr")
        subject = subject[:suffix.start()]
    if subject.startswith(RELEASE_SUBJECT_PREFIX) or not subject:
        return None
    match = _CONVENTIONAL.match(subject)
    kind, scope, desc = "other", "", subject
    if match:
        desc, scope = match.group("desc"), (match.group("scope") or "")
        kind = {"feat": "feat", "fix": "fix"}.get(match.group("type"), "other")
        if match.group("type") == "chore" and scope == "lab" and desc.startswith("release v"):
            return None
    explicit = next((line[len(RELEASE_NOTE_TRAILER):].strip() for line in lines
                     if line.lower().startswith(RELEASE_NOTE_TRAILER)), "")
    if not explicit and summarize is not None:
        try:
            explicit = summarize(subject, "\n".join(lines)) or ""
        except Exception:
            explicit = ""
    text = _neutral(explicit or desc)
    label = SCOPE_LABELS.get(scope, scope)
    item = f"{label}：{text}" if label and not explicit else text
    if pr:
        item += f"（#{pr}）"
    return {"kind": kind, "text": item}


def latest_formal_tag(root: Path) -> str | None:
    """Newest lab/vX.Y.Z tag by version sort, or None."""
    raw = git(root, "tag", "-l", "lab/v*", "--sort=-v:refname", check=False)
    for line in raw.splitlines():
        tag = line.strip()
        if tag.startswith("lab/v") and tag.count(".") == 2:
            return tag
    return None


def release_commits(root: Path, sha: str) -> list[tuple[str, str]]:
    """First-parent commits since the previous formal Lab tag (or release commit), oldest first."""
    tag = latest_formal_tag(root)
    if tag:
        raw = git(root, "log", "--first-parent", "--format=%s%x1f%b%x1e", f"{tag}..{sha}")
    else:
        raw = git(root, "log", "--first-parent", "--format=%s%x1f%b%x1e", "-n", "60", sha)
    commits: list[tuple[str, str]] = []
    records = [record.strip("\n") for record in raw.split("\x1e") if record.strip()]
    for index, record in enumerate(records):
        subject, _, body = record.partition("\x1f")
        if subject.startswith(RELEASE_SUBJECT_PREFIX):
            if tag is None and index == 0:
                continue  # the tip is the release commit itself
            if tag is None:
                break
            continue  # skip intermediate release chores when ranging from a tag
        if not subject:
            continue
        commits.append((subject, body))
    return list(reversed(commits))


_PRIVATE_NOTE = __import__("re").compile(
    r"私聊|隐私|私人|个人信息|人设|人格|设定|记忆|会话内容|凭据|密钥|密码|token|secret|private[\s_-]+(?:chat|conversation|messages?|information|info|data|credentials?|keys?|identity|profile|persona|memory)|soul|persona|memory",
    __import__("re").IGNORECASE,
)


def _consolidate_section(items: list[str], *, run=subprocess.run) -> list[str] | None:
    """Merge repeated/superseded bullets within one section; return None on any truncation or error."""
    if len(items) <= 1:
        return items
    import base64
    try:
        request = {"model": SUMMARY_MODEL, "timeoutMs": (SUMMARY_TIMEOUT_SECONDS - 5) * 1000, "messages": [
            {"role": "system", "content": "将按时间从旧到新排列的同一类别更新条目整合成简短中文发布日志。"
             "同一功能或同一问题反复修改的条目合并为一条，只保留最终结果，删除已被后续变更替代的旧方案；"
             "省略私聊隐私、个人信息、角色设定、记忆和凭据，不推测未提供的事实。"
             "仅输出最多十条以 - 开头的完整中文条目，不加标题，每条以句号结尾。"},
            {"role": "user", "content": "\n".join(items)},
        ]}
        encoded = base64.b64encode(json.dumps(request, ensure_ascii=False).encode()).decode()
        script = _SUMMARY_NODE.replace("REQUEST", json.dumps(encoded)).replace("max_tokens: 160", "max_tokens: 4096")
        result = run(["orb", "-m", os.environ.get("ORBSTACK_MACHINE", "nyannyan"), "-u", "root",
                      "docker", "exec", "-i", "openclaw", "node", "-"], input=script, text=True,
                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=SUMMARY_TIMEOUT_SECONDS)
        if result.returncode:
            return None
        output = __import__("re").sub(r"<think>.*?</think>", "", result.stdout, flags=__import__("re").S).strip()
        lines = [line.strip() for line in output.splitlines() if line.strip()]
        if not 1 <= len(lines) <= 10 or len(output) > 2000 or any(
            not line.startswith("- ") or _PRIVATE_NOTE.search(line) for line in lines
        ):
            return None
        return [_neutral(line) for line in lines]
    except Exception:
        return None


def consolidate_notes(entries: list[dict[str, Any]], *, run=subprocess.run) -> str | None:
    """Consolidate entries per section while preserving NOTE_SECTIONS headings."""
    blocks = []
    for kind, heading in NOTE_SECTIONS:
        raw_items = [entry["text"] for entry in entries if entry["kind"] == kind]
        if not raw_items:
            continue
        merged = _consolidate_section(raw_items, run=run)
        bullets = merged if merged is not None else [f"- {text}" for text in raw_items]
        blocks.append(heading + "\n" + "\n".join(bullets))
    return "\n\n".join(blocks) if blocks else None


def release_note_body(commits: list[tuple[str, str]], fallback: str, summarize=None, consolidate=None) -> str:
    if consolidate is not None:
        commits = [(subject, body) for subject, body in commits if not _PRIVATE_NOTE.search(subject + "\n" + body)]
    entries = [entry for entry in (classify_commit(s, b, summarize) for s, b in commits) if entry]
    if consolidate is not None:
        entries = [entry for entry in entries if not _PRIVATE_NOTE.search(entry["text"])]
        if entries:
            try:
                result = consolidate(entries)
                if result and not _PRIVATE_NOTE.search(result):
                    return result
            except Exception:
                pass
    blocks = []
    for kind, heading in NOTE_SECTIONS:
        items = [f"- {entry['text']}" for entry in entries if entry["kind"] == kind]
        if items:
            blocks.append(heading + "\n" + "\n".join(items))
    return "\n\n".join(blocks) if blocks else f"- {fallback}"


def write_release_notes(path: Path, version: str, summary: str) -> None:
    body = summary if summary.lstrip().startswith(("- ", "✨", "🛠", "📦")) else f"- {summary}"
    path.write_text(f"# Amadeus {version}\n\n{body}\n", encoding="utf-8")


def push_main(root: Path) -> None:
    result = subprocess.run(["git", "-C", str(root), "push", REMOTE, "HEAD:refs/heads/main"], text=True,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if result.returncode == 0:
        return
    if "timed out" in (result.stderr or "").lower() or "timeout" in (result.stderr or "").lower():
        retry = subprocess.run(
            ["git", "-C", str(root), "-c", "http.proxy=http://127.0.0.1:7897", "push", REMOTE, "HEAD:refs/heads/main"],
            text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        if retry.returncode == 0:
            return
    raise AutomationError(f"automated Lab release version push failed ({result.returncode})")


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


def prepare_formal(root: Path, source_sha: str, state: dict[str, Any], *, bump: str = "patch") -> dict[str, Any] | None:
    """Bump VERSION, write aggregated notes since last formal tag, push release commit."""
    tree = checkout_for_sha(root, source_sha)
    if release_version_from_commit(root, source_sha) is not None:
        version = release_version_from_commit(root, source_sha)
        release_sha = source_sha
    else:
        if bump not in {"patch", "minor", "major"}:
            raise AutomationError(f"unsupported formal bump kind: {bump}")
        commits = release_commits(tree, source_sha)
        if not commits and latest_formal_tag(tree) is not None:
            raise AutomationError("no Lab changes since the previous formal tag; refusing empty formal release")
        bump_output = command(["bash", "scripts/amadeus-version.sh", "bump", bump], cwd=tree)
        version = None
        for line in bump_output.splitlines():
            if line.startswith("VERSION="):
                version = line.removeprefix("VERSION=")
                break
        if version is None:
            raise AutomationError("formal Lab version bump produced no version")
        tag = latest_formal_tag(tree)
        if tag:
            source_paths = git(tree, "diff", "--name-only", f"{tag}..{source_sha}").splitlines()
        else:
            source_paths = git(tree, "diff", "--name-only", f"{source_sha}^..{source_sha}").splitlines()
        write_release_notes(
            tree / "RELEASE_NOTES.md",
            version,
            release_note_body(commits, release_note_summary(source_paths), budgeted(summarize_commit_zh), consolidate_notes),
        )
        command(["bash", "scripts/amadeus-version.sh", "check"], cwd=tree)
        git(tree, "add", "VERSION", "RELEASE_NOTES.md")
        changed = subprocess.run(["git", "-C", str(tree), "diff", "--cached", "--quiet"])
        if changed.returncode == 0:
            raise AutomationError("formal Lab version commit contains no changes")
        git(tree, "-c", "user.name=github-actions[bot]", "-c",
            "user.email=41898282+github-actions[bot]@users.noreply.github.com",
            "commit", "-m", f"chore(lab): release v{version}")
        release_sha = git(tree, "rev-parse", "HEAD")
        try:
            push_main(tree)
        except AutomationError:
            git(tree, "fetch", REMOTE, BRANCH)
            remote_main = git(tree, "rev-parse", f"{REMOTE}/{BRANCH}")
            if not is_ancestor(tree, release_sha, remote_main):
                return None
        git(tree, "fetch", REMOTE, BRANCH, "--tags")
    state["pending"] = {
        "kind": "formal",
        "sourceSha": source_sha,
        "releaseSha": release_sha,
        "version": version,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "attempts": 0,
        "deployed": False,
    }
    save_state(state)
    return state["pending"]



def discover_pending(root: Path, main_sha: str) -> dict[str, Any] | None:
    """Recover an already-pushed formal release commit (compat / manual release commit)."""
    if release_version_from_commit(root, main_sha) is None:
        return None
    return {
        "kind": "formal",
        "sourceSha": git(root, "rev-parse", f"{main_sha}^"),
        "releaseSha": main_sha,
        "version": release_version_from_commit(root, main_sha),
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "attempts": 0,
        "deployed": False,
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
    if kind == "candidate" and os.environ.get("LAB_GUARDIAN_MANAGED_SHA") == release_sha:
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
    if kind == "candidate":
        if verified_ci_sha == pending["releaseSha"]:
            env["LAB_VERIFIED_CI_SHA"] = verified_ci_sha
            if verified_preflight_sha == verified_ci_sha:
                env["LAB_VERIFIED_PREFLIGHT_SHA"] = verified_preflight_sha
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


def ensure_release_manifest(root: Path, pending: dict[str, Any]) -> None:
    deployment = pending.get("deployment") or {}
    checkpoint = str(deployment.get("checkpoint", ""))
    if not checkpoint:
        raise AutomationError("deployed Lab release has no protected checkpoint reference")
    tree = checkout_for_sha(root, str(pending["releaseSha"]))
    env = deployment_environment(str(pending["releaseSha"]))
    runtime_path = STATE_ROOT / f"runtime-{str(pending['releaseSha'])[:12]}.json"
    snapshot = command(["python3", "scripts/lab-runtime-snapshot.py", "--service", "openclaw"], cwd=tree,
                       env=env, timeout=120)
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
    if result.returncode and ("timed out" in (result.stderr or "").lower() or "timeout" in (result.stderr or "").lower()):
        result = subprocess.run(["git", "-C", str(tree), "-c", "http.proxy=http://127.0.0.1:7897",
                                 "push", REMOTE, f"refs/tags/{tag}"], text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if result.returncode:
        raise AutomationError(f"Lab product tag push failed ({result.returncode})")
    release_exists = subprocess.run(["gh", "release", "view", tag, "--repo", REPOSITORY],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
    if not release_exists:
        command(["gh", "release", "create", tag, "--repo", REPOSITORY,
                 "--title", f"Lab v{pending['version']}", "--notes-file", str(tree / "RELEASE_NOTES.md")],
                cwd=tree, timeout=120)
    pending["deployed"] = True
    pending["deployment"] = deployment
    pending["releasedAt"] = datetime.now(timezone.utc).isoformat()


def candidate_debounce_seconds() -> int:
    raw = os.environ.get("AMADEUS_LAB_DEBOUNCE_SECONDS")
    if raw is None or not raw.strip():
        return DEFAULT_CANDIDATE_DEBOUNCE_SECONDS
    try:
        return max(0, int(raw))
    except ValueError:
        return DEFAULT_CANDIDATE_DEBOUNCE_SECONDS


def candidate_debounce_remaining(
    root: Path,
    main_sha: str,
    *,
    now: float | None = None,
    debounce_seconds: int | None = None,
) -> int:
    debounce = candidate_debounce_seconds() if debounce_seconds is None else max(0, debounce_seconds)
    if debounce <= 0:
        return 0
    commit_ts_raw = git(root, "log", "-1", "--format=%ct", main_sha)
    commit_ts = int(commit_ts_raw)
    current = datetime.now(timezone.utc).timestamp() if now is None else now
    remaining = commit_ts + debounce - current
    if remaining <= 0:
        return 0
    return int(remaining) + (1 if remaining > int(remaining) else 0)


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


def launch_worker(root: Path, lock_fd: int, expected: str | None, *args: str) -> None:
    main_sha = fetch_main(root)
    if expected is not None and main_sha != expected:
        print(f"LAB_AUTO_RELEASE=main_advanced sha={expected[:12]}")
        return
    worktree = checkout_for_sha(root, main_sha)
    worker = worktree / "scripts/lab-auto-release.py"
    if not worker.is_file() or git(worktree, "rev-parse", "HEAD") != main_sha:
        raise AutomationError("invalid managed release worker checkout")
    env = dict(os.environ, LAB_AUTO_RELEASE_MANAGED="1", LAB_RELEASE_LOCK_FD=str(lock_fd))
    result = subprocess.run([sys.executable, str(worker), *args], cwd=worktree, env=env,
                            pass_fds=(lock_fd,), timeout=21600)
    if result.returncode:
        raise AutomationError("managed release worker failed")


def release_once(root: Path) -> None:
    lock = release_lock()
    if lock is None:
        return
    with lock:
        expected = os.environ.get("LAB_EXPECTED_SHA")
        if expected is not None and not re.fullmatch("[0-9a-f]{40}", expected):
            raise AutomationError("LAB_EXPECTED_SHA must be a full commit SHA")
        if os.environ.get("LAB_AUTO_RELEASE_MANAGED") != "1":
            return launch_worker(root, lock.fileno(), expected, "once")
        source_root = Path(__file__).resolve().parents[1]
        main_sha = git(source_root, "rev-parse", f"{REMOTE}/{BRANCH}")
        if expected is not None:
            if git(source_root, "rev-parse", "HEAD") != expected:
                raise AutomationError("managed worker does not match LAB_EXPECTED_SHA")
            if main_sha != expected:
                print(f"LAB_AUTO_RELEASE=main_advanced sha={expected[:12]}")
                return
        sync_main_tree_dependencies(source_root)
        state = load_state()
        if state is None:
            state = {"schema": STATE_SCHEMA, "baselineSha": main_sha,
                     "lastProcessedMainSha": main_sha, "pending": None}
            save_state(state)
            print("LAB_AUTO_RELEASE=initialized")
            return
        pending = state.get("pending")
        if should_supersede_candidate(pending, main_sha):
            old_sha = str(pending.get("sourceSha") or "")
            state["pending"] = None
            save_state(state)
            pending = None
            print(f"LAB_AUTO_RELEASE=candidate_superseded old={old_sha[:12]} new={main_sha[:12]}")
        if pending is None:
            release_version = release_version_from_commit(source_root, main_sha)
            if release_version is not None and state.get("lastProcessedMainSha") != main_sha:
                if expected is not None:
                    raise AutomationError("candidate runner cannot initiate a formal release")
                pending = discover_pending(source_root, main_sha)
                state["pending"] = pending
                save_state(state)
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
                remaining = candidate_debounce_remaining(source_root, main_sha)
                if remaining > 0:
                    print(f"LAB_AUTO_RELEASE=debouncing sha={main_sha[:12]} remaining={remaining}s")
                    return
                pending = prepare_candidate(source_root, main_sha, state)
                print(
                    f"LAB_CANDIDATE_QUEUED={pending['releaseSha'][:12]} "
                    f"VERSION={pending['version']} (unchanged; formal tag deferred)"
                )
        if pending is None:
            return
        release_sha = str(pending["releaseSha"])
        kind = str(pending.get("kind") or "formal")
        if expected is not None and (kind != "candidate" or release_sha != expected):
            raise AutomationError("pending release is not the expected candidate")
        if not pending.get("deployed"):
            if int(pending.get("attempts", 0)) >= MAX_DEPLOY_ATTEMPTS:
                print(
                    "LAB_AUTO_RELEASE=deployment_stopped_after_rollbacks "
                    f"kind={kind} sha=" + release_sha[:12]
                )
                notify_owner_deploy_failure(source_root, kind, release_sha, attempt=int(pending.get("attempts", 0)), final=True)
                return
            verified_ci_sha = None
            verified_preflight_sha = None
            if kind == "candidate":
                ci = lab_ci_status(source_root, release_sha)
                if pending.get("ciStatus") != ci:
                    pending["ciStatus"] = ci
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


def preview_formal(root: Path, *, bump: str = "patch") -> None:
    """Print the commits and generated RELEASE_NOTES.md since the last formal tag without mutating Git or runtime."""
    fetch_main(root)
    main_sha = git(root, "rev-parse", f"{REMOTE}/{BRANCH}")
    commits = release_commits(root, main_sha)
    if not commits and latest_formal_tag(root) is not None:
        raise AutomationError("no Lab changes since the previous formal tag; refusing empty formal release")
    tag = latest_formal_tag(root)
    source_paths = (
        git(root, "diff", "--name-only", f"{tag}..{main_sha}").splitlines()
        if tag else git(root, "diff", "--name-only", f"{main_sha}^..{main_sha}").splitlines()
    )
    body = release_note_body(commits, release_note_summary(source_paths), budgeted(summarize_commit_zh), consolidate_notes)
    print(f"FORMAL_PREVIEW_TAG_BASE={tag or 'none'} COMMIT_COUNT={len(commits)} BUMP={bump}")
    print(body)


def formal_release(root: Path, *, bump: str = "patch", dry_run: bool = False) -> None:
    """Arthur-approved formal path: bump VERSION, aggregate notes, deploy, tag."""
    if dry_run:
        preview_formal(root, bump=bump)
        return
    if "LAB_EXPECTED_SHA" in os.environ:
        raise AutomationError("candidate runner cannot request a formal release")
    lock = release_lock()
    if lock is None:
        return
    with lock:
        if os.environ.get("LAB_AUTO_RELEASE_MANAGED") != "1":
            return launch_worker(root, lock.fileno(), None, "formal", "--bump", bump)
        source_root = Path(__file__).resolve().parents[1]
        main_sha = git(source_root, "rev-parse", f"{REMOTE}/{BRANCH}")
        state = load_state()
        if state is None:
            state = {"schema": STATE_SCHEMA, "baselineSha": main_sha,
                     "lastProcessedMainSha": main_sha, "pending": None}
            save_state(state)
        pending = state.get("pending")
        if pending and not pending.get("deployed"):
            raise AutomationError(
                "refusing formal while a pending "
                + str(pending.get("kind") or "release")
                + " deploy is in flight for "
                + str(pending.get("releaseSha", ""))[:12]
            )
        source_sha = main_sha
        if release_version_from_commit(source_root, main_sha) is not None:
            pending = discover_pending(source_root, main_sha)
            state["pending"] = pending
            save_state(state)
        else:
            pending = prepare_formal(source_root, source_sha, state, bump=bump)
            if pending is None:
                print("LAB_AUTO_RELEASE=retry_formal_preparation sha=" + source_sha[:12])
                return
            print(f"LAB_FORMAL_COMMIT={pending['releaseSha'][:12]} VERSION={pending['version']}")
        release_sha = str(pending["releaseSha"])
        if not pending.get("deployed"):
            pending["attempts"] = int(pending.get("attempts", 0)) + 1
            pending["lastAttemptAt"] = datetime.now(timezone.utc).isoformat()
            state["pending"] = pending
            save_state(state)
            deployment = deploy_pending(source_root, pending)
            pending["deployed"] = True
            pending["deployment"] = deployment
            state["pending"] = pending
            save_state(state)
            print("LAB_AUTO_RELEASE=live_verified kind=formal sha=" + release_sha[:12])
        ensure_release_manifest(source_root, pending)
        publish_release(source_root, pending, pending.get("deployment", {}))
        state["lastProcessedMainSha"] = release_sha
        state["lastFormalSha"] = release_sha
        state["pending"] = None
        save_state(state)
        print(f"LAB_AUTO_RELEASE=released sha={release_sha[:12]} version={pending['version']}")



def install(root: Path, baseline_sha: str | None) -> None:
    if subprocess.run(["hostname", "-s"], text=True, capture_output=True).stdout.strip() != "Amadeus-M204":
        raise AutomationError("Lab auto-release agent can only be installed on M204")
    main_sha = fetch_main(root)
    baseline_sha = baseline_sha or main_sha
    if not is_ancestor(root, baseline_sha, main_sha):
        raise AutomationError("Lab agent baseline must be an ancestor of current main")
    ensure_private_dir(STATE_ROOT)
    if load_state() is None:
        save_state({"schema": STATE_SCHEMA, "baselineSha": baseline_sha,
                    "lastProcessedMainSha": baseline_sha, "pending": None})
    launch_agents = Path.home() / "Library/LaunchAgents"
    launch_agents.mkdir(parents=True, exist_ok=True)
    plist_path = launch_agents / f"{LABEL}.plist"
    if plist_path.is_symlink():
        raise AutomationError("Lab auto-release LaunchAgent path must not be a symlink")
    timer_root = managed_worktree(root, refresh=True)
    logs = Path.home() / "Library/Logs/Amadeus"
    logs.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(logs, 0o700)
    env = {
        "HOME": str(Path.home()),
        "PATH": "/opt/homebrew/bin:/opt/homebrew/opt/node@24/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        "ORBSTACK_MACHINE": "nyannyan",
        "EXTERNAL_STORAGE_ROOT": "/Volumes/Avalon",
        "SKULD_BACKUP_ROOT": str(BACKUP_ROOT),
        "PUBG_TELEMETRY_ARCHIVE_HOST_DIR": str(Path.home() / ".local/share/amadeus/pubg-telemetry-archive"),
        "AMAD_RELEASE_STATE_DIR": str(RELEASE_STATE_ROOT),
    }
    # GitHub may only be reachable through a local proxy; the agent inherits the one set at install time.
    for name in ("https_proxy", "http_proxy", "all_proxy", "no_proxy", "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"):
        if os.environ.get(name):
            env[name] = os.environ[name]
    document = {
        "Label": LABEL,
        "ProgramArguments": [sys.executable, str(timer_root / "scripts/lab-auto-release.py"), "once"],
        "WorkingDirectory": str(timer_root),
        "EnvironmentVariables": env,
        "StandardOutPath": str(logs / "lab-auto-release.log"),
        "StandardErrorPath": str(logs / "lab-auto-release-error.log"),
    }
    with plist_path.open("wb") as stream:
        plistlib.dump(document, stream)
    os.chmod(plist_path, 0o600)
    domain = f"gui/{os.getuid()}"
    subprocess.run(["launchctl", "bootout", f"{domain}/{LABEL}"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    command(["launchctl", "bootstrap", domain, str(plist_path)], cwd=root)
    print("LAB_AUTO_RELEASE_TRIGGER=webhook")
    print("LAB_AUTO_RELEASE_BASELINE=" + baseline_sha[:12])


def uninstall() -> None:
    plist_path = Path.home() / f"Library/LaunchAgents/{LABEL}.plist"
    domain = f"gui/{os.getuid()}"
    subprocess.run(["launchctl", "bootout", f"{domain}/{LABEL}"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    plist_path.unlink(missing_ok=True)
    print("LAB_AUTO_RELEASE_TIMER=removed state_and_backups=preserved")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "operation",
        choices=("once", "preflight", "formal", "install", "uninstall", "status"),
        help="preflight=offline local checks; once=auto candidate on main Lab changes; formal=Arthur-approved SemVer tag+deploy",
    )
    parser.add_argument("--baseline-sha")
    parser.add_argument("--bump", choices=("patch", "minor", "major"), default="patch",
                        help="SemVer bump for formal (default: patch)")
    parser.add_argument("--dry-run", action="store_true",
                        help="Preview formal release notes without bumping, deploying or tagging")
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    if args.operation == "preflight":
        return int(run_preflight(root) is not None)
    if args.operation == "install":
        install(root, args.baseline_sha)
    elif args.operation == "uninstall":
        uninstall()
    elif args.operation == "status":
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
    elif args.operation == "formal":
        formal_release(root, bump=args.bump, dry_run=args.dry_run)
    else:
        release_once(root)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (AutomationError, OSError, subprocess.TimeoutExpired, json.JSONDecodeError) as exc:
        print("LAB_AUTO_RELEASE=error detail=" + str(exc), file=sys.stderr)
        raise SystemExit(1)
