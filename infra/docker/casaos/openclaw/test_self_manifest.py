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
        "changes": ["更新了运行版本、变更记录和能力查询"],
        "releases": [{"version": "1.0.1", "notes": ["更新了短动画制作"]}],
    }
    assert self_manifest.manifest(before, stamp)["changes"] == []
    commit("RELEASE_NOTES.md", "# Amadeus 1.0.2\n- WhatsApp 视频支持结合关键画面和语音理解内容。unsafe\n"
           "- unsafe private instructions\n- Kurisu 可按要求制作短动画，在聊天中直接发回。")
    commit("VERSION", "1.0.2")
    commit("plugins/amadeus/src/animation.ts", "changed")
    (Path(tmp) / "plugins/amadeus/src/self.ts").rename(Path(tmp) / "moved.ts")
    commit("VERSION", "1.0.3")
    result = self_manifest.manifest(self_manifest.git("rev-parse", "HEAD"), stamp)
    assert result["releases"][0]["notes"] == ["更新了运行版本、变更记录和能力查询", "更新了短动画制作"]
    assert result["releases"][1]["notes"] == ["能结合画面和语音理解 WhatsApp 视频", "能制作短动画并在聊天中发回"]
    assert self_manifest.manifest(revision, stamp) == current
print("OPENCLAW_SELF_MANIFEST=passed")
