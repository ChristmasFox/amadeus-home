#!/usr/bin/env python3
"""Offline fixtures for Lab main-merge release orchestration."""

from __future__ import annotations

from contextlib import redirect_stdout
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("lab_auto_release", ROOT / "scripts/lab-auto-release.py")
assert spec and spec.loader
auto = importlib.util.module_from_spec(spec)
spec.loader.exec_module(auto)
contract_spec = importlib.util.spec_from_file_location(
    "lab_auto_release_contract", ROOT / "scripts/lab_auto_release_contract.py"
)
assert contract_spec and contract_spec.loader
contract = importlib.util.module_from_spec(contract_spec)
contract_spec.loader.exec_module(contract)
auto.os.environ.pop("LAB_EXPECTED_SHA", None)
auto.os.environ.pop("LAB_RELEASE_LOCK_FD", None)


# Runtime patch scripts change the deployed OpenClaw image/plugin, so they are Lab changes.
for lab_path in ("scripts/patch-openclaw-whatsapp-image-burst.mjs", "scripts/test-patch-openclaw-whatsapp-image-burst.mjs", "scripts/patch-openclaw-whatsapp-live-web-version.mjs", "scripts/test-patch-openclaw-whatsapp-live-web-version.mjs", "scripts/openclaw-voice-lease.mjs"):
    assert any(lab_path.startswith(prefix) for prefix in auto.LAB_PATH_PREFIXES), lab_path
assert not any("scripts/pubg-saas-version.sh".startswith(prefix) for prefix in auto.LAB_PATH_PREFIXES)

with tempfile.TemporaryDirectory(prefix="lab-release-notification-") as temporary:
    repo = Path(temporary)
    notify = repo / "scripts/notify-owner.sh"
    notify.parent.mkdir()
    notify.touch()
    with (
        patch.object(auto, "STATE_ROOT", repo),
        patch.object(auto, "deployment_environment", return_value={}),
        patch.object(auto.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)) as run,
    ):
        with patch.dict(auto.os.environ, LAB_GUARDIAN_MANAGED_SHA="a" * 40):
            auto.notify_owner_deploy_failure(repo, "candidate", "a" * 40)
            run.assert_not_called()
            auto.notify_owner_deploy_failure(repo, "candidate", "b" * 40)
            run.assert_called_once()
        for final, expected in ((False, "warning"), (True, "error")):
            auto.notify_owner_deploy_failure(repo, "candidate", "a" * 40, attempt=3, final=final)
            command = run.call_args.args[0]
            assert command[command.index("--severity") + 1] == expected
            assert "已回滚" not in command[command.index("--summary") + 1]
        auto.notify_owner_deploy_failure(repo, "candidate", "a" * 40, preflight="deploy-openclaw.sh")
        command = run.call_args.args[0]
        summary = command[command.index("--summary") + 1]
        assert command[command.index("--event-key") + 1].endswith(":preflight-deploy-openclaw.sh")
        assert "未启动部署" in summary and "回滚" not in summary and "日志" not in summary


with (
    patch.object(auto.sys, "argv", ["lab-auto-release.py", "preflight"]),
    patch.object(auto, "load_state", side_effect=AssertionError),
    patch.object(subprocess, "run", side_effect=FileNotFoundError("PRIVATE_OUTPUT_FIXTURE")) as check,
    redirect_stdout(io.StringIO()) as output,
):
    assert auto.main() == 1
    assert check.call_count == 1 and check.call_args.args[0][0:2] == ["bash", "-n"]
    assert "deploy-openclaw.sh" in output.getvalue() and "elapsed_ms=" in output.getvalue()
    for installed in (True, False):
        check.side_effect = [subprocess.CompletedProcess([], 0), subprocess.CompletedProcess([], 1)]
        with patch.object(Path, "is_dir", return_value=installed), redirect_stdout(io.StringIO()) as log:
            assert auto.main() == 1
        assert "test-patch-openclaw-memory-corpus.mjs" in log.getvalue()
        assert ("pnpm install --frozen-lockfile" in log.getvalue()) == (not installed)

sha = "a" * 40
run = dict(head_sha=sha, head_branch="main", event="push", status="completed",
           conclusion="success", head_repository={"full_name": auto.REPOSITORY})
with patch.object(auto, "command") as api:
    for overrides, expected in (
        ({}, "success"), (dict(head_sha="b" * 40), "mismatch"),
        (dict(head_branch="other"), "mismatch"), (dict(event="workflow_dispatch"), "mismatch"),
        (dict(status="in_progress"), "waiting"), (dict(conclusion="failure"), "blocked"),
        (dict(conclusion="cancelled"), "blocked"), (dict(conclusion="skipped"), "blocked"),
    ):
        api.return_value = json.dumps({"workflow_runs": [dict(run, **overrides)]})
        assert auto.lab_ci_status(ROOT, sha) == expected
    assert "lab-source.yml/runs?branch=main&event=push&head_sha=" + sha in api.call_args.args[0][-1]
    api.return_value = '{"workflow_runs":[]}'
    assert auto.lab_ci_status(ROOT, sha) == "missing"
    api.side_effect = subprocess.TimeoutExpired("gh", 20)
    assert auto.lab_ci_status(ROOT, sha) == "unavailable"


