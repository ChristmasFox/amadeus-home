import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import vps_reality_failover as fo


class Controller:
    def __init__(self, selected=0, good=(1, 2, 3), reject=()):
        self.nodes = ('p', 'a', 'b', 't')
        self.slot, self.good, self.reject = selected, set(good), reject
        self.writes, self.health = [], []

    def selected(self):
        return self.slot

    def check(self, slot):
        self.health.append(slot)
        if slot is None:
            return self.slot in self.good and self.slot not in self.reject
        return slot in self.good

    def select(self, source, target):
        assert self.slot == source
        self.writes.append(target)
        self.slot = target


class PolicyTest(unittest.TestCase):
    def test_beta_name_is_preserved_by_controller(self):
        with patch.object(fo.subprocess, 'check_output', return_value=b'"secret"'):
            api = fo.Controller(Path('unused'), 'p-Reality')
        group = {'type': 'Selector', 'all': ['p-Reality', 'p-Reality-β'], 'now': 'p-Reality-β'}
        with patch.object(api, 'request', return_value=group):
            self.assertEqual(api.selected(), 1)
            group['all'].append('p-TLS')
            with self.assertRaises(ValueError):
                api.selected()

    def test_three_node_group_accepts_tls_only_in_last_position(self):
        for order, valid in [(['p-Reality', 'p-Reality-β', 'p-TLS'], True),
                             (['p-Reality', 'p-TLS', 'p-Reality-β'], False)]:
            with patch.object(fo.subprocess, 'check_output', return_value=b'"secret"'):
                api = fo.Controller(Path('unused'), 'p-Reality')
            group = {'type': 'Selector', 'all': order, 'now': 'p-TLS'}
            with patch.object(api, 'request', return_value=group):
                if valid:
                    self.assertEqual(api.selected(), 2)
                else:
                    with self.assertRaises(ValueError):
                        api.selected()

    def test_tls_is_last_resort_and_keeps_its_metric_id(self):
        api = Controller(good=[2])
        api.nodes = ('p-Reality', 'p-Reality-β', 'p-TLS')
        notes = []
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'state.json'
            metrics = fo.run(path, lambda: api, (False, 3), 300, deliver=notes.extend)
            self.assertEqual(api.health, [1, 2, None])
            self.assertTrue(metrics[0].endswith(' 3'))
            self.assertIn('TLS/WebSocket', notes[0]['summary'])
            self.assertIn('仅支持 TCP', notes[0]['summary'])
            api.good.add(1)
            for now in (600, 900, 1200):
                fo.run(path, lambda: api, (False, 3), now, deliver=notes.extend)
            self.assertEqual(api.writes, [2, 1])
            api.good.add(0)
            for now in (1500, 1800, 2100):
                fo.run(path, lambda: api, (True, 0), now, deliver=notes.extend)
            self.assertEqual(api.writes, [2, 1, 0])

    def test_compact_group_keeps_only_previous_primary_as_backup(self):
        with patch.object(fo.subprocess, 'check_output', return_value=b'"secret"'):
            api = fo.Controller(Path('unused'), 'p-Reality')
        group = {'type': 'Selector', 'all': ['p-Reality', 'p-Reality-Backup'], 'now': 'p-Reality'}
        with patch.object(api, 'request', return_value=group):
            self.assertEqual(api.selected(), 0)
            self.assertEqual(api.nodes, tuple(group['all']))
            group['all'] = ['p-Reality', 'p-Reality-B1', 'p-Reality-B2', 'p-TLS']
            with self.assertRaises(ValueError):
                api.selected()

    def test_compact_group_does_not_probe_removed_nodes(self):
        api = Controller(good=[2, 3])
        api.nodes = ('p', 'p-Backup')
        self.assertTrue(fo.decide({}, api, (False, 3), 300)[1])
        self.assertEqual((api.health, api.writes), ([1], []))
        api.good = {1}
        self.assertEqual(fo.decide({}, api, (False, 3), 600)[0], 1)
        api.good.add(0)
        state = {}
        for t, expected in [(900, 1), (1200, 1), (1500, 0)]:
            self.assertEqual(fo.decide(state, api, (True, 0), t)[0], expected)

    def test_primary_failure_is_distinct_from_transient_attempts(self):
        api = Controller()
        for retries in [0, 2, 1]:
            self.assertEqual(fo.decide({}, api, (True, retries), 123), (0, '', None))
        self.assertEqual(api.writes, [])
        slot, issue, event = fo.decide({}, api, (False, 3), 333)
        self.assertEqual((slot, issue, api.writes, api.health), (1, '', [1], [1, None]))
        self.assertIn('连续 3 次', event['summary'])
        self.assertEqual(event['severity'], 'success')

    def test_failed_first_backup_then_second_and_wss(self):
        for good, expected in [([2, 3], 2), ([3], 3)]:
            api = Controller(good=good)
            slot, issue, note = fo.decide({}, api, (False, 3), 111)
            self.assertEqual((slot, issue, api.writes), (expected, '', [expected]))
            self.assertIn('备用一未通过' if expected == 2 else '仅支持 TCP', note['summary'])

    def test_active_backup_must_fail_three_times(self):
        api = Controller(1, good=[2, 3])
        slot, _, _ = fo.decide({}, api, (False, 3), 111)
        self.assertEqual((slot, api.health.count(1)), (2, 3))

    def test_all_unavailable_does_not_write(self):
        api = Controller(0, good=[])
        slot, problem, event = fo.decide({}, api, (False, 3), 0)
        self.assertEqual((slot, api.writes), (0, []))
        self.assertTrue(problem)
        self.assertEqual(event['severity'], 'warning')

    def test_three_distinct_clean_rounds_to_recover(self):
        api = Controller(2, good=[0, 1, 2])
        state = {}
        for t, result in [(300, (True, 0)), (600, (True, 1)), (900, (False, 3))]:
            api.good.discard(1)
            self.assertEqual(fo.decide(state, api, result, t)[0], 2)
        for t in (1200, 1210, 1500, 2400, 2700):
            self.assertEqual(fo.decide(state, api, (True, 0), t)[0], 2)
        slot, _, note = fo.decide(state, api, (True, 0), 3000)
        self.assertEqual((slot, api.writes), (0, [0]))
        self.assertIn('切回主用', note['headline'])

    def test_dead_backup_does_not_bypass_primary_hold_down(self):
        api = Controller(1, good=[0, 2])
        state = {}
        for now, expected in [(300, 2), (600, 2), (900, 0)]:
            self.assertEqual(fo.decide(state, api, (True, 0), now)[0], expected)
        self.assertEqual(api.writes, [2, 0])

    def test_wss_can_recover_udp_via_first_healthy_backup(self):
        api = Controller(3, good=[2, 3])
        state = {}
        for n in (1, 2, 3):
            fo.decide(state, api, (False, 3), 300*n)
        self.assertEqual(api.writes, [2])

    def test_failed_postcheck_restores_before_next_candidate(self):
        api = Controller(reject=[1])
        outcome = fo.decide({}, api, (False, 3), 35)
        self.assertEqual(api.writes, [1, 0, 2])
        self.assertIn('备用一未通过', outcome[2]['summary'])

    def test_rollback_and_fail_if_all_postchecks_fail(self):
        api = Controller(reject=[1, 2, 3])
        result = fo.decide({}, api, (False, 3), 45)
        self.assertEqual((result[0], api.slot), (0, 0))
        self.assertTrue(result[1])
        self.assertIn('失败', result[2]['headline'])

    def test_other_selectors_cannot_be_changed(self):
        api = fo.Controller.__new__(fo.Controller)
        api.nodes = ('p', 'a', 'b', 't')
        for details in ({'type':'Selector','all':['a','p','b','t'],'now':'p'},
                        {'type':'Fallback','all':list(api.nodes),'now':'p'}):
            with patch.object(api, 'request', return_value=details) as request:
                with self.assertRaises(ValueError):
                    api.select(0, 1)
                request.assert_called_once_with(fo.GROUP)

    def test_duplicate_and_failed_notifications_use_same_outbox_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'state.json'
            seen = []
            api = Controller(good=[])
            def retry(events):
                seen.extend(e.copy() for e in events)
                if len(seen) == 1:
                    raise OSError('outbox offline')
            for now in (100,400,700):
                fo.run(path, lambda: api, (False,3), now, deliver=retry)
            self.assertEqual(len(seen),2)
            self.assertEqual(seen[0],seen[1])
            self.assertEqual(json.loads(path.read_text())['pending'],[])
            api.good.add(1)
            fo.run(path, lambda: api, (False,3), 1000, deliver=retry)
            self.assertEqual(seen[-1]['severity'],'success')
            self.assertNotEqual(seen[-1]['eventKey'],seen[0]['eventKey'])
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_export_failure_reports_primary_without_exposing_raw_controller_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'state.json'
            seen = []
            def fail():
                raise OSError('never expose controller details')
            for t in [300, 600]:
                fo.run(path, fail, (False,3), t, deliver=seen.extend, published=False)
            self.assertEqual(len(seen),2)
            self.assertIn('主用拨测失败',seen[0]['headline'])
            self.assertNotIn('never expose', json.dumps(seen) + path.read_text())


if __name__ == '__main__':
    unittest.main()
