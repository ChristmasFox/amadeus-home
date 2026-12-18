import unittest
from datetime import datetime
from types import SimpleNamespace

from clips.transfer_view import review_keys, values


class ReviewSelection(unittest.TestCase):
    def test_only_selected_reviews_can_be_removed(self):
        items = [SimpleNamespace(key=str(i), phase=phase) for i, phase in enumerate(
            ("review", "accepted", "offline", "sending", "review", "review", "cancel"))]
        self.assertEqual(review_keys(items, ("0", "1", "2", "3", "4", "6", "missing")), ["0", "4"])
        self.assertEqual(review_keys(items, ()), [])

    def test_review_uses_local_time_or_filename(self):
        item = SimpleNamespace(name="2025-04-02T11:12:13+00:00", phase="review", total=0, stored=None)
        local = datetime.fromisoformat(item.name).astimezone()
        self.assertIn(local.strftime("%Y-%m-%d  %H:%M:%S"), values(item)[0])
        item.name = "clip.mkv"
        self.assertEqual(values(item)[0], item.name)
