#!/usr/bin/env python3
from __future__ import annotations

import contextlib
import copy
import importlib.util
import io
from itertools import permutations
import json
import os
from pathlib import Path
import shutil
import stat
from subprocess import CompletedProcess
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

from nine_router_management import Dashboard


def _load_script(module_name: str, filename: str):
    spec = importlib.util.spec_from_file_location(module_name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


prov = _load_script("intent_workshop", "provision-9router-intent-workshop.py")
smoke = _load_script("intent_smoke", "smoke-9router-intent.py")


class FakeDashboard:
    def __init__(self, *, combos=None, strategies=None, aliases=None, connections=None):
        self.combos = copy.deepcopy(combos if combos is not None else [
            {"id": "arthur-unchanged", "name": "arthur-combo", "kind": None, "models": ["ag/chat", "cx/chat"]},
            {"id": "image-unchanged", "name": "amadeus-image", "kind": "image", "models": ["cx/gpt-image-2.6-sunburst", "cx/gpt-image-2.6-flare"]},
        ])
        self.aliases = copy.deepcopy(aliases if aliases is not None else {
            "amadeus-asr": "selfhosted-stt/qwen-audio-3.1-asr-flash",
            "amadeus-tts": "selfhosted-tts/amadeus-tts/kurisu-v1",
        })
        self.settings = {
            "comboStrategy": "round-robin",
            "providerConnectionsMarker": "unchanged",
            "comboStrategies": copy.deepcopy(strategies if strategies is not None else {
                "amadeus-image": {"fallbackStrategy": "fallback"},
                "dev-combo": {"fallbackStrategy": "round-robin"},
            }),
        }
        self.connections = copy.deepcopy(connections if connections is not None else [
            {"id": "or-active", "provider": "openrouter", "name": "OpenRouter Primary", "isActive": True},
            {"id": "cx-active", "provider": "codex", "name": "Codex Primary", "isActive": True},
        ])
        self.writes = []

    def request(self, method, path, body=None, params=None):
        if method == "GET":
            if path == "/api/combos":
                return {"combos": copy.deepcopy(self.combos)}
            if path == "/api/models/alias":
                return {"aliases": copy.deepcopy(self.aliases)}
            if path == "/api/settings":
                return copy.deepcopy(self.settings)
            if path == "/api/providers":
                return {"connections": copy.deepcopy(self.connections)}
            if path == "/api/health":
                return {"ok": True}
        self.writes.append((method, path, copy.deepcopy(body), copy.deepcopy(params)))
        if method == "PUT" and path == "/api/models/alias":
            self.aliases[body["alias"]] = body["model"]
            return {"success": True, "alias": body["alias"], "model": body["model"]}
        if method == "DELETE" and path == "/api/models/alias":
            if not params or not params.get("alias"):
                raise AssertionError("DELETE /api/models/alias requires ?alias= query param")
            self.aliases.pop(params["alias"], None)
            return {"success": True}
        if method == "POST" and path == "/api/combos":
            created = {
                "id": "created-workshop",
                "name": body["name"],
                "kind": body.get("kind") or None,
                "models": copy.deepcopy(body.get("models", [])),
            }
            self.combos.append(created)
            return copy.deepcopy(created)
        if method == "PUT" and path.startswith("/api/combos/"):
            combo_id = path.removeprefix("/api/combos/")
            for combo in self.combos:
                if combo["id"] == combo_id:
                    combo.update(copy.deepcopy(body))
                    return copy.deepcopy(combo)
        if method == "DELETE" and path.startswith("/api/combos/"):
            combo_id = path.removeprefix("/api/combos/")
            self.combos = [c for c in self.combos if c["id"] != combo_id]
            return {"success": True}
        if method == "PATCH" and path == "/api/settings":
            self.settings.update(copy.deepcopy(body))
            return copy.deepcopy(self.settings)
        raise AssertionError(f"unexpected API call: {method} {path}")


class IntentWorkshopManifestTest(unittest.TestCase):
    def test_exact_git_desired_state(self):
        desired = prov.load_desired_state()
        self.assertEqual(desired, {
            "intent": {
                "alias": "amadeus-intent",
                "model": "openrouter/typesafe/jev-1.16",
                "endpoint": "/v1/systemone",
            },
            "workshop": {
                "name": "amadeus-workshop-combo",
                "strategy": "fallback",
                "models": [
                    "cx/gpt-6.2-sol",
                    "gcli/grok-4.7",
                    "cyai/deepseek-v4.1-flash-1017",
                    "gemini/gemini-3.8-flash",
                ],
                "excludedModels": [
                    "cx/gpt-6.3-astra",
                    "openai/gpt-6.3-astra",
                ],
            },
        })

    def test_manifest_rejects_excluded_models_and_invalid_shapes(self):
        base = prov.load_desired_state()

        for forbidden in ("cx/gpt-6.3-astra", "openai/gpt-6.3-astra"):
            bad = copy.deepcopy(base)
            bad["workshop"]["models"].append(forbidden)
            with self.assertRaisesRegex(RuntimeError, "excluded_model_forbidden"):
                prov.parse_desired_state(bad)

        with_kind = copy.deepcopy(base)
        with_kind["workshop"]["kind"] = "image"
        with self.assertRaisesRegex(RuntimeError, "workshop_desired_state_shape_invalid"):
            prov.parse_desired_state(with_kind)

        wrong_provider = copy.deepcopy(base)
        wrong_provider["intent"]["model"] = "cx/typesafe/jev-1.16"
        with self.assertRaisesRegex(RuntimeError, "intent_desired_state_model_invalid"):
            prov.parse_desired_state(wrong_provider)

        wrong_endpoint = copy.deepcopy(base)
        wrong_endpoint["intent"]["endpoint"] = "/v1/chat/completions"
        with self.assertRaisesRegex(RuntimeError, "intent_desired_state_identity_invalid"):
            prov.parse_desired_state(wrong_endpoint)

        dup_models = copy.deepcopy(base)
        dup_models["workshop"]["models"].append(dup_models["workshop"]["models"][0])
        with self.assertRaisesRegex(RuntimeError, "models_duplicate"):
            prov.parse_desired_state(dup_models)

        missing_required_exclusion = copy.deepcopy(base)
        missing_required_exclusion["workshop"]["excludedModels"] = ["cx/gpt-6.3-astra"]
        with self.assertRaisesRegex(RuntimeError, "required_exclusions_missing"):
            prov.parse_desired_state(missing_required_exclusion)


class IntentWorkshopProvisionTest(unittest.TestCase):
    def setUp(self):
        self.desired = prov.load_desired_state()

    def test_create_idempotence_and_restore_to_absent(self):
        api = FakeDashboard()
        before = prov.snapshot(api)
        self.assertIsNone(before["intentAlias"])
        self.assertIsNone(before["workshopCombo"])
        self.assertFalse(before["workshopStrategyEntryPresent"])

        self.assertEqual(
            prov.ensure_intent_workshop(api, self.desired, before),
            ("created", "created", "reconciled"),
        )
        self.assertEqual(api.aliases["amadeus-intent"], "openrouter/typesafe/jev-1.16")
        self.assertEqual(api.aliases["amadeus-asr"], "selfhosted-stt/qwen-audio-3.1-asr-flash")
        self.assertEqual(api.aliases["amadeus-tts"], "selfhosted-tts/amadeus-tts/kurisu-v1")

        workshop = [c for c in api.combos if c["name"] == "amadeus-workshop-combo"]
        self.assertEqual(len(workshop), 1)
        self.assertIsNone(workshop[0]["kind"])
        self.assertEqual(workshop[0]["models"], self.desired["workshop"]["models"])
        self.assertEqual([c["name"] for c in api.combos[:2]], ["arthur-combo", "amadeus-image"])
        self.assertEqual(
            api.settings["comboStrategies"]["amadeus-workshop-combo"],
            {"fallbackStrategy": "fallback"},
        )
        self.assertEqual(api.settings["comboStrategies"]["amadeus-image"], {"fallbackStrategy": "fallback"})
        self.assertEqual(api.settings["comboStrategies"]["dev-combo"], {"fallbackStrategy": "round-robin"})
        self.assertEqual(api.settings["comboStrategy"], "round-robin")

        post_calls = [w for w in api.writes if w[0] == "POST" and w[1] == "/api/combos"]
        self.assertEqual(len(post_calls), 1)
        self.assertNotIn("kind", post_calls[0][2])

        writes_after_first = len(api.writes)
        live = prov.verify_live(api, self.desired)
        self.assertEqual(live["intentModel"], "openrouter/typesafe/jev-1.16")
        self.assertEqual(live["workshopModels"], self.desired["workshop"]["models"])
        self.assertEqual(
            prov.ensure_intent_workshop(api, self.desired, prov.snapshot(api)),
            ("existing", "existing", "existing"),
        )
        self.assertEqual(len(api.writes), writes_after_first)

        api.connections = [{"id": "or-off", "provider": "openrouter", "isActive": False}]
        self.assertEqual(
            prov.restore_intent_workshop(api, before),
            ("removed", "removed", "reconciled"),
        )
        self.assertNotIn("amadeus-intent", api.aliases)
        self.assertIsNone(prov.snapshot(api)["workshopCombo"])
        self.assertNotIn("amadeus-workshop-combo", api.settings["comboStrategies"])
        delete_alias_calls = [w for w in api.writes if w[0] == "DELETE" and w[1] == "/api/models/alias"]
        self.assertEqual(delete_alias_calls[-1][3], {"alias": "amadeus-intent"})

        writes_after_restore = len(api.writes)
        self.assertEqual(
            prov.restore_intent_workshop(api, before),
            ("already_absent", "already_absent", "existing"),
        )
        self.assertEqual(len(api.writes), writes_after_restore)

    def test_dashboard_reorder_preserved_across_verify_and_apply(self):
        api = FakeDashboard()
        prov.ensure_intent_workshop(api, self.desired, prov.snapshot(api))
        api.writes.clear()

        for order in list(permutations(self.desired["workshop"]["models"]))[:6]:
            api.combos[-1]["models"] = list(order)
            self.assertEqual(prov.verify_live(api, self.desired)["workshopModels"], list(order))
            self.assertEqual(
                prov.ensure_intent_workshop(api, self.desired, prov.snapshot(api)),
                ("existing", "existing", "existing"),
            )
            self.assertFalse(api.writes)

        expected_order = list(api.combos[-1]["models"])
        api.settings["comboStrategies"][prov.WORKSHOP_NAME]["fallbackStrategy"] = "round-robin"
        with self.assertRaisesRegex(RuntimeError, "not_canonical"):
            prov.verify_live(api, self.desired)
        self.assertEqual(
            prov.ensure_intent_workshop(api, self.desired, prov.snapshot(api)),
            ("existing", "existing", "reconciled"),
        )
        self.assertEqual(prov.verify_live(api, self.desired)["workshopModels"], expected_order)

    def test_reconcile_prior_state_and_restore_exact_original(self):
        old_models = ["cx/gpt-6.3-astra", *self.desired["workshop"]["models"][:2]]
        api = FakeDashboard(
            aliases={
                "amadeus-intent": "openrouter/typesafe/jev-1.13",
                "amadeus-asr": "selfhosted-stt/qwen-audio-3.1-asr-flash",
            },
            combos=[
                {"id": "existing-workshop", "name": "amadeus-workshop-combo", "kind": None, "models": old_models},
                {"id": "other", "name": "arthur-combo", "kind": None, "models": ["ag/chat"]},
            ],
            strategies={
                "amadeus-workshop-combo": {"fallbackStrategy": "round-robin", "judgeModel": "unchanged"},
                "arthur-combo": {"fallbackStrategy": "round-robin"},
            },
        )
        before = prov.snapshot(api)
        with self.assertRaisesRegex(RuntimeError, "amadeus_intent_live_alias_not_canonical"):
            prov.verify_live(api, self.desired)
        api.aliases["amadeus-intent"] = self.desired["intent"]["model"]
        with self.assertRaisesRegex(RuntimeError, "excluded_model_forbidden"):
            prov.verify_live(api, self.desired)
        api.aliases["amadeus-intent"] = "openrouter/typesafe/jev-1.13"

        self.assertEqual(
            prov.ensure_intent_workshop(api, self.desired, before),
            ("reconciled", "reconciled", "reconciled"),
        )
        self.assertEqual(api.aliases["amadeus-intent"], "openrouter/typesafe/jev-1.16")
        self.assertEqual(prov.snapshot(api)["workshopCombo"]["models"], self.desired["workshop"]["models"])
        self.assertNotIn("cx/gpt-6.3-astra", prov.snapshot(api)["workshopCombo"]["models"])
        self.assertEqual(api.settings["comboStrategies"]["amadeus-workshop-combo"]["judgeModel"], "unchanged")
        self.assertEqual(api.combos[1]["models"], ["ag/chat"])

        self.assertEqual(
            prov.restore_intent_workshop(api, before),
            ("restored", "restored", "reconciled"),
        )
        self.assertEqual(prov.snapshot(api), before)
        self.assertEqual(api.settings["comboStrategies"]["arthur-combo"], {"fallbackStrategy": "round-robin"})
        self.assertEqual(api.settings["comboStrategies"]["amadeus-workshop-combo"]["judgeModel"], "unchanged")

    def test_drift_and_conflict_rejection_before_any_write(self):
        api = FakeDashboard(combos=[{"id": "shadow", "name": "amadeus-intent", "kind": None, "models": ["cx/x"]}])
        with self.assertRaisesRegex(RuntimeError, "amadeus_intent_combo_conflict"):
            prov.snapshot(api)
        self.assertFalse(api.writes)

        api = FakeDashboard(aliases={"amadeus-workshop-combo": "cx/gpt-6.2-sol"})
        with self.assertRaisesRegex(RuntimeError, "amadeus_workshop_alias_conflict"):
            prov.snapshot(api)
        self.assertFalse(api.writes)

        for bad_kind in ("image", "audio", "video"):
            api = FakeDashboard(combos=[{"id": "wrong", "name": "amadeus-workshop-combo", "kind": bad_kind, "models": []}])
            with self.assertRaisesRegex(RuntimeError, "amadeus_workshop_wrong_kind"):
                prov.snapshot(api)
            self.assertFalse(api.writes)

        for conns in ([], [{"id": "or-off", "provider": "openrouter", "isActive": False}]):
            api = FakeDashboard(connections=conns)
            before = prov.snapshot(api)
            with self.assertRaisesRegex(RuntimeError, "active_provider_missing:openrouter"):
                prov.ensure_intent_workshop(api, self.desired, before)
            self.assertFalse(api.writes)
            with self.assertRaisesRegex(RuntimeError, "active_provider_missing:openrouter"):
                prov.verify_live(api, self.desired)

        api = FakeDashboard()
        prov.ensure_intent_workshop(api, self.desired, prov.snapshot(api))
        api.writes.clear()
        for forbidden in ("cx/gpt-6.3-astra", "openai/gpt-6.3-astra"):
            api.combos[-1]["models"] = [forbidden, *self.desired["workshop"]["models"][1:]]
            with self.assertRaisesRegex(RuntimeError, "excluded_model_forbidden"):
                prov.verify_live(api, self.desired)
            tampered = copy.deepcopy(self.desired)
            tampered["workshop"]["models"][0] = forbidden
            with self.assertRaisesRegex(RuntimeError, "excluded_model_forbidden"):
                prov.ensure_intent_workshop(api, tampered, prov.snapshot(api))
            self.assertFalse(api.writes)

    def test_checkpoint_permissions_and_boundaries(self):
        api = FakeDashboard()
        before = prov.snapshot(api)
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary) / "private"
            path = prov.write_checkpoint(directory, before)
            self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertEqual(prov.read_checkpoint(path), before)
            serialized = path.read_text()
            self.assertNotIn("providerConnectionsMarker", serialized)
            self.assertNotIn("amadeus-asr", serialized)
            self.assertNotIn("amadeus-image", serialized)

            prov.ensure_intent_workshop(api, self.desired, prov.read_checkpoint(path))
            prov.restore_intent_workshop(api, prov.read_checkpoint(path))
            self.assertEqual(prov.snapshot(api), before)

            os.chmod(path, 0o644)
            with self.assertRaisesRegex(ValueError, "checkpoint_not_private"):
                prov.read_checkpoint(path)

            symlink = Path(temporary) / "link.json"
            os.chmod(path, 0o600)
            symlink.symlink_to(path)
            with self.assertRaisesRegex(ValueError, "checkpoint_must_be_external_regular_file"):
                prov.read_checkpoint(symlink)

        with self.assertRaisesRegex(ValueError, "checkpoint_directory_must_be_absolute_and_outside_git"):
            prov.write_checkpoint(prov.ROOT / "tmp-checkpoint", before)
        with self.assertRaisesRegex(ValueError, "checkpoint_directory_must_be_absolute_and_outside_git"):
            prov.write_checkpoint(Path("relative-dir"), before)

    def test_cli_dry_run_and_flag_guards(self):
        with patch.object(sys, "argv", ["provision-9router-intent-workshop.py"]), \
             patch.object(prov, "local_cli_token", side_effect=AssertionError("must not authenticate")), \
             contextlib.redirect_stdout(io.StringIO()) as stdout:
            prov.main()
        output = stdout.getvalue()
        self.assertIn("MODE=dry-run", output)
        self.assertIn("amadeus-intent", output)
        self.assertIn("amadeus-workshop-combo", output)

        with patch.object(sys, "argv", ["provision-9router-intent-workshop.py", "--apply"]), \
             contextlib.redirect_stderr(io.StringIO()), \
             self.assertRaises(SystemExit) as exc:
            prov.main()
        self.assertNotEqual(exc.exception.code, 0)

        with patch.object(sys, "argv", ["provision-9router-intent-workshop.py", "--verify-live", "--apply"]), \
             contextlib.redirect_stderr(io.StringIO()), \
             self.assertRaises(SystemExit) as exc:
            prov.main()
        self.assertNotEqual(exc.exception.code, 0)

    def test_cli_apply_verify_and_restore_end_to_end(self):
        api = FakeDashboard()
        with tempfile.TemporaryDirectory() as temporary:
            checkpoint_dir = Path(temporary) / "checkpoints"
            with patch.object(prov, "local_cli_token", return_value="0123456789abcdef"), \
                 patch.object(prov, "Dashboard", return_value=api):
                with patch.object(sys, "argv", [
                    "provision-9router-intent-workshop.py",
                    "--apply",
                    "--checkpoint-dir",
                    str(checkpoint_dir),
                ]), contextlib.redirect_stdout(io.StringIO()) as apply_out:
                    prov.main()
                lines = dict(line.split("=", 1) for line in apply_out.getvalue().strip().splitlines())
                checkpoint_path = Path(lines["ROLLBACK_CHECKPOINT"])
                self.assertEqual(lines["INTENT_ALIAS"], "created")
                self.assertEqual(lines["WORKSHOP_COMBO"], "created")
                self.assertEqual(lines["WORKSHOP_STRATEGY"], "reconciled")
                self.assertEqual(stat.S_IMODE(checkpoint_path.stat().st_mode), 0o600)

                with patch.object(sys, "argv", [
                    "provision-9router-intent-workshop.py",
                    "--verify-live",
                ]), contextlib.redirect_stdout(io.StringIO()) as verify_out:
                    prov.main()
                self.assertIn("INTENT_ALIAS_LIVE=ready", verify_out.getvalue())
                self.assertIn("WORKSHOP_COMBO_LIVE=ready", verify_out.getvalue())

                with patch.object(sys, "argv", [
                    "provision-9router-intent-workshop.py",
                    "--apply",
                    "--restore-checkpoint",
                    str(checkpoint_path),
                ]), contextlib.redirect_stdout(io.StringIO()) as restore_out:
                    prov.main()
                self.assertIn("INTENT_ALIAS_ROLLBACK=removed", restore_out.getvalue())
                self.assertIn("WORKSHOP_COMBO_ROLLBACK=removed", restore_out.getvalue())
                self.assertIn("WORKSHOP_STRATEGY_ROLLBACK=reconciled", restore_out.getvalue())
                self.assertNotIn("amadeus-intent", api.aliases)
                self.assertIsNone(prov.snapshot(api)["workshopCombo"])

    def test_dashboard_query_params_encoding_and_guards(self):
        api = Dashboard("http://127.0.0.1:20128", cli_token="0123456789abcdef")
        response = MagicMock()
        response.__enter__.return_value = io.BytesIO(b'{"success":true}')
        with patch.object(api.opener, "open", return_value=response) as opened:
            self.assertEqual(
                api.request("DELETE", "/api/models/alias", params={"alias": "amadeus-intent"}),
                {"success": True},
            )
            req = opened.call_args.args[0]
            self.assertEqual(req.full_url, "http://127.0.0.1:20128/api/models/alias?alias=amadeus-intent")
            self.assertEqual(req.get_method(), "DELETE")
            self.assertEqual(req.get_header("X-9r-cli-token"), "0123456789abcdef")

        with self.assertRaisesRegex(ValueError, "dashboard_path_must_be_local"):
            api.request("DELETE", "/api/models/alias?alias=amadeus-intent")
        with self.assertRaisesRegex(ValueError, "dashboard_path_must_be_local"):
            api.request("GET", "/api/combos#frag")
        with self.assertRaisesRegex(ValueError, "dashboard_query_params_invalid"):
            api.request("DELETE", "/api/models/alias", params={"": "bad"})


