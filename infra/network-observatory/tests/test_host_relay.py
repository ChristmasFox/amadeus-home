import importlib.util
from pathlib import Path
from datetime import datetime
from zoneinfo import ZoneInfo
import unittest


RELAY_PATH = Path(__file__).resolve().parents[1] / "host" / "syslog-relay.py"
SPEC = importlib.util.spec_from_file_location("ano_host_relay", RELAY_PATH)
relay = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(relay)


class HostRelayTests(unittest.TestCase):
    def test_exact_router_source_only(self):
        self.assertTrue(relay.is_router_source("192.0.2.2", "192.0.2.2"))
        self.assertFalse(relay.is_router_source("192.0.2.3", "192.0.2.2"))
        self.assertFalse(relay.is_router_source("not-an-ip", "192.0.2.2"))

    def test_ipv4_mapped_ipv6_peer(self):
        self.assertTrue(relay.is_router_source("::ffff:192.0.2.2", "192.0.2.2"))

    def test_rfc3164_local_timestamp_becomes_explicit_shanghai_offset(self):
        now = datetime(2026, 11, 30, 19, 0, 0, tzinfo=ZoneInfo("Asia/Shanghai"))
        normalized = relay.normalize_rfc3164(
            b"<14>Nov 30 18:59:58 OpenWrt ano-smoke: synthetic event", now
        )
        self.assertEqual(
            normalized,
            b"<14>1 2026-11-30T18:59:58+08:00 immortalwrt router - - - severity=info OpenWrt ano-smoke: synthetic event",
        )

    def test_rfc3164_normalizer_rejects_unparseable_input(self):
        self.assertIsNone(relay.normalize_rfc3164(b"not-a-syslog-message"))


if __name__ == "__main__":
    unittest.main()
