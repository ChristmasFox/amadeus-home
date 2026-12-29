import io
import json
import unittest
from unittest.mock import patch

import alert_bridge as bridge


def event(job, status="firing", subsystem="lab-memory", **annotations):
    labels = dict(alertname="ScheduledJobFailed", subsystem=subsystem, job=job, severity="warning")
    alert = dict(labels=labels, annotations=annotations, status=status, fingerprint="test", values={"B": 5})
    return bridge.build_outbox_events({"status": status, "alerts": [alert]})[0]


def samples(now, delay=0, ready=1):
    def line(name, kind, value, stamp):
        return json.dumps(dict(metric={"__name__": name, "kind": kind}, values=[value], timestamps=[stamp*1000]))
    return io.BytesIO(("\n".join([
        line("lab_memory_snapshot", "facts", 81, now),
        line("lab_memory_snapshot", "chunks", 12, now-delay),
        line("lab_memory_ready", "index", ready, now),
    ])+"\n").encode())


class MemoryCopy(unittest.TestCase):
    @patch.object(bridge, "memory_snapshot", return_value="")
    def test_notifications_and_scope(self, snapshot):
        self.assertEqual(len(bridge.MEMORY_JOBS), 8)
        for job, (name, _, _, confirmed) in bridge.MEMORY_JOBS.items():
            first = event(job, summary="private")
            last = event(job, "resolved")
            for item in [first, last]:
                self.assertIn("红莉栖的"+name, item["headline"])
                self.assertNotIn(job, item["headline"])
                self.assertNotIn("private", item["summary"])
                self.assertNotIn("退出码", item["summary"])
                self.assertTrue(item["summary"].endswith("El Psy Kongroo"))
            self.assertIn("已恢复" if confirmed else "告警解除", last["headline"])
            self.assertIn("告警解除", event(job, "resolved", grafana_state_reason="Paused")["headline"])
        self.assertIn("失败率偏高", event("LabMemory-recall")["summary"])
        self.assertIn("低于告警阈值", event("LabMemory-recall", "resolved")["summary"])
        snapshot.assert_called_once()
        self.assertIn("执行失败", event("LabMemory-index", subsystem="elsewhere")["headline"])
        self.assertIn("执行失败", event("other")["headline"])

    @patch("alert_bridge.time.time", return_value=1000)
    @patch("alert_bridge.urllib.request.build_opener")
    def test_snapshot_freshness_and_unavailable_metrics(self, opener, clock):
        fetch = opener.return_value.open
        fetch.side_effect = [samples(999), samples(999, 60), samples(700), samples(999, ready=0),
                             io.BytesIO(b"invalid"), TimeoutError()]
        def render():
            return event("LabMemory-index", "resolved")["summary"]
        self.assertIn("长期记忆 81 条\n向量分块 12/12，覆盖率 100%", render())
        for _ in range(5):
            self.assertNotIn("100%", render())
