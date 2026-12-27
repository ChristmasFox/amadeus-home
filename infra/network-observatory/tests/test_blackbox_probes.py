import json
from pathlib import Path
import re
import subprocess
import unittest


OBS_DIR = Path(__file__).resolve().parents[1]
COMPOSE_PATH = OBS_DIR / "compose.yaml"
ENV_EXAMPLE_PATH = OBS_DIR / ".env.example"
ALLOY_CONFIG_PATH = OBS_DIR / "alloy" / "config.alloy"
BLACKBOX_CONFIG_PATH = OBS_DIR / "alloy" / "blackbox.yml"
DASHBOARD_PATH = OBS_DIR / "grafana" / "dashboards" / "blackbox-probes.json"
ALERTS_PATH = OBS_DIR / "grafana" / "provisioning" / "alerting" / "blackbox-alerts.yaml"


def render_compose_json() -> dict:
    proc = subprocess.run(
        [
            "docker",
            "compose",
            "--env-file",
            str(ENV_EXAMPLE_PATH),
            "-f",
            str(COMPOSE_PATH),
            "config",
            "--format",
            "json",
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    return json.loads(proc.stdout)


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


class BlackboxModulesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = BLACKBOX_CONFIG_PATH.read_text(encoding="utf-8")

    def test_blackbox_modules_defined(self):
        self.assertIn("modules:", self.text)
        for snippet in (
            "  http_2xx:",
            "    prober: http",
            "    timeout: 5s",
            "      preferred_ip_protocol: ip4",
            "      valid_status_codes: []",
            "  tcp_connect:",
            "    prober: tcp",
            "  dns_udp:",
            "    prober: dns",
            "      transport_protocol: udp",
            "      query_name: example.com",
            "      query_type: A",
        ):
            self.assertIn(snippet, self.text)


class BlackboxAlloyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.config = ALLOY_CONFIG_PATH.read_text(encoding="utf-8")

    def test_blackbox_exporter_block_and_default_targets(self):
        exporter = extract_alloy_block(
            self.config, 'prometheus.exporter.blackbox "probes"'
        )
        self.assertIn('config_file = "/etc/alloy/blackbox.yml"', exporter)
        self.assertIn('name    = "loki_ready"', exporter)
        self.assertIn('address = "http://loki:3100/ready"', exporter)
        self.assertIn('name    = "victoriametrics_health"', exporter)
        self.assertIn('address = "http://victoriametrics:8428/health"', exporter)
        self.assertIn('name    = "dns_public"', exporter)
        self.assertIn('address = "1.1.1.1:53"', exporter)
        self.assertIn('module  = "dns_udp"', exporter)
        self.assertIn('sys.env("ANO_BLACKBOX_TARGETS_JSON")', exporter)

    def test_public_https_probes_move_across_minute_boundaries(self):
        relabel = extract_alloy_block(self.config, 'discovery.relabel "blackbox_schedule"')
        self.assertIn("targets = prometheus.exporter.blackbox.probes.targets", relabel)
        self.assertEqual(relabel.count("rule {"), 1)
        rule = extract_alloy_block(relabel, "rule {")
        self.assertIn('source_labels = ["job"]', rule)
        self.assertIn('regex         = "integrations/blackbox/(emby_public|immich_public|bitwarden_public)"', rule)
        self.assertIn('target_label  = "__scrape_interval__"', rule)
        self.assertIn('replacement   = "59s"', rule)

    def test_blackbox_scrape_block(self):
        scrape = extract_alloy_block(self.config, 'prometheus.scrape "blackbox"')
        self.assertIn(
            "targets         = discovery.relabel.blackbox_schedule.output",
            scrape,
        )
        self.assertIn('scrape_interval = "60s"', scrape)
        self.assertIn('scrape_timeout  = "10s"', scrape)
        self.assertIn("prometheus.remote_write.local.receiver", scrape)


class BlackboxComposeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.compose = render_compose_json()
        cls.services = cls.compose["services"]

    def test_alloy_mounts_blackbox_config_and_env(self):
        alloy = self.services["alloy"]
        mounts = {
            (Path(v["source"]).name, v["target"], v.get("read_only", False))
            for v in alloy["volumes"]
            if v.get("type") == "bind"
        }
        self.assertIn(("blackbox.yml", "/etc/alloy/blackbox.yml", True), mounts)
        self.assertEqual(alloy["environment"]["ANO_BLACKBOX_TARGETS_JSON"], "[]")

    def test_victoriametrics_remains_internal_only(self):
        vm = self.services["victoriametrics"]
        self.assertEqual(list(vm["networks"].keys()), ["ano_internal"])
        self.assertNotIn("ports", vm)


class BlackboxDashboardTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dashboard = json.loads(DASHBOARD_PATH.read_text(encoding="utf-8"))

    def test_blackbox_dashboard_contract(self):
        self.assertEqual(self.dashboard["schemaVersion"], 39)
        self.assertFalse(self.dashboard["editable"])
        self.assertEqual(self.dashboard["uid"], "blackbox-probes")
        self.assertEqual(self.dashboard["title"], "01 服务与线路拨测（Blackbox）")
        self.assertEqual(self.dashboard["tags"], ["ANO", "blackbox", "probes"])

    def test_blackbox_panel_datasources(self):
        datasource = {"type": "prometheus", "uid": "ano-vm"}
        for panel in self.dashboard["panels"]:
            with self.subTest(panel_id=panel["id"]):
                self.assertEqual(panel["datasource"], datasource)
                self.assertTrue(panel["targets"])
                for target in panel["targets"]:
                    self.assertEqual(target["datasource"], datasource)

    def test_blackbox_panel_queries(self):
        panels = {panel["id"]: panel for panel in self.dashboard["panels"]}
        expected = {
            1: ("table", "min by (job) (probe_success)"),
            2: ("timeseries", "probe_duration_seconds"),
            3: ("timeseries", "probe_http_status_code"),
            4: ("table", "min by (job) ((probe_ssl_earliest_cert_expiry - time()) / 86400)"),
        }
        for panel_id, (kind, expr) in expected.items():
            with self.subTest(panel_id=panel_id):
                self.assertIn(panel_id, panels)
                panel = panels[panel_id]
                self.assertEqual(panel["type"], kind)
                targets = {target["expr"]: target for target in panel["targets"]}
                self.assertIn(expr, targets)
                if kind == "table":
                    self.assertEqual(targets[expr]["format"], "table")
                    self.assertIs(targets[expr]["instant"], True)
                    self.assertIs(targets[expr]["range"], False)


class BlackboxAlertingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = ALERTS_PATH.read_text(encoding="utf-8")

    def test_blackbox_alert_rules_defined(self):
        for snippet in (
            "apiVersion: 1",
            "title: BlackboxProbeFailed",
            "title: TlsCertExpiringSoon",
            "datasourceUid: ano-vm",
            "probe_success == 0",
            "(probe_ssl_earliest_cert_expiry - time()) < 1209600",
        ):
            self.assertIn(snippet, self.text)


class BlackboxPrivacyTests(unittest.TestCase):
    def test_no_private_ips_domains_or_credentials_committed(self):
        files = [
            BLACKBOX_CONFIG_PATH,
            ALLOY_CONFIG_PATH,
            DASHBOARD_PATH,
            ALERTS_PATH,
        ]
        forbidden_patterns = [
            r"(?i)(bearer\s+[a-z0-9._-]+|api[_-]?key\s*[:=]\s*['\"]?[a-z0-9]{8,})",
            r"\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b",
            r"\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b",
            r"\.ts\.net\b",
        ]
        for path in files:
            text = path.read_text(encoding="utf-8")
            for pattern in forbidden_patterns:
                self.assertIsNone(
                    re.search(pattern, text),
                    msg=f"Forbidden private/credential pattern {pattern!r} matched in {path}",
                )


if __name__ == "__main__":
    unittest.main()
