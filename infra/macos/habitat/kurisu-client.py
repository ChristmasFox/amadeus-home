#!/usr/bin/env python3
"""Ask Kurisu from the M204 text terminal or a local transcript pipe."""

import argparse
import json
import os
from pathlib import Path
import sys
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import UUID, uuid4

ENDPOINT = "http://127.0.0.1:18789/api/plugins/amadeus/habitat-local"
MAX_TEXT_BYTES = 4096
MAX_REPLY_BYTES = 65536
DEFAULT_TOKEN_FILE = Path.home() / ".config/amadeus/habitat/terminal-token"


class RejectRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def read_terminal_token(path: Path) -> str:
    with path.open(encoding="utf-8") as stream:
        mode = os.fstat(stream.fileno()).st_mode
        if mode & 0o077:
            raise PermissionError("The terminal credential must be readable only by its owner.")
        token = stream.read(1024).strip()
    if not token or any(character.isspace() for character in token):
        raise ValueError("Invalid terminal credential.")
    return token


def ask(text: str, conversation_id: UUID, token: str) -> str:
    text = text.strip()
    if not text or len(text.encode("utf-8")) > MAX_TEXT_BYTES:
        raise ValueError("Enter a message of 1–4096 UTF-8 bytes.")
    request = Request(
        ENDPOINT,
        data=json.dumps({
            "requestId": str(uuid4()),
            "conversationId": str(conversation_id),
            "text": text,
        }, ensure_ascii=False).encode("utf-8"),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    opener = build_opener(ProxyHandler({}), RejectRedirect())
    try:
        with opener.open(request, timeout=60) as response:
            data = response.read(MAX_REPLY_BYTES + 1)
    except HTTPError as error:
        raise RuntimeError(f"Kurisu local endpoint returned HTTP {error.code}.") from None
    except (TimeoutError, URLError):
        raise RuntimeError("No reply from Kurisu. A device command may already have been sent.") from None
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


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--token-file", type=Path, default=DEFAULT_TOKEN_FILE)
    parser.add_argument("--conversation-id", type=UUID, default=uuid4())
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--text")
    mode.add_argument("--stdin", action="store_true")
    args = parser.parse_args()
    token = read_terminal_token(args.token_file)
    if args.text is not None or args.stdin:
        text = sys.stdin.read(MAX_TEXT_BYTES + 1) if args.stdin else args.text
        print(ask(text, args.conversation_id, token))
        return

    try:
        while True:
            text = input("你：").strip()
            if text:
                print("Kurisu：" + ask(text, args.conversation_id, token))
    except (EOFError, KeyboardInterrupt):
        print(file=sys.stderr)


if __name__ == "__main__":
    try:
        run()
    except (OSError, ValueError, RuntimeError) as error:
        raise SystemExit(str(error)) from None
