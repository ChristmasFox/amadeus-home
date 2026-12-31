import contextlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("alloy_guard", ROOT / "scripts/alloy_guard.py")
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


class AlloyGuardTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.app = Path(temp.name)
        self.env = self.app / "runtime.env"
        self.state = self.app / "alloy-deployed.json"
        self.src = self.app / "alloy"
        self.src.mkdir()
        self.files = guard.inputs(ROOT / "alloy")
        for name, data in self.files.items():
            (self.src / name).write_bytes(data)
        self.before = guard.snapshot(self.files, "a" * 64)
        self.state.write_text(json.dumps(self.before))
        self.output = io.StringIO()
        for mock in (patch.object(guard, "service_hash", return_value="a" * 64),
                     patch.object(guard, "verify_live"), patch.object(guard, "docker"),
                     contextlib.redirect_stdout(self.output)):
            mock.__enter__()
            self.addCleanup(mock.__exit__, None, None, None)

    def test_december_tts_loss_blocked_before_write(self):
        check = guard.Guard(self.app, self.env)
        config = self.files["config.alloy"]
        old = config[:config.index(b'local.file_match "tts_bridge_metrics"')] + config[
            config.index(b'local.file_match "ninerouter_logs"'):]
        check.plan(old, self.files["blackbox.yml"], None, False)
        self.assertIn("loki.source.file.tts_bridge_metrics", self.output.getvalue())
        with self.assertRaisesRegex(RuntimeError, "review"):
            check.plan(old, self.files["blackbox.yml"], None, True)
        self.assertEqual(self.files, guard.inputs(self.src))
        self.assertEqual(json.loads(self.state.read_text()), self.before)

    def test_review_covers_nested_targets_modules_and_both_versions(self):
        config = self.files["config.alloy"].replace(b"immich_public", b"other_target")
        after = guard.snapshot(dict(self.files, **{"config.alloy": config}), "a" * 64)
        self.assertEqual(after["components"], self.before["components"])
        approved = guard.review(self.before, after)
        self.assertTrue(approved)
        check = guard.Guard(self.app, self.env)
        check.plan(config, self.files["blackbox.yml"], approved, True)
        with self.assertRaisesRegex(RuntimeError, "review"):
            check.plan(config, b"modules: {}", approved, True)
        with self.assertRaisesRegex(RuntimeError, "review"):
            guard.require_review(after, self.before, approved, True)

    def test_drift_even_after_in_place_copy(self):
        (self.src / "config.alloy").write_bytes(b'// stale copy')
        with self.assertRaisesRegex(RuntimeError, "drift"):
            guard.Guard(self.app, self.env)
        with self.assertRaisesRegex(RuntimeError, "existing"):
            guard.Guard(self.app, self.env, initialize=True)

    def test_baseline_only_advances_after_success(self):
        check = guard.Guard(self.app, self.env)
        files = dict(self.files, **{"config.alloy": self.files["config.alloy"] + b"\n"})
        after = guard.snapshot(files, "a" * 64)
        check.plan(*files.values(), guard.review(self.before, after), True)
        with patch.object(check, "finish", side_effect=RuntimeError("failed")):
            with self.assertRaisesRegex(RuntimeError, "failed"):
                guard.install(check, files)
        self.assertEqual(guard.inputs(self.src), self.files)
        self.assertEqual(json.loads(self.state.read_text()), self.before)
        guard.install(check, files)
        self.assertEqual(json.loads(self.state.read_text()), after)
        self.assertEqual(self.state.stat().st_mode & 0o777, 0o600)

    def test_missing_overlay_and_changed_positions(self):
        volumes = [{"target": "/var/lib/alloy/data", "source": str(self.src)}]
        rendered = {"name": "amadeus-network-observatory", "services": {"alloy": {"volumes": volumes}}}
        for target, source in guard.required_files(self.app).items():
            if target != guard.TTS:
                volumes.append(dict(target=target, source=str(source), read_only=True))
        for source, problem in [(self.src, "tts-metrics"), (self.app, "position storage")]:
            volumes[0]["source"] = str(source)
            guard.docker.return_value = json.dumps(rendered).encode()
            with self.assertRaisesRegex(RuntimeError, problem):
                guard.guard_compose(self.app, self.env, "pre", "any")

    def test_shell_rejects_before_compose_up(self):
        script = ROOT / "scripts/deploy-candidate.sh"
        subprocess.run(["bash", "-n", script], check=True)
        source = script.read_text()
        self.assertLess(source.index("compose.live.yaml"), source.index("--compose-phase pre"))
        self.assertLess(source.rindex("--compose-phase pre"), source.index(" up -d"))
        self.assertLess(source.index(" up -d"), source.index("--compose-phase post"))
