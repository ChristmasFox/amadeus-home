#!/usr/bin/env python3
"""Capture a sanitized patch, text manifest, and read-trace metadata after a trial."""
import hashlib
import json
import re
import subprocess
import sys
from collections import Counter
from pathlib import Path, PurePosixPath

BASE = "e13c5211de54840523739ff0313e46bbd7258dc8"
TEXT_SUFFIXES = {".md", ".mdx", ".markdown", ".mdc", ".rst", ".adoc"}
EXPECTED_PATCH = {
    "plugins/amadeus/src/shared/units.ts",
    "plugins/amadeus/tests/homelab-report.test.ts",
}


def git(root: Path, *args: str, binary: bool = False):
    return subprocess.check_output(["git", *args], cwd=root, text=not binary)


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def tracked_text_paths(root: Path) -> list[str]:
    raw = git(root, "ls-tree", "-r", "-z", "--name-only", BASE, binary=True)
    return sorted(
        path.decode() for path in raw.split(b"\0") if path and PurePosixPath(path.decode()).suffix.lower() in TEXT_SUFFIXES
    )


def read_trace(thread_id: str, root: Path) -> dict:
    log = Path.home() / ".local/state/codex-tasks" / f"{thread_id}.log.jsonl"
    commands = []
    token_events = []
    item_types: Counter[str] = Counter()
    for line in log.read_text(encoding="utf-8").splitlines():
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            continue
        method = row.get("method")
        params = row.get("params") or {}
        item = params.get("item") or {}
        if method == "item/started":
            item_types[item.get("type", "unknown")] += 1
        if method == "item/started" and item.get("type") == "commandExecution":
            command = str(item.get("command", ""))
            cwd = row.get("cwd")
            if cwd:
                command = command.replace(str(cwd), "<WORKTREE>")
            command = command.replace(str(root), "<WORKTREE>")
            command = re.sub(r"/Users/[^/]+/orca/workspaces/amadeus-home/[^\s\"']+", "<WORKTREE>", command)
            commands.append({"ts": row.get("ts"), "command": command})
        if method == "thread/tokenUsage/updated":
            token_events.append(params.get("tokenUsage") or {})
    return {
        "thread_id": thread_id,
        "item_types": dict(sorted(item_types.items())),
        "commands": commands,
        "token_events": token_events,
    }


def main() -> None:
    if len(sys.argv) not in (5, 6):
        raise SystemExit("usage: capture-run.py <worktree> <opaque-run-id> <condition> <thread-id> [project-doc-budget-bytes]")
    root, run_id, condition, thread_id = Path(sys.argv[1]).resolve(), sys.argv[2], sys.argv[3], sys.argv[4]
    project_doc_budget = int(sys.argv[5]) if len(sys.argv) == 6 else 32768
    out = Path(__file__).parent / "experiment" / "runs" / run_id
    out.mkdir(parents=True, exist_ok=True)
    head = git(root, "rev-parse", "HEAD").strip()
    parent = git(root, "rev-parse", "HEAD^").strip()
    if parent != BASE:
        raise SystemExit(f"condition commit parent must be baseline {BASE}; got {parent}")
    committed_paths = git(root, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").splitlines()
    if committed_paths != ["AGENTS.md"]:
        raise SystemExit(f"condition commit contains unexpected files: {committed_paths}")
    changed = set(git(root, "diff", "--name-only").splitlines())
    patch = git(root, "diff", "HEAD", "--binary", binary=True)
    patch_paths = set(git(root, "diff", "HEAD", "--name-only").splitlines())
    if not patch_paths.issubset(EXPECTED_PATCH):
        raise SystemExit(f"agent changed out-of-scope paths: {sorted(patch_paths - EXPECTED_PATCH)}")
    sanitized = re.sub(rb"(?m)^index [0-9a-f]+\.\.[0-9a-f]+", b"index <redacted>..<redacted>", patch)
    (out / "patch.diff").write_bytes(sanitized)

    text_manifest = []
    for relative in tracked_text_paths(root):
        path = root / relative
        if not path.exists():
            raise SystemExit(f"baseline text file missing from trial: {relative}")
        raw = path.read_bytes()
        text_manifest.append({"path": relative, "bytes": len(raw), "sha256": sha256(raw)})
    (out / "text-manifest.json").write_text(json.dumps(text_manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    agents_bytes = (root / "AGENTS.md").read_bytes()
    trace = read_trace(thread_id, root)
    (out / "read-trace.json").write_text(json.dumps(trace, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    metadata = {
        "opaque_run_id": run_id,
        "condition": condition,
        "thread_id": thread_id,
        "condition_commit": head,
        "baseline_commit": BASE,
        "condition_commit_files": committed_paths,
        "patch_files": sorted(patch_paths),
        "working_tree_changed_files": sorted(changed),
        "agents_bytes": len(agents_bytes),
        "project_doc_budget_bytes": project_doc_budget,
        "project_doc_loaded_bytes": min(len(agents_bytes), project_doc_budget),
        "project_doc_truncated": len(agents_bytes) > project_doc_budget,
        "agents_sha256": sha256(agents_bytes),
        "text_file_count": len(text_manifest),
        "all_text_manifest_sha256": sha256(json.dumps(text_manifest, sort_keys=True).encode()),
    }
    (out / "metadata.json").write_text(json.dumps(metadata, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps(metadata, ensure_ascii=False))


if __name__ == "__main__":
    main()
