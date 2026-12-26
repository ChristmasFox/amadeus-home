import hashlib
import io
import importlib
import json
import os
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "collector"))
_temporary = tempfile.TemporaryDirectory(prefix="ano-test-")
_tmp = Path(_temporary.name)
os.environ.update({
    "ANO_INGEST_TOKEN_FILE": str(_tmp / "token"),
    "ANO_ARCHIVE_MARKER_FILE": str(_tmp / "marker-secret"),
    "ANO_TLS_CERT_FILE": str(_tmp / "cert"),
    "ANO_TLS_KEY_FILE": str(_tmp / "key"),
    "ANO_ARCHIVE_DIR": str(_tmp / "archive"),
    "ANO_STATE_DIR": str(_tmp / "state"),
    "ANO_TEMP_DIR": str(_tmp / "temp"),
})
collector = importlib.import_module("ano_collector")


class CollectorUnitTests(unittest.TestCase):
    def setUp(self):
        case = tempfile.TemporaryDirectory()
        self.addCleanup(case.cleanup)
        self.root = Path(case.name)
        collector.STORE = collector.storage.Store(self.root)
        patch = mock.patch.object(collector.storage, "RESERVE", 0)
        patch.start()
        self.addCleanup(patch.stop)

    def test_capture_id_rejects_path_traversal(self):
        for value in ("../outside", "%2e%2e%2foutside", "a/b", ""):
            with self.subTest(value=value), self.assertRaises(ValueError):
                collector.safe_id(value)

    def test_capture_id_accepts_simple_id(self):
        self.assertEqual(collector.safe_id("20261130T120000Z-2"), "20261130T120000Z-2")

    def test_snaplen_profile_interface_allowlist(self):
        self.assertEqual(collector.safe_interface("br-lan"), "br-lan")
        self.assertEqual("br-lan", collector.ALLOWLISTED_INTERFACE)
        with self.assertRaises(ValueError):
            collector.safe_interface("../../etc")

    def test_capture_stop_reason_is_allowlisted(self):
        for reason in ("time", "size", "hard_cap", "shutdown", "unknown"):
            self.assertEqual(collector.safe_stop_reason(reason), reason)
        with self.assertRaises(ValueError):
            collector.safe_stop_reason("arbitrary-header-value")

    def test_timestamp_requires_timezone_and_normalizes_utc(self):
        day, normalized = collector.utc_day("2026-11-30T20:10:00+08:00")
        self.assertEqual(day, "2026-11-30")
        self.assertEqual(normalized, "2026-11-30T12:10:00Z")
        with self.assertRaises(ValueError):
            collector.utc_day("2026-11-30T12:10:00")

    def test_secret_redaction_is_recursive(self):
        value = {
            "safe": "connected",
            "token": "secret-value",
            "nested": {"wifi_psk": "synthetic-password"},
            "proxy": "socks5://user:pass@example.invalid:1080",
        }
        result = collector.redact(value)
        self.assertEqual(result["safe"], "connected")
        self.assertEqual(result["token"], "<redacted>")
        self.assertEqual(result["nested"]["wifi_psk"], "<redacted>")
        self.assertNotIn("synthetic-password", repr(result))
        self.assertIn("<redacted>@", result["proxy"])

    def test_snapshot_redaction_skips_url_scan_without_scheme(self):
        with mock.patch.object(collector.re, "sub", wraps=collector.re.sub) as sub:
            self.assertEqual(collector.redact("abc123"), "abc123")
            self.assertEqual(sub.call_count, 1)
        self.assertEqual(collector.redact("token=example"), "token=<redacted>")
        self.assertEqual(collector.redact("a" * 107000), "a" * 107000)

    def test_archive_marker_fails_closed(self):
        archive = _tmp / "archive-marker-case"
        archive.mkdir()
        secret = _tmp / "marker-case-secret"
        secret.write_text("expected-marker\n", encoding="utf-8")
        (archive / ".ano-volume-id").write_text("different-marker\n", encoding="utf-8")
        with mock.patch.object(collector, "ARCHIVE", archive), mock.patch.object(collector, "MARKER_FILE", secret):
            self.assertFalse(collector.archive_marker_ok())
            (archive / ".ano-volume-id").write_text("expected-marker\n", encoding="utf-8")
            self.assertTrue(collector.archive_marker_ok())

    def test_missing_archive_mount_reports_degraded_without_fallback_writes(self):
        archive = _tmp / "archive-unmounted-case"
        archive.mkdir()
        secret = _tmp / "marker-unmounted-case"
        secret.write_text("expected-marker\n", encoding="utf-8")
        loki = _tmp / "loki-unmounted-case"
        loki.mkdir()
        with mock.patch.object(collector, "ARCHIVE", archive), \
             mock.patch.object(collector, "MARKER_FILE", secret), \
             mock.patch.object(collector, "LOKI_DATA", loki):
            report = collector.usage_report()
        self.assertEqual(report["status"], "degraded")
        self.assertFalse(report["archive_marker"])
        self.assertEqual(report["pcap_bytes"], -1)
        self.assertEqual(report["snapshot_bytes"], -1)
        self.assertEqual(list(archive.iterdir()), [])

    def test_archive_copy_enospc_removes_partial_and_never_promotes(self):
        source = _tmp / "upload-source.pcap"
        source.write_bytes(b"pcap-source")
        target = _tmp / "archive-enospc" / "pcap" / "capture.pcap"

        def write_partial_then_fail(_source, destination):
            Path(destination).write_bytes(b"partial")
            raise OSError(28, "No space left on device")

        with mock.patch.object(collector.shutil, "copyfile", side_effect=write_partial_then_fail):
            with self.assertRaises(OSError):
                collector.archive_copy_verified(
                    source,
                    target,
                    collector.hashlib.sha256(source.read_bytes()).hexdigest(),
                    source.stat().st_size,
                )

        self.assertFalse(target.exists())
        self.assertEqual(list(target.parent.iterdir()), [])

    def test_atomic_archive_write_cleans_partial_after_enospc(self):
        target = _tmp / "snapshot-enospc" / "snapshot.json"
        with mock.patch.object(collector.os, "fsync", side_effect=OSError(28, "No space left on device")):
            with self.assertRaises(OSError):
                collector.atomic_bytes(target, b"snapshot")

        self.assertFalse(target.exists())
        self.assertEqual(list(target.parent.iterdir()), [])

    def test_snapshot_diff_lists_changed_sections_without_values(self):
        previous = {"sections": {"routes_v4": {"sha256": "old"}, "dns": {"sha256": "same"}}}
        current = {
            "snapshot_id": "current",
            "captured_at": "2026-11-30T12:00:00Z",
            "previous_snapshot_id": "previous",
            "state_hash": "new-state",
            "previous_state_hash": "old-state",
            "sections": {"routes_v4": {"sha256": "new"}, "dns": {"sha256": "same"}, "system": {"sha256": "added"}},
        }
        result = collector.snapshot_diff_data(current, previous)
        self.assertEqual(result["status"], "changed")
        self.assertEqual(result["changed_sections"], ["routes_v4"])
        self.assertEqual(result["added_sections"], ["system"])
        self.assertEqual(result["removed_sections"], [])
        self.assertNotIn("data_base64", repr(result))

    def test_time_window_finds_overlapping_pcap_and_snapshot(self):
        archive = _tmp / "time-window-archive"
        pcap_dir = archive / "manifests" / "pcap"
        snapshot_dir = archive / "manifests" / "snapshots"
        pcap_dir.mkdir(parents=True)
        snapshot_dir.mkdir(parents=True)
        (pcap_dir / "capture.json").write_text(
            '{"capture_id":"capture","started_at":"2026-11-30T11:59:00Z",'
            '"ended_at":"2026-11-30T12:01:00Z","interface":"br-lan",'
            '"profile":"br-lan-all-packets-snaplen-96-v1","file_size":100,'
            '"sha256":"abc","integrity_status":"VERIFIED","retention":"ordinary",'
            '"archive_path":"pcap/capture.pcap"}', encoding="utf-8"
        )
        (snapshot_dir / "snapshot.json").write_text(
            '{"snapshot_id":"snapshot","captured_at":"2026-11-30T12:00:00Z",'
            '"sha256":"def","integrity_status":"VERIFIED","archive_path":"snapshots/snapshot.json"}',
            encoding="utf-8",
        )
        with collector.STORE.db() as db:
            for kind, name, size in [("pcap", "capture", 100), ("snapshots", "snapshot", 10)]:
                raw = (archive / "manifests" / kind / (name + ".json")).read_text()
                db.execute("INSERT INTO items VALUES (?,?,?,0,?,NULL,NULL)", (kind, name, size, raw))
        with mock.patch.object(collector, "ARCHIVE", None):
            result = collector.find_time_window("2026-11-30T12:00:00Z", "2026-11-30T12:00:30Z")
        self.assertEqual([item["capture_id"] for item in result["pcaps"]], ["capture"])
        self.assertEqual([item["snapshot_id"] for item in result["snapshots"]], ["snapshot"])
        self.assertEqual(result["logs"]["loki_query"], '{device="immortalwrt"}')

    def test_time_window_requires_ordered_timezone_aware_values(self):
        with self.assertRaises(ValueError):
            collector.find_time_window("2026-11-30T12:00:00", "2026-11-30T13:00:00Z")
        with self.assertRaises(ValueError):
            collector.find_time_window("2026-11-30T13:00:00Z", "2026-11-30T12:00:00Z")

    def test_retention_sweep_removes_expired_ordinary_but_keeps_pinned(self):
        archive = _tmp / "retention-archive"
        marker = _tmp / "retention-marker-secret"
        marker.write_text("expected\n", encoding="utf-8")
        archive.mkdir()
        (archive / ".ano-volume-id").write_text("expected\n", encoding="utf-8")
        pcap_root = archive / "pcap"
        manifest_root = archive / "manifests" / "pcap"
        pcap_root.mkdir(parents=True)
        manifest_root.mkdir(parents=True)
        expired = pcap_root / "expired.pcap"
        expired.write_bytes(b"expired")
        pinned = pcap_root / "pinned.pcap"
        pinned.write_bytes(b"pinned")
        now = collector.datetime.now(collector.timezone.utc)
        old = (now - collector.timedelta(days=10)).isoformat().replace("+00:00", "Z")
        future = (now + collector.timedelta(days=20)).isoformat().replace("+00:00", "Z")
        (manifest_root / "expired.json").write_text(
            json.dumps({"file_size": 7, "capture_id": "expired", "started_at": old, "archive_path": "pcap/expired.pcap", "retention": "ordinary"}),
            encoding="utf-8",
        )
        (manifest_root / "pinned.json").write_text(
            json.dumps({"file_size": 6, "capture_id": "pinned", "started_at": old, "pinned_until": future, "archive_path": "pcap/pinned.pcap", "retention": "pinned"}),
            encoding="utf-8",
        )
        with mock.patch.object(collector, "ARCHIVE", archive), mock.patch.object(collector, "MARKER_FILE", marker):
            (archive / "manifests/snapshots").mkdir()
            collector.STORE.index_archive(archive)
            collector.STORE.update(indexed="yes")
            result = collector.retention_sweep()
        self.assertEqual(result["removed"]["pcap"], 1)
        self.assertFalse(expired.exists())
        self.assertTrue(pinned.exists())


    def upload(self, key="sample", data=None):
        now = collector.datetime.now(collector.timezone.utc).isoformat()
        handler = object.__new__(collector.Handler)
        handler._authorized = lambda: True
        handler._json = mock.Mock()
        kind = "snapshot" if data else "pcap"
        raw = json.dumps(data).encode() if data else bytes.fromhex("d4c3b2a1") + bytes(20)
        handler.path = f"/v1/{kind}/{key}"
        handler.rfile = io.BytesIO(raw)
        handler.headers = {
            "Content-Length": str(len(raw)), "X-ANO-Source-Size": str(len(raw)),
            "X-ANO-SHA256": hashlib.sha256(raw).hexdigest(), "X-ANO-Interface": "br-lan",
            "X-ANO-Started-At": now, "X-ANO-Snaplen": "96",
            "X-ANO-Profile": "br-lan-all-packets-snaplen-96-v1",
        }
        handler.do_PUT()
        return handler._json.call_args[0][0]

    def test_no_avalon_io_for_health_upload_stats_and_dedup(self):
        with mock.patch.object(collector, "ARCHIVE", None):
            self.assertEqual(self.upload(), 201)
            collector.STORE = collector.storage.Store(self.root)
            self.assertEqual(self.upload(), 200)
            self.assertEqual(collector.usage_report()["pending_pcap_bytes"], 24)
            handler = object.__new__(collector.Handler)
            handler.path = "/healthz"
            handler._json = mock.Mock()
            handler.do_GET()
            self.assertEqual(handler._json.call_args[0][0], 200)
            with mock.patch.object(collector.storage, "LIMIT", 24):
                self.assertEqual(self.upload("full"), 503)
                self.assertEqual(self.upload(), 200)

    def test_index_import_catches_up_without_reopening_known_files(self):
        archive = self.root / "cold"
        folder = archive / "manifests/pcap"
        folder.mkdir(parents=True)
        (archive / "manifests/snapshots").mkdir()
        def add(key):
            (folder / (key + ".json")).write_text(json.dumps(dict(capture_id=key, file_size=12)))
        add("old")
        add("keep")
        collector.STORE.index_archive(archive)
        self.assertEqual(self.upload(), 201)
        (folder / "old.json").unlink()
        (folder / "keep.json").write_text("not read during incremental sync")
        add("late")
        collector.STORE.index_archive(archive, incremental=True)
        self.assertEqual(collector.STORE.usage(), {(0, "pcap"): 24, (1, "pcap"): 24})
        self.assertIsNone(collector.STORE.lookup("pcap", "old"))
        self.assertTrue(collector.STORE.lookup("pcap", "late"))

    def test_collision_does_not_discard_ssd_copy(self):
        archive = self.root / "cold"
        self.assertEqual(self.upload(), 201)
        row = collector.STORE.lookup("pcap", "sample")
        rel = json.loads(row["manifest"])["archive_path"]
        target = archive / rel
        target.parent.mkdir(parents=True)
        target.write_bytes(b"existing")
        with self.assertRaisesRegex(ValueError, "collision"):
            collector.STORE.flush(archive, lambda: True, collector.archive_copy_verified, collector.atomic_json)
        self.assertEqual(collector.STORE.queued_bytes(), 24)
        self.assertTrue((collector.STORE.queue / rel).is_file())
        self.assertEqual(target.read_bytes(), b"existing")

    def test_daily_batch_restart_failure_and_retry(self):
        archive = self.root / "volume"
        for kind in collector.storage.KINDS:
            (archive / "manifests" / kind).mkdir(parents=True)
        secret = self.root / "marker"
        secret.write_text("expected")
        marker = archive / ".ano-volume-id"
        marker.write_text("expected")
        clock = collector.datetime.now(collector.storage.SHANGHAI).replace(hour=2, minute=59, second=0)
        tick = collector.timedelta(minutes=1)
        with mock.patch.object(collector, "ARCHIVE", archive), mock.patch.object(collector, "MARKER_FILE", secret):
            self.assertEqual(collector.archive_batch(clock)["status"], "indexed")
            self.assertEqual(self.upload(), 201)
            snap = dict(schema_version=1, source_device="immortalwrt", captured_at=clock.isoformat(),
                        trigger="scheduled", collector_version="test", snapshot_id="first", sections={})
            self.assertEqual(self.upload("first", snap), 201)
            self.assertEqual(collector.archive_batch(clock)["status"], "not_due")
            marker.write_text("wrong")
            with self.assertRaises(ValueError):
                collector.archive_batch(clock + tick)
            self.assertFalse((archive / "pcap").exists())
            collector.STORE = collector.storage.Store(self.root)
            marker.write_text("expected")
            self.assertEqual(collector.archive_batch(clock + tick)["status"], "not_due")
            with mock.patch.object(collector, "atomic_json", side_effect=OSError("disk full")):
                with self.assertRaises(OSError):
                    collector.archive_batch(clock + tick, force=True)
            self.assertEqual(collector.usage_report()["pending_pcap_bytes"], 24)
            self.assertEqual(collector.archive_batch(clock + tick, force=True)["copied"], 2)
            self.assertEqual(collector.usage_report()["pcap_bytes"], 24)
            self.assertEqual(collector.usage_report()["pending_pcap_bytes"], 0)
            self.assertFalse(list(collector.STORE.queue.rglob("*.pcap")))
            self.assertTrue((archive / "indexes/snapshot-diffs/first.json").is_file())
            with mock.patch.object(collector, "ARCHIVE", None):
                self.assertEqual(self.upload(), 200)
                snap.update(snapshot_id="second", previous_snapshot_id="first")
                self.assertEqual(self.upload("second", snap), 201)
                row = collector.STORE.lookup("snapshots", "second")
                self.assertEqual(json.loads(row["diff"])["status"], "unchanged")


if __name__ == "__main__":
    unittest.main()
