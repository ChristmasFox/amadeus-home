import json
from pathlib import Path
import unittest


OBS_DIR = Path(__file__).resolve().parents[1]
DASHBOARD_PATH = OBS_DIR / "grafana" / "dashboards" / "unified-incident-timeline.json"
TROUBLESHOOTING_PATH = OBS_DIR / "docs" / "troubleshooting.md"

ALLOWED_DATASOURCES = {
    "ano-vm": "prometheus",
    "ano-loki": "loki",
}

EXPECTED_LINKS = {
    "/d/ano-home-network": "家庭网络",
    "/d/ano-stack-health": "观测栈",
    "/d/m204-host-status": "M204 主机",
    "/d/amadeus-tts": "语音合成",
    "/d/vps-traffic-fuse": "VPS 流量",
    "/d/message-alert-hub": "告警与消息",
    "/d/9router-llm-gateway": "9Router 网关",
    "/d/amadeus-image-services": "图片资产服务",
    "/d/jobs-and-backups": "定时任务与备份",
    "/d/blackbox-probes": "线路拨测",
}

EXPECTED_PANEL_SOURCES = {
    1: "ano-vm", 2: "ano-loki", 3: "ano-vm", 4: "ano-vm", 5: "ano-loki",
    6: "ano-loki", 7: "ano-loki", 8: "ano-vm", 9: "ano-loki", 10: "ano-vm",
    11: "ano-vm", 12: "ano-vm", 13: "ano-loki",
}


class UnifiedIncidentTimelineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dashboard = json.loads(DASHBOARD_PATH.read_text(encoding="utf-8"))

    def test_dashboard_metadata_and_annotations(self):
        self.assertEqual(self.dashboard["schemaVersion"], 39)
        self.assertIs(self.dashboard["editable"], False)
        self.assertEqual(self.dashboard["graphTooltip"], 2)
        self.assertEqual(self.dashboard["uid"], "unified-incident-timeline")
        self.assertEqual(self.dashboard["title"], "01 统一排障总览")
        self.assertEqual(self.dashboard["tags"], ["ANO", "timeline", "incident"])

        annotations = self.dashboard["annotations"]["list"]
        self.assertTrue(
            any(
                item.get("datasource") == {"type": "grafana", "uid": "-- Grafana --"}
                and item.get("enable") is True
                and item.get("name") == "Annotations & Alerts"
                and item.get("type") == "dashboard"
                for item in annotations
            ),
            msg="Missing Grafana built-in alert state annotation",
        )

    def test_bitwarden_public_probe_in_overview(self):
        panel = next(panel for panel in self.dashboard["panels"] if panel["id"] == 3)
        self.assertEqual(panel["targets"][0]["expr"], "min by (job) (probe_success)")
        target = next(item for item in panel["fieldConfig"]["overrides"]
                      if item["matcher"]["options"] == "探测目标")
        mappings = next(prop for prop in target["properties"] if prop["id"] == "mappings")
        names = mappings["value"][0]["options"]
        self.assertEqual(names["integrations/blackbox/bitwarden_public"]["text"], "Bitwarden 公网入口")

    def test_panel_datasources_and_queries(self):
        panels = self.dashboard["panels"]
        self.assertEqual({panel["id"]: panel["datasource"]["uid"] for panel in panels}, EXPECTED_PANEL_SOURCES)
        for panel in panels:
            uid = panel["datasource"]["uid"]
            self.assertEqual(panel["datasource"]["type"], ALLOWED_DATASOURCES[uid])
            self.assertTrue(panel["targets"])
            for target in panel["targets"]:
                self.assertEqual(target["datasource"], panel["datasource"])
                self.assertNotIn("ninerouter_requests_total", target["expr"])
                self.assertNotIn("ninerouter_fallback_total", target["expr"])
        router = next(panel for panel in panels if panel["id"] == 5)
        self.assertTrue(all('component="gateway-events"' in t["expr"] for t in router["targets"]))
        jobs = next(panel for panel in panels if panel["id"] == 8)
        self.assertIn("尚无上报", json.dumps(jobs, ensure_ascii=False))

    def test_subsystem_drilldown_links(self):
        links = self.dashboard["links"]
        self.assertEqual(len(links), len(EXPECTED_LINKS))

        observed = {}
        for link in links:
            self.assertIs(link.get("keepTime"), True)
            observed[link["url"]] = link["title"]

        self.assertEqual(observed, EXPECTED_LINKS)

    def test_troubleshooting_doc_covers_timeline_and_time_window(self):
        doc = TROUBLESHOOTING_PATH.read_text(encoding="utf-8")
        self.assertIn("unified-incident-timeline", doc)
        self.assertIn("Amadeus Unified Incident Timeline", doc)
        self.assertIn("ano_collector.py --time-window", doc)


if __name__ == "__main__":
    unittest.main()
