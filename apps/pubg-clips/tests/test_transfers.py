import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from clips import ingest_wire as wire
from clips.capture_queue import Queue, Sender


class Transfers(unittest.TestCase):
    def test_progress_includes_reused_blocks_but_requires_receipt(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(wire, "BLOCK", 4):
            root = Path(tmp)
            drop, replies = root / "drop", root / "replies"
            drop.mkdir()
            replies.mkdir()
            q = Queue(root / "state", root, "gaming", {"mix": 0})
            self.addCleanup(q.close)
            (root / "a.mkv").write_bytes(b"123456")
            q.scan()
            q.scan()
            row, = q.outstanding()
            key = row["key"]
            sender = Sender(q, drop, replies)
            self.assertEqual(q.transfers()[0].phase, "queued")
            (drop / f"{key}.0.part").write_bytes(b"1234")
            wire.publish(replies / f"{key}.progress.json", {"0": [wire.block_digest(b"1234")]})
            save = wire.publish
            def publish(path, data):
                if path.suffix == ".part":
                    self.assertEqual(q.transfers()[0].sent, 4)
                    raise OSError("network down")
                save(path, data)
            with patch.object(wire, "publish", publish), self.assertRaises(OSError):
                sender.send(row)
            self.assertEqual(q.transfers()[0].phase, "offline")
            sender.send(q.outstanding()[0])
            item, = q.transfers()
            self.assertEqual((item.phase, item.sent, item.total), ("checking", 6, 6))
            self.assertNotEqual(q.status(), "safe")
            q.finish(key, {"stored_at": wire.utc()})
            self.assertEqual(q.transfers()[0].phase, "accepted")

    def test_list_prioritizes_pending_and_caps_completed_history(self):
        from clips.transfer_view import badge, values

        with tempfile.TemporaryDirectory() as tmp:
            q = Queue(Path(tmp), Path(tmp), "gaming", {"mix": 0})
            self.addCleanup(q.close)
            for index in range(52):
                (Path(tmp) / f"{index}.mkv").write_bytes(b"replay")
            q.scan()
            q.scan()
            for row in q.outstanding():
                q.finish(row["key"], {"stored_at": wire.utc()})
            key = q.press()
            items = q.transfers()
            self.assertEqual(len(items), 51)
            self.assertEqual(items[0].key, key)
            self.assertEqual(values(items[1])[1], "已入库")
            self.assertEqual(len({badge(s, "blue").tobytes() for s in
                                  ("upload", "safe", "offline", "idle", "checking")}), 5)
