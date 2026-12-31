import io
import json
import os
import shutil
import subprocess
import tempfile
import unittest
import wave
from dataclasses import replace
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

from test_day import AT, DAY, FIRST, MIDNIGHT, NOW, SECOND, snapshot
from test_telemetry import ALLY, ME, archive_match, logs

from clips import daily, day, editions, ingest, jobs, source, watch
from clips.capture_queue import Queue, Sender
from clips.home import Home


class PipelineTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        cls.fixture = Path(folder.name) / "obs.mkv"
        subprocess.run([
            "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=256x144:r=60:d=9",
            "-f", "lavfi", "-i", "sine=frequency=450:duration=9:sample_rate=48000",
            "-f", "lavfi", "-i", "anullsrc=cl=stereo:r=48000:d=9",
            "-map", "0:v", "-map", "1:a", "-map", "1:a", "-map", "2:a", "-map", "2:a",
            "-c:v", "libx264", "-threads", "2", "-c:a", "pcm_s16le", str(cls.fixture)
        ], check=True)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.home = Home(*(self.root / d for d in ("state", "inbox", "library", "exports", "archive")),
                         None, "pilot")
        self.home.exports.mkdir()
        self.obs = self.root / "obs"
        self.obs.mkdir()
        self.db = self.root / "snapshot.sqlite"
        self.rows = [("overnight", AT - 1000, "normal", "pilot")]
        self.outbox = self.root / "outbox"
        watch.receive(self.home)
        self.queue = Queue(self.root / "pc", self.obs, "gaming",
                           {"mix": 0, "game": 1, "chat": 2, "mic": 3})
        self.addCleanup(self.queue.close)
        self.sender = Sender(self.queue, self.home.inbox / "drop", self.home.inbox / "replies")
        self.event_log = logs("overnight")
        self.event_log.insert(-1, {"_T": "LogPlayerRevive", "_D": "2026-01-01T16:00:02Z",
                                   "reviver": ALLY, "victim": ME})
        archive_match(self.home.archive, "overnight", self.event_log)

    def collect(self, instant):
        snapshot(self.db, instant, self.rows)
        day.collect(self.home.state, self.db, DAY, "pilot", now=instant)

    def record(self):
        with patch("clips.ingest_wire.utc", return_value="2026-01-01T16:00:08Z"):
            key = self.queue.press()
        self.sender.send(self.queue.outstanding()[0])
        watch.receive(self.home)
        return key

    def accept(self, key):
        self.assertTrue(self.queue.save(key, lambda: shutil.copyfile(self.fixture, self.obs / f"{key}.mkv")))
        for _ in range(4):
            for row in self.queue.outstanding():
                self.sender.send(row)
            watch.receive(self.home)
            self.queue.scan()
            if self.queue.status() == "safe":
                break
        self.assertEqual(self.queue.status(), "safe")
        return ingest.catalog(self.home.state, self.home.library)[0]

    def notices(self):
        watch.flush(self.home, self.outbox, None)
        return [json.loads(path.read_text())["headline"] for path in self.outbox.glob("*.pending.json")]

    def run_day(self, now=NOW):
        return daily.reconcile(self.home, DAY, now=now)

    def test_idle_and_changed_controls(self):
        import select
        if not hasattr(select, "kqueue"):
            self.skipTest("macOS vnode test")
        drop = self.home.inbox / "drop"
        with watch.directory_events([drop]) as wait:
            self.assertFalse(wait(0.01))
            with patch("clips.ingest_wire.utc", return_value="2026-01-01T16:00:08Z"):
                self.queue.press()
            self.sender.send(self.queue.outstanding()[0])
            self.assertTrue(wait(1))
        changed = {name.partition(".")[0] for name in watch._controls(self.home.inbox)}
        self.assertEqual(len(changed), 1)
        self.assertEqual(watch.receive(self.home, changed)["pending"], 1)
        with patch.object(ingest, "_process") as process:
            watch.receive(self.home, set())
            process.assert_called_once()

    def test_cached_automatic_analysis_and_delivery(self):
        from automation import deliver
        self.collect(FIRST)
        self.collect(SECOND)
        item = self.accept(self.record())
        path = Path(item["path"])
        manifest = path.parent / "manifest.json"
        with patch.object(ingest.wire, "read_json", wraps=ingest.wire.read_json) as read:
            ingest.catalog(self.home.state, self.home.library)
            self.assertNotIn(manifest, [call.args[0] for call in read.call_args_list])
            manifest.touch()
            ingest.catalog(self.home.state, self.home.library)
            self.assertIn(manifest, [call.args[0] for call in read.call_args_list])

        def run():
            return daily.reconcile(self.home, DAY, now=NOW, automatic=True)

        with patch.object(daily, "_edit", wraps=daily._edit) as edit:
            movie = run()
            self.assertEqual(movie["status"], "published")
            daily._marker(self.home, DAY, "completed", {})
            self.assertEqual(run()["status"], "reused")
            self.assertEqual(run()["status"], "reused")
            with patch.object(day, "now_utc", return_value=NOW):
                self.assertEqual(deliver.current(self.home, DAY)["id"], movie["id"])
                path.touch()
                self.assertIsNone(deliver.current(self.home, DAY))
            self.assertEqual(edit.call_count, 1)
            run()
            self.assertEqual(edit.call_count, 2)

    def test_snapshot_interruption_reuses_only_unchanged_verified_movie(self):
        from automation import deliver
        self.collect(FIRST)
        self.collect(SECOND)
        item = self.accept(self.record())
        movie = daily.reconcile(self.home, DAY, now=NOW, automatic=True)
        ready = day.verify(self.home.state, self.home.archive, DAY, self.home.player_id, now=NOW)
        for reason in ("second_check_required", "source_stale"):
            waiting = dict(ready, status="waiting", reason=reason)
            with patch.object(day, "verify", return_value=waiting):
                self.assertEqual(daily.reconcile(self.home, DAY, now=NOW, automatic=True)["status"], "reused")
                self.assertEqual(deliver.current(self.home, DAY)["id"], movie["id"])
                with patch.object(ingest, "pending", return_value=[dict(requested_at=None)]):
                    self.assertIsNone(deliver.current(self.home, DAY))
                with patch.object(daily, "_choices", return_value={"exclude": [item["sha256"]]}):
                    self.assertIsNone(deliver.current(self.home, DAY))
        for changes in (dict(reason="roster_changed"), dict(revision="new"),
                        dict(gaps={"match":"missing"}), dict(verified=0)):
            with patch.object(day, "verify", return_value=dict(waiting, **changes)):
                self.assertIsNone(deliver.current(self.home, DAY))
        with patch.object(day, "verify", return_value=waiting):
            Path(item["path"]).touch()
            self.assertIsNone(deliver.current(self.home, DAY))

    def test_midnight_pending_upload_original_replay_and_on_demand_narration(self):
        self.collect(FIRST)
        self.assertEqual(self.run_day(FIRST)["reason"], "second_check_required")
        pending = self.record()
        self.collect(SECOND)
        self.assertEqual(self.run_day()["reason"], "pending_upload")
        self.assertEqual(self.notices(), ["对局数据已核齐"])
        source_file = self.accept(pending)
        preview = daily.preview(self.home, DAY, now=NOW)
        self.assertEqual(preview["edit"]["template"], "single")
        manual = daily.preview(self.home, DAY, now=NOW, manual=True)
        self.assertEqual(manual["shots"][0]["sha256"], source_file["sha256"])
        self.assertIsNone(jobs.latest(self.home.exports, DAY))
        original = self.run_day()
        self.assertEqual(original["status"], "published", original)
        from clips import retention
        self.assertEqual(retention.completed(self.home), {f"{source_file['device_id']}_{source_file['capture_id']}"})
        movie = Path(original["path"])
        fingerprint = source.digest(movie)
        self.assertEqual(self.run_day()["status"], "reused")
        self.assertIsNone(jobs.latest(self.home.exports, DAY, kind="voice"))
        self.assertCountEqual(self.notices(), ["录像已入库", "对局数据已核齐", "原声精选开始剪辑", "原声精选已就绪"])
        parent = original["id"]
        cues = editions.script(self.home, DAY, parent)
        self.assertEqual(len(cues), 1)
        self.assertIn("扶", cues[0]["zh"])
        with self.assertRaisesRegex(ValueError, "stale_approval"):
            editions.voice(self.home, DAY, "other")
        with patch.dict(os.environ, {"CLIPS_TTS_BASE_URL": ""}):
            self.assertEqual(editions.voice(self.home, DAY, parent)["reason"], "tts_unconfigured")
        self.assertEqual(fingerprint, source.digest(movie))
        calls = []

        def speak(ja):
            calls.append(ja)
            blob = io.BytesIO()
            with wave.open(blob, "wb") as audio:
                audio.setparams((1, 2, 48000, 0, "NONE", ""))
                audio.writeframes((b"\x00\x11" * 60 + b"\x00\xef" * 60) * 400)
            return blob.getvalue()

        self.assertTrue(movie.with_name("rejoin.wav").is_file())
        with patch("clips.score.compose", side_effect=AssertionError("must reuse original score")):
            voice = editions.voice(self.home, DAY, parent, cues, synth=speak, voice_id="tone")
        self.assertEqual(voice["status"], "published", voice)
        self.assertNotEqual(movie, Path(voice["path"]))
        metadata = jobs.latest(self.home.exports, DAY, kind="voice")
        self.assertEqual(metadata["edit"], jobs.latest(self.home.exports, DAY)["edit"])
        for lang in ("ja", "zh"):
            self.assertIn(cues[0][lang], Path(voice["path"]).with_suffix(f".{lang}.srt").read_text())
        self.assertEqual(editions.voice(self.home, DAY, parent, cues, synth=speak, voice_id="tone")["status"],
                         "reused")
        self.assertEqual(calls, [cues[0]["ja"]])
        self.assertEqual(fingerprint, source.digest(movie))
        self.assertEqual(source.digest(Path(source_file["path"])), source_file["sha256"])
        self.assertIn("日语解说版已就绪", self.notices())
        daily.select_version(self.home, DAY, parent)
        self.assertEqual(self.run_day()["status"], "pinned")
        daily.select_version(self.home, DAY, None)
        self.assertEqual(self.run_day()["status"], "reused")

    def test_retired_source_does_not_replace_published_movie(self):
        from contextlib import closing
        self.collect(FIRST)
        self.collect(SECOND)
        entry = self.accept(self.record())
        original = self.run_day()
        key = f"{entry['device_id']}_{entry['capture_id']}"
        with closing(ingest._database(self.home.state)) as db, db:
            db.execute("INSERT INTO retired VALUES (?,?)", (key, NOW.isoformat()))
        result = daily.reconcile(self.home, DAY, now=NOW, automatic=True)
        self.assertEqual(result["status"], "reused")
        self.assertEqual(result["id"], original["id"])

    def test_draft_then_skip_exclusions_and_late_game(self):
        src = self.accept(self.record())
        selected = {"shots": [{"sha256": src["sha256"], "in_frame": 10, "out_frame": 135}]}
        self.assertEqual(editions.draft(self.home, DAY, selected)["status"], "published")
        self.assertIsNone(jobs.latest(self.home.exports, DAY))
        self.assertEqual(self.notices(), ["录像已入库"])
        self.collect(FIRST)
        self.collect(SECOND)
        cuts = self.home.state / "cuts"
        cuts.mkdir()
        (cuts / f"{DAY}.json").write_text(json.dumps({"exclude": [src["sha256"]]}))
        self.assertEqual(self.run_day()["status"], "skipped")
        self.rows.append(("extra", AT - 120000, "ranked", "pilot"))
        self.collect(SECOND + timedelta(minutes=2))
        self.assertEqual(self.run_day(SECOND + timedelta(minutes=3))["status"], "waiting")
        archive_match(self.home.archive, "extra", logs("extra", start="2026-01-01T15:58:00Z",
                                                       end="2026-01-01T15:58:56Z"))
        self.collect(SECOND + timedelta(minutes=5))
        self.assertEqual(self.run_day(SECOND + timedelta(minutes=6))["status"], "skipped")
        self.assertIn("对局数据已更正", self.notices())
        self.assertIsNone(jobs.latest(self.home.exports, DAY))

    def test_gap_alert_once_after_three_and_no_automatic_day_while_open(self):
        with self.assertRaisesRegex(ValueError, "unclosed_day"):
            self.run_day(MIDNIGHT - timedelta(seconds=1))
        self.assertEqual(self.run_day()["status"], "waiting")
        self.assertEqual(self.notices(), [])
        for hour in (3, 4):
            self.run_day(MIDNIGHT + timedelta(hours=hour))
        self.assertEqual(self.notices(), ["对局数据待核验"])
        self.assertEqual(daily.closed_days(self.home, NOW), [DAY])
        later = NOW + timedelta(days=10)
        self.assertEqual(daily.closed_days(self.home, later), ["2026-01-11"])
        with patch.object(day, "verify", side_effect=AssertionError("unexpected read")):
            self.assertEqual(daily.reconcile(self.home, DAY, now=later, automatic=True)["status"], "skipped")
            work = self.home.state / "automation"
            work.mkdir(exist_ok=True)
            (work / f"{DAY}.sent").touch()
            self.assertEqual(daily.closed_days(self.home, NOW), [])
            self.assertEqual(daily.reconcile(self.home, DAY, now=NOW, automatic=True)["status"], "skipped")
            self.assertEqual(daily.closed_days(self.home, MIDNIGHT + timedelta(days=1)), ["2026-01-02"])

    def test_private_configuration_required(self):
        config = self.root / "host.json"
        data = {key: str(getattr(self.home, key)) for key in ("state", "library", "archive", "inbox", "exports")}
        config.write_text(json.dumps(data))
        with self.assertRaisesRegex(ValueError, "volume_required"):
            Home.load(config)
        config.write_text(json.dumps(dict(data, volume_id="fixture")))
        with patch.dict(os.environ, PUBG_CLIPS_PLAYER_ID="pilot"):
            self.assertEqual(Home.load(config), replace(self.home, volume_id="fixture"))
        config.write_text(json.dumps(dict(data, volume_id="fixture", exports=data["inbox"])))
        with self.assertRaisesRegex(ValueError, "overlapping_roots"):
            Home.load(config)
        with self.assertRaisesRegex(ValueError, "dedicated_outbox_required"):
            watch.flush(self.home, self.home.library, None)

    def check_changed_input(self, fault, expected):
        self.collect(FIRST)
        self.collect(SECOND)
        src = self.accept(self.record())
        payload, _ = archive_match(self.home.archive, "overnight", self.event_log)

        def change_underfoot(edit, materials, target, **args):
            target.write_bytes(b"candidate")
            path = payload if fault == "archive" else Path(src["path"])
            with path.open("r+b") as handle:
                handle.write(b"corrupted")
            return {"duration": 1}

        with patch("clips.editions.render.render", side_effect=change_underfoot):
            result = self.run_day()
        self.assertEqual(result["status"], expected)
        self.assertIsNone(jobs.latest(self.home.exports, DAY))
        self.assertNotIn("原声精选已就绪", self.notices())
        return result

    def test_archive_changed_during_render_prevents_publication(self):
        self.check_changed_input("archive", "superseded")

    def test_damaged_original_aborts_render_before_caching_output(self):
        result = self.check_changed_input("media", "failed")
        self.assertFalse((self.home.exports / DAY / "original" / result["id"]).exists())
