import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import threading
import unittest

ALERT_BRIDGE_DIR = Path(__file__).resolve().parent
OBS_DIR = ALERT_BRIDGE_DIR.parent
if str(ALERT_BRIDGE_DIR) not in sys.path:
    sys.path.insert(0, str(ALERT_BRIDGE_DIR))

import alert_bridge  # noqa: E402


SAMPLE_WEBHOOK_PAYLOAD = {
    "status": "firing",
    "alerts": [
        {
            "status": "firing",
            "labels": {
                "alertname": "M204AvalonDiskLow",
                "severity": "warning",
                "service": "m204",
            },
            "annotations": {
                "summary": "Avalon free disk dropped below 15%",
            },
            "fingerprint": "a1b2c3d4e5f6",
            "startsAt": "2026-12-08T04:00:00Z",
            "endsAt": "0001-01-01T00:00:00Z",
        }
    ],
}


def start_bridge_server(config: alert_bridge.BridgeConfig):
    logger = logging.getLogger("alert_bridge_test")
    logger.setLevel(logging.CRITICAL)
    server = alert_bridge.AlertBridgeServer(config, logger=logger)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread


def stop_server(server, thread) -> None:
    server.shutdown()
    server.server_close()
    thread.join(timeout=3)


def http_request(
    port: int,
    method: str,
    path: str,
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request(method, path, body=body, headers=headers or {})
        resp = conn.getresponse()
        raw = resp.read()
        parsed = json.loads(raw.decode("utf-8")) if raw else {}
        return resp.status, parsed
    finally:
        conn.close()


class BuildOutboxEventsTests(unittest.TestCase):
    def test_unknown_rule_does_not_forward_internal_names_or_raw_annotations(self):
        payload = {
            "status": "firing",
            "alerts": [
                {
                    "status": "firing",
                    "labels": {
                        "alertname": "AuthFail token=secret123",
                        "severity": "critical",
                        "service": "gateway api_key=my_api_key_value",
                    },
                    "annotations": {
                        "summary": (
                            "Authorization: " + "Bearer " + "eyJhbGciOiJIUzI1NiJ9 "
                            "password=superpass secret=topsecret bearer xyz987"
                        ),
                    },
                    "fingerprint": "fp-redact-1",
                    "startsAt": "2026-12-08T04:01:00Z",
                    "endsAt": "0001-01-01T00:00:00Z",
                }
            ],
        }
        events = alert_bridge.build_outbox_events(payload)
        self.assertEqual(len(events), 1)
        event = events[0]
        serialized = json.dumps(event)
        for leaked in (
            "secret123",
            "my_api_key_value",
            "eyJhbGciOiJIUzI1NiJ9",
            "superpass",
            "topsecret",
            "xyz987",
        ):
            self.assertNotIn(leaked, serialized)
        self.assertEqual(event["headline"], "Amadeus · 世界线观测 · 🔴 Grafana 发出告警")
        self.assertEqual(event["summary"], "El Psy Kongroo")
        self.assertEqual(event["facts"], [])

    def test_reality_failover_has_distinct_and_redacted_incidents(self):
        keys = set()
        for name, problem, recovery in (
            ("VPSRealitySwitchError", "主备切换持续异常", "主备检查已恢复"),
            ("VPSRealityNoticePending", "通知积压", "本机通知积压已清零"),
        ):
            alert = {"labels": {"alertname": name, "severity": "warning", "job": "vps-reality"},
                     "annotations": {"summary": "private-selector-name"}, "fingerprint": name,
                     "startsAt": "2026-12-14T06:00:00Z"}
            for status, subject in (("firing", problem), ("resolved", recovery)):
                with self.subTest(rule=name, status=status):
                    payload = {"status": status, "alerts": [alert]}
                    event, = alert_bridge.build_outbox_events(payload)
                    self.assertIn("VPS Reality " + subject, event["headline"])
                    self.assertEqual(event["severity"], "warning" if status == "firing" else "success")
                    self.assertNotIn("private-selector-name", json.dumps(event))
                    self.assertNotIn("送达", event["headline"])
                    if status == "firing":
                        self.assertIn("6 分钟", event["summary"])
                    duplicate, = alert_bridge.build_outbox_events(payload)
                    self.assertEqual(event["eventKey"], duplicate["eventKey"])
                    keys.add(event["eventKey"])
        self.assertEqual(len(keys), 4)

    def test_traffic_threshold_describes_conditional_cap_and_scheduled_release(self):
        payload = {
            "status": "firing",
            "alerts": [{"labels": {"alertname": "VpsDailyUsageFuse", "severity": "critical"}}],
        }
        firing, = alert_bridge.build_outbox_events(payload)
        self.assertEqual(firing["headline"], "Amadeus · 世界线偏移 · 🔴 VPS 流量达到熔断线")
        self.assertEqual(
            firing["summary"],
            "今日用量已达 50 GB。\n熔断生效后，VPN 等 VPS 业务共享 2 Mbps 出口。\n"
            "北京时间 00:00 日切时尝试解除限速。\n\nEl Psy Kongroo",
        )
        payload["status"] = "resolved"
        resolved, = alert_bridge.build_outbox_events(payload)
        self.assertEqual(resolved["summary"], "El Psy Kongroo")

    def test_bitwarden_probe_firing_and_recovery(self):
        labels = {"alertname": "BlackboxProbeFailed", "job": "integrations/blackbox/bitwarden_public"}
        payload = {"status": "firing", "alerts": [{"labels": labels}]}
        firing, = alert_bridge.build_outbox_events(payload)
        self.assertIn("Bitwarden 公网入口 拨测失败", firing["headline"])
        self.assertIn("公开注册", firing["summary"])
        payload["status"] = "resolved"
        recovered, = alert_bridge.build_outbox_events(payload)
        self.assertIn("Bitwarden 公网入口 拨测告警解除", recovered["headline"])
        self.assertNotIn("公开注册", recovered["summary"])

    def test_blackbox_impact_depends_on_probe_target(self):
        labels = {"alertname": "BlackboxProbeFailed", "job": "integrations/blackbox/emby_public"}
        payload = {"status": "firing", "alerts": [{"labels": labels}]}
        emby, = alert_bridge.build_outbox_events(payload)
        self.assertEqual(emby["headline"], "Amadeus · 世界线观测 · 🔔 Emby 公网入口 拨测失败")
        self.assertIn("公网用户可能无法打开 Emby 或播放媒体。", emby["summary"])

        labels["job"] = "integrations/blackbox/new_probe"
        new_probe, = alert_bridge.build_outbox_events(payload)
        self.assertEqual(new_probe["summary"], "拨测已连续失败 2 分钟。\n\nEl Psy Kongroo")

    def test_idempotency_key_matches_notify_owner_contract(self):
        events_a = alert_bridge.build_outbox_events(SAMPLE_WEBHOOK_PAYLOAD)
        events_b = alert_bridge.build_outbox_events(SAMPLE_WEBHOOK_PAYLOAD)
        expected_event_key = "grafana-alerting:a1b2c3d4e5f6:firing:2026-12-08T04:00:00Z"
        expected_id = hashlib.sha256(expected_event_key.encode("utf-8")).hexdigest()[:40]

        key_a = events_a[0]["idempotencyKey"]
        key_b = events_b[0]["idempotencyKey"]
        self.assertEqual(events_a[0]["eventKey"], expected_event_key)
        self.assertEqual(key_a, expected_id)
        self.assertEqual(key_a, key_b)
        self.assertEqual(len(key_a), 40)
        self.assertRegex(key_a, r"^[0-9a-f]{40}$")

        resolved_payload = json.loads(json.dumps(SAMPLE_WEBHOOK_PAYLOAD))
        resolved_payload["status"] = "resolved"
        resolved_payload["alerts"][0]["status"] = "resolved"
        resolved_payload["alerts"][0]["endsAt"] = "2026-12-08T04:10:00Z"
        events_resolved = alert_bridge.build_outbox_events(resolved_payload)
        self.assertNotEqual(events_resolved[0]["idempotencyKey"], key_a)
        self.assertEqual(events_resolved[0]["severity"], "success")
        self.assertEqual(events_resolved[0]["significance"], "minor")
        self.assertEqual(events_resolved[0]["theme"], "worldline_convergence")
        self.assertEqual(events_resolved[0]["headline"], "Amadeus · 世界线收束 · 🟢 Avalon 容量告警解除")
        self.assertEqual(events_resolved[0]["summary"], "El Psy Kongroo")
        self.assertEqual(events_resolved[0]["occurredAt"], "2026-12-08T04:10:00Z")

    def test_owner_notification_schema_and_mappings(self):
        event = alert_bridge.build_outbox_events(SAMPLE_WEBHOOK_PAYLOAD)[0]
        self.assertEqual(event["version"], 1)
        self.assertEqual(event["type"], "owner_notification")
        self.assertEqual(event["eventType"], "grafana-alerting")
        self.assertEqual(event["source"], "grafana-alerting")
        self.assertEqual(
            event["eventKey"],
            "grafana-alerting:a1b2c3d4e5f6:firing:2026-12-08T04:00:00Z",
        )
        self.assertEqual(event["severity"], "warning")
        self.assertEqual(event["significance"], "notable")
        self.assertEqual(event["theme"], "worldline_divergence")
        self.assertEqual(event["headline"], "Amadeus · 世界线档案 · 🟠 Avalon 剩余空间告急")
        self.assertEqual(
            event["summary"],
            "M204 的 Avalon 剩余空间低于 10%，已持续 5 分钟。\n"
            "空间用尽后，写入 Avalon 的下载、上传和备份会失败。\n\nEl Psy Kongroo",
        )
        self.assertEqual(event["occurredAt"], "2026-12-08T04:00:00Z")
        self.assertNotIn("worldLineClosing", event)
        self.assertEqual(event["facts"], [])

        # Critical firing alert retains its meaning in the owner notification contract.
        critical_payload = {
            "status": "firing",
            "alerts": [
                {
                    "status": "firing",
                    "labels": {"alertname": "M204CriticalAnomaly", "severity": "critical"},
                    "annotations": {},
                    "fingerprint": "fp-crit",
                    "startsAt": "",
                    "endsAt": "",
                }
            ],
        }
        crit_event = alert_bridge.build_outbox_events(critical_payload)[0]
        self.assertEqual(crit_event["severity"], "error")
        self.assertEqual(crit_event["significance"], "major")
        self.assertEqual(crit_event["theme"], "worldline_divergence")
        self.assertEqual(crit_event["headline"], "Amadeus · 世界线偏移 · 🔴 M204 上报严重异常")
        self.assertNotIn("worldLineClosing", crit_event)
        self.assertEqual(crit_event["summary"], "查看 M204 主机面板的活动异常。\n\nEl Psy Kongroo")
        self.assertRegex(crit_event["occurredAt"], r"^\d{4}-\d{2}-\d{2}T.*Z$")
        self.assertEqual(crit_event["facts"], [])

        # Warn alias and unknown severity
        self.assertEqual(alert_bridge.map_severity("warn", "firing"), "warning")
        self.assertEqual(alert_bridge.map_severity("unknown", "firing"), "info")
        self.assertEqual(alert_bridge.map_significance("info", "other"), "minor")

    def test_dedupe_cache_eviction_is_bounded(self):
        cache = alert_bridge.BoundedDedupeCache(max_size=2)
        cache.add("k1")
        cache.add("k2")
        self.assertTrue(cache.contains("k1"))
        cache.add("k3")
        self.assertTrue(cache.contains("k1"))
        self.assertFalse(cache.contains("k2"))
        self.assertTrue(cache.contains("k3"))


class AlertBridgeHttpTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.token_path = Path(self.tmpdir.name) / "bridge-token"
        self.token_path.write_text("test-bridge-token\n", encoding="utf-8")

    def tearDown(self):
        self.tmpdir.cleanup()

    def test_healthz_and_auth_rejection_and_missing_token_file(self):
        config = alert_bridge.BridgeConfig(
            bind="127.0.0.1",
            port=0,
            token_file=str(self.token_path),
        )
        server, thread = start_bridge_server(config)
        try:
            port = server.server_address[1]
            status, body = http_request(port, "GET", "/healthz")
            self.assertEqual(status, 200)
            self.assertEqual(body, {"status": "ok"})

            payload_bytes = json.dumps(SAMPLE_WEBHOOK_PAYLOAD).encode("utf-8")

            # Missing Authorization header -> 401
            status, _ = http_request(port, "POST", "/webhook/grafana", body=payload_bytes)
            self.assertEqual(status, 401)

            # Wrong token -> 401
            status, _ = http_request(
                port,
                "POST",
                "/webhook/grafana",
                body=payload_bytes,
                headers={"Authorization": "Bearer wrong-token"},
            )
            self.assertEqual(status, 401)

            # Missing token file -> 503
            self.token_path.unlink()
            status, _ = http_request(
                port,
                "POST",
                "/webhook/grafana",
                body=payload_bytes,
                headers={"Authorization": "Bearer test-bridge-token"},
            )
            self.assertEqual(status, 503)
        finally:
            stop_server(server, thread)

    def test_schema_validation_and_body_size_limit(self):
        config = alert_bridge.BridgeConfig(
            bind="127.0.0.1",
            port=0,
            token_file=str(self.token_path),
        )
        server, thread = start_bridge_server(config)
        try:
            port = server.server_address[1]
            auth = {"Authorization": "Bearer test-bridge-token"}

            for bad_body in (
                b"not-json",
                b"[]",
                b'{"alerts": []}',
                b'{"status": "firing"}',
                b'{"status": "firing", "alerts": ["not-an-object"]}',
            ):
                status, _ = http_request(
                    port, "POST", "/webhook/grafana", body=bad_body, headers=auth
                )
                self.assertEqual(status, 400, msg=f"expected 400 for {bad_body!r}")

            oversized = b"{" + b" " * (alert_bridge.MAX_BODY_BYTES + 64) + b"}"
            status, _ = http_request(
                port, "POST", "/webhook/grafana", body=oversized, headers=auth
            )
            self.assertEqual(status, 413)
        finally:
            stop_server(server, thread)

    def test_dry_run_deduplication(self):
        config = alert_bridge.BridgeConfig(
            bind="127.0.0.1",
            port=0,
            token_file=str(self.token_path),
        )
        server, thread = start_bridge_server(config)
        try:
            port = server.server_address[1]
            auth = {"Authorization": "Bearer test-bridge-token"}
            payload_bytes = json.dumps(SAMPLE_WEBHOOK_PAYLOAD).encode("utf-8")

            status1, body1 = http_request(
                port, "POST", "/webhook/grafana", body=payload_bytes, headers=auth
            )
            self.assertEqual(status1, 200)
            self.assertEqual(body1, {"accepted": 1, "deduplicated": 0})

            status2, body2 = http_request(
                port, "POST", "/webhook/grafana", body=payload_bytes, headers=auth
            )
            self.assertEqual(status2, 200)
            self.assertEqual(body2, {"accepted": 0, "deduplicated": 1})
        finally:
            stop_server(server, thread)

    def test_mock_http_outbox_forwarding(self):
        received: list[tuple[str | None, dict]] = []

        class MockOutboxHandler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                return

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                data = json.loads(self.rfile.read(length).decode("utf-8"))
                received.append((self.headers.get("Authorization"), data))
                self.send_response(202)
                self.end_headers()

        outbox_server = ThreadingHTTPServer(("127.0.0.1", 0), MockOutboxHandler)
        outbox_thread = threading.Thread(target=outbox_server.serve_forever, daemon=True)
        outbox_thread.start()

        outbox_token_path = Path(self.tmpdir.name) / "outbox-token"
        outbox_token_path.write_text("outbox-secret-token\n", encoding="utf-8")

        config = alert_bridge.BridgeConfig(
            bind="127.0.0.1",
            port=0,
            token_file=str(self.token_path),
            outbox_url=f"http://127.0.0.1:{outbox_server.server_address[1]}/v1/outbox",
            outbox_token_file=str(outbox_token_path),
        )
        bridge_server, bridge_thread = start_bridge_server(config)
        try:
            port = bridge_server.server_address[1]
            auth = {"Authorization": "Bearer test-bridge-token"}
            payload_bytes = json.dumps(SAMPLE_WEBHOOK_PAYLOAD).encode("utf-8")

            status, body = http_request(
                port, "POST", "/webhook/grafana", body=payload_bytes, headers=auth
            )
            self.assertEqual(status, 200)
            self.assertEqual(body, {"accepted": 1, "deduplicated": 0})
            self.assertEqual(len(received), 1)
            outbox_auth, event = received[0]
            self.assertEqual(outbox_auth, "Bearer outbox-secret-token")
            self.assertEqual(event, alert_bridge.build_outbox_events(SAMPLE_WEBHOOK_PAYLOAD)[0])

            # Duplicate webhook must not forward again
            status2, body2 = http_request(
                port, "POST", "/webhook/grafana", body=payload_bytes, headers=auth
            )
            self.assertEqual(status2, 200)
            self.assertEqual(body2, {"accepted": 0, "deduplicated": 1})
            self.assertEqual(len(received), 1)
        finally:
            stop_server(bridge_server, bridge_thread)
            stop_server(outbox_server, outbox_thread)

    def test_habitat_incident_emits_one_alert_and_one_recovery(self):
        outbox_dir = Path(self.tmpdir.name) / "outbox"
        config = alert_bridge.BridgeConfig(
            bind="127.0.0.1",
            port=0,
            token_file=str(self.token_path),
            outbox_dir=str(outbox_dir),
        )
        server, thread = start_bridge_server(config)
        try:
            port = server.server_address[1]
            auth = {"Authorization": "Bearer test-bridge-token"}
            alert = {
                "labels": {"alertname": "HabitatUnavailable", "severity": "critical"},
                "fingerprint": "habitat-fixture",
                "startsAt": "2026-12-08T04:00:00Z",
                "annotations": {"summary": "private-probe-response"},
            }
            for status, headline in (
                ("firing", "Habitat 家居控制链路异常"),
                ("resolved", "Habitat 家居控制链路已恢复"),
            ):
                payload = json.dumps({"status": status, "alerts": [alert]}).encode()
                response, body = http_request(port, "POST", "/webhook/grafana", body=payload, headers=auth)
                self.assertEqual((response, body), (200, {"accepted": 1, "deduplicated": 0}))
                server.dedupe = alert_bridge.BoundedDedupeCache()
                response, body = http_request(port, "POST", "/webhook/grafana", body=payload, headers=auth)
                self.assertEqual((response, body), (200, {"accepted": 0, "deduplicated": 1}))
                events = [p.read_text(encoding="utf-8") for p in outbox_dir.glob("*.pending.json")]
                matching = [json.loads(event) for event in events if headline in json.loads(event)["headline"]]
                self.assertEqual(len(matching), 1)
                self.assertEqual(matching[0]["severity"], "error" if status == "firing" else "success")
                self.assertTrue(all("private-probe-response" not in event for event in events))
            self.assertEqual(len(events), 2)
        finally:
            stop_server(server, thread)

    def test_atomic_directory_outbox_writing_and_deduplication(self):
        outbox_dir = Path(self.tmpdir.name) / "outbox"
        config = alert_bridge.BridgeConfig(
            bind="127.0.0.1",
            port=0,
            token_file=str(self.token_path),
            outbox_dir=str(outbox_dir),
        )
        server, thread = start_bridge_server(config)
        try:
            port = server.server_address[1]
            auth = {"Authorization": "Bearer test-bridge-token"}
            payload_bytes = json.dumps(SAMPLE_WEBHOOK_PAYLOAD).encode("utf-8")

            status, body = http_request(
                port, "POST", "/webhook/grafana", body=payload_bytes, headers=auth
            )
            self.assertEqual(status, 200)
            self.assertEqual(body, {"accepted": 1, "deduplicated": 0})

            expected_event, = alert_bridge.build_outbox_events(SAMPLE_WEBHOOK_PAYLOAD)
            expected_key = expected_event["idempotencyKey"]
            pending_file = outbox_dir / f"{expected_key}.pending.json"
            sent_file = outbox_dir / f"{expected_key}.sent.json"
            files = sorted(p.name for p in outbox_dir.iterdir())
            self.assertEqual(files, [f"{expected_key}.pending.json"])
            self.assertEqual(stat.S_IMODE(os.stat(pending_file).st_mode), 0o600)

            written = json.loads(pending_file.read_text(encoding="utf-8"))
            self.assertEqual(written, expected_event)

            # Simulate restart (fresh in-memory cache): existing .pending.json must deduplicate
            server.dedupe = alert_bridge.BoundedDedupeCache()
            status2, body2 = http_request(
                port, "POST", "/webhook/grafana", body=payload_bytes, headers=auth
            )
            self.assertEqual(status2, 200)
            self.assertEqual(body2, {"accepted": 0, "deduplicated": 1})

            gateway_owned = outbox_dir / f"{expected_key}.gateway-owned.pending.json"
            pending_file.rename(gateway_owned)
            server.dedupe = alert_bridge.BoundedDedupeCache()
            status_owned, body_owned = http_request(
                port, "POST", "/webhook/grafana", body=payload_bytes, headers=auth
            )
            self.assertEqual(status_owned, 200)
            self.assertEqual(body_owned, {"accepted": 0, "deduplicated": 1})
            self.assertIn('ano_owner_outbox_files{state="pending"} 1', alert_bridge.outbox_metrics(str(outbox_dir)))
            gateway_owned.rename(pending_file)

            # Simulate OpenClaw delivery moving .pending.json -> .sent.json, then restart
            pending_file.rename(sent_file)
            server.dedupe = alert_bridge.BoundedDedupeCache()
            status3, body3 = http_request(
                port, "POST", "/webhook/grafana", body=payload_bytes, headers=auth
            )
            self.assertEqual(status3, 200)
            self.assertEqual(body3, {"accepted": 0, "deduplicated": 1})
            self.assertEqual(sorted(p.name for p in outbox_dir.iterdir()), [f"{expected_key}.sent.json"])
        finally:
            stop_server(server, thread)


class OutboxMetricsTests(unittest.TestCase):
    def test_all_owner_pending_files_including_invalid_json_are_visible(self):
        with tempfile.TemporaryDirectory() as folder:
            outbox = Path(folder)
            (outbox / ("a" * 40 + ".pending.json")).write_text('{"eventType":"utm-openwrt-probe"}')
            invalid = outbox / ("b" * 40 + ".pending.json")
            invalid.write_text("invalid json")
            os.utime(invalid, (1, 1))
            metrics = alert_bridge.outbox_metrics(folder)
            self.assertIn('ano_owner_outbox_files{state="pending"} 2', metrics)
            age = int(next(line.split()[-1] for line in metrics.splitlines() if line.startswith("ano_owner_outbox_oldest_pending_seconds ")))
            self.assertGreater(age, 300)

    def test_only_grafana_outbox_entries_are_counted(self):
        with tempfile.TemporaryDirectory() as folder:
            outbox = Path(folder)
            (outbox / ("a" * 40 + ".pending.json")).write_text('{"eventType":"grafana-alerting","summary":"private"}')
            (outbox / ("b" * 40 + ".sent.json")).write_text('{"eventType":"grafana-alerting"}')
            (outbox / ("c" * 40 + ".pending.json")).write_text('{"eventType":"backup-alert"}')
            (outbox / ("d" * 40 + ".sent.json")).write_text('not JSON')
            metrics = alert_bridge.outbox_metrics(folder)
            self.assertIn('ano_alert_outbox_files{state="pending"} 1', metrics)
            self.assertIn('ano_alert_outbox_files{state="sent"} 1', metrics)
            self.assertNotIn("private", metrics)


class ProvisioningAndComposeContractTests(unittest.TestCase):
    def test_contact_points_yaml_contract(self):
        path = OBS_DIR / "grafana" / "provisioning" / "alerting" / "contact-points.yaml"
        text = path.read_text(encoding="utf-8")
        for expected in (
            "apiVersion: 1",
            "name: amadeus-alert-bridge",
            "type: webhook",
            "url: http://alert-bridge:8090/webhook/grafana",
            "httpMethod: POST",
            "authorization_scheme: Bearer",
            "authorization_credentials: $__file{/run/secrets/alert_bridge_token}",
        ):
            self.assertIn(expected, text)

    def test_policies_yaml_contract(self):
        path = OBS_DIR / "grafana" / "provisioning" / "alerting" / "policies.yaml"
        text = path.read_text(encoding="utf-8")
        for expected in (
            "apiVersion: 1",
            "receiver: amadeus-alert-bridge",
            "group_by:",
            "- alertname",
            "- severity",
            "group_wait: 30s",
            "group_interval: 5m",
            "repeat_interval: 4h",
        ):
            self.assertIn(expected, text)

    def test_m204_disk_alert(self):
        labels = dict(alertname="M204CriticalAnomaly", severity="critical", reason="内置 SSD 剩余空间低于 10%", cause="storage_critical:internal", unit="%")
        alert = dict(labels=labels, values={"B": 0})
        event = alert_bridge.build_outbox_events(dict(status="firing", alerts=[alert]))[0]
        self.assertIn(labels["reason"], event["headline"])
        self.assertIn("当前剩余 0.0%", event["summary"])
        event = alert_bridge.build_outbox_events(dict(status="resolved", alerts=[alert]))[0]
        self.assertIn(labels["reason"], event["headline"])
        self.assertNotIn("当前剩余", event["summary"])

    def test_rules_yaml_contract(self):
        path = OBS_DIR / "grafana" / "provisioning" / "alerting" / "rules.yaml"
        text = path.read_text(encoding="utf-8")
        self.assertIn("apiVersion: 1", text)
        self.assertIn("datasourceUid: ano-vm", text)
        required_rules = [
            (
                "M204AvalonDiskLow",
                'm204_disk_bytes{mount="avalon",type="free"} / ignoring(type) m204_disk_bytes{mount="avalon",type="total"} < 0.10',
            ),
            ("M204CriticalAnomaly", 'm204_anomaly_value{severity="critical"}'),
            (
                "TtsBusyOrErrorBurst",
                'sum(rate(tts_requests_total{status=~"tts_busy|synthesis_failed"}[5m])) > 0.05',
            ),
            ("VpsDailyUsageWarn", "vps_daily_usage_bytes >= 40000000000"),
            ("VpsDailyUsageFuse", "vps_daily_usage_bytes >= 50000000000"),
            ("ObservatoryTargetDown", "up == 0"),
        ]
        for title, expr in required_rules:
            self.assertIn(f"title: {title}", text)
            self.assertIn(expr, text)

    def test_message_alert_hub_dashboard_contract(self):
        path = OBS_DIR / "grafana" / "dashboards" / "message-alert-hub.json"
        dashboard = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(dashboard["schemaVersion"], 39)
        self.assertFalse(dashboard["editable"])
        self.assertEqual(dashboard["uid"], "message-alert-hub")
        self.assertEqual(dashboard["title"], "02 告警与消息中枢")
        self.assertEqual(dashboard["tags"], ["ANO", "alerting", "messages"])

        panels = dashboard["panels"]
        self.assertEqual({panel["datasource"]["uid"] for panel in panels}, {"ano-vm"})
        exprs = [target["expr"] for panel in panels for target in panel["targets"]]
        self.assertIn('grafana_alerting_alerts{state="alerting"}', exprs)
        self.assertIn('ano_alert_outbox_files{state="pending"}', exprs)
        for panel_id in (2, 11):
            panel = next(panel for panel in panels if panel["id"] == panel_id)
            self.assertEqual(panel["type"], "table")
            self.assertTrue(panel["targets"][0]["instant"])
            self.assertEqual(panel["targets"][0]["format"], "table")

    def test_compose_alert_bridge_hardening_and_grafana_wiring(self):
        proc = subprocess.run(
            [
                "docker",
                "compose",
                "--env-file",
                str(OBS_DIR / ".env.example"),
                "-f",
                str(OBS_DIR / "compose.yaml"),
                "config",
                "--format",
                "json",
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        compose = json.loads(proc.stdout)
        bridge = compose["services"]["alert-bridge"]
        self.assertEqual(bridge["user"], "10003:10003")
        self.assertTrue(bridge["read_only"])
        self.assertIn("no-new-privileges:true", bridge["security_opt"])
        self.assertEqual(bridge["cap_drop"], ["ALL"])
        self.assertEqual(int(bridge["mem_limit"]), 64 * 1024 * 1024)
        self.assertAlmostEqual(float(bridge["cpus"]), 0.25)
        self.assertEqual(list(bridge["networks"].keys()), ["ano_internal"])
        self.assertNotIn("ports", bridge)
        self.assertIn("/tmp:rw,noexec,nosuid,size=16m", bridge["tmpfs"])
        bridge_secrets = [s["source"] for s in bridge["secrets"]]
        self.assertIn("alert_bridge_token", bridge_secrets)

        grafana = compose["services"]["grafana"]
        grafana_secrets = [s["source"] for s in grafana["secrets"]]
        self.assertIn("alert_bridge_token", grafana_secrets)
        self.assertEqual(
            grafana["depends_on"]["alert-bridge"]["condition"],
            "service_started",
        )
        self.assertEqual(
            compose["secrets"]["alert_bridge_token"]["file"],
            "/DATA/AppData/network-observatory/secrets/alert-bridge-token",
        )


if __name__ == "__main__":
    unittest.main()
