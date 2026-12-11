import importlib.util
import json
import sys
import tempfile
import threading
from pathlib import Path
import unittest
from unittest.mock import MagicMock, Mock, patch


spec = importlib.util.spec_from_file_location('vps_reality_probe', Path(__file__).with_name('vps-reality-probe.py'))
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)


class ProbeRetryTests(unittest.TestCase):
    def test_a_healthy_probe_runs_only_once(self):
        check = Mock(return_value=True)
        self.assertEqual(probe.run_probe(check), (True, 0))
        check.assert_called_once_with()

    def test_stops_at_first_success_after_network_and_response_failures(self):
        check = Mock(side_effect=[TimeoutError(), False, True])
        self.assertEqual(probe.run_probe(check), (True, 2))
        self.assertEqual(check.call_count, 3)

    def test_three_failures_exhaust_the_round(self):
        check = Mock(side_effect=[False, ConnectionError(), False, True])
        self.assertEqual(probe.run_probe(check), (False, 3))
        self.assertEqual(check.call_count, 3)

    def test_publishes_confirmed_failure_without_waiting_for_other_probe(self):
        subscription_published = threading.Event()
        checks = []

        def reality():
            self.assertTrue(subscription_published.wait(timeout=3))
            return True

        def publish(lines):
            checks.append(lines)
            if any('probe="subscription"} 3' in line for line in lines):
                subscription_published.set()

        with tempfile.TemporaryDirectory() as root, \
             patch.object(probe, 'STATE', Path(root)), \
             patch.object(sys, 'argv', ['probe', '--push', '--apply']), \
             patch.object(probe, 'load_node', return_value={}), \
             patch.object(probe, 'probe', side_effect=lambda _: reality()), \
             patch.object(probe, 'probe_subscription', return_value=False) as subscription, \
             patch.object(probe, 'push', side_effect=publish):
            self.assertEqual(probe.main(), 1)
        self.assertEqual(subscription.call_count, 3)
        self.assertEqual(len(checks), 2)
        self.assertIn('m204_vps_probe_failed_attempts{job="vps-reality",probe="subscription"} 3', checks[0])
        self.assertNotIn('timestamp_seconds', '\n'.join(checks[0]))
        self.assertIn('timestamp_seconds', '\n'.join(checks[1]))


class SubscriptionProbeTests(unittest.TestCase):
    def test_checks_private_subscription_without_putting_url_in_metrics(self):
        fake_url = 'https://sub.nyannyan.top/synthetic-path/clash.yaml'
        response = MagicMock(status=200)
        response.read.return_value = b'proxies:\n  - type: vless\n'
        connection = MagicMock()
        connection.getresponse.return_value = response
        with patch.object(probe.subprocess, 'check_output', return_value=json.dumps([fake_url]).encode()), \
             patch.object(probe.http.client, 'HTTPSConnection', return_value=connection):
            self.assertTrue(probe.probe_subscription())
        self.assertEqual(connection.request.call_args.args[0], 'GET')
        with patch.object(probe.subprocess, 'run') as run:
            probe.push(probe.probe_metrics("subscription", True, 0))
        body = run.call_args.kwargs['input']
        self.assertNotIn('synthetic-path', body)
        self.assertIn('m204_vps_subscription_probe_success{job="vps-reality"} 1', body)

    def test_rejects_wrong_or_ambiguous_subscription(self):
        for urls in (['https://other.example/synthetic'],
                     ['https://sub.nyannyan.top/a', 'https://sub.nyannyan.top/b'],
                     ['https://user:pass@sub.nyannyan.top/a']):
            with self.subTest(count=len(urls)), \
                 patch.object(probe.subprocess, 'check_output', return_value=json.dumps(urls).encode()), \
                 patch.object(probe.http.client, 'HTTPSConnection') as connection:
                with self.assertRaises(ValueError):
                    probe.probe_subscription()
                connection.assert_not_called()

    def test_non_subscription_response_fails(self):
        url = 'https://sub.nyannyan.top/synthetic'
        response = MagicMock(status=200)
        response.read.return_value = b'<html>sign in</html>'
        connection = MagicMock()
        connection.getresponse.return_value = response
        with patch.object(probe.subprocess, 'check_output', return_value=json.dumps([url]).encode()), \
             patch.object(probe.http.client, 'HTTPSConnection', return_value=connection):
            self.assertFalse(probe.probe_subscription())


if __name__ == '__main__':
    unittest.main()
