from __future__ import annotations

import json
import secrets
import struct
import sys
import tempfile
import threading
import unittest
import zlib
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib import error as urlerror, request

if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from service import AssetStore, Handler, ServiceError, engine_scale_for_target, inspect_image


def png(width: int, height: int, color: bytes = b"\xff\x00\x00") -> bytes:
    raw = b"".join(b"\x00" + color * width for _ in range(height))

    def chunk(kind: bytes, payload: bytes) -> bytes:
        return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", zlib.crc32(kind + payload) & 0xffffffff)

    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


class FakeEngine:
    name = "fake-accelerated-test"

    def readiness(self):
        return {"status": "ready", "engine": self.name, "accelerator": "test"}

    def upscale(self, source: Path, destination: Path, scale: int, mode: str, target: tuple[int, int] | None = None) -> None:
        data = source.read_bytes()
        _, width, height = inspect_image(data, "image/png")
        output_width, output_height = target or (width * scale, height * scale)
        destination.write_bytes(png(output_width, output_height, b"\x00\xff\x00" if mode == "anime" else b"\x00\x00\xff"))


class AssetServiceTests(unittest.TestCase):
    def test_png_registry_and_traversal_defense(self):
        with tempfile.TemporaryDirectory() as directory:
            store = AssetStore(directory, engine=FakeEngine())
            asset = store.register(png(3, 2), "image/png", "generated", {"conversationId": "session-a"})
            self.assertTrue(asset.image_id.startswith("img_"))
            self.assertEqual((asset.width, asset.height), (3, 2))
            self.assertEqual(store.path_for(asset.storage_key).read_bytes(), png(3, 2))
            with self.assertRaises(ServiceError):
                store.path_for("../escape.png")
            with self.assertRaises(ServiceError):
                store.get("img_00000000000000000000000000000000")

    def test_gif_registry_preserves_animation_bytes(self):
        header = bytes.fromhex("47494638396101000100800000000000ffffff")
        first = bytes.fromhex("21f904000a0000002c0000000001000100000202440100")
        second = bytes.fromhex("21f904000a0000002c00000000010001000002024c0100")
        animation = header + first + second + b";"
        with tempfile.TemporaryDirectory() as directory:
            store = AssetStore(directory, engine=FakeEngine())
            asset = store.register(animation, "image/gif", "generated")
            self.assertTrue(asset.storage_key.endswith(".gif"))
            self.assertEqual((asset.mime_type, asset.width, asset.height), ("image/gif", 1, 1))
            self.assertEqual(store.path_for(asset.storage_key).read_bytes(), animation)
            with self.assertRaises(ServiceError) as rejected:
                store.upscale(asset.image_id, None, None, 2, "auto")
            self.assertEqual(rejected.exception.code, "animated_gif_upscale_unsupported")

    def test_reply_precedes_recent_image(self):
        with tempfile.TemporaryDirectory() as directory:
            store = AssetStore(directory, engine=FakeEngine())
            older = store.register(png(2, 2), "image/png", "generated", {"conversationId": "session-a", "messageId": "old-message"})
            newer = store.register(png(2, 2), "image/png", "generated", {"conversationId": "session-a", "messageId": "new-message"})
            self.assertEqual(store.resolve(conversation_id="session-a", reply_message_id="old-message").image_id, older.image_id)
            self.assertEqual(store.resolve(conversation_id="session-a").image_id, newer.image_id)

    def test_recent_resolution_is_conversation_scoped(self):
        with tempfile.TemporaryDirectory() as directory:
            store = AssetStore(directory, engine=FakeEngine())
            first = store.register(png(2, 2), "image/png", "generated", {"conversationId": "session-a"})
            store.register(png(2, 2), "image/png", "generated", {"conversationId": "session-b"})
            self.assertEqual(store.resolve(conversation_id="session-a").image_id, first.image_id)
            with self.assertRaises(ServiceError):
                store.resolve(conversation_id="session-c")

    def test_upscale_preserves_original_and_records_lineage(self):
        with tempfile.TemporaryDirectory() as directory:
            store = AssetStore(directory, engine=FakeEngine())
            original = store.register(png(4, 3), "image/png", "generated", {"conversationId": "session-a", "styleHint": "anime"})
            derived = store.upscale(original.image_id, None, None, 2, "auto")
            self.assertEqual(derived.parent_image_id, original.image_id)
            self.assertEqual((derived.width, derived.height), (8, 6))
            self.assertEqual(derived.transform["profile"], "anime")
            self.assertEqual(store.get(original.image_id).storage_key, original.storage_key)
            self.assertNotEqual(derived.storage_key, original.storage_key)

    def test_omitted_multiplier_defaults_to_2_and_explicit_4_remains_4(self):
        with tempfile.TemporaryDirectory() as directory:
            store = AssetStore(directory, engine=FakeEngine())
            original = store.register(png(4, 3), "image/png", "generated")
            default = store.upscale(original.image_id, None, None, None, "auto")
            self.assertEqual((default.width, default.height), (8, 6))
            self.assertEqual(default.transform["scale"], 2)
            four = store.upscale(original.image_id, None, None, 4, "auto")
            self.assertEqual((four.width, four.height), (16, 12))
            self.assertEqual(four.transform["scale"], 4)

    def test_default_2x_succeeds_but_explicit_4x_respects_output_pixel_limit(self):
        with tempfile.TemporaryDirectory() as directory:
            store = AssetStore(directory, engine=FakeEngine(), max_output_pixels=100)
            original = store.register(png(4, 4), "image/png", "generated")
            default = store.upscale(original.image_id, None, None, None, "auto")
            self.assertEqual(default.transform["scale"], 2)
            with self.assertRaises(ServiceError) as rejected:
                store.upscale(original.image_id, None, None, 4, "auto")
            self.assertEqual(rejected.exception.code, "image_output_limit_exceeded")

    def test_4k_resolution_profile_caps_long_edge(self):
        with tempfile.TemporaryDirectory() as directory:
            store = AssetStore(directory, engine=FakeEngine())
            original = store.register(png(640, 1000), "image/png", "generated")
            derived = store.upscale(original.image_id, None, None, 4, "realistic", "4k")
            self.assertEqual((derived.width, derived.height), (2458, 3840))
            self.assertEqual(derived.transform["scale"], 4)
            self.assertEqual(derived.transform["resolution"], "4k")
            self.assertEqual(derived.transform["engineScale"], 2)

    def test_capped_4x_uses_bounded_inference_scale_but_keeps_requested_dimensions(self):
        self.assertEqual(engine_scale_for_target(1185, 2560, 4, (1778, 3840)), 2)
        self.assertEqual(engine_scale_for_target(640, 960, 4, (2560, 3840)), 4)

    def test_bounds_and_invalid_types_fail_closed(self):
        with self.assertRaises(ServiceError):
            inspect_image(b"not-an-image", "image/png")
        with tempfile.TemporaryDirectory() as directory:
            store = AssetStore(directory, engine=FakeEngine())
            original = store.register(png(2, 2), "image/png", "generated")
            with self.assertRaises(ServiceError):
                store.upscale(original.image_id, None, None, 3, "auto")
            with self.assertRaises(ServiceError):
                store.upscale(original.image_id, None, None, 2, "watercolor")

    def test_metrics_endpoint_auth_counters_histograms_and_pixels(self):
        token = secrets.token_urlsafe(32)
        with tempfile.TemporaryDirectory() as directory:
            store = AssetStore(directory, engine=FakeEngine())
            handler_cls = type("TestImageHandler", (Handler,), {"store": store, "token": token})
            server = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            base = f"http://127.0.0.1:{server.server_address[1]}"
            try:
                with self.assertRaises(urlerror.HTTPError) as unauth:
                    request.urlopen(request.Request(base + "/metrics"))
                self.assertEqual(unauth.exception.code, 401)

                with self.assertRaises(urlerror.HTTPError) as wrong:
                    request.urlopen(request.Request(base + "/metrics", headers={"Authorization": "Bearer wrong"}))
                self.assertEqual(wrong.exception.code, 401)

                original = store.register(png(4, 3), "image/png", "generated", {"styleHint": "anime"})
                derived = store.upscale(original.image_id, None, None, 2, "auto")
                self.assertEqual((derived.width, derived.height), (8, 6))
                with self.assertRaises(ServiceError):
                    store.upscale(original.image_id, None, None, 3, "auto")

                def boom(*_args, **_kwargs):
                    raise RuntimeError("engine_crash")

                store.engine.upscale = boom
                with self.assertRaises(ServiceError):
                    store.upscale(original.image_id, None, None, 2, "realistic")

                with request.urlopen(request.Request(base + "/metrics", headers={"Authorization": f"Bearer {token}"})) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(resp.headers.get("Content-Type"), "text/plain; version=0.0.4; charset=utf-8")
                    body = resp.read().decode("utf-8")

                self.assertNotIn(token, body)
                self.assertIn('image_backend_ready{service="amadeus-image"} 1', body)
                self.assertIn('image_in_flight_requests{service="amadeus-image"} 0', body)
                self.assertIn(
                    'image_requests_total{service="amadeus-image",route="/v1/assets/import",profile="import",status="ok"} 1',
                    body,
                )
                self.assertIn(
                    'image_requests_total{service="amadeus-image",route="/v1/upscale",profile="anime",status="ok"} 1',
                    body,
                )
                self.assertIn(
                    'image_requests_total{service="amadeus-image",route="/v1/upscale",profile="unknown",status="client_error"} 1',
                    body,
                )
                self.assertIn(
                    'image_requests_total{service="amadeus-image",route="/v1/upscale",profile="realistic",status="error"} 1',
                    body,
                )
                self.assertIn(
                    'image_duration_seconds_count{service="amadeus-image",route="/v1/upscale",profile="anime"} 1',
                    body,
                )
                self.assertIn(
                    'image_duration_seconds_bucket{service="amadeus-image",route="/v1/upscale",profile="anime",le="+Inf"} 1',
                    body,
                )
                self.assertIn('image_upscale_pixels_total{service="amadeus-image"} 48', body)
            finally:
                server.shutdown()
                server.server_close()

    def test_image_services_dashboard_contract(self):
        root = Path(__file__).resolve().parents[2]
        dashboard_path = root / "infra/network-observatory/grafana/dashboards/amadeus-image-services.json"
        dashboard = json.loads(dashboard_path.read_text(encoding="utf-8"))
        self.assertEqual(dashboard["schemaVersion"], 39)
        self.assertFalse(dashboard["editable"])
        self.assertEqual(dashboard["uid"], "amadeus-image-services")
        self.assertEqual(dashboard["title"], "02 云端生图与资产超分")
        self.assertEqual(dashboard["tags"], ["ANO", "image", "gpu"])
        exprs = [target["expr"] for panel in dashboard["panels"] for target in panel["targets"]]
        self.assertTrue(any("image_backend_ready" in expr for expr in exprs))
        self.assertTrue(any("image_in_flight_requests" in expr for expr in exprs))
        self.assertTrue(any("image_requests_total" in expr for expr in exprs))
        self.assertTrue(any("image_duration_seconds_bucket" in expr for expr in exprs))
        self.assertTrue(any("image_upscale_pixels_total" in expr for expr in exprs))
        self.assertTrue(any('event="image_attempt"' in expr for expr in exprs))
        self.assertTrue(any("暂无样本" in json.dumps(panel, ensure_ascii=False) for panel in dashboard["panels"]))


if __name__ == "__main__":
    unittest.main()