with tempfile.TemporaryDirectory(prefix="lab-pinned-") as temporary:
    home = Path(temporary)
    repo = home / "source"
    script = repo / "scripts/lab-auto-release.py"
    script.parent.mkdir(parents=True)
    script.write_bytes((ROOT / "scripts/lab-auto-release.py").read_bytes())
    auto.git(repo, "init", "-b", "main")
    auto.git(repo, "remote", "add", "origin", str(repo))
    auto.git(repo, "add", "scripts")
    commit = ("-c", "user.name=Fixture", "-c", "user.email=test@example.org", "commit", "--no-gpg-sign", "-m")
    auto.git(repo, *commit, "initial")
    current = auto.git(repo, "rev-parse", "HEAD")
    state_dir = home / ".local/state/amadeus/lab-auto-release"
    tree = state_dir / auto.WORKTREE_NAME

    def invoke(expected, **overrides):
        env = dict(HOME=temporary, PATH=auto.os.environ["PATH"], LAB_EXPECTED_SHA=expected, **overrides)
        return subprocess.run([auto.sys.executable, str(script), "once"], env=env,
                              text=True, capture_output=True, timeout=15)

    assert invoke("").returncode and invoke("main").returncode
    assert "main_advanced" in invoke("b" * 40).stdout and not tree.exists()
    initial = invoke(current)
    assert initial.returncode == 0 and "initialized" in initial.stdout, initial.stderr
    assert auto.git(tree, "rev-parse", "HEAD") == current
    auto.git(repo, *commit, "chore(lab): release v2.0.0", "--allow-empty")
    later = auto.git(repo, "rev-parse", "HEAD")
    with patch.object(auto, "STATE_ROOT", state_dir), auto.release_lock():
        blocked = invoke(later)
        assert blocked.returncode and "already running" in blocked.stderr
        assert auto.git(tree, "rev-parse", "HEAD") == current
    assert "main_advanced" in invoke(current).stdout
    assert auto.git(tree, "rev-parse", "HEAD") == current
    assert "managed worker does not match" in invoke(current, LAB_AUTO_RELEASE_MANAGED="1").stderr
    rejected = invoke(later)
    assert rejected.returncode and "cannot initiate a formal release" in rejected.stderr, rejected.stderr
    with patch.object(auto, "STATE_ROOT", state_dir):
        for kind, target in (("formal", later), ("candidate", current)):
            pending = dict(kind=kind, releaseSha=target, sourceSha=later)
            auto.save_state(dict(schema=auto.STATE_SCHEMA, pending=pending))
            wrong = invoke(later)
            assert wrong.returncode and "not the expected candidate" in wrong.stderr, wrong.stderr
            assert auto.load_state()["pending"] == pending


with (
    tempfile.TemporaryDirectory(prefix="lab-preflight-") as temporary,
    patch.object(auto, "STATE_ROOT", Path(temporary)),
    patch.dict(auto.os.environ, LAB_AUTO_RELEASE_MANAGED="1"),
    patch.object(auto, "sync_main_tree_dependencies"),
    patch.object(auto, "lab_ci_status") as ci,
    patch.object(auto, "git", return_value="a" * 40),
    patch.object(auto, "checkout_for_sha", return_value=Path(temporary)) as checkout,
    patch.object(auto, "notify_owner_deploy_failure") as notify,
    patch.object(auto, "deploy_pending", return_value={}) as deploy_candidate,
    patch.object(auto, "ensure_release_manifest"),
    patch.object(auto, "publish_release") as publish,
    patch.object(subprocess, "run") as check,
    redirect_stdout(io.StringIO()) as output,
):
    sha = "a" * 40
    candidate = dict(kind="candidate", sourceSha=sha, releaseSha=sha, version="1", attempts=1)
    state = dict(schema=auto.STATE_SCHEMA, lastProcessedMainSha="old", pending=candidate)
    auto.save_state(state)
    for ci.return_value in ("blocked", "waiting", "unavailable", "missing", "mismatch"):
        auto.release_once(ROOT)
        stalled = auto.load_state()["pending"]
        assert stalled["ciStatus"] == ci.return_value and stalled["attempts"] == 1
        assert not checkout.called and not deploy_candidate.called and not notify.called
    ci.return_value = "success"
    ok = subprocess.CompletedProcess([], 0)
    failed = subprocess.CompletedProcess([], 1, stdout="PRIVATE_OUTPUT_FIXTURE")
    check.side_effect = [ok, failed, ok, subprocess.TimeoutExpired("PRIVATE_OUTPUT_FIXTURE", 1)]
    for _ in range(2):
        auto.release_once(ROOT)
    assert checkout.call_args.args[1] == sha
    assert check.call_args_list[0].args[0][1] == "scripts/sync-main-deps.sh"
    assert all(call.kwargs["cwd"] == Path(temporary) for call in check.call_args_list)
    assert all(call.kwargs["stdout"] == call.kwargs["stderr"] == subprocess.DEVNULL
               for call in check.call_args_list)
    assert "LAB_PREFLIGHT=timeout" in output.getvalue()
    stalled = auto.load_state()
    assert stalled["lastProcessedMainSha"] == "old" and stalled["pending"]["attempts"] == 1
    assert stalled["pending"]["preflightFailure"] == "deploy-openclaw.sh"
    assert auto.should_supersede_candidate(stalled["pending"], "b" * 40)
    assert notify.call_count == 1 and not deploy_candidate.called
    with patch.object(auto.sys, "argv", ["runner", "status"]):
        auto.main()
    assert "PENDING_PREFLIGHT_FAILURE=deploy-openclaw.sh" in output.getvalue()
    assert "PRIVATE_OUTPUT_FIXTURE" not in output.getvalue() + str(stalled) + str(notify.call_args)
    check.side_effect = [failed, ok, failed]
    auto.release_once(ROOT)
    auto.release_once(ROOT)
    assert notify.call_count == 2 and not deploy_candidate.called
    check.side_effect = None
    check.return_value = ok
    with patch.object(auto, "fetch_main", return_value="b" * 40):
        auto.release_once(ROOT)
        assert not deploy_candidate.called and auto.load_state()["pending"]["attempts"] == 1
    auto.release_once(ROOT)
    assert deploy_candidate.call_args.kwargs["verified_ci_sha"] == sha
    assert deploy_candidate.call_args.kwargs["verified_preflight_sha"] == sha
    deployed = deploy_candidate.call_args.args[1]
    assert deployed["attempts"] == 2 and "preflightFailure" not in deployed
    assert auto.load_state()["lastCandidateSha"] == sha

    check.reset_mock()
    for overrides in (dict(deployed=True), dict(kind="formal"), dict(attempts=auto.MAX_DEPLOY_ATTEMPTS)):
        auto.save_state(dict(state, pending=dict(candidate, **overrides)))
        auto.release_once(ROOT)
    assert not check.called and deploy_candidate.call_count == 2 and publish.call_count == 1
    auto.release_once(ROOT)
    exhausted = auto.load_state()
    assert exhausted["lastProcessedMainSha"] == "old"
    assert exhausted["pending"]["attempts"] == auto.MAX_DEPLOY_ATTEMPTS
    assert auto.should_supersede_candidate(exhausted["pending"], "b" * 40)

