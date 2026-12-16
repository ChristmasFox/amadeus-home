#!/usr/bin/env python3
from __future__ import annotations

import fcntl
import json
import os
import subprocess
import sqlite3
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parent))

import accounting_service as service
from accounting_store import AccountingStore, LABMEM_IDS, LEGACY_ID, LegacyCredentials, MANAGED_ACCOUNT_IDS


MIDNIGHT = datetime(2026, 12, 12, 16, tzinfo=timezone.utc)
NOW = MIDNIGHT + timedelta(seconds=60)
A, B, C, D = LABMEM_IDS[:4]


def at(seconds):
    return (MIDNIGHT + timedelta(seconds=seconds)).isoformat().replace("+00:00", "Z")


class DailyAccountingTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / "fuse.json"
        self.store = service.ServiceAccountingStore(self.root / "db", self.path)
        self.store.initialize_accounts(LegacyCredentials("test-only", "test-only", "0" * 32), created_at=at(-86400))
        self.store.provision_m204(created_at=at(-86400))
        self.fuse = dict(
            day="2026-12-13", effectiveBytes=100, localWanBytes=97, lastSampleAt=at(60),
            sourceStatus="provider_confirmed", coverage="partial_coverage",
            dailyHistory=[dict(day="2026-12-12", effectiveBytes=33, localWanBytes=28, lastSampleAt=at(3),
                               sourceStatus="local_wan_estimate", coverage="partial_coverage")],
        )

    def sample(self, seconds, counters, protocol="vless", baseline=False, generation="one"):
        self.store.record_counter_sample(
            source="xray" if protocol == "vless" else "hysteria_traffic", protocol=protocol,
            counters=counters, generation=generation, sampled_at=at(seconds), baseline=baseline,
        )

    def usage(self):
        self.path.write_text(json.dumps(self.fuse))
        return self.store.public_snapshot(now=NOW)["dailyUsage"]

    def test_midnight_conservation_reset_zero_unknown_and_legacy(self):
        self.sample(-60, {A: (0, 0), B: (100, 10), C: (0, 0), LEGACY_ID: (0, 0)}, baseline=True)
        self.sample(60, {A: (6, 5), B: (4, 1), C: (0, 0), LEGACY_ID: (99, 888)})
        usage = self.usage()
        today, yesterday = usage["today"], usage["yesterday"]
        self.assertEqual((today["day"], today["startAt"], today["endAt"]), ("2026-12-13", at(0), at(60)))
        self.assertEqual((yesterday["startAt"], yesterday["endAt"]), (at(-86400), at(0)))
        self.assertEqual([r["accountId"] for r in today["accounts"]], list(MANAGED_ACCOUNT_IDS))
        self.assertNotIn(LEGACY_ID, json.dumps(usage))
        self.assertEqual(today["accounts"][:4], [
            dict(accountId=A, payloadBytes=6, estimatedBytes=12, partial=False),
            dict(accountId=B, payloadBytes=5, estimatedBytes=10, partial=True, counterReset=True),
            dict(accountId=C, payloadBytes=0, estimatedBytes=0, partial=False),
            dict(accountId=D, payloadBytes=None, estimatedBytes=None, partial=True),
        ])
        self.assertEqual(today["unattributedBytes"], 78)
        self.assertTrue(today["partial"])
        self.assertEqual(yesterday["accounts"][0]["payloadBytes"], 5)
        self.assertIsNone(yesterday["accounts"][1]["payloadBytes"])
        self.assertNotIn("counterReset", yesterday["accounts"][1])
        self.assertEqual(yesterday["unattributedBytes"], 23)

    def test_xray_checkpoint_and_repeat_before_new_generation(self):
        self.store.record_provider_sample(counter_bytes=0, total_bytes=1000, reset_at=None, sampled_at=at(0))
        self.sample(0, {A: (10, 20)}, baseline=True)
        payload = {"stat": [
            {"name": f"user>>>{service.VLESS_EMAILS[A]}>>>traffic>>>{direction}", "value": value}
            for direction, value in (("uplink", 14), ("downlink", 23))
        ]}

        def stats(*args, **kwargs):
            lock_path = self.store.path.with_name(self.store.path.name + ".xray.lock")
            with lock_path.open("a") as lock, self.assertRaises(BlockingIOError):
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return subprocess.CompletedProcess(args, 0, stdout=json.dumps(payload))

        with patch.dict(os.environ, {"ACCOUNTING_DB_PATH": str(self.store.path), "ACCOUNTING_COLLECTOR_ENABLED": "true"}), \
             patch.object(sys, "argv", ["accounting_service.py", "--checkpoint-xray"]), \
             patch.object(service, "run_service", side_effect=AssertionError), \
             patch.object(service, "_xray_generation", return_value="one"), \
             patch.object(service.subprocess, "run", side_effect=stats), \
             patch.object(service, "utc_now", side_effect=[at(20), at(21)]):
            service.main()
            service.main()
        self.assertEqual(self.usage()["today"]["accounts"][0]["payloadBytes"], 7)
        self.sample(60, {A: (2, 3)}, generation="two")
        account = self.usage()["today"]["accounts"][0]
        self.assertEqual(account["payloadBytes"], 12)
        self.assertTrue(account["counterReset"])
        self.assertTrue(account["partial"])

    def test_uninitialized_checkpoint_and_unstable_generation_do_not_write(self):
        config = service.ServiceConfig.from_env()
        with patch.object(service, "_xray", side_effect=AssertionError), self.assertRaises(service.SourceFailure):
            service.sample_xray(config, self.store, checkpoint=True)
        self.store.record_provider_sample(counter_bytes=0, total_bytes=1000, reset_at=None, sampled_at=at(0))
        self.sample(0, {A: (0, 0)}, baseline=True)
        for generations in ([None], ["one", None], ["one", "two"]):
            with self.subTest(generations=generations), \
                 patch.object(service, "_xray_generation", side_effect=generations), \
                 patch.object(service.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, stdout="{}")), \
                 self.assertRaises(service.SourceFailure):
                service.sample_xray(config, self.store, checkpoint=True)
        with sqlite3.connect(self.store.path) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM traffic_deltas").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT generation FROM counter_state").fetchone()[0], "one")

    def test_only_included_vless_resets_are_identified(self):
        for protocol in ("hy2", "vless"):
            self.sample(0, {A: (0, 0)}, protocol, baseline=True)
        self.sample(20, {A: (2, 2)}, "hy2", generation="two")
        self.sample(40, {A: (3, 0)}, generation="two")
        self.fuse["lastSampleAt"] = at(30)
        account = self.usage()["today"]["accounts"][0]
        self.assertTrue(account["partial"])
        self.assertNotIn("counterReset", account)
        self.fuse["lastSampleAt"] = at(60)
        self.assertTrue(self.usage()["today"]["accounts"][0]["counterReset"])

    def test_cap_largest_remainders_and_active_protocols(self):
        self.fuse["effectiveBytes"] = 5
        counters = dict.fromkeys(MANAGED_ACCOUNT_IDS, (0, 0))
        for protocol in ("hy2", "vless"):
            self.sample(0, counters, protocol, baseline=True)
            self.sample(60, {**counters, A: (1, 0), B: (0, 1), C: (2, 0)}, protocol)
        today = self.usage()["today"]
        self.assertEqual([r["payloadBytes"] for r in today["accounts"][:3]], [2, 2, 4])
        self.assertEqual([r["estimatedBytes"] for r in today["accounts"][:3]], [1, 1, 3])
        self.assertEqual(today["unattributedBytes"], 0)
        self.assertFalse(today["partial"])
        self.fuse["effectiveBytes"] = 2
        self.assertEqual([r["estimatedBytes"] for r in self.usage()["today"]["accounts"][:3]], [1, 0, 1])

    def test_retired_hy2_and_live_zero_deltas(self):
        counters = dict.fromkeys(MANAGED_ACCOUNT_IDS, (0, 0))
        self.sample(-86400, counters, "hy2", baseline=True)
        self.sample(0, counters, baseline=True)
        self.sample(60, counters)
        today = self.usage()["today"]
        self.assertFalse(today["partial"])
        self.assertEqual(today["coverage"], "partial_coverage")
        self.assertEqual(today["unattributedBytes"], 100)
        self.assertTrue(all(row["estimatedBytes"] == 0 for row in today["accounts"]))

    def test_long_gap_and_interpolation_to_last_fuse_sample(self):
        self.sample(-240, {A: (0, 0)}, baseline=True)
        self.sample(60, {A: (200, 100)})
        self.fuse["lastSampleAt"] = at(30)
        today = self.usage()["today"]
        self.assertEqual(today["endAt"], at(30))
        self.assertEqual(today["accounts"][0]["payloadBytes"], 30)
        self.assertTrue(today["accounts"][0]["partial"])

    def test_absent_stale_skewed_or_invalid_fuse_cannot_supply_a_daily_total(self):
        self.sample(0, {A: (0, 0)}, baseline=True)
        self.sample(30, {A: (2, 3)})
        for change in (dict(day="2026-12-12"), dict(lastSampleAt=at(-10)), dict(lastSampleAt=at(90))):
            with self.subTest(change=change):
                original = self.fuse.copy()
                self.fuse.update(change)
                self.assertIsNone(self.usage()["today"])
                self.fuse = original
        self.path.write_text(json.dumps(self.fuse))
        self.assertIsNone(self.store.public_snapshot(now=NOW + timedelta(seconds=181))["dailyUsage"]["today"])
        for value in (True, -1, 2**53, "120", None):
            self.fuse["effectiveBytes"] = value
            today = self.usage()["today"]
            self.assertIsNone(today["effectiveBytes"])
            self.assertIsNone(today["accounts"][0]["estimatedBytes"])
            self.assertIsNone(today["unattributedBytes"])
        for text in ("garbage", "[]"):
            self.path.write_text(text)
            self.assertEqual(self.store.public_snapshot(now=NOW)["dailyUsage"], {"today": None, "yesterday": None})

    def test_missing_daily_source_preserves_other_snapshots_and_history(self):
        self.assertEqual(self.store.public_snapshot(now=NOW)["dailyUsage"], {"today": None, "yesterday": None})
        self.sample(0, {A: (0, 0)}, baseline=True)
        self.sample(60, {A: (1, 2)})
        with sqlite3.connect(self.store.path) as db:
            db.execute("UPDATE traffic_deltas SET interval_start_at='!'")
        self.path.write_text(json.dumps(self.fuse))
        with self.assertLogs(level="WARNING"):
            snapshot = self.store.public_snapshot(now=NOW)
        self.assertIsNone(snapshot["dailyUsage"]["today"])
        self.assertIn("provider", snapshot)
        self.assertIn('vps_daily_history_bytes{day="2026-12-12"} 33',
                      service.format_prometheus_metrics(snapshot, self.fuse))

    def test_point_delta_and_unusable_source(self):
        self.sample(60, {A: (0, 0)}, baseline=True)
        self.sample(60, {A: (0, 0)})
        row = self.usage()["today"]["accounts"][0]
        self.assertEqual(row["payloadBytes"], 0)
        self.assertTrue(row["partial"])
        self.fuse["sourceStatus"] = "stale"
        today = self.usage()["today"]
        self.assertIsNone(today["accounts"][0]["estimatedBytes"])
        self.assertIsNone(today["unattributedBytes"])
        self.assertTrue(today["partial"])

    def test_account_history_exports_two_closed_days_without_filling_gaps(self):
        self.sample(-86460, {A: (0, 0), B: (0, 0)}, baseline=True)
        self.sample(-86340, {A: (12, 2), B: (0, 0)})
        self.fuse["dailyHistory"] += [
            dict(day=day, effectiveBytes=5, sourceStatus="provider_confirmed")
            for day in ("2026-12-10", "2026-12-11")
        ]
        self.assertEqual(set(self.usage()), {"today", "yesterday"})
        snapshot, fuse = service._service_snapshot(self.store, self.path, now=NOW, metrics=True)
        body = service.format_prometheus_metrics(snapshot, fuse)
        history = [line for line in body.splitlines() if line.startswith("vps_account_daily_history_")]
        self.assertIn(f'vps_account_daily_history_estimated_bytes{{day="2026-12-11",account="{A}"}} 5', history)
        self.assertIn(f'vps_account_daily_history_estimated_bytes{{day="2026-12-12",account="{A}"}} 14', history)
        for day in ("2026-12-11", "2026-12-12"):
            self.assertIn(f'vps_account_daily_history_payload_bytes{{day="{day}",account="{A}"}} 7', history)
            self.assertIn(f'vps_account_daily_history_payload_bytes{{day="{day}",account="{B}"}} 0', history)
            self.assertIn(f'vps_account_daily_history_partial{{day="{day}",account="{C}"}} 1', history)
        self.assertFalse(any(f'account="{C}"' in line and "_bytes" in line for line in history))
        self.assertFalse(any("2026-12-10" in line or "2026-12-13" in line or LEGACY_ID in line for line in history))
        self.fuse["dailyHistory"][-1]["sourceStatus"] = "unknown"
        self.path.write_text(json.dumps(self.fuse))
        snapshot, fuse = service._service_snapshot(self.store, self.path, now=NOW, metrics=True)
        body = service.format_prometheus_metrics(snapshot, fuse)
        self.assertIn('vps_daily_history_present{day="2026-12-11"} 1', body)
        self.assertNotIn('vps_daily_history_bytes{day="2026-12-11"}', body)
        self.assertIn(f'vps_account_daily_history_payload_bytes{{day="2026-12-11",account="{A}"}} 7', body)
        self.assertNotIn('vps_account_daily_history_estimated_bytes{day="2026-12-11"', body)
        snapshot, fuse = service._service_snapshot(self.store, self.path, now=NOW + timedelta(days=1), metrics=True)
        self.assertNotIn('day="2026-12-11",account=', service.format_prometheus_metrics(snapshot, fuse))

    def test_history_is_independent_bounded_and_safe(self):
        self.fuse["dailyHistory"] += [
            {"day": day, "effectiveBytes": value, "sourceStatus": "provider_confirmed"} for day, value in [
                ("2026-11-13", 0), ("2026-12-12", 33), ("2026-11-12", 55),
                ("2026-12-13", 2), ("2026-12-14", 2), ("2026-11-31", 2),
                ("2026-12-10", False), ("2026-12-09", 2**53), ("2026-12-08", -1),
                ('2026-12-07"private', 4), ([], 2),
            ]
        ]
        body = service.format_prometheus_metrics({"generatedAt": at(60)}, self.fuse)
        self.assertCountEqual([line for line in body.splitlines() if line.startswith("vps_daily_history_bytes{")], [
            'vps_daily_history_bytes{day="2026-11-13"} 0',
            'vps_daily_history_bytes{day="2026-12-12"} 33',
        ])

    def test_old_day_and_stale_samples_never_trigger_today_alerts(self):
        for changed in (dict(day="2026-12-12"), dict(lastSampleAt=at(-1)), dict(sourceStatus="stale")):
            body = service.format_prometheus_metrics({"generatedAt": at(60)}, {**self.fuse, **changed})
            self.assertNotIn("vps_daily_usage_bytes ", body)
            self.assertIn("vps_daily_history_bytes{", body)

    def test_restored_provider_counter_with_unknown_coverage_matches_metrics(self):
        self.fuse["coverage"] = "unknown"
        self.sample(0, {A: (0, 0)}, baseline=True)
        self.sample(60, {A: (1, 2)})
        today = self.usage()["today"]
        self.assertEqual(today["effectiveBytes"], 100)
        self.assertTrue(today["partial"])
        body = service.format_prometheus_metrics({"generatedAt": at(60)}, self.fuse)
        self.assertIn("vps_daily_usage_bytes 100\n", body)

    def test_advancing_fuse_cutoff_replays_the_interval_without_double_counting(self):
        self.sample(-60, {A: (0, 0)}, baseline=True)
        self.sample(60, {A: (12, 0)})
        self.fuse["lastSampleAt"] = at(20)
        first = self.usage()
        self.assertEqual(first["today"]["accounts"][0]["payloadBytes"], 2)
        self.assertEqual(first["yesterday"]["accounts"][0]["payloadBytes"], 6)
        self.assertEqual(first, self.usage())
        self.fuse["lastSampleAt"] = at(60)
        self.assertEqual(self.usage()["today"]["accounts"][0]["payloadBytes"], 6)

    def test_public_file_and_authenticated_metrics_agree(self):
        self.sample(0, {A: (0, 0), B: (0, 0)}, baseline=True)
        self.sample(60, {A: (5, 8), B: (0, 0)})
        self.path.write_text(json.dumps({**self.fuse, "secret": "private-value"}))
        output = self.root / "snapshot.json"
        token = self.root / "token"
        token.write_text("local-test")
        with service.AccountingHTTPServer(("localhost", 0), self.store, metrics_token_file=token,
                                          traffic_fuse_snapshot_file=self.path) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                with patch("accounting_store.datetime", wraps=datetime) as clock, \
                     patch.object(service, "read_systemd_service_states", return_value={}):
                    clock.now.return_value = NOW
                    self.store.write_public_snapshot(output)
                    request = Request(f"http://localhost:{server.server_port}/metrics",
                                      headers={"Authorization": "Bearer local-test"})
                    with urlopen(request, timeout=3) as response:
                        body = response.read().decode()
            finally:
                server.shutdown()
                thread.join(timeout=2)
        saved = json.loads(output.read_text())
        base = AccountingStore(self.store.path).public_snapshot(now=NOW)
        self.assertEqual(saved["dailyUsage"]["today"]["accounts"][0]["estimatedBytes"], 26)
        self.assertEqual(saved["reportWindow"], base["reportWindow"])
        self.assertEqual(saved["security"], base["security"])
        self.assertNotIn("private-value", body + output.read_text())
        for line in (
            f'vps_account_daily_estimated_bytes{{account="{A}"}} 26',
            f'vps_account_daily_payload_bytes{{account="{A}"}} 13',
            f'vps_account_daily_partial{{account="{A}"}} 0',
            f'vps_account_daily_partial{{account="{C}"}} 1',
            f'vps_account_daily_payload_bytes{{account="{B}"}} 0',
            "vps_daily_unattributed_bytes 74", "vps_daily_local_wan_bytes 97",
            "vps_daily_usage_bytes 100", 'vps_daily_history_bytes{day="2026-12-12"} 33',
        ):
            self.assertIn(line, body.splitlines())
        self.assertNotIn(f'vps_account_daily_payload_bytes{{account="{C}"}}', body)


if __name__ == "__main__":
    unittest.main()
