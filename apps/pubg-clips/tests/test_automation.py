import hashlib
import json
import os
import plistlib
import shutil
import subprocess
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from automation import deliver, install


class AutomationTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.work = self.root / "automation"
        self.work.mkdir(mode=0o700)
        (self.work / "recipient.sha").write_text("a" * 64)
        self.home = SimpleNamespace(state=self.root)
        self.movie = dict(id="first", path="fixture", edit=dict(frames=120))
        self.d = "2025-01-01"
        self.current = self.enterContext(patch.object(deliver, "current", return_value=self.movie))
        self.enterContext(patch.object(deliver, "comment", return_value="测试留言"))
        self.enterContext(patch.object(deliver.render, "check", return_value={}))
        self.encode = self.enterContext(patch.object(deliver.mobile, "encode_hd",
                                          side_effect=lambda _, p, b: p.write_bytes(b"fixture")))
        self.send = self.enterContext(patch.object(subprocess, "run"))
        self.send.return_value = subprocess.CompletedProcess([], 0, json.dumps(
            dict(verified=True, matchedDirectSession=True, receipt="f" * 12)))

    def tick(self, stamp):
        deliver.deliver(self.home, self.d, "fixture", datetime.fromisoformat("2025-01-02T" + stamp + "+00:00"))

    def test_hd_replaces_legacy_cache_and_retries_oversize(self):
        self.movie["edit"]["frames"] = 7200
        cache = self.work / (self.d + ".mobile")
        stamp = self.work / (self.d + ".mobile.json")
        cache.write_bytes(b"old")
        stamp.write_text(json.dumps(dict(id="first", bytes=3, sha256=hashlib.sha256(b"old").hexdigest())))

        def encode(_, path, kbps):
            with path.open("xb") as f:
                f.truncate(deliver.LIMIT if kbps == 5994 else 10)

        self.encode.side_effect = encode
        self.tick("01:00")
        self.assertEqual([c.args[2] for c in self.encode.call_args_list], [5994, 5394])
        self.assertEqual(json.loads(stamp.read_text())["profile"], deliver.PROFILE)
        self.send.assert_not_called()

    def test_prepare_early_and_send_current_version_once(self):
        self.tick("01:00")
        self.tick("01:29:59")
        self.assertEqual(self.encode.call_count, 1)
        self.movie["id"] = "revised"
        self.tick("01:29:59")
        self.assertEqual(self.encode.call_count, 2)
        self.send.assert_not_called()
        self.tick("01:30")
        self.tick("02:00")
        self.send.assert_called_once()
        self.assertNotIn("测试留言", str(self.send.call_args.args))
        header, raw = self.send.call_args.kwargs["input"].split(b"\n", 1)
        self.assertEqual(json.loads(header)["text"], "测试留言")
        self.assertEqual(raw, b"fixture")
        self.assertFalse(list(self.work.glob("*.mobile")))
        self.assertEqual(json.loads((self.work / (self.d + ".sent")).read_text())["id"], "revised")

    def test_preflight_can_retry_unknown_send_cannot(self):
        self.send.return_value = subprocess.CompletedProcess([], 2, b'{"phase":"preflight"}')
        with self.assertRaisesRegex(RuntimeError, "preflight"):
            self.tick("02:00")
        self.send.side_effect = subprocess.TimeoutExpired("mock", 1)
        with self.assertRaises(subprocess.TimeoutExpired):
            self.tick("02:05")
        self.tick("02:10")
        self.assertEqual(self.send.call_count, 2)
        self.assertTrue((self.work / (self.d + ".sending")).exists())

    def test_shanghai_midnight_stops_preparation_and_send(self):
        self.tick("16:00")
        self.current.assert_not_called()
        with patch.object(deliver, "datetime", wraps=datetime) as clock:
            before = datetime.fromisoformat("2025-01-02T23:59:59+08:00")
            after = datetime.fromisoformat("2025-01-03T00:00:00+08:00")
            clock.now.side_effect = [before, before, after]
            deliver.deliver(self.home, self.d, "fixture")
        self.send.assert_not_called()
        self.assertFalse((self.work / (self.d + ".sending")).exists())

    def test_changed_before_send(self):
        self.current.side_effect = [self.movie, None]
        self.tick("02:00")
        self.send.assert_not_called()

    def test_preflight_repairs_same_size_corruption_without_sending(self):
        self.tick("01:00")
        cache = self.work / (self.d + ".mobile")
        cache.write_bytes(b"broken!")
        self.tick("01:20")
        self.assertEqual(cache.read_bytes(), b"fixture")
        self.send.assert_not_called()
        self.tick("01:30")
        self.send.assert_called_once()

    def test_rollback_on_bootstrap_failure(self):
        specs = list(install.plans(self.root, Path("/bin/python")))
        self.assertEqual(plistlib.loads(specs[-1][1])["StartCalendarInterval"],
                         [{"Hour": 9, "Minute": 20}, {"Hour": 9, "Minute": 30}])
        base = self.root / "agents"
        base.mkdir()
        for name, _ in specs:
            (base / (name + ".plist")).write_bytes(b"old")

        def fake(cmd, **kwargs):
            if cmd[1] == "bootstrap" and cmd[-1].endswith(specs[1][0] + ".plist") and Path(cmd[-1]).read_bytes() != b"old":
                raise subprocess.CalledProcessError(1, cmd)
            return subprocess.CompletedProcess([], 0)

        self.send.side_effect = fake
        with self.assertRaises(subprocess.CalledProcessError):
            install.install(self.root, specs, base)
        self.assertEqual([p.read_bytes() for p in base.iterdir()], [b"old"] * 3)