class IntentSmokeTest(unittest.TestCase):
    def setUp(self):
        self.desired = smoke.load_desired()

    def test_default_dry_run_makes_no_calls(self):
        with patch.object(sys, "argv", ["smoke-9router-intent.py"]), \
             patch.object(smoke, "local_cli_token", side_effect=AssertionError("no auth in dry-run")), \
             patch.object(smoke.subprocess, "run", side_effect=AssertionError("no live request")), \
             contextlib.redirect_stdout(io.StringIO()) as out:
            smoke.main()
        text = out.getvalue()
        self.assertIn("MODE=dry-run", text)
        self.assertIn("/v1/systemone", text)
        self.assertIn("amadeus-intent", text)
        self.assertIn("amadeus-workshop-combo", text)

    def test_embedded_node_smoke_parses_and_executes_against_mock_fetch(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node binary unavailable")
        with tempfile.TemporaryDirectory() as temporary:
            script_file = Path(temporary) / "smoke.js"
            script_file.write_text(smoke.SMOKE)
            check = subprocess.run([node, "--check", str(script_file)], capture_output=True, text=True)
            self.assertEqual(check.returncode, 0, msg=check.stderr)

            harness = r'''
let callIndex = 0;
globalThis.fetch = async (url, init) => {
  if (url !== 'http://9router:20128/v1/systemone') throw new Error('BAD_URL');
  const parsed = JSON.parse(init.body);
  if (parsed.model !== 'amadeus-intent') throw new Error('BAD_MODEL');
  const idx = callIndex++;
  const reply = idx === 0
    ? {
        model: 'typesafe/jev-1.16',
        answers: {
          art_intent: { type: 'choice', choice: 'animated_sticker', confidence: 0.94, probabilities: { none: 0.01, static_image: 0.02, static_sticker: 0.03, animated_sticker: 0.94 } },
          reply_modality: { type: 'choice', choice: 'animated_sticker', confidence: 0.95, probabilities: { text: 0.02, image: 0.03, animated_sticker: 0.95 } },
        },
        usage: { input_tokens: 210, output_tokens: 18 },
      }
    : {
        model: 'typesafe/jev-1.16',
        answers: {
          art_intent: { type: 'choice', choice: 'none', confidence: 0.98, probabilities: { none: 0.98, static_image: 0.01, static_sticker: 0.005, animated_sticker: 0.005 } },
          reply_modality: { type: 'choice', choice: 'text', confidence: 0.99, probabilities: { text: 0.99, image: 0.005, animated_sticker: 0.005 } },
        },
        usage: { input_tokens: 195, output_tokens: 18 },
      };
  return { status: 200, json: async () => reply };
};
''' + smoke.SMOKE
            env = dict(os.environ, OPENCLAW_9ROUTER_API_KEY="fixture-secret-key-do-not-print")
            run = subprocess.run([node, "-e", harness], capture_output=True, text=True, env=env)
            self.assertEqual(run.returncode, 0, msg=run.stderr)
            self.assertNotIn("fixture-secret-key-do-not-print", run.stdout)
            self.assertNotIn("动态表情包", run.stdout)
            self.assertNotIn("重试策略", run.stdout)
            workshop_info = {
                "name": "amadeus-workshop-combo",
                "status": "valid",
                "kind": None,
                "primary": "cx/gpt-6.2-sol",
                "model_count": 4,
            }
            evidence = smoke.parse_smoke_evidence(run.stdout, self.desired, workshop_info)
            self.assertEqual(evidence["status"], "passed")
            self.assertEqual(len(evidence["cases"]), 2)
            self.assertEqual(evidence["cases"][0]["choices"]["art_intent"]["choice"], "animated_sticker")
            self.assertEqual(evidence["cases"][1]["choices"]["reply_modality"]["choice"], "text")

    def test_verify_workshop_combo_accepts_reorder_and_rejects_drift(self):
        reordered = list(reversed(self.desired["workshop"]["models"]))
        with patch.object(smoke, "local_cli_token", return_value="fixture"), \
             patch.object(smoke, "Dashboard") as mock_api:
            mock_api.return_value.request.return_value = {
                "combos": [{"id": "w1", "name": "amadeus-workshop-combo", "kind": None, "models": reordered}]
            }
            info = smoke.verify_workshop_combo("fixture", self.desired)
            self.assertEqual(info["primary"], reordered[0])
            self.assertIsNone(info["kind"])
            self.assertEqual(info["model_count"], 4)

            mock_api.return_value.request.return_value = {
                "combos": [{"id": "w1", "name": "amadeus-workshop-combo", "kind": "image", "models": reordered}]
            }
            with self.assertRaisesRegex(SystemExit, "non-chat kind"):
                smoke.verify_workshop_combo("fixture", self.desired)

            mock_api.return_value.request.return_value = {
                "combos": [{"id": "w1", "name": "amadeus-workshop-combo", "kind": None, "models": ["cx/gpt-6.3-astra", *reordered[1:]]}]
            }
            with self.assertRaisesRegex(SystemExit, "excluded model"):
                smoke.verify_workshop_combo("fixture", self.desired)

    def test_apply_prints_only_content_safe_json_evidence(self):
        raw_evidence = {
            "status": "passed",
            "model": "amadeus-intent",
            "extra_secret_field": "sk-secret-must-not-appear",
            "cases": [
                {
                    "case": "animated_sticker",
                    "http_status": 200,
                    "latency_ms": 148,
                    "resolved_model": "typesafe/jev-1.16",
                    "raw_prompt": "给我做一个开心转圈的动态表情包",
                    "choices": {
                        "art_intent": {"choice": "animated_sticker", "confidence": 0.9412},
                        "reply_modality": {"choice": "animated_sticker", "confidence": 0.952},
                    },
                    "usage": {"input_tokens": 212, "output_tokens": 18},
                },
                {
                    "case": "technical_chat",
                    "http_status": 200,
                    "latency_ms": 119,
                    "resolved_model": "typesafe/jev-1.16",
                    "raw_prompt": "HTTP 429 和 503 在重试策略上有什么区别？",
                    "choices": {
                        "art_intent": {"choice": "none", "confidence": 0.985},
                        "reply_modality": {"choice": "text", "confidence": 0.991},
                    },
                    "usage": {"input_tokens": 198, "output_tokens": 18},
                },
            ],
        }
        fake_run = CompletedProcess([], 0, stdout=json.dumps(raw_evidence) + "\n", stderr="")
        workshop_info = {
            "name": "amadeus-workshop-combo",
            "status": "valid",
            "kind": None,
            "primary": "cx/gpt-6.2-sol",
            "model_count": 4,
        }
        with patch.object(smoke, "verify_workshop_combo", return_value=workshop_info), \
             patch.object(sys, "argv", ["smoke-9router-intent.py", "--apply", "--machine", "example-node"]), \
             patch.object(smoke.subprocess, "run", return_value=fake_run) as run, \
             contextlib.redirect_stdout(io.StringIO()) as out:
            smoke.main()

        self.assertEqual(run.call_count, 1)
        cmd = run.call_args.args[0]
        self.assertIn("openclaw", cmd)
        output_text = out.getvalue()
        parsed = json.loads(output_text)
        self.assertEqual(parsed["status"], "passed")
        self.assertEqual(parsed["model"], "amadeus-intent")
        self.assertEqual(parsed["endpoint"], "/v1/systemone")
        self.assertEqual(parsed["workshop_combo"]["primary"], "cx/gpt-6.2-sol")
        self.assertEqual(len(parsed["cases"]), 2)
        self.assertEqual(parsed["cases"][0]["choices"]["art_intent"]["choice"], "animated_sticker")
        self.assertEqual(parsed["cases"][1]["choices"]["reply_modality"]["choice"], "text")
        self.assertNotIn("sk-secret-must-not-appear", output_text)
        self.assertNotIn("动态表情包", output_text)
        self.assertNotIn("重试策略", output_text)
        self.assertNotIn("raw_prompt", output_text)

    def test_apply_fails_closed_on_invalid_evidence_or_http_error(self):
        workshop_info = {
            "name": "amadeus-workshop-combo",
            "status": "valid",
            "kind": None,
            "primary": "cx/gpt-6.2-sol",
            "model_count": 4,
        }
        failed = CompletedProcess([], 1, stdout="", stderr="INTENT_SMOKE=HTTP_400\n")
        with patch.object(smoke, "verify_workshop_combo", return_value=workshop_info), \
             patch.object(sys, "argv", ["smoke-9router-intent.py", "--apply"]), \
             patch.object(smoke.subprocess, "run", return_value=failed), \
             self.assertRaisesRegex(SystemExit, "HTTP_400"):
            smoke.main()

        bad_choice = json.dumps({
            "status": "passed",
            "model": "amadeus-intent",
            "cases": [
                {
                    "case": "animated_sticker",
                    "http_status": 200,
                    "latency_ms": 100,
                    "resolved_model": "typesafe/jev-1.16",
                    "choices": {
                        "art_intent": {"choice": "unexpected_label", "confidence": 0.9},
                        "reply_modality": {"choice": "animated_sticker", "confidence": 0.9},
                    },
                    "usage": {"input_tokens": 100, "output_tokens": 10},
                },
                {
                    "case": "technical_chat",
                    "http_status": 200,
                    "latency_ms": 100,
                    "resolved_model": "typesafe/jev-1.16",
                    "choices": {
                        "art_intent": {"choice": "none", "confidence": 0.9},
                        "reply_modality": {"choice": "text", "confidence": 0.9},
                    },
                    "usage": {"input_tokens": 100, "output_tokens": 10},
                },
            ],
        })
        with self.assertRaisesRegex(SystemExit, "choice value invalid"):
            smoke.parse_smoke_evidence(bad_choice, self.desired, workshop_info)


class IntentBenchmarkTest(unittest.TestCase):
    def setUp(self):
        self.desired = smoke.load_desired()

    def _make_sample(
        self,
        *,
        run: int,
        side: str,
        ok: bool = True,
        latency_ms: int = 120,
        input_tokens: int = 400,
        output_tokens: int = 30,
        resolved_model: str = "typesafe/jev-1.16",
        art_intent: str | None = None,
        request_relation: str | None = None,
        error: str | None = None,
        extra: dict | None = None,
    ) -> dict:
        if not ok:
            entry = {
                "run": run,
                "side": side,
                "ok": False,
                "http_status": 500 if error == "HTTP_500" else None,
                "latency_ms": latency_ms,
                "input_tokens": None,
                "output_tokens": None,
                "resolved_model": None,
                "expected_match": False,
                "error": error or "HTTP_500",
            }
        else:
            expected = smoke.BENCHMARK_EXPECTED[side]
            art = art_intent or expected["art_intent"]
            rel = request_relation or expected["request_relation"]
            entry = {
                "run": run,
                "side": side,
                "ok": True,
                "http_status": 200,
                "latency_ms": latency_ms,
                "input_tokens": input_tokens,
                "output_tokens": output_tokens,
                "resolved_model": resolved_model,
                "art_intent": art,
                "request_relation": rel,
                "expected_match": (
                    art == expected["art_intent"] and rel == expected["request_relation"]
                ),
            }
        if extra:
            entry.update(extra)
        return entry

    def test_benchmark_plan_only_prints_safe_json_with_zero_subprocesses(self):
        with patch.object(sys, "argv", ["smoke-9router-intent.py", "--benchmark"]), \
             patch.object(smoke, "local_cli_token", side_effect=AssertionError("no auth in plan-only")), \
             patch.object(smoke.subprocess, "run", side_effect=AssertionError("no subprocess in plan-only")), \
             contextlib.redirect_stdout(io.StringIO()) as out:
            smoke.main()
        plan = json.loads(out.getvalue())
        self.assertEqual(plan, {
            "mode": "benchmark",
            "runs_per_side": 10,
            "sides": ["short_baseline", "full_context"],
            "alternating": True,
            "endpoint": "/v1/systemone",
            "model": "amadeus-intent",
        })

        for bound in (1, 50):
            with patch.object(sys, "argv", ["smoke-9router-intent.py", "--benchmark", "--runs", str(bound)]), \
                 patch.object(smoke.subprocess, "run", side_effect=AssertionError("no subprocess in plan-only")), \
                 contextlib.redirect_stdout(io.StringIO()) as out:
                smoke.main()
            self.assertEqual(json.loads(out.getvalue())["runs_per_side"], bound)

    def test_runs_bounds_validation_rejects_out_of_range_values(self):
        for bad_runs in ("0", "-1", "51", "100", "abc"):
            with patch.object(sys, "argv", ["smoke-9router-intent.py", "--benchmark", "--runs", bad_runs]), \
                 patch.object(smoke.subprocess, "run", side_effect=AssertionError("must reject before run")), \
                 contextlib.redirect_stderr(io.StringIO()), \
                 self.assertRaises(SystemExit) as exc:
                smoke.main()
            self.assertNotEqual(exc.exception.code, 0)

    def test_percentile_and_summarize_benchmark_side_edge_cases(self):
        self.assertIsNone(smoke.percentile([], 50))
        self.assertEqual(smoke.percentile([180], 50), 180.0)
        self.assertEqual(smoke.percentile([180], 95), 180.0)
        self.assertEqual(smoke.percentile([200, 100, 160, 120, 140], 50), 140.0)
        self.assertEqual(smoke.percentile([200, 100, 160, 120, 140], 95), 192.0)
        self.assertEqual(smoke.percentile([200, 100, 160, 120], 50), 140.0)
        self.assertEqual(smoke.percentile([200, 100, 160, 120], 95), 194.0)
        self.assertEqual(smoke.percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 50), 55.0)
        self.assertEqual(smoke.percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 95), 95.5)
        with self.assertRaises(ValueError):
            smoke.percentile([10], 101)
        with self.assertRaises(ValueError):
            smoke.percentile([10], -1)

        empty_summary = smoke.summarize_benchmark_side([])
        self.assertEqual(empty_summary, {
            "runs": 0,
            "ok_count": 0,
            "error_count": 0,
            "expected_match_count": 0,
            "latency_ms": {"p50": None, "p95": None, "min": None, "max": None},
            "input_tokens": {"p50": None, "max": None},
            "output_tokens": {"p50": None, "max": None},
            "resolved_models": [],
        })

        all_error_summary = smoke.summarize_benchmark_side([
            {"ok": False, "error": "TIMEOUT"},
            {"ok": False, "error": "HTTP_500"},
        ])
        self.assertEqual(all_error_summary["runs"], 2)
        self.assertEqual(all_error_summary["ok_count"], 0)
        self.assertEqual(all_error_summary["error_count"], 2)
        self.assertEqual(all_error_summary["expected_match_count"], 0)
        self.assertEqual(all_error_summary["latency_ms"], {"p50": None, "p95": None, "min": None, "max": None})
        self.assertEqual(all_error_summary["resolved_models"], [])

        mixed_summary = smoke.summarize_benchmark_side([
            {"ok": True, "latency_ms": 200, "input_tokens": 500, "output_tokens": 30, "expected_match": True, "resolved_model": "b/jev-1.16"},
            {"ok": False, "error": "TIMEOUT", "latency_ms": 30000, "expected_match": True},
            {"ok": True, "latency_ms": 100, "input_tokens": 480, "output_tokens": 28, "expected_match": False, "resolved_model": "a/jev-1.16"},
            {"ok": True, "latency_ms": 160, "input_tokens": 520, "output_tokens": 32, "expected_match": True, "resolved_model": "b/jev-1.16"},
            {"ok": True, "latency_ms": 120, "input_tokens": 500, "output_tokens": 30, "expected_match": True, "resolved_model": "unsafe model name!"},
        ])
        self.assertEqual(mixed_summary["runs"], 5)
        self.assertEqual(mixed_summary["ok_count"], 4)
        self.assertEqual(mixed_summary["error_count"], 1)
        self.assertEqual(mixed_summary["expected_match_count"], 3)
        self.assertEqual(mixed_summary["latency_ms"], {"p50": 140.0, "p95": 194.0, "min": 100, "max": 200})
        self.assertEqual(mixed_summary["input_tokens"], {"p50": 500.0, "max": 520})
        self.assertEqual(mixed_summary["output_tokens"], {"p50": 30.0, "max": 32})
        self.assertEqual(mixed_summary["resolved_models"], ["a/jev-1.16", "b/jev-1.16"])

    def test_embedded_node_benchmark_verifies_alternating_schema_and_counts_errors(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node binary unavailable")
        with tempfile.TemporaryDirectory() as temporary:
            script_file = Path(temporary) / "benchmark.js"
            script_file.write_text(smoke.BENCHMARK)
            check = subprocess.run([node, "--check", str(script_file)], capture_output=True, text=True)
            self.assertEqual(check.returncode, 0, msg=check.stderr)

            harness_ok = r'''
const seen = [];
globalThis.fetch = async (url, init) => {
  if (url !== 'http://9router:20128/v1/systemone') throw new Error('BAD_URL');
  const parsed = JSON.parse(init.body);
  if (parsed.model !== 'amadeus-intent') throw new Error('BAD_MODEL');
  const qKeys = Object.keys(parsed.questions).sort();
  const expectedQKeys = [
    'addressed_elsewhere',
    'art_intent',
    'edit_specific_missing_media',
    'explicit_self_artist',
    'reply_modality',
    'request_relation',
  ];
  if (JSON.stringify(qKeys) !== JSON.stringify(expectedQKeys)) throw new Error('BAD_QUESTION_KEYS');
  if (parsed.questions.explicit_self_artist.type !== 'noul') throw new Error('BAD_NOUL_TYPE');
  if (parsed.questions.edit_specific_missing_media.type !== 'noul') throw new Error('BAD_NOUL_TYPE');
  if (parsed.questions.addressed_elsewhere.type !== 'noul') throw new Error('BAD_NOUL_TYPE');

  const isFull = Boolean(parsed.state.quoted_message);
  if (isFull !== (seen.length % 2 === 1)) throw new Error('BAD_ALTERNATING_ORDER');
  seen.push(isFull ? 'full_context' : 'short_baseline');
  if (!isFull) {
    if (parsed.state.message !== '制作牧濑的动图贴纸') throw new Error('BAD_SHORT_MSG');
    if (parsed.state.has_quote !== false) throw new Error('BAD_SHORT_QUOTE');
    if ('recent_messages' in parsed.state || 'recent_orders' in parsed.state) throw new Error('BAD_SHORT_EXTRA');
  } else {
    if (parsed.state.message !== '再来一张她生气的动态贴纸') throw new Error('BAD_FULL_MSG');
    if (parsed.state.quoted_message.speaker_kind !== 'main') throw new Error('BAD_QUOTE_SPEAKER');
    const speakers = parsed.state.recent_messages.map((m) => m.speaker_kind);
    if (JSON.stringify(speakers) !== JSON.stringify(['human', 'main', 'mayuri', 'external_ai', 'human'])) {
      throw new Error('BAD_RECENT_SPEAKERS');
    }
    const totalContextChars = parsed.state.quoted_message.text.length +
      parsed.state.recent_messages.reduce((acc, m) => acc + m.text.length, 0);
    if (totalContextChars > 600 || totalContextChars < 540) throw new Error('BAD_CONTEXT_BUDGET_' + totalContextChars);
    const expectedOrders = [
      { medium: 'sticker', status: 'sent' },
      { medium: 'image', status: 'working' },
      { medium: 'animation', status: 'failed' },
    ];
    if (JSON.stringify(parsed.state.recent_orders) !== JSON.stringify(expectedOrders)) {
      throw new Error('BAD_RECENT_ORDERS');
    }
    if (JSON.stringify(parsed.state.mentioned_targets) !== JSON.stringify([{ kind: 'main', actor: 'main' }]) ||
        parsed.state.mentioned_other !== false) {
      throw new Error('BAD_MENTIONS');
    }
  }
  const rel = isFull ? 'continue' : 'new';
  return {
    status: 200,
    json: async () => ({
      model: 'typesafe/jev-1.16',
      answers: {
        art_intent: {
          type: 'choice',
          choice: 'create_sticker_animated',
          confidence: 0.94,
          probabilities: {
            none: 0.01,
            create_sticker_static: 0.02,
            create_sticker_animated: 0.94,
            create_image: 0.02,
            create_animation: 0.01,
          },
        },
        request_relation: {
          type: 'choice',
          choice: rel,
          confidence: 0.92,
          probabilities: {
            new: rel === 'new' ? 0.92 : 0.02,
            continue: rel === 'continue' ? 0.92 : 0.02,
            revise: 0.02,
            status_query: 0.02,
            cancel: 0.01,
            uncertain: 0.01,
          },
        },
        explicit_self_artist: { type: 'noul', noul: 0.04 },
        edit_specific_missing_media: { type: 'noul', noul: 0.02 },
        reply_modality: {
          type: 'choice',
          choice: 'any',
          confidence: 0.88,
          probabilities: { voice: 0.06, text: 0.06, any: 0.88 },
        },
        addressed_elsewhere: { type: 'noul', noul: 0.01 },
      },
      usage: { input_tokens: isFull ? 690 : 410, output_tokens: 34 },
    }),
  };
};
''' + smoke.BENCHMARK
            env = dict(os.environ, OPENCLAW_9ROUTER_API_KEY="fixture-secret-key-do-not-print")
            run = subprocess.run([node, "-e", harness_ok, "--", "3"], capture_output=True, text=True, env=env)
            self.assertEqual(run.returncode, 0, msg=run.stderr)
            self.assertNotIn("fixture-secret-key-do-not-print", run.stdout)
            self.assertNotIn("制作牧濑", run.stdout)
            self.assertNotIn("再来一张", run.stdout)

            evidence = smoke.parse_benchmark_evidence(run.stdout, self.desired, 3)
            self.assertEqual(evidence["status"], "passed")
            self.assertEqual(evidence["runs_per_side"], 3)
            self.assertTrue(evidence["alternating"])
            self.assertEqual(evidence["sides"]["short_baseline"]["ok_count"], 3)
            self.assertEqual(evidence["sides"]["short_baseline"]["error_count"], 0)
            self.assertEqual(evidence["sides"]["short_baseline"]["expected_match_count"], 3)
            self.assertEqual(evidence["sides"]["short_baseline"]["input_tokens"], {"p50": 410.0, "max": 410})
            self.assertEqual(evidence["sides"]["full_context"]["ok_count"], 3)
            self.assertEqual(evidence["sides"]["full_context"]["error_count"], 0)
            self.assertEqual(evidence["sides"]["full_context"]["expected_match_count"], 3)
            self.assertEqual(evidence["sides"]["full_context"]["input_tokens"], {"p50": 690.0, "max": 690})
            self.assertEqual(evidence["sides"]["full_context"]["resolved_models"], ["typesafe/jev-1.16"])

            harness_partial = r'''
let callIndex = 0;
globalThis.fetch = async (url, init) => {
  const parsed = JSON.parse(init.body);
  const isFull = Boolean(parsed.state.quoted_message);
  const idx = callIndex++;
  if (idx === 1) {
    return { status: 503, json: async () => ({ error: 'upstream overloaded' }) };
  }
  const rel = idx === 2 ? 'uncertain' : (isFull ? 'continue' : 'new');
  const badNoul = idx === 3 ? { type: 'noul', noul: 1.5 } : { type: 'noul', noul: 0.01 };
  return {
    status: 200,
    json: async () => ({
      model: 'typesafe/jev-1.16',
      answers: {
        art_intent: {
          type: 'choice',
          choice: 'create_sticker_animated',
          confidence: 0.94,
          probabilities: {
            none: 0.01,
            create_sticker_static: 0.02,
            create_sticker_animated: 0.94,
            create_image: 0.02,
            create_animation: 0.01,
          },
        },
        request_relation: {
          type: 'choice',
          choice: rel,
          confidence: 0.9,
          probabilities: {
            new: rel === 'new' ? 0.9 : 0.02,
            continue: rel === 'continue' ? 0.9 : 0.02,
            revise: 0.02,
            status_query: 0.02,
            cancel: 0.02,
            uncertain: rel === 'uncertain' ? 0.9 : 0.02,
          },
        },
        explicit_self_artist: { type: 'noul', noul: 0.03 },
        edit_specific_missing_media: { type: 'noul', noul: 0.02 },
        reply_modality: {
          type: 'choice',
          choice: 'any',
          confidence: 0.85,
          probabilities: { voice: 0.08, text: 0.07, any: 0.85 },
        },
        addressed_elsewhere: badNoul,
      },
      usage: { input_tokens: isFull ? 700 : 400, output_tokens: 32 },
    }),
  };
};
''' + smoke.BENCHMARK
            partial = subprocess.run([node, "-e", harness_partial, "--", "2"], capture_output=True, text=True, env=env)
            self.assertEqual(partial.returncode, 0, msg=partial.stderr)
            partial_evidence = smoke.parse_benchmark_evidence(partial.stdout, self.desired, 2)
            self.assertEqual(partial_evidence["status"], "failed")
            self.assertEqual(partial_evidence["sides"]["short_baseline"]["ok_count"], 2)
            self.assertEqual(partial_evidence["sides"]["short_baseline"]["error_count"], 0)
            self.assertEqual(partial_evidence["sides"]["short_baseline"]["expected_match_count"], 1)
            self.assertEqual(partial_evidence["sides"]["full_context"]["ok_count"], 0)
            self.assertEqual(partial_evidence["sides"]["full_context"]["error_count"], 2)
            self.assertEqual(partial_evidence["sides"]["full_context"]["expected_match_count"], 0)

    def test_apply_benchmark_cli_passes_and_fails_on_errors_or_bad_order(self):
        samples = []
        for run_idx in range(1, 13):
            samples.append(self._make_sample(
                run=run_idx,
                side="short_baseline",
                latency_ms=100 + run_idx * 5,
                input_tokens=400,
                output_tokens=30,
                extra={"raw_prompt": "制作牧濑的动图贴纸", "secret": "sk-must-not-leak"},
            ))
            samples.append(self._make_sample(
                run=run_idx,
                side="full_context",
                latency_ms=140 + run_idx * 5,
                input_tokens=680,
                output_tokens=32,
                extra={"raw_prompt": "再来一张她生气的动态贴纸"},
            ))
        raw_pass = json.dumps({
            "model": "amadeus-intent",
            "runs_per_side": 12,
            "alternating": True,
            "samples": samples,
        })
        fake_run = CompletedProcess([], 0, stdout=raw_pass + "\n", stderr="")
        with patch.object(smoke, "verify_workshop_combo", side_effect=AssertionError("benchmark skips combo check")), \
             patch.object(sys, "argv", ["smoke-9router-intent.py", "--apply", "--benchmark", "--runs", "12", "--machine", "example-node"]), \
             patch.object(smoke.subprocess, "run", return_value=fake_run) as run, \
             contextlib.redirect_stdout(io.StringIO()) as out:
            smoke.main()

        self.assertEqual(run.call_count, 1)
        cmd = run.call_args.args[0]
        self.assertIn("openclaw", cmd)
        self.assertEqual(cmd[-2:], ["--", "12"])
        self.assertGreaterEqual(run.call_args.kwargs["timeout"], 144)
        out_text = out.getvalue()
        parsed = json.loads(out_text)
        self.assertEqual(parsed["status"], "passed")
        self.assertEqual(parsed["runs_per_side"], 12)
        self.assertEqual(parsed["sides"]["short_baseline"]["ok_count"], 12)
        self.assertEqual(parsed["sides"]["full_context"]["ok_count"], 12)
        self.assertNotIn("sk-must-not-leak", out_text)
        self.assertNotIn("raw_prompt", out_text)
        self.assertNotIn("制作牧濑", out_text)

        failing_samples = [
            self._make_sample(run=1, side="short_baseline", latency_ms=110),
            self._make_sample(run=1, side="full_context", ok=False, error="HTTP_500"),
            self._make_sample(run=2, side="short_baseline", latency_ms=130),
            self._make_sample(run=2, side="full_context", latency_ms=180),
        ]
        raw_fail = json.dumps({
            "model": "amadeus-intent",
            "runs_per_side": 2,
            "alternating": True,
            "samples": failing_samples,
        })
        fake_fail_run = CompletedProcess([], 0, stdout=raw_fail + "\n", stderr="")
        with patch.object(sys, "argv", ["smoke-9router-intent.py", "--apply", "--benchmark", "--runs", "2"]), \
             patch.object(smoke.subprocess, "run", return_value=fake_fail_run), \
             contextlib.redirect_stdout(io.StringIO()) as fail_out, \
             self.assertRaises(SystemExit) as exc:
            smoke.main()
        self.assertEqual(exc.exception.code, 1)
        fail_report = json.loads(fail_out.getvalue())
        self.assertEqual(fail_report["status"], "failed")
        self.assertEqual(fail_report["sides"]["short_baseline"]["error_count"], 0)
        self.assertEqual(fail_report["sides"]["full_context"]["error_count"], 1)
        self.assertEqual(fail_report["sides"]["full_context"]["ok_count"], 1)

        non_alternating = json.dumps({
            "model": "amadeus-intent",
            "runs_per_side": 2,
            "alternating": True,
            "samples": [
                self._make_sample(run=1, side="short_baseline"),
                self._make_sample(run=2, side="short_baseline"),
                self._make_sample(run=1, side="full_context"),
                self._make_sample(run=2, side="full_context"),
            ],
        })
        with self.assertRaisesRegex(SystemExit, "alternating order invalid"):
            smoke.parse_benchmark_evidence(non_alternating, self.desired, 2)

        bad_label = json.dumps({
            "model": "amadeus-intent",
            "runs_per_side": 1,
            "alternating": True,
            "samples": [
                self._make_sample(run=1, side="short_baseline", art_intent="bogus_intent"),
                self._make_sample(run=1, side="full_context"),
            ],
        })
        with self.assertRaisesRegex(SystemExit, "classification invalid"):
            smoke.parse_benchmark_evidence(bad_label, self.desired, 1)

        auth_failed = CompletedProcess([], 1, stdout="", stderr="INTENT_BENCHMARK=AUTH_MISSING\n")
        with patch.object(sys, "argv", ["smoke-9router-intent.py", "--apply", "--benchmark", "--runs", "2"]), \
             patch.object(smoke.subprocess, "run", return_value=auth_failed), \
             self.assertRaisesRegex(SystemExit, "AUTH_MISSING"):
            smoke.main()


if __name__ == "__main__":
    unittest.main()
