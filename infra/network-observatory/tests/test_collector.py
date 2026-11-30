import importlib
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


if __name__ == "__main__":
    unittest.main()
