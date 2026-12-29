import json
import logging
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import patch

import alert_bridge as bridge
from test_alert_bridge import SAMPLE_WEBHOOK_PAYLOAD


class ReminderTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.outbox = Path(self.temp.name) / 'outbox'
        self.outbox.mkdir()
        self.state = Path(self.temp.name) / 'state'
        self.store = bridge.ReminderStore(str(self.state), str(self.outbox))
        self.event = bridge.build_outbox_events(SAMPLE_WEBHOOK_PAYLOAD)[0]
        self.incident = self.event['idempotencyKey']

    def tearDown(self):
        self.store.close()
        self.temp.cleanup()

    def observe(self, alertname='VPSServiceDown'):
        self.store.observe(self.incident, 'firing', self.event, alertname, 100)

    def mark_sent(self, key):
        pending = self.outbox / f'{key}.pending.json'
        sent = self.outbox / f'{key}.sent.json'
        if pending.exists():
            pending.rename(sent)
        else:
            sent.write_text('{}')

    def dispatch(self, event):
        return bridge.deliver_to_dir(event, str(self.outbox))

    def test_memory_impact_survives_reminder(self):
        labels = dict(alertname="ScheduledJobFailed", subsystem="lab-memory", job="LabMemory-index", severity="warning")
        alert = dict(SAMPLE_WEBHOOK_PAYLOAD["alerts"][0], labels=labels)
        self.event = bridge.build_outbox_events({"status":"firing", "alerts":[alert]})[0]
        self.observe("ScheduledJobFailed")
        self.mark_sent(self.incident)
        self.store.due(self.dispatch, 100 + bridge.DEFAULT_REPEAT_SECONDS)
        reminder = json.loads(next(self.outbox.glob("*.pending.json")).read_text())
        self.assertIn("红莉栖的记忆同步异常（持续故障提醒）", reminder["headline"])
        self.assertIn("自然联想和主动冒泡", reminder["summary"])

    def test_repeats_after_interval_and_waits_for_previous_delivery(self):
        self.observe()
        interval = bridge.DEFAULT_REPEAT_SECONDS
        self.mark_sent(self.incident)
        self.store.due(self.dispatch, 100 + interval - 1)
        self.assertEqual(list(self.outbox.glob('*.pending.json')), [])
        self.store.due(self.dispatch, 100 + interval)
        pending = list(self.outbox.glob('*.pending.json'))
        self.assertEqual(len(pending), 1)
        reminder = json.loads(pending[0].read_text())
        self.assertEqual(reminder['headline'], 'Amadeus · 世界线档案 · 🔁 Avalon 剩余空间告急（持续故障提醒）')
        self.assertEqual(reminder['summary'], self.event['summary'])
        self.assertNotEqual(reminder['idempotencyKey'], self.incident)
        self.store.due(self.dispatch, 100 + interval * 4)
        self.assertEqual(len(list(self.outbox.glob('*.pending.json'))), 1)
        self.mark_sent(reminder['idempotencyKey'])
        self.store.due(self.dispatch, 100 + interval * 4)
        self.assertEqual(len(list(self.outbox.glob('*.pending.json'))), 0)
        self.store.due(self.dispatch, 100 + interval * 5)
        self.assertEqual(len(list(self.outbox.glob('*.pending.json'))), 1)

    def test_initial_late_delivery_does_not_trigger_immediate_repeat(self):
        self.observe()
        interval = bridge.DEFAULT_REPEAT_SECONDS
        self.store.due(self.dispatch, 100 + interval)
        self.mark_sent(self.incident)
        self.store.due(self.dispatch, 100 + interval * 2)
        self.assertEqual(list(self.outbox.glob('*.pending.json')), [])
        self.store.due(self.dispatch, 100 + interval * 3)
        self.assertEqual(len(list(self.outbox.glob('*.pending.json'))), 1)

    def test_late_worker_does_not_send_again_at_the_old_boundary(self):
        self.observe()
        self.mark_sent(self.incident)
        interval = bridge.DEFAULT_REPEAT_SECONDS
        late = 100 + interval * 2 - 1
        self.store.due(self.dispatch, late)
        pending = next(self.outbox.glob('*.pending.json'))
        self.mark_sent(json.loads(pending.read_text())['idempotencyKey'])
        self.store.due(self.dispatch, 100 + interval * 2)
        self.assertEqual(list(self.outbox.glob('*.pending.json')), [])
        self.store.due(self.dispatch, late + interval)
        self.assertEqual(len(list(self.outbox.glob('*.pending.json'))), 1)

    def test_restart_and_failed_state_write_do_not_duplicate(self):
        self.observe()
        self.mark_sent(self.incident)
        with patch.object(self.store, '_write', side_effect=OSError('simulated crash')):
            with self.assertRaises(OSError):
                self.store.due(self.dispatch, 100 + bridge.DEFAULT_REPEAT_SECONDS)
        self.store.close()
        self.store = bridge.ReminderStore(str(self.state), str(self.outbox))
        self.store.due(self.dispatch, 100 + bridge.DEFAULT_REPEAT_SECONDS)
        self.assertEqual(len(list(self.outbox.glob('*.pending.json'))), 1)

    def test_resolved_tombstone_blocks_delayed_firing(self):
        self.observe()
        self.store.observe(self.incident, 'resolved', self.event, 'VPSServiceDown', 200)
        self.assertFalse(self.store.observe(self.incident, 'firing', self.event, 'VPSServiceDown', 300))
        self.mark_sent(self.incident)
        self.store.due(self.dispatch, 100 + 2 * bridge.DEFAULT_REPEAT_SECONDS)
        self.assertEqual(list(self.outbox.glob('*.pending.json')), [])

    def test_reality_issues_repeat_independently_until_resolved(self):
        alerts = {}
        for name in ('VPSRealitySwitchError', 'VPSRealityNoticePending'):
            alert = {'labels': {'alertname': name, 'severity': 'warning'}, 'fingerprint': name,
                     'startsAt': '2026-12-14T06:00:00Z'}
            event, = bridge.build_outbox_events({'status': 'firing', 'alerts': [alert]})
            key = event['idempotencyKey']
            self.store.observe(key, 'firing', event, name, 100)
            self.mark_sent(key)
            alerts[name] = (key, event)
        self.store.due(self.dispatch, 100 + 4 * 3600 - 1)
        self.assertEqual(list(self.outbox.glob('*.pending.json')), [])
        name = 'VPSRealityNoticePending'
        key, event = alerts[name]
        self.store.observe(key, 'resolved', event, name, 100 + 4 * 3600 - 1)
        self.store.due(self.dispatch, 100 + 4 * 3600)
        reminder, = self.outbox.glob('*.pending.json')
        self.assertIn('VPS Reality 主备切换持续异常', json.loads(reminder.read_text())['headline'])

    def test_disk_alert_uses_existing_thirty_day_policy(self):
        self.observe('M204AvalonDiskLow')
        self.mark_sent(self.incident)
        self.store.due(self.dispatch, 100 + bridge.DEFAULT_REPEAT_SECONDS)
        self.assertEqual(list(self.outbox.glob('*.pending.json')), [])
        self.store.due(self.dispatch, 100 + 720 * 3600)
        self.assertEqual(len(list(self.outbox.glob('*.pending.json'))), 1)

    def test_reminder_intervals_match_grafana_policy(self):
        policy = (Path(__file__).resolve().parents[1] / 'grafana/provisioning/alerting/policies.yaml').read_text()
        self.assertIn(f'repeat_interval: {bridge.DEFAULT_REPEAT_SECONDS // 3600}h', policy)
        self.assertIn(f'repeat_interval: {bridge.REPEAT_SECONDS_BY_ALERT["M204AvalonDiskLow"] // 3600}h', policy)

    def test_only_one_bridge_owns_reminder_state(self):
        with self.assertRaises(RuntimeError):
            bridge.ReminderStore(str(self.state), str(self.outbox))

    def test_one_corrupt_incident_does_not_block_other_reminders(self):
        self.observe()
        self.mark_sent(self.incident)
        (self.state / ('0' * 40 + '.json')).write_text('{invalid')
        logger = logging.getLogger('reminder-test')
        with self.assertLogs(logger, level='ERROR'):
            self.store.due(self.dispatch, 100 + bridge.DEFAULT_REPEAT_SECONDS, logger)
        self.assertEqual(len(list(self.outbox.glob('*.pending.json'))), 1)

    def test_gateway_custody_blocks_another_reminder(self):
        self.observe()
        self.mark_sent(self.incident)
        (self.outbox / f'{self.incident}.gateway-owned.pending.json').write_text('{}')
        self.store.due(self.dispatch, 100 + bridge.DEFAULT_REPEAT_SECONDS)
        self.assertEqual(len(list(self.outbox.glob('*.pending.json'))), 1)


class WebhookReminderTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.outbox = Path(tmp.name) / 'outbox'
        self.cfg = bridge.BridgeConfig(bind=socket.gethostbyname('localhost'), port=0,
                                      outbox_dir=str(self.outbox), reminder_state_dir=str(Path(tmp.name) / 'state'))
        self.server = bridge.AlertBridgeServer(self.cfg)
        self.addCleanup(lambda: self.server.server_close())

    def post(self, name, fingerprint, start, end=None):
        status = 'resolved' if end else 'firing'
        alert = {'labels': {'alertname': name, 'job': 'integrations/blackbox/emby_public'},
                 'fingerprint': fingerprint, 'startsAt': start, 'endsAt': end}
        event, = bridge.build_outbox_events({'status': status, 'alerts': [alert]})
        return self.server.process_alert(alert, event, status)

    def acknowledge(self):
        for f in self.outbox.glob('*.pending.json'):
            f.rename(f.with_suffix('').with_suffix('.sent.json'))

    def restart(self):
        self.server.server_close()
        self.server = bridge.AlertBridgeServer(self.cfg)

    def test_shifted_recovery_cancels_old_incident_and_rejects_late_replays(self):
        name = 'BlackboxProbeFailed'
        first = '2026-01-01T03:23:50Z'
        end = '2026-01-01T03:53:50Z'
        self.assertTrue(self.post(name, 'emby', first))
        self.assertTrue(self.post(name, 'other-probe', first))
        self.assertTrue(self.post(name, 'emby', '2026-01-01T03:52:50Z', end))
        self.acknowledge()
        self.restart()
        self.assertFalse(self.post(name, 'emby', '2026-01-01T11:35:50+08:00'))
        self.server.reminders.due(self.server.dispatch_event, bridge.time.time() + 15000)
        reminder, = self.outbox.glob('*.pending.json')
        other = bridge.compute_idempotency_key(bridge.build_event_key('other-probe', 'firing', first))
        self.assertIn(other, json.loads(reminder.read_text())['eventKey'])
        self.assertTrue(self.post(name, 'emby', '2026-01-01T03:56:50Z'))
        self.assertFalse(self.post(name, 'emby', first, end))
        self.acknowledge()
        self.restart()
        self.server.reminders.due(self.server.dispatch_event, bridge.time.time() + 15000)
        self.assertEqual(len(list(self.outbox.glob('*.pending.json'))), 1)

    def test_new_start_supersedes_previous_timer_for_the_same_fingerprint(self):
        name = 'BlackboxProbeFailed'
        for start in ('2026-01-01T02:00:00Z', '2026-01-01T03:00:00Z'):
            self.assertTrue(self.post(name, 'emby', start))
        self.acknowledge()
        self.restart()
        self.server.reminders.due(self.server.dispatch_event, bridge.time.time() + 15000)
        reminder, = self.outbox.glob('*.pending.json')
        newer = bridge.compute_idempotency_key(bridge.build_event_key('emby', 'firing', '2026-01-01T03:00:00Z'))
        self.assertIn(newer, json.loads(reminder.read_text())['eventKey'])

    def test_one_vps_warning_per_shanghai_day_across_restarts_and_no_timer(self):
        name = 'VpsDailyUsageWarn'
        start = '2026-01-01T12:27:30Z'
        midnight = bridge.event_time('2026-01-01T16:00:00Z').timestamp()
        with patch.object(bridge.time, 'time', return_value=midnight - 1):
            self.assertTrue(self.post(name, 'traffic', start))
            first, = self.outbox.glob('*.pending.json')
            self.assertIn('达到预警线', json.loads(first.read_text())['headline'])
            self.acknowledge()
            self.restart()
            self.assertFalse(self.post(name, 'traffic', '2026-01-01T14:41:30Z'))
            self.assertFalse(self.post(name, 'traffic', 'invalid'))
        self.server.reminders.due(self.server.dispatch_event, midnight + 15000)
        self.assertFalse(list(self.outbox.glob('*.pending.json')))
        with patch.object(bridge.time, 'time', return_value=midnight + 15000):
            self.assertFalse(self.post(name, 'traffic', start))
            self.assertTrue(self.post(name, 'traffic', '2026-01-01T14:41:30Z', '2026-01-01T16:01:30Z'))
            self.assertTrue(self.post(name, 'traffic', '2026-01-01T17:00:00Z'))
            self.assertTrue(self.post('VpsDailyUsageFuse', 'protection', '2026-01-01T18:00:00Z'))
            self.acknowledge()
            self.server.reminders.due(self.server.dispatch_event, midnight + 30000)
            protection, = self.outbox.glob('*.pending.json')
            self.assertIn('达到熔断线', json.loads(protection.read_text())['headline'])

    def test_webhook_retries_restart_recovery_and_new_incident(self):
        with tempfile.TemporaryDirectory() as tmp:
            outbox = Path(tmp) / 'outbox'
            state = Path(tmp) / 'state'
            cfg = bridge.BridgeConfig(bind=socket.gethostbyname('localhost'), port=0, outbox_dir=str(outbox),
                                      reminder_state_dir=str(state))
            server = bridge.AlertBridgeServer(cfg)
            payload = json.loads(json.dumps(SAMPLE_WEBHOOK_PAYLOAD))
            alert = payload['alerts'][0]
            alert['labels']['alertname'] = 'VPSServiceDown'
            event = bridge.build_outbox_events(payload)[0]
            try:
                with patch.object(bridge.time, 'time', return_value=100):
                    self.assertTrue(server.process_alert(alert, event, 'firing'))
                    self.assertFalse(server.process_alert(alert, event, 'firing'))
                (outbox / (event['idempotencyKey'] + '.pending.json')).rename(
                    outbox / (event['idempotencyKey'] + '.sent.json'))
                server.reminders.due(server.dispatch_event, 100 + bridge.DEFAULT_REPEAT_SECONDS)
                self.assertEqual(len(list(outbox.glob('*.pending.json'))), 1)
            finally:
                server.server_close()
            server = bridge.AlertBridgeServer(cfg)
            try:
                resolved = json.loads(json.dumps(payload))
                resolved['status'] = resolved['alerts'][0]['status'] = 'resolved'
                resolved_event = bridge.build_outbox_events(resolved)[0]
                self.assertTrue(server.process_alert(resolved['alerts'][0], resolved_event, 'resolved'))
                self.assertFalse(server.process_alert(alert, event, 'firing'))
                alert['startsAt'] = '2026-12-09T04:00:00Z'
                new_event = bridge.build_outbox_events(payload)[0]
                self.assertTrue(server.process_alert(alert, new_event, 'firing'))
            finally:
                server.server_close()


if __name__ == '__main__':
    unittest.main()
