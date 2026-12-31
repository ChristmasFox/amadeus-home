import importlib.util
import json
import os
import re
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("lab_metrics", ROOT / "scripts/lab_metrics.py")
metrics = importlib.util.module_from_spec(spec)
spec.loader.exec_module(metrics)
SHA = "a" * 40


class LabMetrics(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.log = self.root / "deploy.log"
        self.ci = dict(id=123, run_attempt=2, conclusion="success", head_sha=SHA,
                       run_started_at="1970-01-01T00:00:10Z", updated_at="1970-01-01T00:00:40Z")
        self.cd = dict(id=234, run_attempt=1, run_started_at="1970-01-01T00:00:50Z")
        self.job = dict(started_at="1970-01-01T00:01:00Z")
        self.log.write_text("DEPLOY_STAGE=verify seconds=3\nprivate content\n")
        os.utime(self.log, (90, 90))

    def render(self, outcome="success", main=SHA):
        return "\n".join(metrics.delivery(self.ci, self.cd, self.job, main, SHA, outcome, self.log, 100))

    def test_retry_transient_github_reads(self):
        failures = [
            subprocess.TimeoutExpired("gh", 10),
            subprocess.CalledProcessError(1, "gh", stderr=b"private (HTTP 502)"),
            subprocess.CalledProcessError(1, "gh", stderr=b"private EOF"),
            b"{",
        ]
        for failure in failures:
            with self.subTest(failure=failure), patch.object(subprocess, "check_output",
                    side_effect=[failure, b'{"jobs":[]}']), patch.object(metrics.time, "sleep") as sleep, \
                    patch("sys.stderr.write") as log:
                self.assertEqual(metrics.fetch("jobs"), {"jobs": []})
                sleep.assert_called_once_with(1)
                self.assertNotIn("private", str(log.call_args_list))

    def test_github_failure_is_bounded_and_redacted(self):
        for code, count in [(401, 1), (429, 3), (503, 3)]:
            error = subprocess.CalledProcessError(1, "gh", stderr=f"private (HTTP {code})".encode())
            with patch.object(subprocess, "check_output", side_effect=error) as read, \
                    patch.object(metrics.time, "sleep"), patch("sys.stderr.write") as log:
                with self.assertRaisesRegex(RuntimeError, f"HTTP {code}"):
                    metrics.fetch("jobs")
                self.assertEqual(read.call_count, count)
                self.assertNotIn("private", str(log.call_args_list))

    def test_candidate_event(self):
        body = self.render()
        self.assertIn('queue_seconds{attempt="234-1"} 10.0', body)
        self.assertIn('duration_seconds{pipeline="ci",attempt="123-2"} 30.0', body)
        self.assertIn('duration_seconds{pipeline="cd",attempt="234-1"} 40.0', body)
        self.assertIn('stage_seconds{stage="verify"} 3', body)
        self.assertIn('deployment{attempt="234-1"} 1', body)
        self.assertNotIn("private", body)
        self.assertNotIn(SHA, body)
        self.assertEqual(body, self.render())

    def test_replay_and_rollback(self):
        os.utime(self.log, (1, 1))
        self.assertNotIn("deployment", self.render())
        self.assertNotIn("stage_seconds", self.render())
        self.log.write_text("CANDIDATE_FAILURE=rollback_started checkpoint=private\n")
        os.utime(self.log, (95, 95))
        body = self.render("failure")
        self.assertNotIn("deployment", body)
        self.assertIn('rollback_started{attempt="234-1"} 1', body)
        self.assertIn('success{pipeline="cd",attempt="234-1"} 0', body)
        self.assertNotIn("private", body)

    def test_no_cd_after_failure_or_supersession(self):
        self.assertIn('deployment{attempt="234-1"} 1', self.render(main="b" * 40))
        os.utime(self.log, (5, 5))
        self.assertNotIn('pipeline="cd"', self.render(main="b" * 40))
        self.ci["conclusion"] = "failure"
        body = self.render()
        self.assertNotIn('pipeline="cd"', body)
        self.assertIn('success{pipeline="ci",attempt="123-2"} 0', body)

    def seed_incidents(self):
        for group in ("archive", "pending"):
            (self.root / group).mkdir()
        def add(key, **fields):
            receipt = dict(key=key, first_seen=10, **fields)
            (self.root / "pending" / key).with_suffix(".json").write_text(json.dumps(receipt))
        add("ci-1-1", incident="ci-1-1", resolved_at=60, developer_ack=20, attempts=2)
        add("ci-1-2", incident="ci-1-1")
        add("cd-2-1", incident="cd-2-1", drill=True)
        add("cd-3-1", incident="cd-3-1")
        add("cd-4-1")

    def test_merged_incidents_and_drills(self):
        self.seed_incidents()
        points = list(metrics.incidents(self.root, 100))
        self.assertIn('lab_cicd_open_incidents{} 1 100000', points)
        self.assertIn('lab_cicd_recovery_seconds{incident="ci-1-1"} 50 60000', points)
        self.assertIn('lab_cicd_recovery_ack{incident="ci-1-1"} 1 60000', points)
        self.assertIn('lab_cicd_recovery_repeated{incident="ci-1-1"} 1 60000', points)
        self.assertEqual(sum(p.startswith("lab_cicd_incident{") for p in points), 2)

    def test_rejected_input_before_gh(self):
        with patch.dict(os.environ, LAB_RUN_ID="../repo", LAB_SHA=SHA, LAB_RESULT="failure",
                        GITHUB_RUN_ID="123", GITHUB_RUN_ATTEMPT="1"), patch.object(metrics, "fetch") as fetch:
            with self.assertRaises(ValueError):
                metrics.collect(100)
            fetch.assert_not_called()
        with self.assertRaises(ValueError):
            metrics.sample("incident", 1, 0, incident='x"}\ninvalid 1')

    def test_all_panel_metrics_are_published(self):
        dashboard = json.loads((ROOT / "grafana/dashboards/amadeus-lab-cicd.json").read_text())
        self.seed_incidents()
        body = self.render() + "\n" + "\n".join(metrics.incidents(self.root, 100))
        published = set(re.findall(r"^lab_cicd_\w+", body, re.M))
        queries = [p["targets"][0]["expr"] for p in dashboard["panels"]]
        self.assertEqual(published, set(re.findall(r"lab_cicd_\w+", " ".join(queries))))
        self.assertEqual(len(queries), len({p["id"] for p in dashboard["panels"]}))
