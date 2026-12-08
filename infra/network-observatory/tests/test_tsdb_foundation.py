import json
from pathlib import Path
import re
import subprocess
import unittest


OBS_DIR = Path(__file__).resolve().parents[1]
COMPOSE_PATH = OBS_DIR / "compose.yaml"
ENV_EXAMPLE_PATH = OBS_DIR / ".env.example"
ALLOY_CONFIG_PATH = OBS_DIR / "alloy" / "config.alloy"
DATASOURCE_PATH = OBS_DIR / "grafana" / "provisioning" / "datasources" / "victoriametrics.yaml"
DASHBOARD_PATH = OBS_DIR / "grafana" / "dashboards" / "ano-stack-health.json"
PREPARE_SCRIPT_PATH = OBS_DIR / "scripts" / "prepare-candidate.sh"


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


class TsdbFoundationComposeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.compose = render_compose_json()
        cls.services = cls.compose["services"]

    def test_victoriametrics_service_hardening_and_resources(self):
        vm = self.services["victoriametrics"]
        self.assertRegex(
            vm["image"],
            r"^victoriametrics/victoria-metrics:v1\.\d+\.\d+$",
        )
        self.assertNotIn(":latest", vm["image"])
        self.assertEqual(vm["user"], "10002:10002")
        self.assertTrue(vm["read_only"])
        self.assertIn("no-new-privileges:true", vm["security_opt"])
        self.assertEqual(vm["cap_drop"], ["ALL"])
        self.assertEqual(int(vm["mem_limit"]), 256 * 1024 * 1024)
        self.assertAlmostEqual(float(vm["cpus"]), 0.5)
        self.assertEqual(vm["restart"], "unless-stopped")
        self.assertEqual(vm["logging"]["driver"], "local")
        self.assertEqual(vm["logging"]["options"]["max-size"], "20m")
        self.assertEqual(vm["logging"]["options"]["max-file"], "5")

    def test_victoriametrics_command_storage_and_network_isolation(self):
        vm = self.services["victoriametrics"]
        self.assertEqual(
            vm["command"],
            [
                "-storageDataPath=/victoria-metrics-data",
                "-retentionPeriod=90d",
                "-httpListenAddr=:8428",
            ],
        )
        self.assertEqual(list(vm["networks"].keys()), ["ano_internal"])
        self.assertNotIn("ports", vm)
        self.assertNotIn("healthcheck", vm)
        self.assertIn("/tmp:rw,noexec,nosuid,size=32m", vm["tmpfs"])
        mounts = {
            (v["source"], v["target"])
            for v in vm["volumes"]
            if v.get("type") == "bind"
        }
        self.assertIn(
            ("/DATA/AppData/network-observatory/victoriametrics", "/victoria-metrics-data"),
            mounts,
        )

    def test_alloy_and_grafana_depend_on_victoriametrics(self):
        for service_name in ("alloy", "grafana"):
            depends = self.services[service_name]["depends_on"]
            self.assertIn("victoriametrics", depends)
            self.assertEqual(depends["victoriametrics"]["condition"], "service_started")


class TsdbFoundationAlloyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.config = ALLOY_CONFIG_PATH.read_text(encoding="utf-8")

    def test_existing_loki_pipeline_preserved(self):
        for header in (
            'loki.source.syslog "openwrt"',
            'loki.source.syslog "relay_health"',
            'loki.process "redact"',
            'loki.write "local"',
        ):
            extract_alloy_block(self.config, header)
        self.assertIn('url = "http://loki:3100/loki/api/v1/push"', self.config)

    def test_prometheus_scrapes_and_remote_write(self):
        alloy_scrape = extract_alloy_block(self.config, 'prometheus.scrape "alloy"')
        self.assertIn('__address__ = "127.0.0.1:12345"', alloy_scrape)
        self.assertIn('job         = "alloy"', alloy_scrape)
        self.assertIn('metrics_path    = "/metrics"', alloy_scrape)
        self.assertIn('scrape_interval = "15s"', alloy_scrape)
        self.assertIn("prometheus.remote_write.local.receiver", alloy_scrape)

        vm_scrape = extract_alloy_block(self.config, 'prometheus.scrape "victoriametrics"')
        self.assertIn('__address__ = "victoriametrics:8428"', vm_scrape)
        self.assertIn('job         = "victoriametrics"', vm_scrape)
        self.assertIn('metrics_path    = "/metrics"', vm_scrape)
        self.assertIn('scrape_interval = "15s"', vm_scrape)
        self.assertIn("prometheus.remote_write.local.receiver", vm_scrape)

        remote_write = extract_alloy_block(self.config, 'prometheus.remote_write "local"')
        self.assertIn('url = "http://victoriametrics:8428/api/v1/write"', remote_write)


class TsdbFoundationGrafanaTests(unittest.TestCase):
    def test_victoriametrics_datasource_provisioning(self):
        text = DATASOURCE_PATH.read_text(encoding="utf-8")
        expected_lines = [
            "apiVersion: 1",
            "- name: ANO VictoriaMetrics",
            "uid: ano-vm",
            "type: prometheus",
            "access: proxy",
            "url: http://victoriametrics:8428",
            "isDefault: false",
            "editable: false",
            "httpMethod: POST",
            "timeInterval: 15s",
        ]
        for line in expected_lines:
            self.assertIn(line, text)

    def test_stack_health_dashboard_contract(self):
        dashboard = json.loads(DASHBOARD_PATH.read_text(encoding="utf-8"))
        self.assertEqual(dashboard["schemaVersion"], 39)
        self.assertFalse(dashboard["editable"])
        self.assertEqual(dashboard["uid"], "ano-stack-health")
        self.assertEqual(dashboard["title"], "ANO Stack Health")
        self.assertEqual(dashboard["tags"], ["ANO", "metrics", "health"])

        panels = dashboard["panels"]
        self.assertGreaterEqual(len(panels), 4)
        exprs = []
        for panel in panels:
            self.assertEqual(panel["datasource"], {"type": "prometheus", "uid": "ano-vm"})
            self.assertGreaterEqual(len(panel["targets"]), 1)
            for target in panel["targets"]:
                self.assertEqual(target["datasource"], {"type": "prometheus", "uid": "ano-vm"})
                exprs.append(target["expr"])

        self.assertTrue(any(expr == "up" or re.search(r"\bup\b", expr) for expr in exprs))
        self.assertTrue(any("process_resident_memory_bytes" in expr for expr in exprs))
        self.assertTrue(any("vm_rows" in expr for expr in exprs))
        self.assertTrue(any("prometheus_remote_storage_samples_total" in expr for expr in exprs))


class TsdbFoundationPrepareScriptTests(unittest.TestCase):
    def test_prepare_candidate_creates_and_owns_victoriametrics_dir(self):
        script = PREPARE_SCRIPT_PATH.read_text(encoding="utf-8")
        self.assertIn('"$DATA_DIR/victoriametrics"', script)
        self.assertIn('"10002:$DATA_DIR/victoriametrics"', script)

        proc = subprocess.run(
            ["bash", "-n", str(PREPARE_SCRIPT_PATH)],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)


if __name__ == "__main__":
    unittest.main()
