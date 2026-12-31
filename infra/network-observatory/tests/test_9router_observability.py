import json
from pathlib import Path
import re
import runpy
import subprocess
import unittest


OBS_DIR = Path(__file__).resolve().parents[1]
ALLOY_CONFIG_PATH = OBS_DIR / "alloy" / "config.alloy"
DASHBOARD_PATH = OBS_DIR / "grafana" / "dashboards" / "9router-llm-gateway.json"

FORBIDDEN_LABELS = {
    "prompt",
    "token",
    "secret",
    "password",
    "authorization",
    "api_key",
    "cookie",
    "response_body",
    "user",
    "user_id",
    "ip",
}


def extract_alloy_block(content: str, header: str) -> str:
    start = content.find(header)
    if start == -1:
        raise AssertionError(f"Missing Alloy block: {header}")
    brace_start = content.find("{", start)
    depth = 0
    for idx in range(brace_start, len(content)):
        ch = content[idx]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return content[start : idx + 1]
    raise AssertionError(f"Unclosed Alloy block: {header}")


def extract_regex_expressions(block: str) -> list[str]:
    patterns = []
    for match in re.finditer(r'stage\.regex\s*\{\s*expression\s*=\s*"((?:[^"\\]|\\.)*)"', block, re.DOTALL):
        raw = bytes(match.group(1), "utf-8").decode("unicode_escape")
        patterns.append(raw)
    return patterns


def extract_label_keys(block: str) -> set[str]:
    keys = set()
    for match in re.finditer(r"stage\.labels\s*\{\s*values\s*=\s*\{([^}]*)\}", block, re.DOTALL):
        for key in re.findall(r"([A-Za-z_][A-Za-z0-9_]*)\s*=", match.group(1)):
            keys.add(key)
    return keys


class NineRouterAlloyConfigTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.config = ALLOY_CONFIG_PATH.read_text(encoding="utf-8")
        cls.file_match = extract_alloy_block(cls.config, 'local.file_match "ninerouter_logs"')
        cls.source = extract_alloy_block(cls.config, 'loki.source.file "ninerouter"')
        cls.process = extract_alloy_block(cls.config, 'loki.process "ninerouter"')

    def test_tts_metrics_resume_with_original_labels_and_event_time(self):
        match = extract_alloy_block(self.config, 'local.file_match "tts_bridge_metrics"')
        source = extract_alloy_block(self.config, 'loki.source.file "tts_bridge_metrics"')
        process = extract_alloy_block(self.config, 'loki.process "tts_bridge_metrics"')
        for key, value in {
            "__path__": "/var/log/9router/tts-metrics.jsonl",
            "device": "tts-bridge",
            "role": "tts",
            "environment": "home",
            "component": "tts-metrics",
        }.items():
            self.assertIn(f'{key} = "{value}"', " ".join(match.split()))
        self.assertIn("local.file_match.tts_bridge_metrics.targets", source)
        self.assertIn("loki.process.tts_bridge_metrics.receiver", source)
        self.assertNotIn("tail_from_end", source)
        timestamp = extract_alloy_block(process, "stage.timestamp")
        self.assertIn('source = "ts"', timestamp)
        self.assertIn('format = "UnixMs"', timestamp)
        self.assertEqual(extract_label_keys(process), {"model", "voice", "ok"})
        self.assertIn("loki.write.local.receiver", process)

    def test_existing_blocks_preserved(self):
        for header in (
            'loki.source.syslog "openwrt"',
            'loki.source.syslog "relay_health"',
            'loki.process "redact"',
            'loki.write "local"',
            'prometheus.scrape "alloy"',
            'prometheus.scrape "victoriametrics"',
            'prometheus.remote_write "local"',
        ):
            extract_alloy_block(self.config, header)

    def test_ninerouter_file_source_and_labels(self):
        self.assertIn('__path__    = "/var/log/9router/*.log"', self.file_match)
        self.assertIn('device      = "9router"', self.file_match)
        self.assertIn('role        = "llm-gateway"', self.file_match)
        self.assertIn('environment = "home"', self.file_match)
        self.assertIn('component   = "9router"', self.file_match)

        self.assertIn("targets    = local.file_match.ninerouter_logs.targets", self.source)
        self.assertIn("forward_to = [loki.process.ninerouter.receiver]", self.source)
        self.assertIn("forward_to = [loki.write.local.receiver]", self.process)

    def test_redaction_and_zero_sensitive_label_extraction(self):
        self.assertIn("stage.replace", self.process)
        self.assertIn("prompt", self.process)
        self.assertIn("response[_-]?body", self.process)
        self.assertIn("authorization", self.process)
        self.assertIn("<redacted>", self.process)

        extracted_labels = extract_label_keys(self.process)
        self.assertEqual(
            extracted_labels,
            {"combo", "model", "outcome", "status", "from_model", "to_model", "reason", "provider"},
        )
        self.assertTrue(extracted_labels.isdisjoint(FORBIDDEN_LABELS))

        for label in extracted_labels:
            self.assertIn(f'"{label}"', self.process)
        self.assertEqual(self.process.count("stage.label_drop"), 3)

    def test_diagnostic_regex_fixture_extraction(self):
        patterns = extract_regex_expressions(self.process)
        self.assertEqual(len(patterns), 3)
        req_re, fallback_re, cooldown_re = (re.compile(p) for p in patterns)

        req_line = (
            "2026-12-08T00:00:01Z level=warn component=COMBO event=9router_request "
            "combo=amadeus-image model=cx/gpt-image-2.6-sunburst outcome=provider_unavailable "
            "status=429 prompt=<redacted> token=<redacted>"
        )
        req_match = req_re.search(req_line)
        self.assertIsNotNone(req_match)
        self.assertEqual(
            req_match.groupdict(),
            {
                "combo": "amadeus-image",
                "model": "cx/gpt-image-2.6-sunburst",
                "outcome": "provider_unavailable",
                "status": "429",
            },
        )

        fallback_line = (
            "2026-12-08T00:00:02Z level=warn component=COMBO event=9router_fallback "
            "combo=amadeus-image from_model=cx/gpt-image-2.6-sunburst "
            "to_model=cx/gpt-image-2.6-flare reason=http_429"
        )
        fallback_match = fallback_re.search(fallback_line)
        self.assertIsNotNone(fallback_match)
        self.assertEqual(
            fallback_match.groupdict(),
            {
                "combo": "amadeus-image",
                "from_model": "cx/gpt-image-2.6-sunburst",
                "to_model": "cx/gpt-image-2.6-flare",
                "reason": "http_429",
            },
        )

        cooldown_line = (
            "2026-12-08T00:00:03Z level=warn component=AUTH event=9router_cooldown "
            "provider=cx reason=quota_exhausted"
        )
        cooldown_match = cooldown_re.search(cooldown_line)
        self.assertIsNotNone(cooldown_match)
        self.assertEqual(
            cooldown_match.groupdict(),
            {
                "provider": "cx",
                "reason": "quota_exhausted",
            },
        )

    def test_stage_metrics_counters_defined(self):
        self.assertEqual(self.process.count('prefix      = "ninerouter_"'), 3)
        for name in ("requests_total", "fallback_total", "cooldown_total"):
            self.assertIn(f'name        = "{name}"', self.process)

    def test_alloy_validate_cli_passes(self):
        proc = subprocess.run(
            [
                "docker",
                "run",
                "--rm",
                "-v",
                f"{ALLOY_CONFIG_PATH}:/etc/alloy/config.alloy:ro",
                "grafana/alloy:v1.22.0",
                "validate",
                "/etc/alloy/config.alloy",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr or proc.stdout)


class NineRouterDashboardTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dashboard = json.loads(DASHBOARD_PATH.read_text(encoding="utf-8"))

    def test_dashboard_metadata_contract(self):
        self.assertEqual(self.dashboard["schemaVersion"], 39)
        self.assertFalse(self.dashboard["editable"])
        self.assertEqual(self.dashboard["uid"], "9router-llm-gateway")
        self.assertEqual(self.dashboard["title"], "03 9Router 模型网关")
        self.assertEqual(self.dashboard["tags"], ["ANO", "9router", "llm"])

    def test_dashboard_panels_and_datasources(self):
        panels = self.dashboard["panels"]
        self.assertEqual(len(panels), 6)
        sources = {1: "usage", 2: "runtime", 3: "runtime", 4: "runtime", 5: "runtime", 6: "runtime"}
        for panel in panels:
            ds = {"type": "loki", "uid": "ano-loki"}
            self.assertEqual(panel["datasource"], ds)
            self.assertTrue(panel["targets"])
            for target in panel["targets"]:
                self.assertEqual(target["datasource"], ds)
                self.assertIn(f'source="{sources[panel["id"]]}"', target["expr"])
        image = next(panel for panel in panels if panel["id"] == 6)
        self.assertIn('event="image_attempt"', image["targets"][0]["expr"])
        self.assertEqual(image["targets"][0]["queryType"], "instant")
        self.assertEqual(image["transformations"][1]["options"]["renameByName"]["Value #A"], "尝试次数")


class RuntimeEventTests(unittest.TestCase):
    def test_live_formats_keep_only_observability_fields(self):
        parse = runpy.run_path(str(OBS_DIR / "ninerouter" / "collect.py"))["runtime_event"]
        self.assertEqual(parse("FALLBACK", "⇄ ACC: private UNAVAILABLE (429) → NEXT ACCOUNT"),
                         {"event": "account_fallback", "status": 429})
        self.assertEqual(parse("AUTH", "private account locked modelLock_example-model for 300s [429]"),
                         {"event": "cooldown", "model": "example-model", "status": 429, "duration_seconds": 300})
        self.assertEqual(parse("COMBO", "Trying model 2/3: sample/next"),
                         {"event": "combo_fallback", "model": "sample/next", "attempt": 2})
        self.assertIsNone(parse("COMBO", "Trying model 1/3: sample/first"))
        event = parse("COMBO", json.dumps({
            "event": "amadeus_cloud_image_attempt", "model": "sample/image",
            "upstreamStatus": 408, "outcome": "timeout", "traceId": "private",
        }))
        self.assertEqual(event, {"event": "image_attempt", "model": "sample/image",
                                 "status": 408, "outcome": "timeout"})


if __name__ == "__main__":
    unittest.main()
