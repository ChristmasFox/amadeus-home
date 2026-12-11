#!/usr/bin/env python3
"""Ask Kurisu from the M204 text terminal or a local transcript pipe."""

import argparse
import json
import os
from pathlib import Path
import sys
import subprocess
import tempfile
from urllib.error import URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import UUID, uuid4

TTS_ENDPOINT = "http://127.0.0.1:18794/v1/audio/speech"
ENDPOINT = "http://127.0.0.1:18789/api/plugins/amadeus/habitat-local"
MAX_TEXT_BYTES = 4096
MAX_REPLY_BYTES = 65536
MAX_AUDIO_BYTES = 8 * 1024 * 1024
DEFAULT_TOKEN_FILE = Path.home() / ".config/amadeus/habitat/terminal-token"


class RejectRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def read_private_credential(path: Path) -> str:
    with path.open(encoding="utf-8") as stream:
        mode = os.fstat(stream.fileno()).st_mode
        if mode & 0o077:
            raise PermissionError("The credential must be readable only by its owner.")
        token = stream.read(1024).strip()
    if not token or any(character.isspace() for character in token):
        raise ValueError("Invalid credential.")
    return token


# OrbStack forwards both host and LAN connections as bridge peers. Start the
# request inside the Lab container so the Gateway can enforce socket loopback.
ORB_REQUEST = """
const { readFileSync } = require('node:fs');
const [url, limit] = process.argv.slice(1);
const { token, payload } = JSON.parse(readFileSync(0, 'utf8'));
(async () => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    redirect: 'manual',
    signal: AbortSignal.timeout(60000),
  });
  console.log(response.status);
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  let bytes = 0;
  for await (const chunk of response.body) {
    const remaining = Number(limit) + 1 - bytes;
    process.stdout.write(chunk.subarray(0, remaining));
    bytes += chunk.length;
    if (bytes > Number(limit)) break;
  }
})().catch(() => { process.exitCode = 1; });
"""


def ask(text: str, conversation_id: UUID, token: str) -> str:
    text = text.strip()
    if not text or len(text.encode("utf-8")) > MAX_TEXT_BYTES:
        raise ValueError("Enter a message of 1–4096 UTF-8 bytes.")
    payload = {
        "requestId": str(uuid4()),
        "conversationId": str(conversation_id),
        "text": text,
    }
    try:
        response = subprocess.run(
            ["orb", "-m", "nyannyan", "-u", "root", "docker", "exec", "-i", "openclaw",
             "node", "-e", ORB_REQUEST, ENDPOINT, str(MAX_REPLY_BYTES)],
            input=json.dumps({"token": token, "payload": payload}, ensure_ascii=False).encode("utf-8"),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=65,
        )
    except (OSError, subprocess.SubprocessError):
        raise RuntimeError("No reply from Kurisu. A device command may already have been sent.") from None
    status, _, data = response.stdout.partition(b"\n")
    if status != b"200":
        if status.isdigit():
            raise RuntimeError(f"Kurisu local endpoint returned HTTP {status.decode('ascii')}.")
        raise RuntimeError("Kurisu did not return an HTTP response.")

    if len(data) > MAX_REPLY_BYTES:
        raise RuntimeError("Kurisu returned an oversized reply.")
    try:
        result = json.loads(data)
    except ValueError:
        raise RuntimeError("Kurisu did not return a valid reply.") from None
    if not isinstance(result, dict) or result.get("status") != "ok":
        raise RuntimeError("Kurisu did not complete this turn.")
    reply = result.get("text")
    if not isinstance(reply, str) or not reply.strip():
        raise RuntimeError("Kurisu returned an empty reply.")
    return reply.strip()


def speak(reply: str, credential: str) -> None:
    request = Request(
        TTS_ENDPOINT,
        data=json.dumps({
            "model": "qwen3-tts-1.7b",
            "voice": "kurisu-v1",
            "input": reply,
            "response_format": "mp3",
        }, ensure_ascii=False).encode("utf-8"),
        headers={"Authorization": f"Bearer {credential}", "Content-Type": "application/json"},
        method="POST",
    )
    opener = build_opener(ProxyHandler({}), RejectRedirect())
    try:
        with opener.open(request, timeout=60) as response:
            audio = response.read(MAX_AUDIO_BYTES + 1)
    except (TimeoutError, URLError):
        raise RuntimeError("The local Kurisu speech service did not return audio.") from None
    if not audio or len(audio) > MAX_AUDIO_BYTES:
        raise RuntimeError("The local speech response was empty or oversized.")
    with tempfile.NamedTemporaryFile(suffix=".mp3") as recording:
        recording.write(audio)
        recording.flush()
        subprocess.run(["/usr/bin/afplay", recording.name], check=True, timeout=120)


def listen(helper: Path, language: str) -> str:
    result = subprocess.run([str(helper), language], stdout=subprocess.PIPE, text=True, timeout=30)
    if result.returncode:
        raise RuntimeError("No microphone transcript was submitted.")
    return result.stdout


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--token-file", type=Path, default=DEFAULT_TOKEN_FILE)
    parser.add_argument("--conversation-id", type=UUID, default=uuid4())
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--text")
    mode.add_argument("--stdin", action="store_true")
    mode.add_argument("--listen", type=Path, metavar="LISTEN_HELPER")
    parser.add_argument("--language", default="zh-CN")
    parser.add_argument("--tts-credential-file", type=Path)
    args = parser.parse_args()
    token = read_private_credential(args.token_file)
    speech_token = read_private_credential(args.tts_credential_file) if args.tts_credential_file else None

    def reply_to(text):
        reply = ask(text, args.conversation_id, token)
        print("Kurisu：" + reply, flush=True)
        if speech_token:
            speak(reply, speech_token)

    if args.text is not None or args.stdin or args.listen:
        if args.listen:
            text = listen(args.listen, args.language)
        elif args.stdin:
            text = sys.stdin.read(MAX_TEXT_BYTES + 1)
        else:
            text = args.text
        reply_to(text)
        return

    try:
        while True:
            text = input("你：").strip()
            if text:
                reply_to(text)
    except (EOFError, KeyboardInterrupt):
        print(file=sys.stderr)


if __name__ == "__main__":
    try:
        run()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        raise SystemExit(str(error)) from None