with (
    tempfile.TemporaryDirectory(prefix="lab-verified-ci-") as temporary,
    patch.object(auto, "STATE_ROOT", Path(temporary)),
    patch.object(auto, "RELEASE_STATE_ROOT", Path(temporary)),
    patch.object(auto, "checkout_for_sha", return_value=Path(temporary)),
    patch.object(auto, "live_release_sha", return_value=None),
    patch.dict(auto.os.environ, LAB_VERIFIED_CI_SHA=sha, LAB_VERIFIED_PREFLIGHT_SHA=sha),
    patch.object(subprocess, "run", return_value=subprocess.CompletedProcess(
        [], 0, stdout="CHECKPOINT=fixture\nOPENCLAW_IMAGE=fixture\n")) as deploy,
):
    for kind, verified, preflight, expected_ci, expected_preflight in (
        ("candidate", sha, sha, sha, sha), ("candidate", None, sha, None, None),
        ("candidate", "b" * 40, sha, None, None), ("candidate", sha, "b" * 40, sha, None),
        ("candidate", sha, None, sha, None), ("formal", sha, sha, None, None),
    ):
        auto.deploy_pending(ROOT, dict(kind=kind, releaseSha=sha, ciStatus="success"),
                            verified_ci_sha=verified, verified_preflight_sha=preflight)
        env = deploy.call_args.kwargs["env"]
        assert env.get("LAB_VERIFIED_CI_SHA") == expected_ci
        assert env.get("LAB_VERIFIED_PREFLIGHT_SHA") == expected_preflight

preflight_patches = ("heartbeat-silence", "memory-provenance", "memory-corpus",
                     "session-history-projection", "whatsapp-voice-lifecycle")
for managed, proof, run_core in ((True, sha, False), (True, None, True), (True, "b" * 40, True), (False, sha, True)):
    with patch.object(auto, "git", return_value=sha), redirect_stdout(io.StringIO()), \
            patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0)) as commands:
        assert auto.run_preflight(ROOT, managed=managed, verified_ci_sha=proof) is None
        scripts = [Path(call.args[0][-1]).name for call in commands.call_args_list]
        assert scripts.count("test-patch-openclaw-memory-core.mjs") == int(run_core)
        for name in preflight_patches:
            assert scripts.count(f"test-patch-openclaw-{name}.mjs") == 1
        assert "test-openclaw-memory-policy.py" in scripts
        assert "test-openclaw-prompt-cache-key.py" in scripts

