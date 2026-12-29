import http.client
import ipaddress
import json
import socket
import threading
import unittest
from unittest.mock import patch

import reader


def series(name, values, **labels):
    return {
        "metric": {"__name__": "ibm5100_" + name, "job": "ibm5100", "instance": "IBM-5100", **labels},
        "timestamps": [s * 1000 for s in values], "values": list(values.values()),
    }


class ReaderTest(unittest.TestCase):
    def setUp(self):
        self.server = reader.Server(("localhost", 0), reader.Reader)
        thread = threading.Thread(target=self.server.serve_forever, args=(0.01,))
        thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(self.server.shutdown)

    def get(self, path, rows=(), status=200):
        with patch("reader.time.time", return_value=100), patch("reader.read_rows", return_value=rows):
            conn = http.client.HTTPConnection(*self.server.server_address, timeout=2)
            conn.request("GET", path)
            response = conn.getresponse()
            body = json.load(response)
            conn.close()
            self.assertEqual(response.status, status)
            return body

    def test_steam_games_are_categorical(self):
        with patch("reader.steam_game", return_value="Test game") as lookup:
            self.assertEqual(reader.game(1_000_000_123), "Test game")
            self.assertEqual(reader.game(1_000_000_123.5), "未识别")
            lookup.assert_called_once_with(123)

    def test_device_history_is_partitioned(self):
        key = "abcd12345678"
        path = f"/devices/{key}/history?metrics=present_fps&start=70&end=100&buckets=1"
        def group(alias, fps):
            row = series("present_fps", {72: fps}, job="group_pc", instance="PC-"+alias)
            row["metric"]["__name__"] = "gamepc_present_fps"
            return row
        result = self.get(path, [group(key, 91), group("abcd12345679", 34), series("present_fps", {72: 144})])
        self.assertEqual(result["buckets"][0]["metrics"]["present_fps"]["avg"], 91)
        self.get(path.replace(key, "bad"), status=404)
        self.get(path.replace("present_fps", ".*"), status=400)
        with patch("reader.http.client.HTTPConnection") as http:
            http.return_value.getresponse.return_value.status = 200
            http.return_value.getresponse.return_value.readline.return_value = b""
            list(reader.read_rows("export", 70, 100, ["present_fps"], key))
            from urllib.parse import unquote
            self.assertIn('job="group_pc",instance="PC-'+key+'",__name__=~"gamepc_(present_fps)"',
                          unquote(http.return_value.request.call_args.args[1]))

    def test_snapshot_requires_fresh_same_scrape(self):
        old = series("reachable", {89: 1})
        self.assertEqual(self.get("/snapshot", [old]), {"status": "no_data"})
        cpu = series("cpu_busy_percent", {93: 23})
        offline = self.get("/snapshot", [cpu, series("reachable", {93: 1, 96: 0})])
        self.assertEqual(offline, {"status": "unreachable", "sampledAt": 96, "metrics": {"reachable": 0}})
        data = self.get("/snapshot", [cpu, series("reachable", {93: 1, 96: 1}),
                                      series("game_id", {96: 1}), series("probe", {96: 28}, target="private")])
        self.assertEqual(data["metrics"], {"reachable": 1, "game_id": 1})
        self.assertIn("PUBG", data["game"])

    def test_history_keeps_gaps_labels_and_game_distribution(self):
        data = self.get("/history?metrics=probe_rtt_ms,game_id&start=70&end=100&buckets=3", [
            series("probe_rtt_ms", {70: 20, 79: 30, 100: 70}, target="internet"),
            series("probe_rtt_ms", {70: 1}, target="gateway"),
            series("game_id", {80: 1, 83: 1, 85: 0}),
            series("game_id", {81: 2}, instance="another"),
        ])
        first, second, third = [bucket["metrics"] for bucket in data["buckets"]]
        self.assertEqual(first["probe_rtt_ms[target=internet]"], {"count": 2, "min": 20, "max": 30, "avg": 25})
        self.assertEqual(first["probe_rtt_ms[target=gateway]"]["avg"], 1)
        self.assertEqual(second["game_id"], {"count": 3, "games": {"PUBG · 绝地求生": 2, "未识别": 1}})
        self.assertEqual(third, {})

    def test_catalog_and_store_failure(self):
        data = self.get("/catalog", [{"status": "success", "data": ["ibm5100_reachable", "up", "ibm5100_x{}"]}])
        self.assertEqual(data["metrics"], ["reachable"])
        self.assertEqual(self.get("/catalog", [], 503), {"status": "unavailable"})

    def test_rejects_unbounded_requests(self):
        self.get("/snapshot?query=x", status=404)
        self.get("/catalog?host=x", status=404)
        for query in ["metrics=x%7D&start=1&end=100&buckets=1", "metrics=x&start=1&end=100&buckets=25",
                      "metrics=x&start=1&end=100&buckets=1&start=2",
                      "metrics=a,b,c,d,e,f,g,h,i&start=1&end=100&buckets=1"]:
            self.get("/history?" + query, status=400)
        with self.assertRaises(ValueError):
            reader.history_params("metrics=x&start=1&end=86402&buckets=1", 90000)

    def test_only_loopback_or_unique_openclaw_peer(self):
        peer = (str(ipaddress.IPv4Address(1)), 80)
        with patch("socket.getaddrinfo", return_value=[(None, None, None, None, peer)]):
            self.assertTrue(self.server.verify_request(None, peer))
            self.assertFalse(self.server.verify_request(None, (str(ipaddress.IPv4Address(2)), 80)))
        with patch("socket.getaddrinfo", side_effect=socket.gaierror):
            self.assertFalse(self.server.verify_request(None, peer))


if __name__ == "__main__":
    unittest.main()
