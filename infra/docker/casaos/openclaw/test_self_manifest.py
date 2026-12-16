from pathlib import Path
import subprocess
import tempfile
from unittest.mock import patch

import self_manifest


def commit(path: str, value: str) -> None:
    root = self_manifest.ROOT
    (root / path).parent.mkdir(parents=True, exist_ok=True)
    (root / path).write_text(value)
    subprocess.run(["git", "add", "."], cwd=root, check=True)
    self_manifest.git("-c", "user.name=Test", "-c", "user.email=test@example.org",
                      "-c", "commit.gpgsign=false", "commit", "-qm", "unsafe private instructions")


with tempfile.TemporaryDirectory() as tmp, patch.object(self_manifest, "ROOT", Path(tmp)):
    self_manifest.git("init", "-q")
    commit("VERSION", "1.0.0")
    commit("plugins/amadeus/src/animation.ts", "unsafe")
    commit("VERSION", "1.0.1")
    commit("docs/unsafe", "unsafe")
    before = self_manifest.git("rev-parse", "HEAD")
    commit("plugins/amadeus/src/self.ts", "unsafe")
    revision = self_manifest.git("rev-parse", "HEAD")
    stamp = "2026-12-16T00:00:00Z"
    current = self_manifest.manifest(revision, stamp)
    assert current == {
        "version": "1.0.1", "revision": revision, "builtAt": stamp,
        "changes": ["新增自身版本、更新与能力查询"],
        "releases": [{"version": "1.0.1", "notes": ["新增短动画制作"]}],
    }
    assert self_manifest.manifest(before, stamp)["changes"] == []
print("OPENCLAW_SELF_MANIFEST=passed")
