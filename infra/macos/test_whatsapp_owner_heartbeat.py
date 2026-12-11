import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("heartbeat", Path(__file__).with_name("whatsapp-owner-heartbeat.py"))
heartbeat = importlib.util.module_from_spec(spec)
spec.loader.exec_module(heartbeat)
EXAMPLE_URL = "https://hc-ping.com/00000000-0000-4000-8000-000000000000"


class PingTests(unittest.TestCase):
    def test_unhealthy_or_preview_never_calls_the_provider(self):
        for state, ping, expected in (
            ("check_unavailable", True, 1),
            ("account_unavailable", True, 1),
            ("outbox_stalled", True, 1),
            ("healthy", False, 0),
        ):
            with self.subTest(state=state, ping=ping), \
                 patch.object(heartbeat, "check_health", return_value=state), \
                 patch.object(heartbeat, "read_ping_url") as secret, \
                 patch.object(heartbeat, "send_ping") as send, \
                 contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(heartbeat.run_check(ping), expected)
                secret.assert_not_called()
                send.assert_not_called()

    def test_healthy_tick_sends_one_ping_and_does_not_print_secret(self):
        log = io.StringIO()
        with patch.object(heartbeat, "check_health", return_value="healthy"), \
             patch.object(heartbeat, "read_ping_url", return_value=EXAMPLE_URL), \
             patch.object(heartbeat, "send_ping", return_value=True) as send, \
             contextlib.redirect_stdout(log):
            self.assertEqual(heartbeat.run_check(ping=True), 0)
        send.assert_called_once_with(EXAMPLE_URL)
        self.assertNotIn(EXAMPLE_URL, log.getvalue())

    def test_ping_url_file_must_be_private_and_point_to_one_check(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "ping-url"
            path.write_text(EXAMPLE_URL + "\n")
            path.chmod(0o600)
            self.assertEqual(heartbeat.read_ping_url(path), EXAMPLE_URL)
            path.chmod(0o644)
            with self.assertRaises(ValueError):
                heartbeat.read_ping_url(path)
            path.chmod(0o600)
            path.write_text(EXAMPLE_URL + "/fail")
            with self.assertRaises(ValueError):
                heartbeat.read_ping_url(path)
            link = path.with_name("link")
            link.symlink_to(path)
            with self.assertRaises(OSError):
                heartbeat.read_ping_url(link)


@unittest.skipUnless(shutil.which("node"), "Node is required for the gateway collector")
class CollectorTests(unittest.TestCase):
    def test_uses_the_owner_account_and_detects_stalled_messages(self):
        mock_reads = r"""
const fixture = JSON.parse(process.env.TEST_HEARTBEAT_FIXTURE);
require('node:child_process').execFileSync = (_, args) => {
  if (args[1] === 'config' && args[2] === 'get') return JSON.stringify(fixture.entry);
  if (args[1] === 'channels' && args[2] === 'status') return JSON.stringify(fixture.status);
  throw new Error('unexpected command');
};
"""
        ready = {"linked": True, "running": True, "connected": True}
        with tempfile.TemporaryDirectory() as tmp:
            outbox = Path(tmp) / "outbox"
            outbox.mkdir()
            pending = outbox / "event.gateway-owned.pending.json"
            pending.touch()
            for connected, age, enabled, expected in (
                (True, 1, True, "healthy"),
                (False, 1, True, "account_unavailable"),
                (True, 310, True, "outbox_stalled"),
                (True, 1, False, "disabled"),
            ):
                with self.subTest(expected=expected):
                    now = time.time()
                    os.utime(pending, (now - age, now - age))
                    fixture_data = {
                        "entry": {"enabled": True, "config": {
                            "ownerWhatsappAccountId": "owner",
                            "ownerNotificationDeliveryEnabled": enabled,
                            "notificationOutboxDir": str(outbox),
                        }},
                        "status": {"channelAccounts": {"whatsapp": [
                            {"accountId": "other", **ready},
                            {"accountId": "owner", **ready, "connected": connected},
                        ]}},
                    }
                    env = dict(os.environ, TEST_HEARTBEAT_FIXTURE=json.dumps(fixture_data),
                               OWNER_WHATSAPP_ACCOUNT_ID="other")
                    result = subprocess.run(
                        ["node", "-e", mock_reads + "\n" + heartbeat.READ_HEALTH], env=env,
                        capture_output=True, text=True, check=True, timeout=5,
                    )
                    self.assertEqual(result.stdout.strip(), expected)


if __name__ == "__main__":
    unittest.main()
