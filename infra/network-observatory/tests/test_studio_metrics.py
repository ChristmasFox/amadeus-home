import importlib.util
import json
from pathlib import Path
from subprocess import CalledProcessError, CompletedProcess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("studio", Path(__file__).resolve().parents[1] / "host/studio_metrics.py")
studio = importlib.util.module_from_spec(spec)
spec.loader.exec_module(studio)


def log(message, minute=0):
    return f"1970-01-01T00:{minute:02}:00.000000002Z local [plugins] amadeus " + message


class MemoryMetrics(unittest.TestCase):
    def test_recall_window_preserves_same_second_order_across_polls(self):
        history = []
        def poll(m, results, expected):
            rows = [log("memory stage=recall result=" + result, m) for result in results]
            data = studio.aggregate(m*60, (m+1)*60, {}, rows, [], True, history)
            for name, value in zip(("attempts","failures","streak"), expected):
                self.assertIn(f'lab_memory_recall_{name}{{job="LabMemory-recall"}} {value} ', data)
        poll(0, ["error", "retry", "error"], (2,2,2))
        poll(1, ["error", "empty", "error", "ok"], (6,4,3))
        poll(10, [], (4,2,1))
        poll(11, [], (0,0,0))

    def test_snapshot_only_accepts_complete_numeric_pairs(self):
        rows = [log("memory snapshot facts=7 chunks=2"), log("memory snapshot facts=13 chunks=3"),
                log("memory snapshot facts=14 chunks=5 private"), log("memory snapshot facts=15 chunks=0")]
        data = studio.aggregate(0, 60, {}, rows, [], True)
        self.assertIn('lab_memory_snapshot{kind="facts"} 13 ', data)
        self.assertIn('lab_memory_snapshot{kind="chunks"} 3 ', data)
        self.assertEqual(data.count('lab_memory_snapshot'), 2)

    def test_only_protocol_events_and_latest_worker_state(self):
        events = ["index result=error", "index result=ok", "recall result=empty",
                  "write result=error", "digest result=ok private", "other result=ok"]
        data = studio.aggregate(0, 60, {}, [log("memory stage=" + item) for item in events], [], True)
        self.assertIn('lab_memory_ready{job="LabMemory-index"} 1 ', data)
        self.assertIn('lab_memory_events{job="LabMemory-index",result="error"} 1 ', data)
        self.assertIn('lab_memory_events{job="LabMemory-recall",result="empty"} 1 ', data)
        self.assertIn('lab_memory_events{job="LabMemory-write",result="error"} 1 ', data)
        self.assertEqual(data.count("lab_memory_"), 8)


def sticker(stage, minute=0, order="f"*16, **fields):
    return log("sticker " + json.dumps(dict(stage=stage, order=order, **fields)), minute)