with tempfile.TemporaryDirectory(prefix="lab-auto-release-git-") as temporary:
    repo = Path(temporary)
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.name", "fixture"], check=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.email", "fixture@example.invalid"], check=True)
    source = repo / "source.txt"
    source.write_text("main source\n", encoding="utf-8")
    subprocess.run(["git", "-C", str(repo), "add", "source.txt"], check=True)
    subprocess.run(["git", "-C", str(repo), "commit", "-qm", "feat(lab): verified source"], check=True)
    source_sha = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], check=True,
                                capture_output=True, text=True).stdout.strip()
    assert auto.release_version_from_commit(repo, source_sha) is None
    release_file = repo / "release.txt"
    release_file.write_text("generated\n", encoding="utf-8")
    subprocess.run(["git", "-C", str(repo), "add", "release.txt"], check=True)
    subprocess.run(["git", "-C", str(repo), "commit", "-qm", "chore(lab): release v1.10.8"], check=True)
    release_sha = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], check=True,
                                 capture_output=True, text=True).stdout.strip()
    assert auto.release_version_from_commit(repo, release_sha) == "1.10.8"
    assert auto.is_ancestor(repo, source_sha, release_sha)
    assert not auto.is_ancestor(repo, release_sha, source_sha)
    assert auto.lab_source_changes(repo, source_sha, release_sha) == []
    lab_path = repo / "plugins/pubg/release-fixture.ts"
    lab_path.parent.mkdir(parents=True)
    lab_path.write_text("Lab change\n", encoding="utf-8")
    subprocess.run(["git", "-C", str(repo), "add", "plugins/pubg/release-fixture.ts"], check=True)
    subprocess.run(["git", "-C", str(repo), "commit", "-qm", "feat(pubg): fixture"], check=True)
    lab_sha = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], check=True,
                             capture_output=True, text=True).stdout.strip()
    assert auto.lab_source_changes(repo, release_sha, lab_sha) == ["plugins/pubg/release-fixture.ts"]
    gate_path = repo / "apps/pubg-saas/release-fixture.ts"
    gate_path.parent.mkdir(parents=True)
    gate_path.write_text("Gate change\n", encoding="utf-8")
    subprocess.run(["git", "-C", str(repo), "add", "apps/pubg-saas/release-fixture.ts"], check=True)
    subprocess.run(["git", "-C", str(repo), "commit", "-qm", "feat(gate): fixture"], check=True)
    gate_sha = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], check=True,
                              capture_output=True, text=True).stdout.strip()
    assert auto.lab_source_changes(repo, lab_sha, gate_sha) == []

with tempfile.TemporaryDirectory(prefix="lab-auto-release-state-") as temporary:
    original = auto.STATE_ROOT
    auto.STATE_ROOT = Path(temporary) / "state"
    try:
        state = {"schema": "lab-main-auto-release/v1", "baselineSha": "a" * 40,
                 "lastProcessedMainSha": "a" * 40, "pending": None}
        auto.save_state(state)
        loaded = auto.load_state()
        assert loaded["schema"] == auto.STATE_SCHEMA
        assert loaded["baselineSha"] == state["baselineSha"]
        assert loaded["pending"] is None
        # v1 pending without kind becomes formal on load
        pending_v1 = {"sourceSha": "b" * 40, "releaseSha": "c" * 40, "version": "1.2.3",
                      "createdAt": "t", "attempts": 0, "deployed": False}
        auto.save_state({**state, "pending": pending_v1})
        loaded = auto.load_state()
        assert loaded["pending"]["kind"] == "formal"
        assert (auto.STATE_ROOT / "state.json").stat().st_mode & 0o777 == 0o600
        assert auto.STATE_ROOT.stat().st_mode & 0o777 == 0o700
    finally:
        auto.STATE_ROOT = original

with tempfile.TemporaryDirectory(prefix="lab-auto-release-notes-") as temporary:
    notes = Path(temporary) / "RELEASE_NOTES.md"
    auto.write_release_notes(notes, "1.10.8", auto.release_note_summary(["scripts/deploy-openclaw.sh"]))
    body = notes.read_text(encoding="utf-8")
    assert body.startswith("# Amadeus 1.10.8\n")
    assert "发布流程" in body and "openclaw" not in body.lower()
assert auto.release_note_summary(["plugins/pubg/query.ts"]) == "PUBG 查询与比赛数据分析能力更新。"
assert auto.release_note_summary(["apps/pubg-intelligence-lab/src/main.tsx"]) == "PUBG Intelligence Lab 研究体验与证据链更新。"

# Release notes list each first-parent change since the previous release commit.
assert auto.classify_commit("chore(lab): release v1.13.5", "") is None
assert auto.classify_commit("fix(9router): amadeus-image fallback to grok (#28)", "body") == {
    "kind": "fix", "text": "生图路由：amadeus-image fallback to grok（#28）"}
assert auto.classify_commit("Merge pull request #27 from ChristmasFox/claude/active",
                            "fix(lab): allow WhatsApp react\n") == {"kind": "fix", "text": "allow WhatsApp react（#27）"}
assert auto.classify_commit("feat(lab): x", "detail\nRelease-Note: 群聊回复后会自动点表情。\n") == {
    "kind": "feat", "text": "群聊回复后会自动点表情。"}
assert auto.classify_commit("refactor(lab): tidy OpenClaw patch", "")["kind"] == "other"
assert "openclaw" not in auto.classify_commit("refactor(lab): tidy OpenClaw patch", "")["text"].lower()
sample = auto.release_note_body([
    ("feat(lab): staged reactions", ""), ("fix(9router): grok fallback (#28)", ""),
    ("docs(agents): dispatch", ""), ("chore(lab): release v1.13.6", "")], "fallback")
assert sample == ("✨ **新功能**\n- staged reactions\n\n🛠️ **修复**\n- 生图路由：grok fallback（#28）"
                  "\n\n📦 **其它变更**\n- 协作流程：dispatch"), sample
# Chinese summary when no Release-Note trailer; English title on any failure.
zh = lambda subject, body: "群聊里收到回复后会按语境点表情。"
assert auto.classify_commit("feat(lab): react in groups (#30)", "body", zh) == {
    "kind": "feat", "text": "群聊里收到回复后会按语境点表情。（#30）"}