@unittest.skipUnless(shutil.which("node"), "requires Node")
class GatewayTests(unittest.TestCase):
    def test_isolated_gateway(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "media/outbound").mkdir(parents=True)
            (root / "dist").mkdir()
            (root / "dist/call.runtime.js").write_text("""
exports.callGateway = async ({method, params}) => {
  const accountId = 'fixture', to = '1'.repeat(9);
  if (method === 'sessions.list') return {sessions:[
    {key:'agent:main:whatsapp:fixture:direct:'+to,deliveryContext:{accountId,to}}]};
  if (method === 'channels.status') return {channelAccounts:{whatsapp:[{accountId,connected:true}]}};
  if (method === 'send' && params.to===to && params.message==='test' && params.mediaUrl)
    return {messageId:'fixture',runId:params.idempotencyKey,channel:'whatsapp'};
  if (method === 'sessions.patch' && params.model==='fixture') return {};
  if (method === 'agent' && params.deliver===false && params.disableMessageTool)
    return {status:'ok',result:{payloads:[{text:'caption'}]}};
  throw Error('unexpected gateway call');
};
""")
            owner = root / "owner"
            owner.write_text("1" * 9)
            config = root / "config"
            config.write_text(json.dumps({
                "plugins": {"entries": {"amadeus": {"config": {
                    "ownerTargetFile": str(owner), "ownerWhatsappAccountId": "fixture"}}}},
                "channels": {"whatsapp": {"defaultAccount": "fixture", "accounts": {"fixture": {"enabled": True}}}}
            }))

            def run(name, data, *args):
                return subprocess.run(["node", "--input-type=module", "-e",
                                       (deliver.HERE / name).read_text(), *args],
                                      cwd=root, input=data, capture_output=True, timeout=10,
                                      env=dict(PATH=os.environ["PATH"], OPENCLAW_CONFIG_PATH=str(config),
                                               OWNER_WHATSAPP_ACCOUNT_ID="fixture"))

            pin = run("send.mjs", b"", "pin").stdout.decode()
            self.assertRegex(pin, "^[a-f0-9]{64}$")
            video = b"testftypvideo"
            header = dict(text="test", size=len(video), digest=hashlib.sha256(video).hexdigest())

            def send(key):
                return json.loads(run("send.mjs", json.dumps(dict(header, pin=key)).encode() + b"\n" + video).stdout)

            self.assertEqual(send("wrong")["phase"], "preflight")
            self.assertTrue(send(pin)["verified"])
            self.assertFalse(list((root / "media/outbound").iterdir()))
            self.assertEqual(json.loads(run("letter.mjs", b"prompt", "fixture").stdout)["text"], "caption")
