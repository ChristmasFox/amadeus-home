from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
from pathlib import Path
import subprocess
import threading
import unittest
from unittest.mock import patch
from uuid import UUID, uuid4

SPEC = importlib.util.spec_from_file_location(
    "kurisu_client", Path(__file__).with_name("kurisu-client.py")
)
CLIENT = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CLIENT)


@contextmanager
def local_endpoint(handler):
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            run = subprocess.run

            def run_inside_lab(command, **kwargs):
                assert command[:9] == ["orb", "-m", "nyannyan", "-u", "root", "docker", "exec", "-i", "openclaw"]
                assert b'"token": "fixture"' in kwargs["input"]
                assert "fixture" not in " ".join(command)
                return run(command[9:], **kwargs)

            with (
                patch.object(CLIENT, "ENDPOINT", f"http://127.0.0.1:{server.server_port}/turn"),
                patch.object(CLIENT.subprocess, "run", side_effect=run_inside_lab),
            ):
                yield
        finally:
            server.shutdown()
            thread.join()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass


class KurisuClientTest(unittest.TestCase):
    def test_sends_only_text_and_opaque_ids_with_terminal_token(self):
        requests = []

        class Terminal(Handler):
            def do_POST(self):
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append((self.headers["Authorization"], payload))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps({"status": "ok", "text": "床头灯还亮着。"}).encode())

        conversation = uuid4()
        with local_endpoint(Terminal):
            self.assertEqual(CLIENT.ask(" 床头灯开着吗？ ", conversation, "fixture"), "床头灯还亮着。")
        self.assertEqual(len(requests), 1)
        authentication, request = requests[0]
        self.assertEqual(authentication, "Bearer fixture")
        self.assertEqual(set(request), {"text", "requestId", "conversationId"})
        self.assertEqual(request["text"], "床头灯开着吗？")
        self.assertEqual(request["conversationId"], str(conversation))
        self.assertEqual(UUID(request["requestId"]).version, 4)

    def test_does_not_follow_redirects_or_retry_side_effects(self):
        paths = []

        class Redirect(Handler):
            def do_POST(self):
                paths.append(self.path)
                self.send_response(307)
                self.send_header("Location", "/elsewhere")
                self.end_headers()

        with local_endpoint(Redirect):
            with self.assertRaisesRegex(RuntimeError, "HTTP 307"):
                CLIENT.ask("开床头灯", uuid4(), "fixture")
        self.assertEqual(paths, ["/turn"])


if __name__ == "__main__":
    unittest.main()
