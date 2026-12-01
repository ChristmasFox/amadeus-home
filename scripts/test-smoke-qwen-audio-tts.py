#!/usr/bin/env python3
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("qwen_tts_smoke", ROOT / "scripts/smoke-qwen-audio-tts.py")
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)


class SmokeEvidenceTest(unittest.TestCase):
    def test_canonical_cloud_style_loads_and_covers_every_emotion(self):
        style = smoke.load_cloud_style()
        self.assertEqual(set(style["emotions"]), set(smoke.SUPPORTED_EMOTIONS))
        self.assertEqual(
            smoke.cloud_instruction(style, "angry"),
            style["cloudPersona"] + style["emotions"]["angry"]["cloudInstruction"],
        )

    def test_unknown_emotion_and_incomplete_style_fail_closed(self):
        with self.assertRaisesRegex(RuntimeError, "invalid_style"):
            smoke.cloud_instruction(smoke.load_cloud_style(), "free-form prompt")
        with self.assertRaisesRegex(RuntimeError, "cloud_style_unavailable"):
            smoke.validate_cloud_style({"cloudPersona": "persona", "emotions": {"default": "instruction"}})

    def test_missing_style_file_is_reported_without_importing_legacy_module(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(RuntimeError, "cloud_style_unavailable"):
                smoke.load_cloud_style(Path(tmp) / "missing.json")

    def test_evidence_is_atomic_and_protected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "evidence.json"
            smoke.write_evidence(path, [{"status": 200}], "qwen-audio-3.0-tts-flash")
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(path.read_text())["cases"][0]["status"], 200)

    def test_evidence_symlink_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "target"
            target.write_text("keep")
            path = root / "evidence.json"
            path.symlink_to(target)
            with self.assertRaisesRegex(RuntimeError, "evidence_file_unprotected"):
                smoke.write_evidence(path, [], "qwen-audio-3.0-tts-flash")
            self.assertEqual(target.read_text(), "keep")

    def test_unprotected_parent_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp) / "evidence"
            parent.mkdir(mode=0o755)
            with self.assertRaisesRegex(RuntimeError, "evidence_parent_unprotected"):
                smoke.write_evidence(parent / "result.json", [], "qwen-audio-3.0-tts-flash")


if __name__ == "__main__":
    unittest.main()
