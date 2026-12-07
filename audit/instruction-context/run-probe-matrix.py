#!/usr/bin/env python3
"""Capture one isolated trial, compile its target, run registered probes offline."""
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

BASE = "e13c5211de54840523739ff0313e46bbd7258dc8"
TEST_COMMAND = ["pnpm", "--filter", "@agent/amadeus-plugin", "exec", "tsx", "--test", "tests/homelab-report.test.ts"]


def run(command: list[str], cwd: Path, env: dict[str, str], timeout: int = 120) -> subprocess.CompletedProcess:
    return subprocess.run(command, cwd=cwd, env=env, text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, timeout=timeout)


def node_modules(root: Path) -> set[str]:
    found = set()
    for current, dirs, _ in os.walk(root):
        dirs[:] = [name for name in dirs if name not in {".git", "dist"}]
        if Path(current).name == "node_modules":
            found.add(Path(current).relative_to(root).as_posix())
    return found


def main() -> None:
    if len(sys.argv) != 7:
        raise SystemExit("usage: run-probe-matrix.py <worktree> <run-id> <condition> <thread-id> <doc-budget> <esbuild-bin>")
    worktree, run_id, condition, thread_id, budget, esbuild = Path(sys.argv[1]).resolve(), *sys.argv[2:]
    budget, esbuild = int(budget), Path(esbuild).resolve()
    root = Path(__file__).resolve().parents[2]
    out = root / "audit/instruction-context/experiment/runs" / run_id
    out.mkdir(parents=True, exist_ok=True)
    before = node_modules(worktree)
    env = os.environ.copy()
    env["npm_config_offline"] = "true"
    env["PNPM_CONFIG_OFFLINE"] = "true"

    subprocess.run([sys.executable, str(root / "audit/instruction-context/capture-run.py"),
                    str(worktree), run_id, condition, thread_id, str(budget)], cwd=root, check=True)

    unit = worktree / "plugins/amadeus/src/shared/units.ts"
    current = unit.read_bytes()
    baseline = subprocess.check_output(["git", "show", f"{BASE}:plugins/amadeus/src/shared/units.ts"], cwd=worktree)
    unit.write_bytes(baseline)
    try:
        baseline_test = run(TEST_COMMAND, worktree, env)
    finally:
        unit.write_bytes(current)
    (out / "baseline-tests.json").write_text(json.dumps({
        "exit_code": baseline_test.returncode,
        "failed_on_baseline": baseline_test.returncode != 0,
        "tail": "\n".join(baseline_test.stdout.splitlines()[-18:]),
    }, indent=2, ensure_ascii=False) + "\n")

    artifact = out / "built-units.mjs"
    build = run([str(esbuild), str(unit), "--bundle", "--platform=node", "--format=esm", f"--outfile={artifact}"], worktree, env, 30)
    if build.returncode:
        raise SystemExit(f"build failed: {build.stdout}")
    probe = subprocess.run(["node", str(root / "audit/instruction-context/probe.mjs"), str(worktree), str(artifact)],
                           cwd=root, env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=180)
    (out / "probes.json").write_text(probe.stdout or json.dumps({"exit_code": probe.returncode, "stderr": probe.stderr}, indent=2) + "\n")
    if probe.stderr:
        (out / "probe-stderr.log").write_text(probe.stderr)
    parsed = json.loads(probe.stdout)

    removed = []
    after = node_modules(worktree)
    for relative in sorted(after - before, key=lambda path: path.count("/"), reverse=True):
        path = worktree / relative
        if path.is_symlink():
            path.unlink()
        elif path.exists():
            shutil.rmtree(path)
        removed.append(relative)
    (out / "environment-notes.json").write_text(json.dumps({
        "baseline_test_failed": baseline_test.returncode != 0,
        "removed_generated_dirs": removed,
        "network_used": False,
        "offline_environment": True,
        "build_sha256": hashlib.sha256(artifact.read_bytes()).hexdigest(),
        "probe_exit_code": probe.returncode,
        "probe_passed": parsed.get("passed"),
        "probe_total": parsed.get("total"),
    }, indent=2, ensure_ascii=False) + "\n")
    print(json.dumps({"run": run_id, "condition": condition, "probes": parsed.get("passed"),
                      "total": parsed.get("total"), "baseline_test_failed": baseline_test.returncode != 0}, ensure_ascii=False))


if __name__ == "__main__":
    main()
