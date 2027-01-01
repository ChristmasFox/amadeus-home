import json
import sqlite3
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from runpy import run_path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "infra/network-observatory/ninerouter/cache_alert.py"
module = run_path(str(SCRIPT))
check, iso, samples = module["check"], module["iso"], module["samples"]


class CacheAlertTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("CREATE TABLE usageHistory(timestamp,model,provider,promptTokens,tokens,status)")
        self.state = {}
        self.events = []
        self.now = datetime(2027, 1, 1, tzinfo=timezone.utc)

    def add(self, count, cached, total=30000, model="gemini-4-helium", provider="gemini", status="ok"):
        row = (iso(self.now - timedelta(seconds=1)), model, provider, total,
               json.dumps({"cached_tokens": cached}), status)
        self.db.executemany("INSERT INTO usageHistory VALUES(?,?,?,?,?,?)", [row] * count)

    def tick(self, minutes=5):
        check(self.db, self.now, self.state, lambda *event: self.events.append(event))
        self.now += timedelta(minutes=minutes)

    def test_weighted_and_isolated(self):
        self.add(496, 0, 3000)
        self.add(12, 0, status="error")
        self.add(12, None)
        self.add(12, 99999)
        self.add(12, 0, provider="other")
        self.add(12, 0, model="gpt-6.3-astra", provider="codex")
        self.add(9, 10000)
        self.add(1, 0, 90000)
        self.tick()
        self.assertFalse(self.events)
        self.add(1, 0)
        self.tick()
        self.assertEqual(len(self.events), 1)
        self.assertIn("23.1%", self.events[0][2])
        self.assertIn("gemini", self.events[0][1])

    def test_restart_silence_and_recovery(self):
        self.add(10, 0)
        self.tick()
        self.tick()
        self.assertFalse(self.events)
        self.add(1, 0)
        self.tick()
        self.state = json.loads(json.dumps(self.state))
        self.add(10, 0)
        self.tick(70)
        self.tick()
        self.add(10, 21300)
        self.tick()
        self.assertEqual(len(self.events), 1)
        self.add(10, 30000)
        self.tick()
        self.add(1, 30000)
        self.tick()
        self.assertEqual([x[3] for x in self.events], [False, True])
        self.assertNotEqual(self.events[0][0], self.events[1][0])

    def test_bad_data_and_small_samples(self):
        self.db.execute("INSERT INTO usageHistory VALUES(?, 'gemini-4-helium','gemini',30000,'{','ok')", (iso(self.now-timedelta(seconds=1)),))
        self.add(8, 0)
        self.tick()
        self.add(1, 0)
        self.tick()
        self.assertFalse(self.state)
        self.assertEqual(list(samples(self.db, self.now))[0][2], 9)

    def test_real_outbox_and_retry(self):
        for recovery in (False, True):
            with self.subTest(recovery=recovery):
                self.check_outbox(recovery)

    def check_outbox(self, recovery):
        self.db.execute("DELETE FROM usageHistory")
        self.now = datetime.now(timezone.utc)
        self.add(10, 27000 if recovery else 3000)
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            script = base / SCRIPT.name
            script.symlink_to(SCRIPT)
            (base / 'notify-owner.sh').symlink_to(ROOT / 'scripts/notify-owner.sh')
            state = base / 'cache-alert.json'
            pending = {'gemini-4-helium': {'since': iso(self.now-timedelta(minutes=5))}}
            if recovery:
                pending['gemini-4-helium']['incident'] = iso(self.now-timedelta(minutes=30))
            self.db.commit()
            with sqlite3.connect(base / 'sample.db') as disk:
                self.db.backup(disk)
            args = [sys.executable, str(script), '--database', str(base / 'sample.db'),
                    '--outbox', folder, '--state-dir', folder, '--apply']
            for _ in range(2):
                state.write_text(json.dumps(pending))
                subprocess.run(args, check=True)
            event, = base.glob('*.pending.json')
            data = json.loads(event.read_text())
            self.assertEqual(data['severity'], 'success' if recovery else 'warning')
            self.assertNotIn('worldLineClosing', data)
            self.assertTrue(data['summary'].endswith('\n\nEl Psy Kongroo'))
            self.assertEqual(data['summary'].count('El Psy Kongroo'), 1)
            self.assertEqual(data['type'], 'owner_notification')
            self.assertIn('90.0%' if recovery else '10.0%', data['summary'])

    def test_seventy_percent_is_not_low(self):
        self.add(10, 21000)
        self.tick()
        self.add(1, 21000)
        self.tick()
        self.assertFalse(self.events)
        self.add(1, 20000)
        self.tick()
        self.add(1, 20000)
        self.tick()
        self.assertEqual(len(self.events), 1)
