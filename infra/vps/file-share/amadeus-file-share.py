#!/usr/bin/env python3
"""Create expiring, unguessable, read-only file links on amadeus-gateway."""
from __future__ import annotations
import argparse
import grp
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import time

HOST = "amadeus-gateway"
BASE_URL = "https://share.nyannyan.top/share"
ROOT = Path("/var/lib/caddy/file-share")
META = Path("/var/lib/amadeus-file-share/metadata")
INBOX = Path("/var/lib/amadeus-file-share/inbox")
REMOTE_TOOL = "/usr/local/libexec/amadeus-file-share.py"
MAX_BYTES = 100 * 1024 * 1024


def safe_name(value: str) -> str:
    name = Path(value).name
    name = re.sub(r"[^A-Za-z0-9._()-]+", "_", name).replace(" ", "-").strip(" .")[:120]
    if name in {"", ".", ".."}:
        raise ValueError("filename_empty_after_sanitizing")
    return name


def expiry(ttl: str) -> int:
    match = re.fullmatch(r"([1-9][0-9]*)(h|d)", ttl)
    if not match:
        raise ValueError("ttl_must_look_like_24h_or_3d")
    seconds = int(match[1]) * (3600 if match[2] == "h" else 86400)
    if not 3600 <= seconds <= 7 * 86400:
        raise ValueError("ttl_must_be_between_1h_and_7d")
    return int(time.time()) + seconds


def ssh(*args: str) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(["ssh", HOST, *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)


def remote(*args: str) -> subprocess.CompletedProcess[bytes]:
    return ssh("sudo", REMOTE_TOOL, *args)


def remote_create(token: str, name: str, expires_at: int) -> None:
    if not re.fullmatch(r"[a-f0-9]{64}", token):
        raise SystemExit("invalid_share_token")
    inbox = INBOX / f"{token}.upload"
    directory = ROOT / token
    if not inbox.is_file() or inbox.is_symlink() or not 0 < inbox.stat().st_size <= MAX_BYTES:
        raise SystemExit("uploaded_file_missing_or_too_large")
    now = int(time.time())
    if not now < expires_at <= now + 7 * 86400 + 60:
        raise SystemExit("invalid_expiry")
    directory.mkdir(mode=0o700, parents=True, exist_ok=False)
    try:
        caddy_gid = grp.getgrnam("caddy").gr_gid
        os.chown(directory, 0, caddy_gid)
        os.chmod(directory, 0o550)
        target = directory / name
        shutil.move(str(inbox), target)
        os.chown(target, 0, caddy_gid)
        os.chmod(target, 0o440)
        META.mkdir(mode=0o700, parents=True, exist_ok=True)
        record = {"token": token, "name": name, "expires_at": expires_at}
        temporary = META / f".{token}.tmp"
        temporary.write_text(json.dumps(record, separators=(",", ":")) + "\n")
        os.chmod(temporary, 0o600)
        os.replace(temporary, META / f"{token}.json")
    except Exception:
        shutil.rmtree(directory, ignore_errors=True)
        raise
    finally:
        inbox.unlink(missing_ok=True)
    print(f"{BASE_URL}/{token}/{name}")


def cleanup() -> int:
    now = int(time.time())
    removed = 0
    if META.exists():
        for path in META.glob("[a-f0-9]" * 64 + ".json"):
            try:
                item = json.loads(path.read_text())
                token = item["token"]
                if not re.fullmatch(r"[a-f0-9]{64}", token) or int(item["expires_at"]) > now:
                    continue
                shutil.rmtree(ROOT / token, ignore_errors=True)
                path.unlink(missing_ok=True)
                removed += 1
            except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError):
                continue
    if INBOX.exists():
        for path in INBOX.glob("*.upload"):
            try:
                if now - int(path.stat().st_mtime) > 3600:
                    path.unlink(missing_ok=True)
            except OSError:
                pass
    if ROOT.exists():
        for directory in ROOT.iterdir():
            if directory.is_dir() and re.fullmatch(r"[a-f0-9]{64}", directory.name) and not (META / f"{directory.name}.json").exists():
                try:
                    if now - int(directory.stat().st_mtime) > 3600:
                        shutil.rmtree(directory, ignore_errors=True)
                except OSError:
                    pass
    return removed


def create(args: argparse.Namespace) -> int:
    original = Path(args.file).expanduser()
    if original.is_symlink():
        raise SystemExit("source_must_not_be_a_symlink")
    source = original.resolve(strict=True)
    if not source.is_file():
        raise SystemExit("source_must_be_a_regular_file")
    size = source.stat().st_size
    if not 0 < size <= MAX_BYTES:
        raise SystemExit("file_must_be_1_byte_to_100_MiB")
    token = secrets.token_hex(32)
    name = safe_name(args.name or source.name)
    expires_at = expiry(args.ttl)
    print(f"file={name} bytes={size} ttl={args.ttl}", flush=True)
    if not args.apply:
        print("DRY_RUN: rerun with --apply to upload and publish an expiring link")
        return 0
    tmp = f"/tmp/amadeus-file-share-{token}.upload"
    inbox = str(INBOX / f"{token}.upload")
    if subprocess.run(["scp", "--", str(source), f"{HOST}:{tmp}"]).returncode:
        raise SystemExit("upload_failed")
    staged = ssh("sudo", "install", "-D", "-o", "root", "-g", "root", "-m", "0600", tmp, inbox)
    ssh("rm", "-f", tmp)
    if staged.returncode:
        raise SystemExit("secure_staging_failed")
    result = remote("_create", token, name, str(expires_at))
    if result.returncode:
        raise SystemExit("share_create_failed")
    sys.stdout.buffer.write(result.stdout)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    make = sub.add_parser("create", help="upload a file and return an expiring download URL")
    make.add_argument("file")
    make.add_argument("--ttl", default="24h", help="1h to 7d; defaults to 24h")
    make.add_argument("--name")
    make.add_argument("--apply", action="store_true", help="perform the remote upload")
    revoke = sub.add_parser("revoke", help="revoke one share immediately")
    revoke.add_argument("token")
    revoke.add_argument("--apply", action="store_true")
    for command in ("_create", "_revoke", "_cleanup"):
        sub.add_parser(command, help=argparse.SUPPRESS)
    args, rest = parser.parse_known_args()
    if args.command == "create":
        return create(args)
    if args.command == "revoke":
        if not re.fullmatch(r"[a-f0-9]{64}", args.token):
            raise SystemExit("invalid_share_token")
        if not args.apply:
            print("DRY_RUN: rerun with --apply to revoke")
            return 0
        result = remote("_revoke", args.token)
        if result.returncode:
            raise SystemExit("share_revoke_failed")
        sys.stdout.buffer.write(result.stdout)
        return 0
    if args.command == "_create":
        if len(rest) != 3:
            raise SystemExit("invalid_internal_create_arguments")
        remote_create(rest[0], safe_name(rest[1]), int(rest[2]))
        return 0
    if args.command == "_revoke":
        token = rest[0] if len(rest) == 1 else ""
        if not re.fullmatch(r"[a-f0-9]{64}", token):
            raise SystemExit("invalid_share_token")
        shutil.rmtree(ROOT / token, ignore_errors=True)
        (META / f"{token}.json").unlink(missing_ok=True)
        print("revoked")
        return 0
    if args.command == "_cleanup":
        print(cleanup())
        return 0
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