called = []
assert auto.classify_commit("feat(lab): x", "Release-Note: 显式说明。", lambda *a: called.append(a))["text"] == "显式说明。"
assert called == [], "an explicit Release-Note never calls the model"
def boom(subject, body): raise RuntimeError("router down")
assert auto.classify_commit("fix(9router): fallback (#28)", "", boom)["text"] == "生图路由：fallback（#28）"
assert auto.classify_commit("fix(9router): fallback (#28)", "", lambda *a: None)["text"] == "生图路由：fallback（#28）"
class Result:
    def __init__(self, code, out): self.returncode, self.stdout, self.stderr = code, out, ""
seen = {}
def fake_run(args, **kw):
    seen.update(args=args, timeout=kw.get("timeout"), script=kw.get("input"))
    return Result(0, "<think>x</think>\n- “WhatsApp 回复后会自动按语境点表情”\n")
assert auto.summarize_commit_zh("feat(lab): auto react", "body", run=fake_run) == "WhatsApp 回复后会自动按语境点表情。"
assert seen["args"][-4:] == ["-i", "openclaw", "node", "-"] and seen["timeout"] == auto.SUMMARY_TIMEOUT_SECONDS
assert "OPENCLAW_9ROUTER_API_KEY" in seen["script"] and "9router:20128" in seen["script"]
def timeout_run(args, **kw): raise subprocess.TimeoutExpired(args, kw.get("timeout"))
assert auto.summarize_commit_zh("feat(lab): x", "", run=timeout_run) is None
assert auto.summarize_commit_zh("feat(lab): x", "", run=lambda *a, **k: Result(1, "")) is None
assert auto.summarize_commit_zh("feat(lab): x", "", run=lambda *a, **k: Result(0, "English only")) is None
now = [0.0]
limited = auto.budgeted(lambda s, b: "中文。", budget_seconds=10, clock=lambda: now[0])
assert limited("a", "") == "中文。"; now[0] = 11; assert limited("a", "") is None
body = auto.release_note_body([("feat(lab): a", ""), ("fix(lab): b", "")], "x", boom)
assert body == "✨ **新功能**\n- a\n\n🛠️ **修复**\n- b", body
assert auto.release_note_body([("chore(lab): release v1.0.0", "")], "Lab 发布流程与运行可靠性更新。") == \
    "- Lab 发布流程与运行可靠性更新。"
seen_entries = []
def combine(entries):
    seen_entries.extend(entries)
    return "- 生图升级到 2.6。"
combined = auto.release_note_body([
    ("feat(lab): image", "Release-Note: 生图升级到 2.5。"),
    ("fix(lab): image", "Release-Note: 生图升级到 2.6。"),
    ("fix(lab): private soul", "Release-Note: 私聊设定更新。"),
], "通用更新。", consolidate=combine)
assert combined == "- 生图升级到 2.6。" and len(seen_entries) == 2
assert auto.release_note_body([("feat(lab): image", "")], "通用更新。", consolidate=lambda _: None) == "✨ **新功能**\n- image"
assert auto.release_note_body([("feat(lab): image", "")], "通用更新。", consolidate=lambda _: "- 私聊设定。") == "✨ **新功能**\n- image"
image_notes = [{"kind": "feat", "text": text} for text in ("生图更新。", "生图升级。")]
assert auto.consolidate_notes(image_notes, run=lambda *a, **k: Result(0, "- 生图升级。")) == "✨ **新功能**\n- 生图升级。"
assert auto.consolidate_notes(image_notes, run=lambda *a, **k: Result(0, "- 私聊设定。")) == (
    "✨ **新功能**\n- 生图更新。\n- 生图升级。"
)
with tempfile.TemporaryDirectory(prefix="lab-auto-release-range-") as temporary:
    repo = Path(temporary)
    run = lambda *a: subprocess.run(["git", "-C", str(repo), *a], check=True, capture_output=True, text=True).stdout
    run("init", "-q"); run("config", "user.email", "t@t"); run("config", "user.name", "t")
    for message in ("feat(lab): old", "chore(lab): release v1.0.0", "feat(lab): new thing", "fix(lab): bug"):
        run("commit", "-q", "--allow-empty", "-m", message)
    # Formal boundary is the lab/v* tag (not every release chore on main).
    release_sha = run("rev-parse", "HEAD~2").strip()  # chore(lab): release v1.0.0
    run("tag", "-a", "lab/v1.0.0", release_sha, "-m", "Lab 1.0.0")
    tip = run("rev-parse", "HEAD").strip()
    assert auto.latest_formal_tag(repo) == "lab/v1.0.0"
    assert [s for s, _ in auto.release_commits(repo, tip)] == ["feat(lab): new thing", "fix(lab): bug"]
    run("commit", "-q", "--allow-empty", "-m", "chore(lab): release v1.0.1")
    assert [s for s, _ in auto.release_commits(repo, run("rev-parse", "HEAD").strip())] == [
        "feat(lab): new thing", "fix(lab): bug"]
    notes = repo / "RELEASE_NOTES.md"
    auto.write_release_notes(notes, "1.0.1", auto.release_note_body(auto.release_commits(repo, tip), "x"))
    assert notes.read_text(encoding="utf-8").startswith("# Amadeus 1.0.1\n\n✨ **新功能**\n- new thing\n")

