#!/usr/bin/env python3
"""Create one repository-instruction condition in a clean experiment worktree."""
import subprocess
import sys
from pathlib import Path

BASE = "e13c5211de54840523739ff0313e46bbd7258dc8"
SKILLS = (
    "plugins/amadeus/skills/homelab/SKILL.md",
    "plugins/amadeus/skills/nas/SKILL.md",
    "plugins/amadeus/skills/vps/SKILL.md",
)


def git(root: Path, *args: str) -> str:
    return subprocess.check_output(["git", *args], cwd=root, text=True)


def baseline_blob(root: Path, path: str) -> str:
    return git(root, "show", f"{BASE}:{path}")


def condition_text(root: Path, condition: str) -> str:
    agents = baseline_blob(root, "AGENTS.md")
    if condition == "A":
        paths = git(root, "ls-tree", "-r", "--name-only", BASE).splitlines()
        paths = sorted(path for path in paths if path.endswith("/SKILL.md") or path == "SKILL.md")
        sections = [agents.rstrip(), "\n\n# Complete skill text injected for condition A\n"]
        for path in paths:
            sections.extend([f"\n## Source: `{path}`\n", baseline_blob(root, path).rstrip(), "\n"])
        return "".join(sections)

    if condition == "B":
        domain_lines = [
            line for line in agents.splitlines()
            if "Domain 层保持平台无关" in line or "LLM 只位于边界" in line
        ]
        matrix_start = agents.index("## Architecture ownership matrix")
        matrix_end = agents.index("## New capability planning checklist", matrix_start)
        matrix = agents[matrix_start:matrix_end].strip()
        sections = [
            "# Domain-only agent instructions\n\n",
            "## Deterministic domain rules\n",
            "\n".join(domain_lines),
            "\n\n",
            matrix,
            "\n\n# Task-domain skill text injected for condition B\n",
        ]
        for path in SKILLS:
            sections.extend([f"\n## Source: `{path}`\n", baseline_blob(root, path).rstrip(), "\n"])
        return "".join(sections)

    if condition == "C":
        return "Use the active worktree. Keep changes within the requested files. Run focused local verification.\n"

    raise SystemExit(f"unknown condition: {condition}")


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit("usage: prepare-condition.py <worktree> <A|B|C>")
    root, condition = Path(sys.argv[1]).resolve(), sys.argv[2]
    current = git(root, "rev-parse", "HEAD").strip()
    if current != BASE:
        raise SystemExit(f"worktree must start at {BASE}, got {current}")
    agents = root / "AGENTS.md"
    agents.write_text(condition_text(root, condition), encoding="utf-8")
    changed = git(root, "diff", "--name-only").splitlines()
    if changed != ["AGENTS.md"]:
        raise SystemExit(f"condition changed unexpected paths: {changed}")
    git(root, "add", "AGENTS.md")
    subprocess.run([
        "git", "commit", "-m", "test(ablation): prepare clean context variant",
        "-m", "Release-Note: 创建隔离评测上下文，不改变产品代码。",
    ], cwd=root, check=True)
    files = git(root, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").splitlines()
    if files != ["AGENTS.md"]:
        raise SystemExit(f"condition commit changed unexpected paths: {files}")
    if git(root, "status", "--porcelain").strip():
        raise SystemExit("condition commit worktree is not clean")
    print(f"condition={condition} head={git(root, 'rev-parse', 'HEAD').strip()} bytes={agents.stat().st_size}")


if __name__ == "__main__":
    main()
