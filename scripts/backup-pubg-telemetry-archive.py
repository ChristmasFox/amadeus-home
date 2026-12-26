"""Incremental, append-only telemetry backup. Only manifests are replaceable."""

import argparse
import json
import os
import shutil
import stat
import tempfile
from datetime import datetime, timezone
from pathlib import Path


def atomic_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w") as temp:
        json.dump(value, temp)
    os.replace(temp.name, path)


def signature(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("not a regular file")
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]


def copy(src, dst, manifest):
    with tempfile.TemporaryDirectory(dir=dst.parent) as folder:
        staged = Path(folder) / "copy"
        shutil.copy2(src, staged, follow_symlinks=False)
        if manifest:
            os.replace(staged, dst)
        else:
            os.link(staged, dst)


def backup(source, target, state, args, counts):
    if not source.is_dir():
        raise ValueError("source_missing")
    if not target.parent.is_dir() or not os.access(target.parent, os.W_OK):
        print("PUBG_ARCHIVE_BACKUP=skipped reason=target_unavailable")
        return "skipped", "target_unavailable"
    if args.apply:
        target.mkdir(exist_ok=True)
    index = state / "archive-backup-index.json"
    prior = {}
    scope = None
    if target.is_dir():
        root = target.stat()
        scope = [str(source.resolve()), str(target.resolve()), root.st_dev, root.st_ino, root.st_mtime_ns]
        if not args.full:
            try:
                saved = json.loads(index.read_text())
                if saved["scope"] == scope and isinstance(saved["files"], dict):
                    prior = saved["files"]
            except (OSError, ValueError, TypeError, KeyError):
                pass
    snapshot = {}
    checked = payloads = manifests = 0
    # The archive has one directory per match, with the manifest committed last.
    for match in source.iterdir():
        if match.name == ".locks" or match.is_symlink() or not match.is_dir():
            continue
        counts["matches"] += 1
        for src in sorted(match.iterdir(), key=lambda p: p.name == "manifest.json"):
            manifest = src.name == "manifest.json"
            if not manifest and not src.name.endswith(".json.gz"):
                continue
            name = str(src.relative_to(source))
            stamp = snapshot[name] = signature(src)
            counts["files"] += 1
            if prior.get(name) == stamp:
                continue
            checked += 1
            dst = target / name
            if dst.parent.is_symlink():
                raise ValueError("unexpected backup symlink")
            try:
                old = signature(dst)
            except FileNotFoundError:
                old = None
            if old is None or (manifest and (old[2] != stamp[2] or dst.read_bytes() != src.read_bytes())):
                manifests += int(manifest)
                payloads += int(not manifest)
                if not args.apply:
                    continue
                dst.parent.mkdir(exist_ok=True)
                copy(src, dst, manifest)
            if signature(dst)[2] != stamp[2] or signature(src) != stamp:
                raise ValueError("PUBG_ARCHIVE_BACKUP_MISMATCH=" + name)
    if args.apply:
        root = target.stat()
        if [root.st_dev, root.st_ino] != scope[2:4]:
            raise ValueError("target_changed")
        scope[-1] = root.st_mtime_ns
        if checked or snapshot != prior or not index.exists():
            atomic_json(index, dict(scope=scope, files=snapshot))
    result = "verified" if args.apply else "dry_run"
    print(f"PUBG_ARCHIVE_BACKUP={result} matches={counts['matches']} files={counts['files']} "
          f"checked={checked} payloads_to_copy={payloads} manifests_to_update={manifests}")
    return "ok", "verified" if not prior else "incremental"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--dry-run", action="store_false", dest="apply")
    parser.add_argument("--full", action="store_true", help="ignore the SSD index for this run")
    args = parser.parse_args()
    base = Path.home() / ".local/share/amadeus"
    source = Path(os.getenv("PUBG_TELEMETRY_ARCHIVE_DIR", base / "pubg-telemetry-archive"))
    target = Path(os.getenv("PUBG_TELEMETRY_ARCHIVE_BACKUP_DIR", "/Volumes/Avalon/backups/pubg-telemetry-archive"))
    state = Path(os.getenv("PUBG_INTELLIGENCE_STATE_DIR", base / "pubg-intelligence-lab"))
    counts = dict(files=0, matches=0)
    result, detail = "failed", "verification_failed"
    try:
        result, detail = backup(source, target, state, args, counts)
    finally:
        if args.apply:
            at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            atomic_json(state / "archive-backup.json", dict(ok=result == "ok", result=result,
                                                           detail=detail, at=at, **counts))


if __name__ == "__main__":
    main()