valid_query = {
    "status": "ok",
    "result": {"meta": {
        "finalAssistantVisibleText": "LAB_STATS_QUERY_OK",
        "toolSummary": {"calls": 1, "failures": 0, "tools": ["pubg_query_stats"]},
    }},
}
# Scoped smokes: only domains the diff can affect are exercised; an unknown base runs everything.
assert contract.smoke_scope(None) == {"pubg": True, "voice": True}
assert contract.smoke_scope(["plugins/amadeus/skills/voice-reply/SKILL.md", "apps/qwen3-tts-service/service.py"]) == {"pubg": False, "voice": True}
assert contract.smoke_scope(["infra/docker/casaos/9router/tts-bridge.mjs"]) == {"pubg": False, "voice": True}
assert contract.smoke_scope(["scripts/deploy-openclaw.sh", "infra/macos/README.md", "docs/x.md"]) == {"pubg": False, "voice": False}
assert contract.smoke_scope(["plugins/pubg/src/index.ts"]) == {"pubg": True, "voice": False}
assert contract.smoke_scope(["pnpm-lock.yaml"], "+ '@rine-kit/pubg-domain': 0.1.6")["pubg"]
assert not contract.smoke_scope(["pnpm-lock.yaml"], "+ lodash: 4.17.21")["pubg"]
assert contract.valid_pubg_stats_smoke(valid_query)
assert not contract.valid_pubg_stats_smoke({**valid_query, "status": "error"})
assert not contract.valid_pubg_stats_smoke({"status": "ok", "result": {"meta": {
    "finalAssistantVisibleText": "LAB_STATS_QUERY_OK",
    "toolSummary": {"calls": 0, "failures": 0, "tools": []},
}}})
assert not contract.valid_pubg_stats_smoke({"status": "ok", "result": {"meta": {
    "finalAssistantVisibleText": "LAB_STATS_QUERY_FAILED",
    "toolSummary": {"calls": 1, "failures": 1, "tools": ["pubg_query_stats"]},
}}})

install_source = (ROOT / "scripts/lab-auto-release.py").read_text(encoding="utf-8")
assert "StartInterval" not in install_source and "RunAtLoad" not in install_source
assert auto.DEFAULT_CANDIDATE_DEBOUNCE_SECONDS == 0
assert 'timer_root = managed_worktree(root, refresh=True)' in install_source
assert 'str(timer_root / "scripts/lab-auto-release.py")' in install_source
assert '"WorkingDirectory": str(timer_root)' in install_source

runner = (ROOT / "scripts/lab-auto-release.py").read_text(encoding="utf-8")
deploy = (ROOT / "scripts/deploy-openclaw.sh").read_text(encoding="utf-8")
with tempfile.TemporaryDirectory(prefix="lab-retired-service-") as temporary:
    root = Path(temporary)
    config = root / "openclaw.json"
    compose = root / "docker-compose.yml"
    settings = {"productRadarBaseUrl": "unused", "productRadarApiKeyFile": "unused", "identityDatabasePath": "kept"}
    config.write_text(json.dumps({"plugins": {"entries": {"amadeus": {"config": settings}}}}))
    compose.write_text("NO_PROXY: ${OPENCLAW_NO_PROXY:-9router,product-radar,media,changedetection}\n"
                       "no_proxy: ${OPENCLAW_NO_PROXY:-9router,searxng,product-radar,media,changedetection}\n")
    for path, anchor in ((config, '"$OPENCLAW_DATA_DIR/config/openclaw.json"'), (compose, '"$OPENCLAW_COMPOSE_FILE"')):
        marker = f"python3 - {anchor} <<'PY'\n"
        assert deploy.index("trap rollback_openclaw_candidate EXIT") < deploy.index(marker) < deploy.index("plugins registry --refresh")
        migration = deploy.split(marker, 1)[1].split("\nPY\n", 1)[0]
        with patch.object(auto.sys, "argv", ["-", str(path)]), patch.object(auto.os, "chown"):
            exec(migration, {})
            first = path.read_bytes()
            exec(migration, {})
            assert path.read_bytes() == first
    assert json.loads(config.read_text())["plugins"]["entries"]["amadeus"]["config"] == {"identityDatabasePath": "kept"}
    assert compose.read_text().count("${OPENCLAW_NO_PROXY:-9router,searxng,media}") == 2

verify = deploy.split("deploy_stage verify\n", 1)[1].split("build_images_and_preflight()", 1)[0]
workflow = (ROOT / ".github/workflows/lab-source.yml").read_text()
shared = {"typecheck:pubg", "test:pubg", "typecheck:amadeus", "test:amadeus", "test:openclaw-image-route-authority"}
package_scripts = json.loads((ROOT / "package.json").read_text())["scripts"]
prepare = workflow.split("      - name: Prepare ffmpeg and build Lab plugins\n", 1)[1].split("      - name:", 1)[0]
step = workflow.split("      - name: Lab candidate checks\n", 1)[1].split("      - name:", 1)[0]


def ci_commands(scope):
    stubs = 'set -eu\ncorepack() { :; }\nffmpeg() { :; }\nffprobe() { :; }\npnpm() { echo "$*"; }\n'
    blocks = (prepare,) if scope == "docs" else (prepare, step)
    shell = "\n".join(block.split("        run: |\n", 1)[1] for block in blocks)
    result = subprocess.run(["/bin/bash", "-c", stubs + shell], env={"LAB_SCOPE": scope, "PATH": "/nonexistent"},
                            text=True, capture_output=True, check=True)
    commands = []
    for task in result.stdout.splitlines():
        commands.extend(package_scripts.get(task, "pnpm " + task).split(" && "))
    return commands


