"""Prove path and base selection using an isolated history and synthetic GitHub responses."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from lab_ci_scope import scope_for, select


class ScopeTests(unittest.TestCase):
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
