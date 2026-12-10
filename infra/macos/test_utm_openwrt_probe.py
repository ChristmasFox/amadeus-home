import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


PATH = Path(__file__).with_name("utm-openwrt-probe.py")
SPEC = importlib.util.spec_from_file_location("utm_openwrt_probe", PATH)
probe = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(probe)


class NotificationHelperTests(unittest.TestCase):
    def test_helper_uses_current_main_checkout(self):
        self.assertEqual(
            probe.NOTIFY_HELPER,
            Path.home() / "future-gadget-lab/amadeus-home/scripts/notify-owner.sh",
        )

    def test_missing_helper_is_reported_without_changing_pending_events(self):
        with tempfile.TemporaryDirectory() as root:
            outbox = Path(root)
            event = outbox / "pending.json"
            event.write_text('{"eventKey":"test"}')
            with patch.object(probe, "NOTIFY_HELPER", outbox / "missing"), patch.object(probe, "OUTBOX", outbox), patch.object(probe, "log") as log:
                probe.deliver_notifications()
            self.assertEqual(event.read_text(), '{"eventKey":"test"}')
            self.assertTrue(log.called)


if __name__ == "__main__":
    unittest.main()
