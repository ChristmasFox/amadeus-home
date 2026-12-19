import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile

from package_windows import package


class WindowsPackage(unittest.TestCase):
    def test_clean_extract_and_help_without_host_dependencies(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            first, second = root / "a.zip", root / "b.zip"
            package(first)
            package(second)
            self.assertEqual(first.read_bytes(), second.read_bytes())
            with self.assertRaises(FileExistsError):
                package(first)
            with ZipFile(first) as archive:
                self.assertIsNone(archive.testzip())
                self.assertEqual(len(archive.namelist()), 15)
                self.assertEqual({n for n in archive.namelist() if n.endswith(".py")}, {
                    "clips/__init__.py", "clips/capture.py", "clips/capture_obs.py",
                    "clips/capture_queue.py", "clips/startup.py", "clips/local_retention.py", "clips/transfer_view.py", "clips/ingest_wire.py",
                })
                for action in ("setup", "check", "start", "startup"):
                    raw = archive.read(f"windows/{action}.cmd")
                    self.assertNotIn(b"\n", raw.replace(b"\r\n", b""))
                archive.extractall(root)
            help_text = subprocess.check_output(
                [sys.executable, "-E", "-S", "-m", "clips.capture", "--help"], cwd=root
            )
            self.assertIn(b"--check", help_text)
