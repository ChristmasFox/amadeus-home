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
    "/d/ano-home-network": "Home Network",
    "/d/ano-stack-health": "Stack Health",
    "/d/m204-host-status": "M204 Host Status",
    "/d/amadeus-tts": "Amadeus TTS",
    "/d/vps-traffic-fuse": "VPS Traffic & Fuse",
    "/d/message-alert-hub": "Message & Alert Hub",
    "/d/9router-llm-gateway": "9Router LLM Gateway",
    "/d/amadeus-image-services": "Amadeus Image Services",
    "/d/jobs-and-backups": "Jobs & Backups",
    "/d/blackbox-probes": "Service & Line Blackbox",
}

EXPECTED_QUERIES = [
    ("ano-vm", "m204_cpu_utilization_ratio"),
    ("ano-vm", "m204_soc_power_watts"),
    (
        "ano-loki",
        'sum(count_over_time({device="immortalwrt"} |~ "(?i)(warn|error|fail|timeout)" [$__interval]))',
    ),
    ("ano-vm", "probe_success"),
    ("ano-vm", "vps_daily_usage_bytes"),
    ("ano-vm", "vps_fuse_threshold_bytes"),
    (
        "ano-vm",
        'sum by (status) (rate(ninerouter_requests_total{status=~"408|429|5.."}[5m]))',
    ),
    ("ano-vm", "sum(rate(ninerouter_fallback_total[5m]))"),
    (
        "ano-vm",
        "histogram_quantile(0.95, sum by (le) (rate(tts_total_seconds_bucket[5m])))",
    ),
    (
        "ano-vm",
        "histogram_quantile(0.95, sum by (le) (rate(tts_rtf_bucket[5m])))",
    ),
    ("ano-vm", "image_in_flight_requests"),
    (
        "ano-vm",
        "histogram_quantile(0.95, sum by (le, service) (rate(image_duration_seconds_bucket[5m])))",
    ),
    ("ano-vm", "amadeus_job_exit_code != 0"),
    (
        "ano-loki",
        '{device=~"immortalwrt|9router|ano"} |~ "(?i)(error|fail|timeout|critical)"',
    ),
]


class UnifiedIncidentTimelineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dashboard = json.loads(DASHBOARD_PATH.read_text(encoding="utf-8"))

    def test_dashboard_metadata_and_annotations(self):
        self.assertEqual(self.dashboard["schemaVersion"], 39)
        self.assertIs(self.dashboard["editable"], False)
        self.assertEqual(self.dashboard["graphTooltip"], 2)
        self.assertEqual(self.dashboard["uid"], "unified-incident-timeline")
        self.assertEqual(self.dashboard["title"], "Amadeus Unified Incident Timeline")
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

    def test_panel_datasources_and_queries(self):
        panels = self.dashboard["panels"]
        self.assertEqual(len(panels), 9)

        observed_queries = []
        for panel in panels:
            panel_ds = panel["datasource"]
            uid = panel_ds["uid"]
            self.assertIn(uid, ALLOWED_DATASOURCES)
            self.assertEqual(panel_ds["type"], ALLOWED_DATASOURCES[uid])
            self.assertGreaterEqual(len(panel["targets"]), 1)

            for target in panel["targets"]:
                target_ds = target["datasource"]
                target_uid = target_ds["uid"]
                self.assertIn(target_uid, ALLOWED_DATASOURCES)
                self.assertEqual(target_ds["type"], ALLOWED_DATASOURCES[target_uid])
                self.assertEqual(target_uid, uid)
                observed_queries.append((target_uid, target["expr"]))

        for expected in EXPECTED_QUERIES:
            self.assertIn(expected, observed_queries)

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
