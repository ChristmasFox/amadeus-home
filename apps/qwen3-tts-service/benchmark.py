"""Shared fixtures and private output for TTS reporting and endpoint checks."""

import os
from pathlib import Path

# Public synthetic Japanese fixtures. Logs/results contain bucket labels, never the strings.
FIXTURES = {
    "short": "こんにちは。今日は落ち着いて話しましょう。",
    "normal": "こんにちは。今日は少しずつ確認して、わからないところがあれば丁寧に説明します。焦らず一緒に進めていきましょう。",
    "long": "こんにちは。今日の予定を一緒に整理しましょう。まず大切なことを確認してから、必要な手順を順番に進めます。もし途中で疑問が出たら、その場で立ち止まって考えましょう。無理をせず、落ち着いたペースで進めれば大丈夫です。",
}
PROFILES = ("A", "B", "C", "D", "E")
LANGUAGES = ("Auto", "Japanese")


def write_private(path: Path, data: bytes) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as target:
        target.write(data)