assert ci_commands("docs") == ["pnpm install --frozen-lockfile"]
for scope in ("full", "amadeus", "pubg"):
    commands = ci_commands(scope)
    assert commands.count("pnpm install --frozen-lockfile") == 1
    assert package_scripts["test:openclaw-image-route-authority"] in commands
    for directory in ("packages/identity", "plugins/amadeus", "plugins/pubg"):
        package = json.loads((ROOT / directory / "package.json").read_text())
        scripts = package["scripts"]
        assert scripts["typecheck"] == "tsc -p tsconfig.json --noEmit"
        assert "tsc -p tsconfig.json" in scripts["build"].split(" && ")
        expected = int(scope == "full" or directory in ("packages/identity", f"plugins/{scope}"))
        for task in ("build", "test"):
            assert commands.count(f"pnpm --filter {package['name']} {task}") == expected, (scope, task, commands)
full_checks = package_scripts["test"].split(" && ")
adapter = "test:model-capability-adapter"
runtime = "test:model-capability-runtime"
runtime_checks = package_scripts[runtime].split(" && ")
assert package_scripts[adapter] == f"python3 scripts/test-openclaw-prompt-cache-key.py && pnpm {runtime}"
assert "node scripts/test-patch-openclaw-memory-core.mjs" in workflow
for candidate, full, verified, preflight, reuse, reuse_preflight in (
    (1, 0, sha, sha, True, True), (1, 0, sha, "", True, False), (1, 0, sha, "b" * 40, True, False),
    (1, 0, "", sha, False, False), (1, 0, "b" * 40, sha, False, False),
    (0, 0, sha, sha, False, False), (1, 1, sha, sha, False, False),
):
    env = dict(ROOT_DIR=str(ROOT), HOME="/nonexistent", BUILD_OPENCLAW="1", APPLY="1",
               CANDIDATE=str(candidate), FULL_VERIFY=str(full), SOURCE_REVISION=sha,
               LAB_VERIFIED_CI_SHA=verified, LAB_VERIFIED_PREFLIGHT_SHA=preflight)
    stubs = 'set -eu\nbash() { :; }\nnode() { echo "node $*"; }\npnpm() { echo "$1"; }\n'
    result = subprocess.run(["bash", "-c", stubs + verify], env=env, capture_output=True, text=True, check=True)
    commands = result.stdout.splitlines()
    assert "check:secrets" in commands
    for task, skipped in ((adapter, reuse_preflight), ("test:openclaw-image-route-authority", reuse)):
        runs = commands.count(task) + commands.count("test") * full_checks.count("pnpm " + task)
        assert runs == int(not skipped), (task, commands)
    assert commands.count(runtime) == int(reuse_preflight)
    for name in (*preflight_patches, "memory-core"):
        assert commands.count(f"node scripts/test-patch-openclaw-{name}.mjs") == int(not reuse_preflight)
    for name in ("test-patch-openclaw-group-image-policy", "test-openclaw-bilingual-voice", "test-delivery-boundary"):
        check = f"node scripts/{name}.mjs"
        assert commands.count(check) + runtime_checks.count(check) == 1, check
    assert "python3 scripts/test-openclaw-group-image-policy.py" in runtime_checks
    if full:
        assert {"build", "typecheck", "test"} <= set(commands)
    else:
        assert {"build:pubg", "build:amadeus"} <= set(commands)
        assert shared.intersection(commands) == (set() if reuse else shared), commands

devctl = (ROOT / "scripts/devctl.py").read_text(encoding="utf-8")
release_cli = (ROOT / "scripts/release-cli.sh").read_text(encoding="utf-8")
assert "RETRY_SECONDS" not in runner and "MAX_DEPLOY_ATTEMPTS = 3" in runner
assert '"--apply", "--candidate", "--openclaw-only", "--build-openclaw"' in runner
assert '"--apply", "--auto-release", "--build-openclaw"' in runner
assert "prepare_candidate" in runner and "formal_release" in runner
assert "candidate_on_main_formal_on_approval" in runner
assert "if ((APPLY)) && ((CANDIDATE == 0 && AUTO_RELEASE == 0)); then\n  fail 'Manual OpenClaw --apply is disabled" in deploy
assert "--candidate requires LAB_AUTOMATION_VERIFIED_MAIN_SHA" in deploy
assert "--auto-release requires LAB_AUTOMATION_VERIFIED_MAIN_SHA" in deploy
assert "Lab candidate deployment is retired" not in deploy
assert deploy.index("if ((AUTO_RELEASE || CANDIDATE)); then\n  build_images_and_preflight\nfi") > deploy.index("print('CHECKPOINT='")
assert "OPENCLAW_CONTAINER_HEALTH=healthy" in deploy
assert "WHATSAPP_HEALTH=linked,running,connected" in deploy
assert "poll (up to ~60s) before" in deploy, "WhatsApp health waits for reconnect"
assert "scripts/lab_release_smoke.py" in deploy, "post-switch smokes run through the scoped smoke driver"
smoke = (ROOT / "scripts/lab_release_smoke.py").read_text()
assert "PUBG_STATS_QUERY=passed" in smoke and "valid_pubg_stats_smoke" in smoke
assert "CHAT_SMOKE=passed" in smoke and "VOICE_SMOKE=passed" in smoke and "ATTEMPTS = 3" in smoke
assert "LAB_SMOKE_BASE_SHA" in runner and "live_release_sha" in runner
assert "AUTO_RELEASE_ROLLBACK=passed" in deploy
assert "restored_health" in deploy and "[[ \"$restored_health\" == healthy ]]" in deploy
assert "[[ \"$restored_health\" == starting ]] || break" in deploy, "rollback waits out Docker's starting state"
assert "PUBG_STATS_QUERY=retry" in smoke
assert "smoke_group_session" in smoke and "whatsapp:group:" in smoke, "chat/PUBG smokes use a throwaway group-shaped session, not the owner full-tool session"
assert "lab-auto-enable" not in devctl and "lab-auto-disable" not in devctl
assert "LAB_DEPLOYMENT=AFTER_MAIN_UPDATE ci=lab_main_push_required candidate=automatic formal=on_approval" in devctl
assert "Lab candidate and manual promotion commands are retired" in release_cli
print("LAB_AUTO_RELEASE_TEST=passed ci-gate=lab-main-push candidate=automatic formal=on_approval rollback=single-stage")


