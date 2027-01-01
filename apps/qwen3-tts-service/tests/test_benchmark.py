import sys
import tempfile
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import benchmark

class BenchmarkFixtureTest(unittest.TestCase):
    def test_fixture_lengths_are_fixed_and_public(self):
        lengths = [len(benchmark.FIXTURES[b]) for b in ("short", "normal", "long")]
        self.assertLessEqual(lengths[0], 30)
        self.assertTrue(40 <= lengths[1] <= 65)
        self.assertTrue(85 <= lengths[2] <= 120)

    def test_private_output_is_exclusive(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "results"
            benchmark.write_private(out, b"sample")
            self.assertEqual(out.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                benchmark.write_private(out, b"replacement")
            self.assertEqual(out.read_bytes(), b"sample")
