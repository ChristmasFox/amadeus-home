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
                   status="completed", conclusion="success", head_repository={"full_name": "ChristmasFox/amadeus-home"})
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
