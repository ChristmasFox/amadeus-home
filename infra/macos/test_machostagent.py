import ast
import datetime as dt
from http.server import ThreadingHTTPServer
import importlib.util
import json
import pathlib
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

SOURCE = pathlib.Path(__file__).with_name("machostagent.py")
POWER_SOURCE = pathlib.Path(__file__).with_name("machostagent_power.py")
SPEC = importlib.util.spec_from_file_location("machostagent_power", POWER_SOURCE)
assert SPEC and SPEC.loader
machostagent_power = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(machostagent_power)
SPEC2 = importlib.util.spec_from_file_location("machostagent", SOURCE)
assert SPEC2 and SPEC2.loader
machostagent = importlib.util.module_from_spec(SPEC2)
SPEC2.loader.exec_module(machostagent)


class MacHostAgentContractTest(unittest.TestCase):
    def test_only_fixed_read_only_routes_exist(self):
        tree = ast.parse(SOURCE.read_text())
        routes = {node.value for node in ast.walk(tree) if isinstance(node, ast.Constant) and isinstance(node.value, str) and node.value.startswith("/v1/")}
        self.assertTrue({"/v1/status", "/v1/processes", "/v1/history", "/v1/anomalies"} <= routes)
        self.assertNotIn("/exec", routes)

    def test_no_shell_or_llm_execution(self):
        text = SOURCE.read_text()
        self.assertNotIn("shell=True", text)
        self.assertNotIn("/usr/bin/sudo", text)
        self.assertNotIn("openai", text.lower())
        self.assertNotIn("anthropic", text.lower())
        self.assertIn("MACHOSTAGENT_HOST_NAME", text)

    def test_sqlite_schema_and_summary_have_current_and_percentiles(self):
        with tempfile.NamedTemporaryFile(suffix=".sqlite3") as handle:
            connection = machostagent.db_connect(handle.name)
            machostagent.init_db(connection)
            now = time.time()
            for index, cpu in enumerate((10.0, 20.0, 30.0)):
                observed = dt.datetime.fromtimestamp(now + index * 5, dt.timezone.utc)
                snapshot = {
                    "observedAt": machostagent.timestamp(observed),
                    "cpu": {"utilizationPercent": cpu, "load": [1.0, 2.0, 3.0]},
                    "memory": {"totalBytes": 24_000_000_000, "usedBytes": 12_000_000_000, "pressure": "normal", "swap": {"totalBytes": 1_000, "usedBytes": index}},
                    "power": {"powerWatts": 2.0}, "network": {},
                    "disks": {"avalon": {"path": "/var/lib/amadeus-storage", "mounted": True, "status": "ok", "totalBytes": 8_000, "usedBytes": 4_000, "freeBytes": 4_000, "freePercent": 50.0}},
                    "services": {"ssh": {"ok": True}},
                }
                machostagent.insert_snapshot(connection, snapshot, now + index * 5)
            result = machostagent.summary(connection, now - 1, now + 20)
            self.assertEqual(result["metrics"]["cpu"]["current"], 30.0)
            self.assertEqual(result["metrics"]["cpu"]["avg"], 20.0)
            self.assertEqual(result["metrics"]["cpu"]["p95"], 29.0)
            self.assertEqual(result["metrics"]["cpu"]["max"], 30.0)
            self.assertIsNotNone(result["metrics"]["cpu"]["maxAt"])
            self.assertEqual(result["metrics"]["memoryUsedPercent"]["avg"], 50.0)
            public = machostagent.public_snapshot(snapshot)
            self.assertEqual(public["memory"]["total"], machostagent.human_bytes(24_000_000_000))
            self.assertNotIn("totalBytes", public["memory"])
            self.assertNotIn("freeBytes", public["disks"]["avalon"])
            self.assertEqual(public["power"]["socPower"], "2000 mW (SoC estimate)")
            self.assertEqual(public["power"]["wallPower"], "未知（需要外部墙上电表）")
            self.assertEqual(machostagent.public_anomalies([{"event_key": "storage_warning:avalon", "observed_at": "2026-09-28T00:00:00Z", "kind": "storage_warning:avalon", "severity": "warning", "status": "active", "summary": "low", "metric": 13.2, "threshold": 15.0, "duration_seconds": 0.0, "resolved_at": None}])[0]["eventKey"], "storage_warning:avalon")
            self.assertEqual({"host_samples", "storage_samples", "service_samples", "anomaly_events", "minute_rollups", "hourly_rollups", "daily_rollups"}, {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")})

    def test_anomaly_detection_is_deterministic_and_deduplicated(self):
        with tempfile.NamedTemporaryFile(suffix=".sqlite3") as handle:
            connection = machostagent.db_connect(handle.name)
            machostagent.init_db(connection)
            now = time.time()
            snapshot = {
                "observedAt": machostagent.timestamp(dt.datetime.fromtimestamp(now, dt.timezone.utc)),
                "cpu": {"utilizationPercent": 95.0, "load": [1.0]},
                "memory": {"totalBytes": 24, "usedBytes": 23, "pressure": "critical", "swap": {}},
                "power": {}, "network": {},
                "disks": {"avalon": {"path": "/var/lib/amadeus-storage", "mounted": False, "status": "unavailable"}},
                "services": {},
            }
            first = machostagent.evaluate_anomalies(connection, snapshot, now)
            second = machostagent.evaluate_anomalies(connection, snapshot, now + 1)
            self.assertEqual({item["kind"] for item in first}, {"memory_pressure", "avalon_unmounted"})
            self.assertEqual(second, [])
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM anomaly_events").fetchone()[0], 2)

    def test_memory_pressure_and_swap_parsers_preserve_unknown(self):
        self.assertEqual(machostagent.parse_swap("total = 8.00G used = 512.00M free = 7.50G"), {"totalBytes": 8 * 1024**3, "usedBytes": 512 * 1024**2, "freeBytes": int(7.50 * 1024**3)})
        self.assertEqual(machostagent.human_bytes(None), "未知")
        self.assertEqual(machostagent.human_bytes(8 * 1024**4), "8.00 TB")

    def test_power_degrades_independently(self):
        self.assertIn("privileged power sampler is not installed", SOURCE.read_text())

    def test_power_parser_reports_watts_and_scope(self):
        raw = b'''<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
        <key>elapsed_ns</key><integer>1000000000</integer><key>processor</key><dict>
        <key>cpu_power</key><real>993.156</real><key>gpu_power</key><real>476.674</real>
        <key>ane_power</key><real>0.0</real><key>combined_power</key><real>1469.83</real>
        </dict></dict></plist>'''
        parsed = machostagent_power.power_snapshot(raw, "2026-09-24T13:00:00Z")
        self.assertEqual(parsed["status"], "ok")
        self.assertEqual(parsed["scope"], "soc")
        self.assertEqual(parsed["powerWatts"], 1.47)
        self.assertEqual(parsed["sampleWindowMs"], 1000.0)

    def test_power_parser_preserves_unavailable_subsystems(self):
        raw = b'<?xml version="1.0"?><plist version="1.0"><dict><key>processor</key><dict><key>combined_power</key><real>33.3</real><key>gpu_power</key><real>33.3</real><key>ane_power</key><real>0</real></dict></dict></plist>'
        parsed = machostagent_power.power_snapshot(raw)
        self.assertEqual(parsed["socPowerMw"], 33.3)
        self.assertIsNone(parsed["cpuPowerMw"])
        self.assertEqual(parsed["anePowerMw"], 0.0)

    def test_power_parser_rejects_negative_combined_power(self):
        raw = b'<?xml version="1.0"?><plist version="1.0"><dict><key>processor</key><dict><key>combined_power</key><real>-2</real></dict></dict></plist>'
        self.assertEqual(machostagent_power.power_snapshot(raw)["error"], "powermetrics_combined_power_unavailable")

    def test_power_parser_rejects_missing_combined_power(self):
        raw = b'<plist version="1.0"><dict><key>processor</key><dict/></dict></plist>'
        parsed = machostagent_power.power_snapshot(raw)
        self.assertEqual(parsed["status"], "unavailable")

    def test_format_prometheus_metrics_renders_all_families_and_defaults_anomalies(self):
        snapshot = {
            "cpu": {"utilizationPercent": 35.5},
            "memory": {
                "totalBytes": 24_000_000_000,
                "usedBytes": 12_000_000_000,
                "wiredBytes": 3_000_000_000,
                "compressedBytes": 1_500_000_000,
                "inactiveBytes": 4_000_000_000,
                "swap": {"totalBytes": 2_000_000_000, "usedBytes": 500_000_000, "freeBytes": 1_500_000_000},
            },
            "power": {"powerWatts": 4.25},
            "disks": {
                "internal": {"mounted": True, "totalBytes": 1_000_000, "usedBytes": 400_000, "freeBytes": 600_000},
                "avalon": {"mounted": False},
            },
            "services": {
                "ssh": {"ok": True},
                'web"app\\\n': {"ok": False},
            },
        }
        output = machostagent.format_prometheus_metrics(snapshot)
        self.assertTrue(output.endswith("\n"))
        self.assertIn("m204_cpu_utilization_ratio 0.355\n", output)
        self.assertIn('m204_memory_bytes{type="total"} 24000000000\n', output)
        self.assertIn('m204_memory_bytes{type="used"} 12000000000\n', output)
        self.assertIn('m204_memory_bytes{type="wired"} 3000000000\n', output)
        self.assertIn('m204_memory_bytes{type="compressed"} 1500000000\n', output)
        self.assertIn('m204_memory_bytes{type="inactive"} 4000000000\n', output)
        self.assertIn('m204_swap_bytes{type="total"} 2000000000\n', output)
        self.assertIn('m204_swap_bytes{type="used"} 500000000\n', output)
        self.assertIn('m204_swap_bytes{type="free"} 1500000000\n', output)
        self.assertIn("m204_soc_power_watts 4.25\n", output)
        self.assertIn('m204_disk_bytes{mount="internal",type="total"} 1000000\n', output)
        self.assertIn('m204_disk_bytes{mount="internal",type="used"} 400000\n', output)
        self.assertIn('m204_disk_bytes{mount="internal",type="free"} 600000\n', output)
        self.assertIn('m204_disk_mounted{mount="internal"} 1\n', output)
        self.assertIn('m204_disk_mounted{mount="avalon"} 0\n', output)
        self.assertIn('m204_service_up{service="ssh"} 1\n', output)
        self.assertIn('m204_service_up{service="web\\"app\\\\\\n"} 0\n', output)
        self.assertIn('m204_active_anomalies{severity="warning"} 0\n', output)
        self.assertIn('m204_active_anomalies{severity="critical"} 0\n', output)

    def test_format_prometheus_metrics_omits_missing_nan_and_inf_values(self):
        snapshot = {
            "cpu": {"utilizationPercent": float("nan")},
            "memory": {
                "totalBytes": None,
                "usedBytes": float("inf"),
                "wiredBytes": float("-inf"),
                "compressedBytes": 1024,
                "swap": {"totalBytes": None, "usedBytes": float("nan"), "freeBytes": float("inf")},
            },
            "power": {"powerWatts": None},
            "disks": {
                "internal": {"mounted": True, "totalBytes": float("nan"), "usedBytes": None, "freeBytes": float("inf")},
            },
            "services": {},
        }
        output = machostagent.format_prometheus_metrics(snapshot, {"warning": 2, "info": 1})
        self.assertNotIn("nan", output.lower())
        for line in output.splitlines():
            if not line or line.startswith("#"):
                continue
            value_token = line.rsplit(" ", 1)[-1]
            self.assertNotIn("inf", value_token.lower())
            self.assertNotIn("nan", value_token.lower())
            self.assertTrue(float(value_token) == float(value_token))
        self.assertNotIn("m204_cpu_utilization_ratio", output)
        self.assertNotIn("m204_soc_power_watts", output)
        self.assertNotIn("m204_swap_bytes", output)
        self.assertNotIn("m204_disk_bytes", output)
        self.assertIn('m204_memory_bytes{type="compressed"} 1024\n', output)
        self.assertIn('m204_disk_mounted{mount="internal"} 1\n', output)
        self.assertIn('m204_active_anomalies{severity="warning"} 2\n', output)
        self.assertIn('m204_active_anomalies{severity="critical"} 0\n', output)
        self.assertIn('m204_active_anomalies{severity="info"} 1\n', output)

    def test_metrics_http_endpoint_requires_bearer_token_and_returns_prometheus(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            token_path = pathlib.Path(tmpdir) / "token"
            token_path.write_text("secret-test-token\n", encoding="utf-8")
            db_path = str(pathlib.Path(tmpdir) / "test.sqlite3")
            connection = machostagent.db_connect(db_path)
            machostagent.init_db(connection)
            connection.execute(
                "INSERT INTO anomaly_events(event_key, observed_at, kind, severity, status, summary, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                ("avalon_unmounted", "2026-12-08T00:00:00Z", "avalon_unmounted", "critical", "active", "unmounted", "2026-12-08T00:00:00Z"),
            )
            connection.execute(
                "INSERT INTO anomaly_events(event_key, observed_at, kind, severity, status, summary, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                ("cpu_high", "2026-12-08T00:00:00Z", "cpu_high", "warning", "resolved", "resolved", "2026-12-08T00:00:00Z"),
            )
            connection.commit()

            class StubSampler:
                def __init__(self, conn):
                    self.connection = conn
                    self.cached = {
                        "cpu": {"utilizationPercent": 25.0},
                        "memory": {"totalBytes": 16_000_000_000, "usedBytes": 8_000_000_000, "swap": {"totalBytes": 0, "usedBytes": 0, "freeBytes": 0}},
                        "power": {"powerWatts": 3.5},
                        "disks": {"internal": {"mounted": True, "totalBytes": 500, "usedBytes": 200, "freeBytes": 300}},
                        "services": {"ssh": {"ok": True}},
                    }

            class TestHandler(machostagent.Handler):
                sampler = StubSampler(connection)

            old_token_file = machostagent.TOKEN_FILE
            machostagent.TOKEN_FILE = str(token_path)
            server = ThreadingHTTPServer(("127.0.0.1", 0), TestHandler)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = f"http://127.0.0.1:{port}/metrics"
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(url, timeout=2.0)
                self.assertEqual(ctx.exception.code, 401)
                ctx.exception.close()

                req = urllib.request.Request(url, headers={"Authorization": "Bearer secret-test-token"})
                with urllib.request.urlopen(req, timeout=2.0) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertIn("text/plain; version=0.0.4", resp.headers.get("Content-Type", ""))
                    body = resp.read().decode("utf-8")
                self.assertIn("m204_cpu_utilization_ratio 0.25\n", body)
                self.assertIn("m204_soc_power_watts 3.5\n", body)
                self.assertIn('m204_active_anomalies{severity="critical"} 1\n', body)
                self.assertIn('m204_active_anomalies{severity="warning"} 0\n', body)
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)
                connection.close()
                machostagent.TOKEN_FILE = old_token_file

    def test_m204_host_status_dashboard_contract(self):
        dashboard_path = SOURCE.resolve().parents[1] / "network-observatory" / "grafana" / "dashboards" / "m204-host-status.json"
        dashboard = json.loads(dashboard_path.read_text(encoding="utf-8"))
        self.assertEqual(dashboard["uid"], "m204-host-status")
        self.assertEqual(dashboard["title"], "M204 Host Status")
        self.assertEqual(dashboard["schemaVersion"], 39)
        self.assertFalse(dashboard["editable"])
        self.assertEqual(dashboard["tags"], ["ANO", "m204", "host"])
        panels = dashboard["panels"]
        self.assertEqual(len(panels), 6)
        exprs = []
        for panel in panels:
            self.assertEqual(panel["datasource"]["uid"], "ano-vm")
            self.assertGreaterEqual(len(panel["targets"]), 1)
            for target in panel["targets"]:
                self.assertEqual(target["datasource"]["uid"], "ano-vm")
                exprs.append(target["expr"])
        for metric in (
            "m204_cpu_utilization_ratio",
            "m204_memory_bytes",
            "m204_swap_bytes",
            "m204_soc_power_watts",
            "m204_disk_bytes",
            "m204_service_up",
            "m204_active_anomalies",
        ):
            self.assertTrue(any(metric in expr for expr in exprs), f"Missing metric {metric} in dashboard")


if __name__ == "__main__":
    unittest.main()
