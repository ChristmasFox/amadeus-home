import importlib.util
import ipaddress
import json
from pathlib import Path
import unittest
from unittest.mock import patch

BASE = Path(__file__).resolve().parents[1]
BOARD = BASE / "grafana/provisioning/ibm5100-dashboards/ibm-5100.json"
spec = importlib.util.spec_from_file_location("ibm5100_bridge", BASE / "host/ibm5100_bridge.py")
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)


class BridgeTests(unittest.TestCase):
    def test_dynamic_resolution_only_in_local_network(self):
        network = ipaddress.IPv4Interface((10 << 24 | 7, 24))

        def answer(*addresses):
            return [(None, None, None, "", (str(a), 19182)) for a in addresses]

        a, b = network.ip + 1, network.ip + 2
        with patch.object(bridge.socket, "getaddrinfo") as resolve:
            resolve.side_effect = [answer(a), answer(b, b), answer(), answer(a, b),
                                   answer(network.ip), answer(network.ip + 256)]
            self.assertEqual(bridge.resolve(network), str(a))
            self.assertEqual(bridge.resolve(network), str(b))
            for _ in range(4):
                with self.assertRaises(ValueError):
                    bridge.resolve(network)
            self.assertTrue(all(args.args[0] == "IBM-5100.local" for args in resolve.call_args_list))

    def test_limits_and_metric_format(self):
        cpu = b"ibm5100_cpu_busy_percent 42.55\n"
        clean = (cpu + b'ibm5100_probe_rtt_ms{target="internet"} 26\n'
                 b'ibm5100_sample_timestamp_seconds{source="sensors"} 1234\n'
                 b'ibm5100_amd_fps 144.25\nibm5100_collector_cpu_percent 0.06\n')
        self.assertEqual(bridge.validate(clean), clean)
        for invalid in (b"", cpu[:-1], b"up 1\n", cpu * 81, cpu + b"gauge 7\n",
                        cpu + b'ibm5100_fps{process="private"} 100\n',
                        cpu + b"ibm5100_fps NaN\n", b"X" * (bridge.LIMIT + 1)):
            with self.assertRaises(ValueError):
                bridge.validate(invalid)


class ObservatoryTests(unittest.TestCase):
    def test_catalog_and_paused_display(self):
        dashboard = json.loads(BOARD.read_text())
        catalog = json.loads((BASE / "ibm5100/games.json").read_text())
        titles = {"0": "未识别", **{code: item["title"] for code, item in catalog.items()}}
        panels = {p["title"]: p for p in dashboard["panels"]}
        mapping = panels["游戏名称"]["fieldConfig"]["defaults"]["mappings"][0]["options"]
        self.assertEqual({code: item["text"] for code, item in mapping.items()}, titles)
        self.assertIn("tslgame.exe", catalog["1"]["files"])
        self.assertNotIn(".exe", json.dumps(panels["游戏名称"]))
        self.assertNotIn("game_id", json.dumps(panels["帧率与低帧表现"]))
        for p in panels.values():
            if p["type"] == "timeseries":
                self.assertNotIn("ibm5100_paused_", json.dumps(p))
        for name in ("最新帧率", "1% Low", "平均帧时间", "P99 帧时间"):
            panel = panels[name]
            self.assertEqual(panel["options"]["textMode"], "value_and_name")
            self.assertEqual(panel["targets"][0]["legendFormat"], "{{reading}}")
            self.assertIn("上次 · 已暂停", panel["targets"][0]["expr"])
            self.assertEqual(panel["fieldConfig"]["defaults"]["noValue"], "—")

    def test_dashboard_scope_layout_and_refresh(self):
        dashboard = json.loads(BOARD.read_text())
        self.assertEqual(dashboard["uid"], "ibm-5100-gaming")
        self.assertEqual(dashboard["refresh"], "5s")
        ids, taken, names = set(), set(), set()
        for p in dashboard["panels"]:
            self.assertNotIn(p["id"], ids)
            ids.add(p["id"])
            pos = p["gridPos"]
            self.assertLessEqual(pos["x"] + pos["w"], 24)
            for x in range(pos["x"], pos["x"] + pos["w"]):
                for y in range(pos["y"], pos["y"] + pos["h"]):
                    self.assertNotIn((x, y), taken)
                    taken.add((x, y))
            refs = set()
            for t in p.get("targets", []):
                self.assertNotIn(t["refId"], refs)
                refs.add(t["refId"])
                self.assertEqual(t["datasource"]["uid"], "ano-ibm5100-vm")
                self.assertIn('job="ibm5100",instance="IBM-5100"', t["expr"])
                self.assertIn("ibm5100_reachable", t["expr"])
                self.assertNotIn("or vector(0)", t["expr"])
                self.assertNotEqual(t["instant"], t["range"])
                names.add(t["legendFormat"])
        self.assertTrue({"FPS", "99th% FPS", "GPU 热点", "家庭网关", "公网参照", "CPU 温度"} <= names)

    def test_unattended_shutdown_is_not_an_incident(self):
        config = (BASE / "alloy/config.alloy").read_text()
        block = config.split("// BEGIN IBM-5100")[1].split("// END IBM-5100")[0]
        for value in ('"host.orb.internal:19183"', 'replacement   = "ibm5100_reachable"',
                      'scrape_interval  = "2s"', 'follow_redirects = false',
                      'batch_send_deadline  = "1s"', 'action = "labelkeep"'):
            self.assertIn(value, block)
        self.assertNotIn("remote_write.local.receiver", block)
        self.assertNotIn("up|scrape_", block)

    def test_automatic_service_and_firewall_scope(self):
        setup = (BASE / "ibm5100/setup_windows.go").read_text()
        for v in ("mgr.StartAutomatic", "mgr.ServiceRestart", "LocalService", "profile=private",
                  '"remoteip="+observer', "edge=no", "firewall(target, false)"):
            self.assertIn(v, setup)


if __name__ == "__main__":
    unittest.main()
