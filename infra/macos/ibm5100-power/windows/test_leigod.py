import contextlib
import io
import unittest
from unittest.mock import patch

import leigod


class CLI(unittest.TestCase):
    def test_reject_implicit_time_and_invalid_app(self):
        with patch.object(leigod.subprocess, 'check_output') as host, contextlib.redirect_stderr(io.StringIO()):
            for args in (['10', 'start'], ['10', 'open', '--allow-time'], ['0'], ['-1'], ['9000000000']):
                with patch('sys.argv', ['leigod.py', *args]), self.assertRaises(SystemExit):
                    leigod.main()
            host.assert_not_called()

    def test_wrong_host(self):
        with patch('sys.argv', ['leigod.py', '42']), patch.object(
                leigod.subprocess, 'check_output', return_value=b'other'), self.assertRaises(SystemExit):
            leigod.main()

    def test_default_inspect(self):
        with patch('sys.argv', ['leigod.py', '42']), patch.object(
                leigod.subprocess, 'check_output', return_value=b'IBM-5100'), patch.object(
                leigod.subprocess, 'run') as run:
            leigod.main()
            data = run.call_args.kwargs['input']
            self.assertIn(b"run(*[42, 'inspect'", data)
            compile(data, 'worker', 'exec')
