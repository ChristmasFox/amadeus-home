import hashlib
import plistlib
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from clips import ingest
from clips import ingest_wire as wire
from clips.capture_queue import Queue, Sender

TRACKS = {"mix": 0, "game": 1, "chat": 2, "mic": 3}


class IngestTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.fixture = Path(temp.name) / "four.mkv"
        subprocess.run([
            "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x64:duration=3",
            "-f", "lavfi", "-i", "sine=duration=3", "-map", "0:v", "-map", "1:a",
            "-map", "1:a", "-map", "1:a", "-map", "1:a", "-c:v", "mpeg4", "-c:a", "aac",
            str(cls.fixture)
        ], check=True)

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.state, self.inbox, self.library = [self.root / d for d in ("state", "inbox", "library")]
        self.drop, self.replies = self.inbox / "drop", self.inbox / "replies"
        self.obs = self.root / "obs"
        self.obs.mkdir()
        self.source = self.obs / "save.mkv"
        self.receive()
        self.connect()

    def connect(self):
        self.queue = Queue(self.root / "client", self.obs, "pc", TRACKS)
        self.addCleanup(self.queue.close)
        self.sender = Sender(self.queue, self.drop, self.replies)

    def receive(self):
        return ingest.receive(self.state, self.inbox, self.library)

    def send(self):
        row, = self.queue.outstanding()
        return self.sender.send(row)

    def save(self, source=None):
        self.key = self.queue.press()
        self.assertEqual(self.send(), "saving")
        self.receive()
        entry, = ingest.pending(self.state)
        self.assertIsNotNone(entry["requested_at"])
        self.assertTrue(self.queue.save(self.key, lambda: shutil.copy(source or self.fixture, self.source)))
        self.queue.scan()
        self.receipt = self.replies / f"{self.key}.receipt.json"
        self.part = self.drop / f"{self.key}.0.part"
        self.plan = self.drop / f"{self.key}.plan.json"
        self.ready = self.drop / f"{self.key}.ready.json"

    def test_ssd_retain_on_failure_and_release_on_commit(self):
        from clips import retention
        staging = self.root / "staging"
        staging.mkdir(mode=0o700)
        self.sender.staging = staging
        self.save()
        self.assertEqual(self.send(), "checking")
        staged = staging / self.key / self.part.name
        self.assertTrue(staged.exists())
        self.assertFalse(self.part.exists())
        with patch.object(ingest, "_probe", side_effect=ValueError("bad_tracks")):
            ingest.receive(self.state, self.inbox, self.library, staging=staging)
        self.assertTrue(staged.exists())
        self.assertFalse(self.receipt.exists())
        ingest.receive(self.state, self.inbox, self.library, staging=staging)
        self.assertFalse(staged.parent.exists())
        self.assertFalse((self.replies / f"{self.key}.error.json").exists())
        self.assertEqual(self.send(), "accepted")
        item, = ingest.catalog(self.state, self.library)
        self.assertEqual(Path(item["path"]).read_bytes(), self.fixture.read_bytes())
        self.assertEqual(retention._parts(self.drop, self.key, item), [])
        self.assertTrue(self.source.exists())

    def test_ssd_quota_and_unavailable_share_never_fall_back(self):
        staging = self.root / "staging"
        self.sender.staging = staging
        self.save()
        with self.assertRaises(OSError):
            self.send()
        staging.mkdir(mode=0o700)
        with patch("shutil.disk_usage") as usage:
            usage.return_value.free = 30 << 30
            with self.assertRaises(OSError):
                self.send()
            usage.return_value.free = 100 << 30
            with self.assertRaises(OSError):
                self.sender._part_folder(self.key, 11 << 30)
        self.assertFalse(self.part.exists())
        self.assertTrue(self.source.exists())

    def test_daily_cleanup_is_opt_in_catches_up_once_and_retries(self):
        from datetime import datetime, timedelta
        from types import SimpleNamespace
        from clips import retention
        home = SimpleNamespace(state=self.state)
        start = datetime.fromisoformat("2026-12-20T04:00:00+08:00")
        with patch("clips.retention.sweep", return_value={"errors": 0}) as run:
            self.assertIsNone(retention.scheduled(home, start))
            wire.publish(self.state / "retention.json", {"through": "2026-12-19"})
            self.assertIsNone(retention.scheduled(home, start - timedelta(seconds=1)))
            run.assert_not_called()
            retention.scheduled(home, start)
            run.assert_called_once_with(home, start, apply=True)
            self.assertIsNone(retention.scheduled(home, start + timedelta(hours=1)))
            later = start + timedelta(days=3, hours=1)
            run.return_value = {"errors": 1}
            self.assertEqual(retention.scheduled(home, later), {"errors": 1})
            run.return_value = {"errors": 0}
            self.assertEqual(retention.scheduled(home, later), {"errors": 0})
            self.assertIsNone(retention.scheduled(home, later))

    def pair(self):
        self.queue.close()
        self.queue = Queue(self.root / "paired", self.obs, "gaming", TRACKS)
        self.addCleanup(self.queue.close)
        self.sender = Sender(self.queue, self.drop, self.replies)
        (self.state / "discard.key").write_bytes(b"x"*32)
        self.queue.secret.write_bytes(b"x"*32)

    def test_discard_accepted_and_preserve_custom_files(self):
        self.pair()
        self.save()
        self.send()
        self.receive()
        self.assertEqual(self.send(), "accepted")
        original = Path(ingest.catalog(self.state, self.library)[0]["path"])
        other = original.parent / "other.mkv"
        other.write_bytes(b"preserved")
        self.assertEqual(self.queue.latest_press()["key"], self.key)
        self.queue.discard([self.key])
        self.assertEqual(self.send(), "deleting")
        self.assertTrue(self.source.exists())
        self.assertEqual(self.receive(), [])
        self.assertFalse(original.exists())
        self.assertFalse(self.part.exists())
        self.assertTrue(other.exists())
        self.assertEqual(self.send(), "discarded")
        self.assertFalse(self.source.exists())
        self.assertEqual(self.queue.transfers(), [])
        self.assertIsNone(self.queue.latest_press())
        self.assertEqual(self.receive(), [])
        self.assertEqual(ingest.catalog(self.state, self.library), [])

    def test_discard_before_upload_and_reconnect(self):
        self.pair()
        self.save()
        self.queue.discard([self.key])
        self.queue.close()
        self.queue = Queue(self.root / "paired", self.obs, "gaming", TRACKS)
        self.addCleanup(self.queue.close)
        self.sender = Sender(self.queue, self.drop, self.replies)
        self.assertEqual(self.send(), "deleting")
        self.receive()
        self.assertFalse(ingest.pending(self.state))
        self.source.write_bytes(b"replacement")
        self.assertEqual(self.send(), "discarded")
        self.assertEqual(self.source.read_bytes(), b"replacement")

    def test_discard_during_save_and_batch_rollback(self):
        self.pair()
        key = self.queue.press()
        with self.assertRaises(ValueError):
            self.queue.discard([key, "invalid"])
        self.assertFalse(self.queue.deleting(key))
        self.queue.discard([key])
        self.assertTrue(self.queue.save(key, lambda: shutil.copy(self.fixture, self.source)))
        self.assertEqual(self.send(), "deleting")
        self.receive()
        self.assertEqual(self.send(), "discarded")
        self.assertFalse(self.source.exists())

    def test_discard_mid_transfer_does_not_publish_commit(self):
        self.pair()
        self.save()
        publish = wire.publish
        def intercept(path, payload):
            publish(path, payload)
            if path == self.part:
                self.queue.discard([self.key])
        with patch.object(wire, "publish", intercept):
            self.assertEqual(self.send(), "deleting")
        self.assertFalse(self.ready.exists())
        self.assertEqual(self.send(), "deleting")
        self.receive()
        self.assertFalse(self.part.exists())
        self.assertEqual(self.send(), "discarded")

    def test_undo_does_not_fall_back_after_missed_press(self):
        self.pair()
        self.save()
        with patch.object(wire, "utc", return_value="2099-01-01T00:00:00+00:00"):
            self.assertIsNone(self.queue.latest_press())
        other = self.queue.press()
        self.assertFalse(self.queue.save(other, lambda: self.source))
        self.assertIsNone(self.queue.latest_press())

    def test_discard_rejects_forgery_and_protects_keep(self):
        self.pair()
        self.save()
        self.send()
        self.receive()
        self.send()
        original = Path(ingest.catalog(self.state, self.library)[0]["path"])
        request = self.drop / f"{self.key}.discard.json"
        wire.publish(request, wire.removal(b"y"*32, self.key, "0"*32, "discard"))
        self.receive()
        self.assertTrue(original.exists())
        (original.parent / "KEEP").touch()
        self.queue.discard([self.key])
        self.assertEqual(self.send(), "deleting")
        self.receive()
        self.assertEqual(self.send(), "protected")
        self.assertTrue(original.exists())
        self.assertTrue(self.source.exists())
        self.assertEqual(self.queue.transfers()[0].phase, "accepted")

    def test_compact_completed_only_and_resume_receipt(self):
        from contextlib import closing
        from types import SimpleNamespace
        from clips import retention
        self.pair()
        self.save()
        self.send()
        home = SimpleNamespace(state=self.state, inbox=self.inbox)
        with closing(ingest._database(self.state)) as db:
            self.assertEqual(retention.compact_inbox(home, db), 0)
            self.assertTrue(self.part.exists())
            self.receive()
            raw = self.receipt.read_bytes()
            self.assertGreater(retention.compact_inbox(home, db), 0)
            self.assertEqual(retention.compact_inbox(home, db), 0)
        self.assertFalse(self.part.exists())
        self.assertFalse(self.receipt.exists())
        history = wire.archive_folder(self.inbox, self.key)
        self.assertEqual((history/self.part.name).read_bytes(), self.fixture.read_bytes())
        self.assertEqual(wire.reply_path(self.replies, self.key, "receipt").read_bytes(), raw)
        self.assertEqual(self.send(), "accepted")
        self.receive()
        self.assertFalse(self.receipt.exists())
        self.queue.discard([self.key])
        self.assertEqual(self.send(), "deleting")
        self.receive()
        self.assertFalse((history/self.part.name).exists())
        self.assertEqual(self.send(), "discarded")

    def test_filed_blocks_and_release(self):
        from types import SimpleNamespace
        from datetime import timedelta
        from clips import retention, local_retention
        self.save()
        self.send()
        self.receive()
        self.assertEqual(self.send(), "accepted")
        item, = ingest.catalog(self.state, self.library)
        now = wire.timestamp(item["stored_at"]) + timedelta(days=2)
        home = SimpleNamespace(state=self.state, inbox=self.inbox, library=self.library,
                               check_storage=lambda: None, staging=self.root/"ssd")
        with patch("clips.retention.completed", return_value={self.key}):
            result = retention.sweep(home, now, apply=True)
        self.assertEqual(result["blocks"], 1)
        self.assertEqual(result["released"], 1)
        self.assertFalse(self.receipt.exists())
        self.assertEqual(local_retention.sweep(self.queue, self.replies, now, apply=False)["files"], 1)
        self.assertTrue(self.source.exists())

    def test_retention(self):
        from datetime import timedelta
        from types import SimpleNamespace
        from clips import retention, local_retention
        self.save()
        self.send()
        self.receive()
        self.assertEqual(self.send(), "accepted")
        entry, = ingest.catalog(self.state, self.library)
        path = Path(entry["path"])
        now = wire.timestamp(entry["stored_at"])
        home = SimpleNamespace(state=self.state, inbox=self.inbox, library=self.library, check_storage=lambda: None)
        def run(days, ready=True, apply=True):
            with patch("clips.retention.completed", return_value={self.key} if ready else set()):
                return retention.sweep(home, now + timedelta(days=days), apply=apply)
        def client():
            return local_retention.sweep(self.queue, self.replies, now + timedelta(days=2), apply=True)
        self.assertEqual(run(0.999)["released"], 0)
        self.assertEqual(run(8, ready=False)["originals"], 0)
        self.assertEqual(run(1, apply=False)["blocks"], 1)
        self.assertTrue(self.part.exists())
        self.assertEqual(client()["files"], 0)
        keep = path.parent / "KEEP"
        keep.touch()
        self.assertEqual(run(9)["released"], 0)
        keep.unlink()
        self.assertEqual(run(1)["blocks"], 1)
        self.assertFalse(self.part.exists())
        self.assertEqual(self.receive(), [])
        side = self.source.with_name(self.source.name + ".keep")
        side.touch()
        self.assertEqual(client()["files"], 0)
        side.unlink()
        self.assertEqual(client()["files"], 1)
        self.assertFalse(self.source.exists())
        self.assertEqual(run(6.999)["originals"], 0)
        other = path.parent / "custom.mkv"
        other.write_bytes(b"preserved")
        self.assertEqual(run(7)["originals"], 1)
        self.assertFalse(path.exists())
        self.assertTrue(other.is_file())
        self.assertEqual(self.receive(), [])
        self.assertEqual(ingest.catalog(self.state, self.library), [])
        self.assertEqual(run(8)["originals"], 0)

    def test_missing_or_corrupted_original_never_unlocks_cleanup(self):
        from datetime import timedelta
        from types import SimpleNamespace
        from clips import retention
        self.save()
        self.send()
        self.receive()
        entry, = ingest.catalog(self.state, self.library)
        path = Path(entry["path"])
        now = wire.timestamp(entry["stored_at"]) + timedelta(days=9)
        home = SimpleNamespace(state=self.state, inbox=self.inbox, library=self.library, check_storage=lambda: None)
        with patch("clips.retention.completed", return_value={self.key}):
            path.write_bytes(b"A" * entry["bytes"])
            self.assertEqual(retention.sweep(home, now, apply=True)["errors"], 1)
            path.unlink()
            self.assertEqual(ingest.catalog(self.state, self.library), [])
            self.assertEqual(self.receive(), [])
            self.assertEqual(retention.sweep(home, now, apply=True)["missing"], 1)
            self.assertTrue(self.part.exists())
            self.assertFalse((self.replies / f"{self.key}.release.json").exists())

    def test_end_to_end_and_cold_recovery_from_private_manifest(self):
        self.save()
        self.assertEqual(self.send(), "checking")
        self.assertNotEqual(self.queue.status(), "safe")
        event, = self.receive()
        self.assertEqual(event["kind"], "upload_ok")
        self.assertFalse(ingest.pending(self.state))
        original, = ingest.catalog(self.state, self.library)
        self.assertTrue(original["timing_trusted"])
        self.assertEqual(original["tracks"], TRACKS)
        self.assertGreater(original["duration"], 2.9)
        self.assertEqual(Path(original["path"]).read_bytes(), self.source.read_bytes())
        receipt = wire.read_json(self.receipt)
        self.assertEqual(receipt["sha256"], hashlib.sha256(self.source.read_bytes()).hexdigest())
        self.assertEqual(self.receive(), [])
        self.assertEqual(ingest.events(self.state), [event])
        self.receipt.unlink()
        self.queue.close()
        self.connect()
        self.queue.scan()
        self.assertNotEqual(self.queue.status(), "safe")
        self.assertEqual(self.send(), "checking")
        self.receive()
        self.assertEqual(wire.read_json(self.receipt), receipt)
        self.assertEqual(self.send(), "accepted")
        self.queue.scan()
        self.assertEqual(self.queue.status(), "safe")
        self.queue.press()
        self.assertNotEqual(self.queue.status(), "safe")
        self.inbox.rename(self.root / "old-inbox")
        self.state = self.root / "new-state"
        self.assertEqual(self.receive(), [event])
        self.assertEqual(wire.read_json(self.receipt), receipt)
        self.assertEqual(ingest.catalog(self.state, self.library), [original])

    def test_dated_folder_and_legacy_catalog(self):
        self.save()
        self.send()
        self.receive()
        entry, = ingest.catalog(self.state, self.library)
        folder = Path(entry["path"]).parent
        self.assertRegex(folder.relative_to(self.library.resolve()).as_posix(), r"^\d{4}-\d\d-\d\d/\d\d-\d\d-\d\d$")
        self.assertEqual(ingest.destination(self.library, entry).name, folder.name + " (2)")
        folder.rename(self.library / self.key)
        self.assertEqual(self.receive(), [])
        old, = ingest.catalog(self.state, self.library)
        self.assertEqual(Path(old["path"]).parent.name, self.key)
        self.assertEqual(ingest.destination(self.library, dict(requested_at=None,
                         stored_at="2025-01-01T18:00:00+00:00")), self.library / "2025-01-02" / "02-00-00")

    def test_crash_after_publication_recovers_receipt(self):
        self.save()
        self.send()
        with patch.object(ingest, "_index", side_effect=SystemExit), self.assertRaises(SystemExit):
            self.receive()
        self.assertFalse(self.receipt.exists())
        source = next(self.library.glob("*/*/original.mkv"))
        self.assertEqual(source.read_bytes(), self.fixture.read_bytes())
        self.assertEqual(ingest.catalog(self.state, self.library), [])
        success, = self.receive()
        self.assertEqual(success["kind"], "upload_ok")
        self.assertEqual(self.send(), "accepted")
        self.assertEqual(self.receive(), [])

    def test_never_reissue_receipt_for_damaged_archive(self):
        self.save()
        self.send()
        self.receive()
        self.receipt.unlink()
        archived = next(self.library.glob("*/*/original.mkv"))
        archived.write_bytes(bytes(archived.stat().st_size))
        self.assertEqual(self.receive()[0]["kind"], "upload_failed")
        self.assertFalse(self.receipt.exists())

    def test_disappearing_local_source_requires_review_not_silent_success(self):
        self.save()
        self.source.unlink()
        self.assertEqual(self.send(), "review")
        self.assertEqual(self.queue.status(), "review")
        self.assertFalse(self.receipt.exists())

    def test_restart_resumes_only_verified_blocks(self):
        with patch.object(wire, "BLOCK", 64 << 10):
            self.save()
            real = wire.publish

            def interrupted(path, data, **kwargs):
                if path.name.endswith(".1.part"):
                    raise OSError("offline")
                real(path, data, **kwargs)

            with patch.object(wire, "publish", interrupted), self.assertRaises(OSError):
                self.send()
            before = self.part.stat().st_ino
            self.receive()
            self.assertFalse(self.receipt.exists())
            self.queue.close()
            self.connect()
            self.send()
            self.assertEqual(self.part.stat().st_ino, before)
            self.receive()
            self.send()
            self.receive()
            self.assertEqual(self.send(), "accepted")
            self.assertEqual([(ev["kind"], ev.get("reason")) for ev in ingest.events(self.state)],
                             [("upload_ok", None)])

    def test_corrupt_equal_size_chunk_retries_and_preserves_original(self):
        self.save()
        self.send()
        self.part.write_bytes(bytes(self.part.stat().st_size))
        failure, = self.receive()
        self.assertEqual(failure["kind"], "upload_failed")
        self.assertEqual(self.receive(), [])
        self.assertFalse(self.receipt.exists())
        self.assertFalse(ingest.catalog(self.state, self.library))
        self.send()
        success, = self.receive()
        self.assertEqual(success["kind"], "upload_recovered")
        self.assertEqual(self.send(), "accepted")
        original, = ingest.catalog(self.state, self.library)
        bad = wire.read_json(self.plan) | {"sha256": "0"*64}
        wire.publish(self.plan, bad)
        conflict, = self.receive()
        self.assertEqual(conflict["reason"], "id_conflict")
        self.assertEqual(wire.read_json(self.receipt)["sha256"], original["sha256"])
        self.assertEqual(Path(original["path"]).read_bytes(), self.fixture.read_bytes())

    def test_unmatched_or_delayed_receipts_never_unlock(self):
        self.save()
        self.send()
        self.receive()
        real = wire.read_json(self.receipt)
        for corrupt in ({"sha256": "0"*64}, {"bytes": 0}, {"device_id": "other"}, {"capture_id": "0"*32}):
            wire.publish(self.receipt, real | corrupt)
            with self.assertRaises(ValueError):
                self.send()
            self.assertNotEqual(self.queue.status(), "safe")
        self.receive()
        self.assertEqual(self.send(), "accepted")
        self.queue.scan()
        self.assertEqual(self.queue.status(), "safe")

    def test_bad_media_about_eof_and_hash(self):
        damaged = self.root / "bad.mkv"
        data = self.fixture.read_bytes()
        damaged.write_bytes(data[:len(data)//3])
        self.save(damaged)
        self.send()
        self.assertEqual(self.receive()[0]["kind"], "upload_failed")
        self.assertFalse(self.receipt.exists())

    def test_wrong_volume_has_no_side_effects(self):
        root = self.root / "missing"
        with self.assertRaises(ValueError):
            ingest.receive(root / "state", root / "inbox", root / "library", volume_id="wrong")
        self.assertFalse(root.exists())
        with self.assertRaises(ValueError):
            ingest.roots(self.state, self.inbox, self.inbox / "library", None)
        self.assertFalse((self.inbox / "library").exists())

    def test_existing_wrong_mount_uuid_never_creates_state(self):
        root = self.root.resolve()
        info = plistlib.dumps({"MountPoint": str(root), "VolumeUUID": "other"})
        fresh_state = self.root / "unused"
        with patch.object(Path, "is_mount", lambda p: p == root), \
                patch.object(subprocess, "check_output", return_value=info), \
                self.assertRaisesRegex(ValueError, "wrong_volume"):
            ingest.receive(fresh_state, self.inbox, self.library, volume_id="expected")
        self.assertFalse(fresh_state.exists())
        self.assertFalse(list(self.library.iterdir()))

    def test_untrusted_manifest_symlink_and_quota(self):
        self.save()
        self.send()
        original = wire.read_json(self.plan)
        for fields in ({"path": "/etc"}, {"path": "../../escape"}, {"bytes": wire.LIMIT+1},
                       {"tracks": {"chat": 0, "game": 0}}, {"blocks": []}, {"bytes": True}):
            wire.publish(self.plan, original | fields)
            self.receive()
            self.assertFalse(self.receipt.exists())
        wire.publish(self.plan, original)
        self.part.unlink()
        self.part.symlink_to(self.fixture)
        self.receive()
        self.assertFalse(self.receipt.exists())
        self.assertFalse(ingest.catalog(self.state, self.library))

    def test_capacity_guard_and_excessive_clock_drift(self):
        self.save()
        self.send()
        wire.publish(self.ready, wire.read_json(self.ready) | {"clock_offset_ms": 4000})
        with patch.object(shutil, "disk_usage", return_value=shutil.disk_usage(self.root)._replace(free=0)):
            self.assertEqual(self.receive()[0]["reason"], "low_space")
            self.assertFalse(self.receipt.exists())
        self.receive()
        original, = ingest.catalog(self.state, self.library)
        self.assertFalse(original["timing_trusted"])
        self.assertEqual(self.send(), "accepted")

    def test_review_requires_explicit_resolution(self):
        key = self.queue.press()
        self.send()
        self.receive()
        with self.assertRaises(TimeoutError):
            self.queue.save(key, lambda: (_ for _ in ()).throw(TimeoutError()))
        self.assertEqual(self.queue.status(), "review")
        self.queue.resolve(key)
        self.send()
        self.receive()
        self.assertFalse(ingest.pending(self.state))
        self.assertEqual(self.queue.status(), "scanning")
        self.queue.scan()
        self.assertEqual(self.queue.status(), "idle")

    def test_offline_then_cancel_replays_only_fixed_failure(self):
        key = self.queue.press()
        with self.assertRaisesRegex(TimeoutError, "fake"):
            self.queue.save(key, lambda: (_ for _ in ()).throw(TimeoutError("fake local details")))
        self.queue.resolve(key)
        self.queue.close()
        self.connect()
        self.assertEqual(self.send(), "cancelled")
        event, = self.receive()
        self.assertEqual(event["kind"], "upload_failed")
        self.assertEqual(event["reason"], "obs_failed")
        self.assertEqual(set(event), {"kind", "reason", "key"})
        self.assertEqual(self.receive(), [])
        self.assertEqual(ingest.events(self.state), [event])
        self.assertFalse(ingest.pending(self.state))
        self.assertFalse(list(self.replies.glob("*.receipt.json")))

    def test_untrusted_issue_rejected(self):
        key = self.queue.press()
        self.send()
        path = self.drop / f"{key}.pending.json"
        wire.publish(path, {**wire.read_json(path), "issue": "arbitrary notice"})
        failure, = self.receive()
        self.assertEqual(failure["reason"], "upload_invalid")
        self.assertFalse((self.replies / f"{key}.ack.json").exists())

    def test_second_save_announced_while_first_file_transfers(self):
        now = [0.]
        with patch("time.monotonic", side_effect=lambda: now[0]), patch.object(wire, "BLOCK", 64 << 10):
            self.save()
            real = wire.publish
            seen = []

            def upload(path, data, **kwargs):
                real(path, data, **kwargs)
                if path == self.part:
                    self.queue.press()
                    now[0] += 1
                if path == self.ready:
                    seen.extend(self.drop.glob("*.pending.json"))

            with patch.object(wire, "publish", upload):
                self.send()
            self.assertEqual(len(seen), 2)

    def test_slow_first_clock_handshake_repeats_before_commit(self):
        now = [0.]
        with patch("time.monotonic", side_effect=lambda: now[0]):
            self.save()
            now[0] += 5
            self.send()
            self.receive()
            self.send()
            self.receive()
            actual, = ingest.catalog(self.state, self.library)
            self.assertTrue(actual["timing_trusted"])
            self.assertLessEqual(actual["clock_uncertainty_ms"], 1000)

    def test_route_failure_is_logged_locally_and_retries_silently(self):
        shutil.copy(self.fixture, self.source)
        self.queue.scan()
        self.queue.scan()

        def offline():
            raise subprocess.CalledProcessError(1, "route")

        self.sender = Sender(self.queue, self.drop, self.replies, check_route=offline)
        with self.assertRaises(subprocess.CalledProcessError):
            self.send()
        self.assertFalse(list(self.drop.iterdir()))
        self.queue.close()
        self.connect()
        self.send()
        self.assertEqual(self.receive(), [])
        self.assertIn("stage=route", (self.root / "client/transfer.log").read_text())
        self.assertEqual(self.receive(), [])
        self.send()
        success, = self.receive()
        self.assertEqual(success["kind"], "upload_ok")
        self.assertEqual(ingest.events(self.state), [success])

    def test_stall_clock_resets_only_on_verified_progress(self):
        with patch("clips.ingest.time.time", return_value=1000) as clock:
            self.save()
            self.send()
            ready = wire.read_json(self.ready)
            self.ready.unlink()
            clock.return_value = 1299
            self.assertEqual(self.receive(), [])
            clock.return_value = 1598
            self.part.touch()
            self.assertEqual(self.receive(), [])
            clock.return_value = 1599
            warning, = self.receive()
            self.assertEqual(warning["reason"], "upload_stalled")
            clock.return_value += 600
            self.assertEqual(self.receive(), [])
            wire.publish(self.ready, ready)
            success, = self.receive()
            self.assertEqual(success["kind"], "upload_recovered")
            self.assertEqual(self.receive(), [])

    def test_legacy_interrupt_does_not_reset_timer_or_replay(self):
        with patch("clips.ingest.time.time", return_value=1000) as clock:
            self.save()
            path = self.drop / f"{self.key}.pending.json"
            clock.return_value = 1280
            wire.publish(path, {**wire.read_json(path), "issue": "upload_interrupted"})
            self.assertEqual(self.receive(), [])
            clock.return_value = 1300
            notice, = self.receive()
            self.assertEqual(notice["reason"], "upload_stalled")

    def test_route_rechecked_during_transfer(self):
        now = [0.]
        calls = []

        def route():
            calls.append(now[0])
            if now[0] > 0:
                raise subprocess.CalledProcessError(1, "route")

        with patch("time.monotonic", side_effect=lambda: now[0]), patch.object(wire, "BLOCK", 64 << 10):
            self.sender = Sender(self.queue, self.drop, self.replies, check_route=route)
            self.save()
            real = wire.publish

            def upload(path, data, **kwargs):
                real(path, data, **kwargs)
                if path == self.part:
                    now[0] += 16

            with patch.object(wire, "publish", upload), self.assertRaises(subprocess.CalledProcessError):
                self.send()
            self.assertEqual(calls, [0, 16])
            self.assertFalse(self.ready.exists())
            self.assertNotEqual(self.queue.status(), "safe")

    def test_waiting_for_clock_does_not_send_the_same_media_again(self):
        key = self.queue.press()
        self.assertTrue(self.queue.save(key, lambda: shutil.copy(self.fixture, self.source)))
        self.assertEqual(self.send(), "upload")
        part = self.drop / f"{key}.0.part"
        before = part.stat().st_ino
        self.assertEqual(self.send(), "upload")
        self.assertEqual(part.stat().st_ino, before)
        self.receive()
        self.assertEqual(self.send(), "checking")
        self.assertEqual(part.stat().st_ino, before)
        self.receive()
        self.assertEqual(self.send(), "accepted")

    def test_reviewed_missing_source_releases_rejected_commit(self):
        self.save()
        self.send()
        self.part.write_bytes(bytes(self.part.stat().st_size))
        self.assertEqual(self.receive()[0]["kind"], "upload_failed")
        self.source.unlink()
        self.assertEqual(self.send(), "review")
        self.assertTrue(ingest.pending(self.state))
        self.queue.resolve(self.key)
        self.assertEqual(self.send(), "cancelled")
        self.receive()
        self.assertFalse(ingest.pending(self.state))
        self.assertFalse(self.receipt.exists())
        self.assertTrue(self.part.exists())

    def test_cancel_cannot_remove_an_accepted_recording(self):
        self.save()
        self.send()
        self.receive()
        request = self.drop / f"{self.key}.pending.json"
        wire.publish(request, {**wire.read_json(request), "cancelled": True, "issue": "obs_failed"})
        self.assertEqual(self.receive(), [])
        self.assertEqual(self.send(), "accepted")
        self.assertEqual(len(ingest.catalog(self.state, self.library)), 1)


class WindowsReplyTests(unittest.TestCase):
    def test_smb_fstat_unsupported_checks_same_handle(self):
        unsupported = OSError("unsupported")
        unsupported.winerror = 50
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "progress.json"
            path.write_bytes(b"{}")
            with patch.object(wire.os, "fstat", side_effect=unsupported), patch.object(
                wire, "_windows_regular", return_value=True
            ) as check:
                self.assertEqual(wire.read_json(path), {})
                check.assert_called_once()
                check.return_value = False
                with self.assertRaisesRegex(ValueError, "bad_file"):
                    wire.read_json(path)
            with patch.object(wire.os, "fstat", side_effect=PermissionError):
                with self.assertRaises(PermissionError):
                    wire.read_json(path)