# The main checkout's dependencies are kept in step with its lockfile (a stale install crash-looped the PUBG site).
with tempfile.TemporaryDirectory(prefix="lab-deps-sync-") as temporary:
    main_tree = Path(temporary) / "main"
    subprocess.run(["git", "init", "-q", str(main_tree)], check=True)
    subprocess.run(["git", "-C", str(main_tree), "config", "user.name", "fixture"], check=True)
    subprocess.run(["git", "-C", str(main_tree), "config", "user.email", "fixture@example.invalid"], check=True)
    (main_tree / "scripts").mkdir()
    (main_tree / "scripts/sync-main-deps.sh").write_text("#!/usr/bin/env bash\necho DEPS_SYNC=installed root=$4\n")
    (main_tree / "README").write_text("x\n")
    subprocess.run(["git", "-C", str(main_tree), "add", "-A"], check=True)
    subprocess.run(["git", "-C", str(main_tree), "commit", "-qm", "init"], check=True)
    release_tree = Path(temporary) / "release"
    subprocess.run(["git", "-C", str(main_tree), "worktree", "add", "-q", "--detach", str(release_tree)], check=True)
    # from a linked worktree, "the main checkout" is still the primary one
    assert auto.main_worktree(release_tree).resolve() == main_tree.resolve()
    seen: list[list[str]] = []
    real_run = subprocess.run

    def fake_run(args, **kwargs):
        if args[0] == "git":  # only the install script is faked
            return real_run(args, **kwargs)
        seen.append(list(args))
        return subprocess.CompletedProcess(args, 0, stdout="DEPS_SYNC=installed root=x\n")

    with patch.object(auto.subprocess, "run", fake_run):
        auto.sync_main_tree_dependencies(release_tree)
    assert len(seen) == 1, seen
    assert seen[0][0] == "bash" and seen[0][1].endswith("scripts/sync-main-deps.sh")
    assert "--restart" in seen[0] and "com.amadeus.pubg-intelligence-lab" in seen[0]
    assert Path(seen[0][-1]).resolve() == main_tree.resolve()

    def failing_run(args, **kwargs):
        if args[0] == "git":
            return real_run(args, **kwargs)
        return subprocess.CompletedProcess(args, 1, stdout="pnpm exploded\n")

    with patch.object(auto.subprocess, "run", failing_run):
        auto.sync_main_tree_dependencies(release_tree)  # reported, never raised: a release is not blocked by it
print("Lab main-tree dependency sync fixtures passed")

# Candidate debounce + auto-supersede of stale failed candidates.
assert auto.should_supersede_candidate({"kind": "candidate", "deployed": False, "sourceSha": "aaa"}, "bbb") is True
assert auto.should_supersede_candidate({"kind": "candidate", "deployed": False, "sourceSha": "aaa"}, "aaa") is False
assert auto.should_supersede_candidate({"kind": "candidate", "deployed": True, "sourceSha": "aaa"}, "bbb") is False
assert auto.should_supersede_candidate({"kind": "formal", "deployed": False, "sourceSha": "aaa"}, "bbb") is False
with tempfile.TemporaryDirectory(prefix="lab-debounce-") as temporary:
    drepo = Path(temporary)
    subprocess.run(["git", "init", "-q", str(drepo)], check=True)
    subprocess.run(["git", "-C", str(drepo), "config", "user.name", "fixture"], check=True)
    subprocess.run(["git", "-C", str(drepo), "config", "user.email", "fixture@example.invalid"], check=True)
    (drepo / "a.txt").write_text("1\n")
    subprocess.run(["git", "-C", str(drepo), "add", "a.txt"], check=True)
    subprocess.run(["git", "-C", str(drepo), "commit", "-qm", "init"], check=True)
    head_sha = subprocess.run(["git", "-C", str(drepo), "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()
    commit_ts = int(subprocess.run(["git", "-C", str(drepo), "log", "-1", "--format=%ct", head_sha], check=True, capture_output=True, text=True).stdout.strip())
    assert auto.candidate_debounce_remaining(drepo, head_sha, now=commit_ts + 15, debounce_seconds=60) == 45
    assert auto.candidate_debounce_remaining(drepo, head_sha, now=commit_ts + 60, debounce_seconds=60) == 0
    assert auto.candidate_debounce_remaining(drepo, head_sha, now=commit_ts + 15, debounce_seconds=0) == 0
print("Lab candidate debounce and supersede fixtures passed")
