import json
import unittest
from collections import defaultdict
from pathlib import Path

from dashboards import TITLES, build
from morning import summarize


class Reports(unittest.TestCase):
    def test_provisioning(self):
        folder = Path(__file__).parents[2] / "grafana/provisioning/ibm5100-dashboards"
        for key in TITLES:
            board = build(key)
            self.assertEqual(
                board, json.loads((folder / (board["uid"] + ".json")).read_text())
            )
            self.assertNotIn("paused_", json.dumps(board))
            self.assertEqual(board["timezone"], "Asia/Shanghai")

    def test_missing_and_offline(self):
        data = defaultdict(dict)
        self.assertIn("缺少", summarize(data, {})[0])
        data["reachable"][1] = 0
        self.assertIn("未采到", summarize(data, {})[0])
        data["reachable"][1] = 1
        data["game_id"][1] = 1
        data["paused_fps"][1] = 165
        self.assertIn("未取得帧率", summarize(data, {})[0])

    def test_correlated_only(self):
        data = defaultdict(dict)
        for key, value in [
            ("reachable", 1),
            ("present_fps", 150),
            ("present_frame_p99_ms", 90),
        ]:
            data[key][15000] = value
        data["gpu_busy_percent"][1000] = 100
        self.assertNotIn("满载", summarize(data, {})[0])
        data["gpu_busy_percent"][10000] = 99
        self.assertIn("满载", summarize(data, {})[0])
