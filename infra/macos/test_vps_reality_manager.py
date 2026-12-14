import importlib.util
from pathlib import Path
import argparse
import contextlib
import io
import plistlib
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import vps_reality_failover as routes


spec = importlib.util.spec_from_file_location(
    'manage_reality', Path(__file__).with_name('manage-vps-reality-probe.py'))
manager = importlib.util.module_from_spec(spec)
spec.loader.exec_module(manager)


class ProbeUpdateTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        home = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.object(Path, 'home', return_value=home))
        self.support = home / 'installed'
        self.support.mkdir()
        self.probe = self.support / manager.SOURCE.name
        self.probe.write_bytes(b'# previous\n')
        self.root = home / '.local/state/amadeus/vps-reality-probe'
        self.root.mkdir(parents=True)
        self.schedule = home / 'installed.plist'
        self.original = plistlib.dumps({
            'ProgramArguments': ['python3', str(self.probe), '--push', '--apply'],
            'StartInterval': 300, 'Label': manager.LABEL})
        self.schedule.write_bytes(self.original)
        stack.enter_context(patch.object(manager, 'SUPPORT', self.support))
        stack.enter_context(patch.object(manager, 'PLIST', self.schedule))
        self.api = stack.enter_context(patch.object(routes, 'Controller')).return_value
        self.api.selected.return_value = 0
        self.api.check.return_value = True
        self.notify = stack.enter_context(patch.object(routes, 'send'))
        stack.enter_context(contextlib.redirect_stdout(io.StringIO()))

    def change(self, apply=True, restore=None):
        manager.update(argparse.Namespace(apply=apply, restore=restore))

    def checkpoint(self):
        return next(p.name for p in self.root.iterdir() if p.is_dir())

    def test_plan_and_enable_then_restore_preserve_schedule(self):
        self.change(apply=False)
        self.assertEqual(list(self.root.iterdir()), [])
        self.notify.assert_not_called()
        self.change()
        self.notify.assert_called_once_with([])
        self.assertTrue((self.support / 'reality-failover.enabled').is_file())
        self.assertEqual(self.probe.read_bytes(), manager.SOURCE.read_bytes())
        self.change(restore=self.checkpoint())
        self.assertEqual(list(self.support.iterdir()), [self.probe])
        self.assertEqual(self.probe.read_bytes(), b'# previous\n')
        self.assertEqual(self.schedule.read_bytes(), self.original)

    def test_validation_fails_without_writes(self):
        self.api.check.return_value = False
        with self.assertRaises(SystemExit):
            self.change()
        self.assertEqual(self.probe.read_bytes(), b'# previous\n')
        self.notify.assert_not_called()

    def test_restore_checks_drift_after_acquiring_lock(self):
        self.change()
        with patch.object(manager.fcntl, 'flock', side_effect=lambda *_: self.probe.write_bytes(b'# concurrent update\n')):
            with self.assertRaisesRegex(SystemExit, 'changed since backup'):
                self.change(restore=self.checkpoint())
        self.assertEqual(self.probe.read_bytes(), b'# concurrent update\n')
        self.assertEqual(sum(p.is_dir() for p in self.root.iterdir()), 1)

    def test_restore_rejects_drift_or_traversal(self):
        self.change()
        self.probe.write_bytes(b'# different\n')
        for token in (self.checkpoint(), '../bad'):
            with self.assertRaises(SystemExit):
                self.change(restore=token)
        self.assertEqual(self.probe.read_bytes(), b'# different\n')


if __name__ == '__main__':
    unittest.main()
