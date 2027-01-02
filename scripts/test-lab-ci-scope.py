"""Prove path and base selection using an isolated history and synthetic GitHub responses."""
import ast
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from lab_auto_release_contract import smoke_scope
from lab_ci_scope import scope_for, select
from lab_path_scope import LAB_PACKAGES, PLUGIN_ROOTS, WORKSPACE_FILES, is_lab_source, is_runtime_source, workflow_group


class ScopeTests(unittest.TestCase):
    def test_no_parallel_path_lists(self):
        # Inspect collections, including git diff arguments, regardless of variable name.
        for path in Path(__file__).parent.glob("*.py"):
            if path.name == "lab_path_scope.py" or path.name.startswith(("test-", "test_")):
                continue
            for node in ast.walk(ast.parse(path.read_text(), filename=str(path))):
                if not isinstance(node, (ast.List, ast.Tuple, ast.Set)):
                    continue
                literals = {item.value for item in node.elts if isinstance(item, ast.Constant)}
                for group in (WORKSPACE_FILES, PLUGIN_ROOTS.values(), LAB_PACKAGES):
                    repeated = literals.intersection(group)
                    if len(repeated) >= 2:
                        with self.subTest(script=path.name, line=node.lineno):
                            self.fail(f"{path.name}:{node.lineno} duplicates {sorted(repeated)}. "
                                      "Reuse scripts/lab_path_scope.py or the shared smoke contract.")

    def test_paths(self):
        docs = ["README.md", "AGENTS.md", "docs/notes.md"]
        amadeus = ["plugins/amadeus/src/a.ts", "plugins/amadeus/tests/a.test.ts"]
        pubg = ["plugins/pubg/src/b.ts", "plugins/pubg/skills/pubg/SKILL.md"]
        self.assertEqual(scope_for(docs), "docs")
        self.assertEqual(scope_for(docs + amadeus), "amadeus")
        ibm = ["infra/macos/ibm5100-power/windows/leigod.py"]
        self.assertEqual(scope_for(ibm + amadeus), "amadeus")
        self.assertEqual(scope_for(ibm + pubg), "full")
        self.assertEqual(scope_for(["infra/macos/ibm5100-power/README.md"]), "docs")
        release = ["VERSION", "RELEASE_NOTES.md"]
        self.assertEqual(scope_for(release), "release")
        for paths in (release[:1], release[1:], release + docs, release + amadeus):
            self.assertEqual(scope_for(paths), "full")
        self.assertEqual(scope_for(pubg), "pubg")
        self.assertEqual(scope_for(["plugins/amadeus/skills/voice-reply/SKILL.md"]), "amadeus")
        self.assertEqual(scope_for(amadeus + pubg), "full")
        self.assertEqual(scope_for([]), "full")
        for path in ("plugins/pubg/src/index.ts", "plugins/pubg/src/daily-review.ts",
                     "plugins/pubg/src/daily-review-service.ts", "pnpm-lock.yaml", "docs/script.py",
                     "packages/identity/src/i.ts", "plugins/amadeus/package.json", "scripts/new.py"):
            self.assertEqual(scope_for(docs + [path]), "full", path)

    def test_shared_path_boundaries(self):
        # A focused suite, candidate input and local runtime change are distinct decisions.
        cases = [
            ("plugins/pubg/src/a.ts", "pubg", True, True, "pubg"),
            ("plugins/amadeus/skills/a/SKILL.md", "amadeus", True, True, "amadeus"),
            ("plugins/amadeus/src/README.md", "amadeus", True, False, "amadeus"),
            ("plugins/pubg/src/", "full", True, True, "pubg"),
            ("plugins/pubg-extra/src/a.ts", "full", False, True, "-"),
            ("packages/presentation/src/a.ts", "full", True, True, "lab-shared"),
            ("packages/pubg-domain/config/team.json", "full", True, True, "lab-shared"),
            ("packages/pubg-reply/package.json", "full", True, True, "lab-shared"),
            ("packages/pubg-intelligence/src/a.ts", "pubg", True, True, "pubg"),
            ("packages/pubg-intelligence/tests/a.ts", "pubg", False, True, "pubg"),
            ("packages/pubg-domain/README.md", "docs", False, False, "-"),
            ("packages/pubg-domain-extra/src/a.ts", "full", False, False, "-"),
            ("packages/identity/src/a.ts", "full", False, True, "identity"),
            ("integrations/openclaw/workspace/a.md", "full", True, True, "openclaw"),
            ("integrations/openclaw/a.json.example", "full", True, False, "openclaw"),
            ("infra/docker/casaos/openclaw/Dockerfile", "full", True, False, "openclaw"),
            ("scripts/deploy-openclaw.sh.bak", "full", False, False, "-"),
            ("scripts/openclaw-voice-a.mjs", "full", True, False, "voice"),
            ("scripts/openclaw-voice-a.md", "full", True, False, "-"),
            ("pnpm-workspace.yaml", "full", True, False, "workspace"),
            ("VERSION", "full", False, False, "release"),
        ]
        for path, ci, candidate, runtime, local in cases:
            with self.subTest(path=path):
                self.assertEqual(scope_for([path]), ci)
                self.assertEqual(is_lab_source(path), candidate)
                self.assertEqual(is_runtime_source(path), runtime)
                self.assertEqual(workflow_group(path), local)

    def test_package_smoke_scope(self):
        self.assertEqual(smoke_scope(["packages/presentation/src/a.ts"]), {"pubg": True, "voice": False})
        self.assertTrue(smoke_scope(["pnpm-lock.yaml"], "@lab/presentation")["pubg"])
        self.assertFalse(smoke_scope(["packages/pubg-reply/tests/a.ts"])["pubg"])

    def test_history(self):
        with tempfile.TemporaryDirectory() as tmp:
            previous = Path.cwd()
            os.chdir(tmp)
            try:
                self.check_push()
            finally:
                os.chdir(previous)

    def check_push(self):
        def git(*args):
            return subprocess.check_output(["git", *args], text=True).strip()

        git("init", "-q")
        git("config", "user.email", "test@example.invalid")
        git("config", "user.name", "Fixture")
        Path("shared.ts").touch()
        git("add", ".")
        git("commit", "-qm", "base")
        base = git("rev-parse", "HEAD")
        Path("README.md").touch()
        git("add", ".")
        git("commit", "-qm", "docs")
        docs = git("rev-parse", "HEAD")
        git("mv", "shared.ts", "AGENTS.md")
        git("commit", "-qm", "rename")
        moved = git("rev-parse", "HEAD")
        run = dict(head_sha=base, workflow_id=385519791, head_branch="main", event="push",
                   status="completed", conclusion="success", head_repository={"full_name": "ChristmasFox/amadeus-lab"})
        real = subprocess.check_output

        def check(head=docs, **updates):
            def output(args, **kwargs):
                if args[:2] == ["gh", "api"]:
                    return json.dumps({"workflow_runs": [{**run, **updates}]})
                return real(args, **kwargs)
            with patch("subprocess.check_output", side_effect=output):
                return select("push", base, head)

        self.assertEqual(check(), "docs")
        self.assertEqual(check(moved), "full")
        git("checkout", "-q", "--detach", base)
        Path("VERSION").write_text("1.2.3\n")
        Path("RELEASE_NOTES.md").write_text("# Amadeus 1.2.3\n说明\n")
        git("add", "VERSION", "RELEASE_NOTES.md")
        git("commit", "-qm", "chore(lab): release v1.2.2")
        self.assertEqual(check(git("rev-parse", "HEAD")), "full")
        git("commit", "--amend", "-qm", "chore(lab): release v1.2.3")
        release = git("rev-parse", "HEAD")
        self.assertEqual(check(release), "release")
        self.assertEqual(check(release, conclusion="failure"), "full")
        git("commit", "--allow-empty", "-qm", "chore(lab): release v1.2.3")
        self.assertEqual(check(git("rev-parse", "HEAD")), "full")
        for updates in ({"head_sha": docs}, {"head_branch": "other"}, {"workflow_id": 1},
                        {"event": "workflow_dispatch"}, {"head_repository": {}}, {"status": "in_progress"},
                        {"conclusion": "failure"}, {"conclusion": "cancelled"}):
            self.assertEqual(check(**updates), "full", updates)
        self.assertEqual(select("workflow_dispatch", base, docs), "full")
        self.assertEqual(select("push", "0" * 40, docs), "full")
        with patch("subprocess.check_output", side_effect=OSError()):
            self.assertEqual(select("push", base, docs), "full")


if __name__ == "__main__":
    unittest.main()
