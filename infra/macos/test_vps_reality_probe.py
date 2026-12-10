import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import MagicMock, patch


spec = importlib.util.spec_from_file_location('vps_reality_probe', Path(__file__).with_name('vps-reality-probe.py'))
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)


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
            probe.push(True, True, 123)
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
