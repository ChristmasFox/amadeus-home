import ast
import contextlib
import datetime as dt
import http.client
from concurrent.futures import ThreadPoolExecutor
from http.server import ThreadingHTTPServer
import importlib.util
import io
import json
import pathlib
import plistlib
import sqlite3
import tempfile
import threading
import time
import unittest
from unittest import mock
from unittest.mock import patch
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
    def test_avalon_io_resolves_apfs_physical_store_and_fails_closed(self):
        info = {"APFSPhysicalStores": [{"APFSPhysicalStore": "disk6s2"}], "ParentWholeDisk": "disk7"}
        stats = {f"{kind} ({direction})": value for direction in ("Read", "Write") for kind, value in (("Bytes", 123), ("Operations", 4), ("Errors", 0))}
        drivers = [{"Statistics": stats, "children": [{"BSD Name": "disk0s2"}]}, {"Statistics": stats, "children": [{"BSD Name": "disk6s2"}]}]
        with patch.object(machostagent.os.path, "ismount", return_value=True), patch.object(machostagent, "run", side_effect=[plistlib.dumps(info).decode(), plistlib.dumps(drivers).decode()]):
            sample = machostagent.disk_io("/Volumes/TestFixture")
        self.assertEqual(sample["readBytes"], 123)
        output = machostagent.format_prometheus_metrics({"avalonDiskIo": sample})
        self.assertIn('# TYPE m204_avalon_disk_bytes_total counter', output)
        self.assertIn('m204_avalon_disk_bytes_total{direction="write"} 123', output)
        info["APFSPhysicalStores"].append({"APFSPhysicalStore": "disk8s2"})
        with patch.object(machostagent.os.path, "ismount", return_value=True), patch.object(machostagent, "run", return_value=plistlib.dumps(info).decode()):
            unavailable = machostagent.disk_io("/Volumes/TestFixture")
        self.assertEqual(unavailable["reason"], "multiple_physical_stores")
        self.assertNotIn("m204_avalon_disk_bytes_total", machostagent.format_prometheus_metrics({"avalonDiskIo": unavailable}))
        with patch.object(machostagent.os.path, "ismount", return_value=False), patch.object(machostagent, "run") as run:
            self.assertFalse(machostagent.disk_io("/Volumes/TestFixture")["available"])
            run.assert_not_called()
        info["APFSPhysicalStores"] = [{"APFSPhysicalStore": "disk9s2"}]
        with patch.object(machostagent.os.path, "ismount", return_value=True), patch.object(machostagent, "run", side_effect=[plistlib.dumps(info).decode(), plistlib.dumps(drivers).decode()]):
            self.assertFalse(machostagent.disk_io("/Volumes/TestFixture")["available"])
        with patch.object(machostagent.os.path, "ismount", return_value=True), patch.object(machostagent, "run", return_value=""):
            self.assertFalse(machostagent.disk_io("/Volumes/TestFixture")["available"])

    def test_sampler_keeps_probe_status_current_with_service_cache(self):
        sampler = machostagent.Sampler.__new__(machostagent.Sampler)
        sampler.cached_lock = threading.Lock()
        sampler.last_power = sampler.last_services = sampler.last_storage = 0.0
        sampler.cached = {"power": {}, "services": {}, "disks": {}, "openWrtProbe": {}}
        fresh = {"observedAt": "2026-12-10T00:00:00Z"}
        with patch.object(machostagent, "current_status", return_value=fresh), patch.object(machostagent, "power", return_value={"status": "ok"}), patch.object(machostagent, "disk", return_value={"mounted": True}), patch.object(machostagent, "services", return_value={"ssh": {"ok": True}}), patch.object(machostagent, "openwrt_probe_outbox_status", return_value={"pending": 0, "oldestTimestamp": 0}), patch.object(machostagent, "openwrt_probe_status", return_value={"status": "active"}) as probe:
            first = sampler.collect()
            second = sampler.collect()
        self.assertEqual(first["openWrtProbe"]["status"], "active")
        self.assertEqual(second["openWrtProbe"]["status"], "active")
        self.assertEqual(probe.call_count, 1)

    def test_probe_outbox_status_distinguishes_missing_empty_and_pending(self):
        with tempfile.TemporaryDirectory() as root:
            outbox = pathlib.Path(root) / "outbox"
            self.assertEqual(machostagent.openwrt_probe_outbox_status(outbox), {})
            outbox.mkdir()
            self.assertEqual(machostagent.openwrt_probe_outbox_status(outbox), {"pending": 0, "oldestTimestamp": 0})
            (outbox / "test.json").write_text("{}")
            (outbox / "ignored.tmp").write_text("{}")
            result = machostagent.openwrt_probe_outbox_status(outbox)
            self.assertEqual(result["pending"], 1)
            self.assertGreater(result["oldestTimestamp"], 0)
            output = machostagent.format_prometheus_metrics({"openWrtProbeOutbox": result})
            self.assertIn("m204_openwrt_outbox_pending 1\n", output)
            self.assertIn("m204_openwrt_outbox_oldest_timestamp_seconds ", output)

    def test_probe_outbox_age_does_not_reset_when_retry_rewrites_file(self):
        with tempfile.TemporaryDirectory() as root:
            outbox = pathlib.Path(root)
            event = outbox / "pending.json"
            event.write_text(json.dumps({"createdAt": "2026-12-08T00:00:00Z", "lastAttempt": 0}))
            before = machostagent.openwrt_probe_outbox_status(outbox)
            event.write_text(json.dumps({"createdAt": "2026-12-08T00:00:00Z", "lastAttempt": time.time()}))
            after = machostagent.openwrt_probe_outbox_status(outbox)
            self.assertEqual(before["oldestTimestamp"], machostagent.parse_timestamp("2026-12-08T00:00:00Z").timestamp())
            self.assertEqual(after, before)
            event.write_text("invalid json")
            self.assertEqual(machostagent.openwrt_probe_outbox_status(outbox)["oldestTimestamp"], 1)

    def test_metrics_report_sampler_time_and_probe_status(self):
        for state, stale, paused in (("active", 0, 0), ("incident", 0, 0), ("unavailable", 1, 0), ("paused", 0, 1)):
            output = machostagent.format_prometheus_metrics({"observedAt": "2026-12-10T00:00:00Z", "openWrtProbe": {"status": state}})
            self.assertIn("m204_snapshot_timestamp_seconds 1796860800\n", output)
            self.assertIn(f"m204_openwrt_probe_unavailable {stale}\n", output)
            self.assertIn(f"m204_openwrt_probe_paused {paused}\n", output)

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

            class TestServer(ThreadingHTTPServer):
                request_queue_size = 32

            old_token_file = machostagent.TOKEN_FILE
            machostagent.TOKEN_FILE = str(token_path)
            server = TestServer(("127.0.0.1", 0), TestHandler)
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
                self.assertIn('reason="Avalon 未挂载"', body)
                self.assertNotIn("cpu_high", body)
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

    def test_anomaly_readings_keep_identity_and_follow_severity(self):
        db = machostagent.db_connect(":memory:")
        self.addCleanup(db.close)
        machostagent.init_db(db)
        now = time.time()
        for index, (free, pressure) in enumerate([(9.5, "warning"), (0.0, "critical")]):
            snapshot = {
                "disks": {"internal": {"freePercent": free, "mounted": True}},
                "memory": {"pressure": pressure},
            }
            machostagent.evaluate_anomalies(db, snapshot, now + index * 40)
            samples = machostagent.anomaly_samples_for_metrics(db)
            disk, reading = next(item for item in samples if item[0]["cause"] == "storage_critical:internal")
            self.assertEqual(reading, free)
            self.assertEqual(disk["reason"], "内置 SSD 剩余空间低于 10%")
            if index == 0:
                initial = disk
            else:
                self.assertEqual(disk, initial)
            self.assertEqual(next(labels["severity"] for labels, _ in samples if labels["cause"] == "memory_pressure"), pressure)
        machostagent.evaluate_anomalies(db, {"memory": {"pressure": "normal"}, "disks": {"internal": {"freePercent": 25}}}, now + 90)
        self.assertEqual(machostagent.anomaly_samples_for_metrics(db), [])

    def test_m204_host_status_dashboard_contract(self):
        dashboard_path = SOURCE.resolve().parents[1] / "network-observatory" / "grafana" / "dashboards" / "m204-host-status.json"
        dashboard = json.loads(dashboard_path.read_text(encoding="utf-8"))
        self.assertEqual(dashboard["uid"], "m204-host-status")
        self.assertEqual(dashboard["title"], "M204 Host Status")
        self.assertEqual(dashboard["schemaVersion"], 39)
        self.assertFalse(dashboard["editable"])
        self.assertEqual(dashboard["tags"], ["ANO", "m204", "host"])
        panels = dashboard["panels"]
        self.assertEqual(len(panels), 8)
        self.assertEqual(panels[0]["targets"][0]["expr"], "m204_anomaly_value")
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

    def test_concurrent_http_requests_do_not_share_sampler_connection(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            token_path = pathlib.Path(tmpdir) / "token"
            token_path.write_text("secret-test-token\n", encoding="utf-8")
            db_path = str(pathlib.Path(tmpdir) / "test.sqlite3")
            sampler = machostagent.Sampler(db_path)

            class TestHandler(machostagent.Handler):
                pass

            TestHandler.sampler = sampler
            opened_connections = []
            opened_lock = threading.Lock()
            real_db_connect = machostagent.db_connect

            def tracking_db_connect(path=machostagent.DB_PATH):
                conn = real_db_connect(path)
                with opened_lock:
                    opened_connections.append((path, conn))
                return conn

            class TestServer(ThreadingHTTPServer):
                request_queue_size = 32

            old_token_file = machostagent.TOKEN_FILE
            machostagent.TOKEN_FILE = str(token_path)
            server = TestServer(("127.0.0.1", 0), TestHandler)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                paths = ["/metrics", "/v1/history", "/v1/anomalies"] * 2
                barrier = threading.Barrier(len(paths))

                def fetch(path):
                    barrier.wait(timeout=2.0)
                    client = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
                    try:
                        client.request("GET", path, headers={"Authorization": "Bearer secret-test-token"})
                        resp = client.getresponse()
                        resp.read()
                        return resp.status
                    finally:
                        client.close()

                with mock.patch.object(machostagent, "db_connect", side_effect=tracking_db_connect):
                    with ThreadPoolExecutor(max_workers=len(paths)) as pool:
                        statuses = list(pool.map(fetch, paths))

                self.assertEqual(statuses, [200] * len(paths))
                self.assertEqual(len(opened_connections), len(paths))
                for used_path, conn in opened_connections:
                    self.assertEqual(used_path, db_path)
                    self.assertIsNot(conn, sampler.connection)
                    with self.assertRaises(sqlite3.ProgrammingError):
                        conn.execute("SELECT 1")
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)
                sampler.connection.close()
                machostagent.TOKEN_FILE = old_token_file

    def test_sampler_run_catches_sqlite_error_and_continues(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = str(pathlib.Path(tmpdir) / "test.sqlite3")
            sampler = machostagent.Sampler(db_path)
            real_insert_snapshot = machostagent.insert_snapshot
            calls = 0
            observed_error_after_first = None

            def flaky_insert(conn, snapshot, epoch):
                nonlocal calls
                calls += 1
                if calls == 1:
                    raise sqlite3.OperationalError("database table is locked")
                real_insert_snapshot(conn, snapshot, epoch)
                sampler.stop_event.set()

            real_wait = sampler.stop_event.wait

            def wait_and_capture(timeout=None):
                nonlocal observed_error_after_first
                if calls == 1 and observed_error_after_first is None:
                    observed_error_after_first = sampler.last_error
                return real_wait(timeout)

            stderr_buf = io.StringIO()
            try:
                with (
                    mock.patch.object(machostagent, "SAMPLE_SECONDS", 0.01),
                    mock.patch.object(machostagent, "insert_snapshot", side_effect=flaky_insert),
                    mock.patch.object(sampler.stop_event, "wait", side_effect=wait_and_capture),
                    contextlib.redirect_stderr(stderr_buf),
                ):
                    sampler.run()

                self.assertEqual(calls, 2)
                self.assertIn("database table is locked", stderr_buf.getvalue())
                self.assertIsNotNone(observed_error_after_first)
                self.assertIn("database table is locked", observed_error_after_first)
                self.assertIsNone(sampler.last_error)
            finally:
                sampler.connection.close()

    def test_health_reports_sampler_state_and_metrics_falls_back_when_stale(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            token_path = pathlib.Path(tmpdir) / "token"
            token_path.write_text("secret-test-token\n", encoding="utf-8")
            db_path = str(pathlib.Path(tmpdir) / "test.sqlite3")
            sampler = machostagent.Sampler(db_path)
            sampler.last_error = "OperationalError: database table is locked"
            sampler.last_sample_epoch = time.time() - (machostagent.SAMPLE_SECONDS * 7)
            sampler.worker = mock.Mock()
            sampler.worker.is_alive.return_value = True

            class TestHandler(machostagent.Handler):
                pass

            TestHandler.sampler = sampler
            class TestServer(ThreadingHTTPServer):
                request_queue_size = 32

            old_token_file = machostagent.TOKEN_FILE
            machostagent.TOKEN_FILE = str(token_path)
            server = TestServer(("127.0.0.1", 0), TestHandler)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                headers = {"Authorization": "Bearer secret-test-token"}
                with urllib.request.urlopen(
                    urllib.request.Request(f"http://127.0.0.1:{port}/health", headers=headers),
                    timeout=5.0,
                ) as resp:
                    self.assertEqual(resp.status, 200)
                    health = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(health["samplerAlive"])
                self.assertGreaterEqual(health["lastSampleAgeSeconds"], machostagent.SAMPLE_SECONDS * 6)
                self.assertEqual(health["lastError"], "OperationalError: database table is locked")

                fresh_snapshot = {
                    "cpu": {"utilizationPercent": 77.0},
                    "memory": {"totalBytes": 1000, "usedBytes": 500, "swap": {}},
                    "power": {"powerWatts": 9.5},
                    "disks": {},
                    "services": {},
                }
                with mock.patch.object(machostagent, "current_status", return_value=fresh_snapshot) as mocked_status:
                    with urllib.request.urlopen(
                        urllib.request.Request(f"http://127.0.0.1:{port}/metrics", headers=headers),
                        timeout=5.0,
                    ) as resp:
                        self.assertEqual(resp.status, 200)
                        body = resp.read().decode("utf-8")
                mocked_status.assert_called_once()
                self.assertIn("m204_cpu_utilization_ratio 0.77\n", body)
                self.assertIn("m204_soc_power_watts 9.5\n", body)
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)
                sampler.connection.close()
                machostagent.TOKEN_FILE = old_token_file


if __name__ == "__main__":
    unittest.main()
