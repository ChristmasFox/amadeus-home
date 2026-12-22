import json
import tempfile
import unittest
from pathlib import Path
from datetime import datetime, timezone
from unittest.mock import patch

import lab_docker_retention as job


def tag(n, stamp="20261201000000"):
    return f"{job.REPO}:git-{n:012x}-{stamp}"


class RetentionTest(unittest.TestCase):
    now = datetime(2026, 12, 22, tzinfo=timezone.utc)

    def test_protect_in_use_pins_recent_and_manual_tags(self):
        images = {tag(i, f"202612{i:02}000000"): str(i) for i in range(1, 22)}
        images.update({"other:latest": "a", job.REPO + ":manual": "b",
                       tag(22, "20261221235959"): "c", tag(23, "20261221235958"): "d"})
        pins = {"000000000002", "000000000003"}
        self.assertEqual(job.select(images, {"1"}, pins, self.now),
                         [tag(i, f"202612{i:02}000000") for i in range(4, 21)])

    def test_keep_distinct_revisions_even_after_retries(self):
        images = {tag(1, f"202612{i:02}000000"): str(i) for i in range(1, 20)}
        images[tag(2)] = "old"
        self.assertEqual(job.select(images, set(), set(), self.now), [])

    def test_four_builds_in_one_hour_keep_only_latest_three(self):
        builds = {tag(i, f"2026122123590{i}"): str(i) for i in range(4)}
        self.assertEqual(job.select(builds, set(), set(), self.now), [tag(0, "20261221235900")])

    def test_bad_timestamp_fails_closed(self):
        with self.assertRaises(ValueError):
            job.select({tag(1, "20269999000000"): "bad"}, set(), set(), self.now)

    def test_release_guards(self):
        with tempfile.TemporaryDirectory() as root, patch.object(job, "STATE", Path(root)):
            state = job.STATE / "state.json"
            lock = job.STATE / ".lock"
            lock.touch()
            state.write_text(json.dumps(dict(pending={}, lastCandidateSha="a"*40, lastFormalSha="b"*40)))
            with self.assertRaises(BlockingIOError):
                job.protected()
            state.write_text(json.dumps(dict(pending=None, lastCandidateSha="a"*40, lastFormalSha="")))
            with self.assertRaises(ValueError):
                job.protected()
            state.write_text(json.dumps(dict(pending=None, lastCandidateSha="a"*40, lastFormalSha="b"*40)))
            with lock.open("r+") as held:
                job.fcntl.flock(held, job.fcntl.LOCK_EX)
                with self.assertRaises(BlockingIOError):
                    job.protected()
            self.assertEqual(job.protected(), {"a"*12, "b"*12})

    def test_unhealthy_stops_before_inventory(self):
        with patch.object(job, "protected", return_value=set()), \
                patch.object(job, "docker", return_value="unhealthy " + tag(1)) as docker:
            with self.assertRaisesRegex(RuntimeError, "unexpected Lab runtime"):
                job.cleanup(True)
            self.assertEqual(docker.call_count, 1)

    def run_job(self, apply, changed=False):
        images = {tag(i, f"202612{i:02}000000"): str(i) for i in range(1, 6)}

        def docker(engine, *args):
            if args[0] == "info":
                return "orbstack" if engine == job.HOST else "nyannyan"
            if args[:2] == ("image", "inspect"):
                return "unexpected" if changed else "1 2"
            return ""

        with patch.object(job, "docker", side_effect=docker) as mock, \
                patch.object(job, "live", return_value=tag(5)), \
                patch.object(job, "protected", return_value={"000000000005"}), \
                patch.object(job, "inventory", return_value=(images, set())), \
                patch.object(job, "datetime", wraps=datetime) as clock, \
                patch.object(job.Path, "write_text"):
            clock.now.return_value = self.now
            job.cleanup(apply)
        return [c.args[1:] for c in mock.call_args_list if c.args[1] != "info"]

    def test_no_writes_by_default(self):
        self.assertEqual(self.run_job(False), [])

    def test_refuse_retag(self):
        with self.assertRaisesRegex(RuntimeError, "image changed"):
            self.run_job(True, changed=True)

    def test_exact_tags_no_force_and_cold_cache_only(self):
        calls = self.run_job(True)
        for offset, builder in [(0, "orbstack"), (3, "default")]:
            self.assertEqual(calls[offset+1], ("image", "rm", tag(1), tag(2, "20261202000000")))
            self.assertEqual(calls[offset+2], ("buildx", "prune", "--builder", builder,
                                              "--force", "--filter", "until=24h"))
