import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from clips import startup


class Startup(unittest.TestCase):
    def test_restart_after_crash_but_respect_exit(self):
        run = Mock(side_effect=[1, -9, OSError(), 0, startup.STOP])
        with patch.object(startup.time, 'sleep') as wait:
            startup.supervise(run)
        self.assertEqual([c.args[0] for c in wait.call_args_list], [5, 10, 20, 40])
        self.assertEqual(run.call_count, 5)

    def test_real_process_killed_then_clean_exit(self):
        commands = iter(['import os,signal;os.kill(os.getpid(), signal.SIGTERM)', 'raise SystemExit(73)'])
        with patch.object(startup.time, 'sleep') as wait:
            startup.supervise(lambda: subprocess.call([sys.executable, '-c', next(commands)]))
        wait.assert_called_once_with(5)

    def test_backoff_is_bounded_and_resets(self):
        run = Mock(side_effect=[1] * 9 + [startup.STOP])
        times = iter([0]*14+[0, 301, 302, 303, 304, 305])
        with patch.object(startup.time, 'sleep') as wait, patch.object(startup.time, 'monotonic', lambda: next(times)):
            startup.supervise(run)
        self.assertEqual([c.args[0] for c in wait.call_args_list], [5, 10, 20, 40, 80, 160, 300, 5, 10])

    def test_shortcut_uses_local_interpreter_and_preserves_foreign_link(self):
        with tempfile.TemporaryDirectory(prefix='OBS 测试 ') as folder:
            root = Path(folder)
            exe = root / 'pythonw.exe'
            exe.touch()
            link = root / 'AmadeusClips.lnk'
            shortcut = Mock()
            shortcut.Save.side_effect = link.touch
            startup.configure(link, shortcut, exe, root, True)
            self.assertEqual(shortcut.TargetPath, str(exe))
            self.assertEqual(shortcut.WorkingDirectory, str(root))
            self.assertEqual(shortcut.Arguments, '-E -m clips.capture')
            startup.configure(link, shortcut, exe, root, True)
            startup.configure(link, shortcut, exe, root, False)
            self.assertFalse(link.exists())
            link.touch()
            shortcut.Description = 'Other'
            for enable in (False, True):
                with self.assertRaises(ValueError):
                    startup.configure(link, shortcut, exe, root, enable)
            self.assertTrue(link.exists())