class StudioTests(unittest.TestCase):
    def test_two_orders_share_a_minute_and_cross_a_poll(self):
        pending = {}
        calls = [sticker("making", animated=True, total=3), sticker("making", order="e"*16, animated=False, total=6),
                 sticker("repair"), sticker("sent", 1, ms=80000)]
        one = studio.aggregate(0, 60, pending, calls, [], True)
        self.assertIn('studio_steps{stage="repair"} 1 59999', one)
        self.assertNotIn("studio_orders", one)
        two = studio.aggregate(60, 120, pending, calls + [sticker("sent", 1, order="e"*16, ms=72100)], [], False)
        self.assertIn('studio_pieces{kind="animated"} 3 119999', two)
        self.assertIn('studio_pieces{kind="static"} 6 119999', two)
        self.assertIn('studio_elapsed_seconds{kind="static"} 72.1 119999', two)
        self.assertNotIn("repair", two)
        self.assertIn("studio_ready 0 119999", two)
        self.assertEqual(pending, {})

    def test_terminal_results_do_not_count_sends_or_delegations_twice(self):
        lines = [log("animation ready format=gif seconds=3 bytes=42"), log("animation sent caption_present=true"),
                 log("animation failed stage=gif reason=private"), log("delegation animation sent"),
                 log("delegation animation submission_timeout"), log("delegation image unknown"),
                 log("delegation sticker sent"), sticker("failed"), sticker("clarify"), sticker("cancelled")]
        output = studio.aggregate(0, 60, {}, lines, [], True)
        self.assertIn('studio_orders{kind="gif",result="ok"} 2 ', output)
        self.assertIn('studio_orders{kind="gif",result="failed"} 2 ', output)
        self.assertIn('studio_orders{kind="untyped",result="unknown"} 1 ', output)
        self.assertIn('studio_orders{kind="untyped",result="failed"} 1 ', output)
        self.assertIn('studio_orders{kind="image",result="unknown"} 1 ', output)
        self.assertEqual(output.count("studio_orders"), 5)
        self.assertNotIn("studio_pieces", output)

    def test_local_rotation_window_and_label_privacy(self):
        local = [json.dumps(dict(ts=ts, kind=kind, result=outcome, ms=100, detail="private"))
                 for ts, kind, outcome in [(2, "render", "ok"), (60, "render", "ok"), (65, "isnet", "empty"),
                                           (119.9, "isnet", "failed"), (120, "isnet", "ok"), (61, "private", "ok")]]
        lines = [sticker("private", 1), sticker("making", 1, order="private", animated=True, total=1),
                 log("sticker {", 1), log("private [plugins] amadeus delegation image sent", 1)]
        pending = {}
        output = studio.aggregate(60, 120, pending, lines, local + [b"\xff", "{}", "null"], True)
        self.assertNotIn("private", output)
        self.assertNotIn("studio_orders", output)
        self.assertEqual(pending, {})
        self.assertIn('studio_local_seconds{kind="isnet"} 0.2 ', output)
        self.assertIn('studio_local{kind="render",result="ok"} 1 ', output)
        self.assertIn('studio_local{kind="isnet",result="empty"} 1 ', output)

    def test_install_uses_private_copy_and_only_bootstraps_its_own_agent(self):
        with TemporaryDirectory() as tmp, patch.object(studio, "HOME", Path(tmp)), \
                patch.object(studio.subprocess, "run", return_value=CompletedProcess([], 1)) as run:
            studio.install()
            plist, = (Path(tmp) / "Library/LaunchAgents").glob("*.plist")
            config = studio.plistlib.loads(plist.read_bytes())
            self.assertEqual(config["StartInterval"], 60)
            self.assertEqual(config["Label"], studio.LABEL)
            executable, isolated, target, mode = config["ProgramArguments"]
            self.assertEqual((executable, isolated, mode), (studio.sys.executable, "-I", "--apply"))
            self.assertEqual(Path(target).read_bytes(), Path(studio.__file__).read_bytes())
            self.assertEqual([call.args[0][1] for call in run.call_args_list], ["print", "bootstrap"])

    def test_vm_failure_does_not_advance_cursor_and_second_poll_is_idle(self):
        response = CompletedProcess([], 0, stdout=b"")
        with TemporaryDirectory() as tmp, patch.object(studio, "STATE", Path(tmp)), \
                patch.object(studio, "healthy", return_value=True), patch.object(studio, "local_events", return_value=[]), \
                patch.object(studio.time, "time", return_value=86466), \
                patch.object(studio.subprocess, "run", side_effect=[response, CalledProcessError(1, []), response, response]) as run:
            cursor = Path(tmp) / "cursor.json"
            with self.assertRaises(CalledProcessError):
                studio.collect(True)
            self.assertFalse(cursor.exists())
            studio.collect(True)
            self.assertEqual(json.loads(cursor.read_text()), {"end": 86460, "orders": {}, "recall": []})
            studio.collect(True)
            self.assertEqual(run.call_count, 4)
            self.assertEqual(run.call_args_list[1].kwargs["input"], run.call_args_list[3].kwargs["input"])


if __name__ == "__main__":
    unittest.main()
