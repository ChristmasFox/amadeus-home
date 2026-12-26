"""SSD catalog and durable upload queue. Only the daily batch opens Avalon."""

import fcntl
import hashlib
import json
import os
import shutil
import sqlite3
from contextlib import contextmanager, closing
from datetime import datetime, timedelta, timezone
from pathlib import Path

SHANGHAI = timezone(timedelta(hours=8))
LIMIT = 8 * 1024**3
RESERVE = 8 * 1024**3
KINDS = ("pcap", "snapshots")


def slot(now):
    return (now.astimezone(SHANGHAI) - timedelta(hours=3)).date().isoformat()


def hashes(snapshot):
    return {"sections": {name: {"sha256": section.get("sha256")}
                         for name, section in snapshot["sections"].items()}}


class Store:
    def __init__(self, state):
        self.state = state
        self.queue = state / "pending"
        self.queue.mkdir(mode=0o700, exist_ok=True)
        self.path = state / "catalog.sqlite"
        with self.db() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS items(
                    kind TEXT, id TEXT, size INTEGER, pending INTEGER, manifest TEXT,
                    diff TEXT, hashes TEXT, PRIMARY KEY(kind,id));
                CREATE INDEX IF NOT EXISTS usage ON items(pending,kind,size);
                CREATE TABLE IF NOT EXISTS status(key TEXT PRIMARY KEY, value TEXT);
            """)

    @contextmanager
    def db(self):
        with closing(sqlite3.connect(self.path, timeout=15)) as db, db:
            db.row_factory = sqlite3.Row
            yield db

    @contextmanager
    def maintenance(self):
        with (self.state / "archive.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield

    def status(self):
        with self.db() as db:
            return dict(db.execute("SELECT key,value FROM status"))

    def update(self, **values):
        with self.db() as db:
            db.executemany("INSERT OR REPLACE INTO status VALUES(?,?)", values.items())

    def usage(self):
        with self.db() as db:
            return {(row[0], row[1]): row[2] for row in db.execute(
                "SELECT pending,kind,sum(size) FROM items GROUP BY pending,kind")}

    def queued_bytes(self):
        with self.db() as db:
            return db.execute("SELECT coalesce(sum(size),0) FROM items WHERE pending=1").fetchone()[0]

    def ready(self):
        return shutil.disk_usage(self.state).free > RESERVE and self.queued_bytes() < LIMIT

    def lookup(self, kind, key):
        with self.db() as db:
            return db.execute("SELECT * FROM items WHERE kind=? AND id=?", (kind, key)).fetchone()

    def records(self, kind, pending_only=False):
        with self.db() as db:
            return db.execute("SELECT * FROM items WHERE kind=? AND pending>=? ORDER BY id",
                              (kind, int(pending_only))).fetchall()

    def stage(self, kind, key, manifest, payload, write, diff=None, sections=None):
        size = len(payload)
        digest = manifest["sha256"]
        existing = self.lookup(kind, key)
        if existing:
            if json.loads(existing["manifest"])["sha256"] != digest:
                raise ValueError("id conflicts with an existing artifact")
            if not existing["pending"]:
                return True
            # A lost response can be retried even if the queue has since filled.
            target = self.queue / json.loads(existing["manifest"])["archive_path"]
            if hashlib.sha256(target.read_bytes()).hexdigest() != digest:
                raise ValueError("damaged staged file")
            return True
        queued = self.queued_bytes()
        if queued + size > LIMIT or shutil.disk_usage(self.state).free < RESERVE + size:
            raise OSError("SSD staging limit reached")
        target = self.queue / manifest["archive_path"]
        write(target, payload)
        # The file and each newly created parent must survive power loss before ACK.
        for parent in target.parents:
            if parent == self.state:
                break
            fd = os.open(parent, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        if size != manifest["file_size"] or hashlib.sha256(target.read_bytes()).hexdigest() != digest:
            raise ValueError("SSD verification failed")
        with self.db() as db:
            db.execute("INSERT INTO items VALUES (?,?,?,1,?,?,?)", (
                kind, key, size, json.dumps(manifest), json.dumps(diff) if diff else None,
                json.dumps(sections) if sections else None))
        return False

    def index_archive(self, archive, *, incremental=False):
        # Build in memory first. Never hold a write transaction during USB I/O.
        rows = []
        seen = {}
        for kind in KINDS:
            known = {r["id"] for r in self.records(kind)} if incremental else set()
            folder = archive / "manifests" / kind
            seen[kind] = set()
            for path in folder.iterdir():
                if path.suffix != ".json" or path.name.startswith("."):
                    continue
                seen[kind].add(path.stem)
                if path.stem in known:
                    continue
                raw = path.read_text()
                meta = json.loads(raw)
                rows.append([kind, path.stem, meta["file_size"], 0, raw, None, None])
        snapshots = [r for r in rows if r[0] == "snapshots"]
        if snapshots:
            last = max(snapshots, key=lambda r: r[1])
            path = (archive / json.loads(last[4])["archive_path"]).resolve()
            if not path.is_relative_to(archive.resolve() / "snapshots"):
                raise ValueError("invalid snapshot path")
            last[6] = json.dumps(hashes(json.loads(path.read_bytes())))
        with self.db() as db:
            if not incremental:
                db.execute("DELETE FROM items WHERE pending=0")
            else:
                for kind in KINDS:
                    missing = [(kind, row[0]) for row in db.execute(
                        "SELECT id FROM items WHERE kind=? AND pending=0", (kind,)) if row[0] not in seen[kind]]
                    db.executemany("DELETE FROM items WHERE kind=? AND id=? AND pending=0", missing)
            db.executemany("INSERT OR IGNORE INTO items VALUES(?,?,?,?,?,?,?)", rows)

    def flush(self, archive, marker, copy, write_json):
        copied = 0
        for kind in KINDS:
            for row in self.records(kind, pending_only=True):
                key = row["id"]
                meta = json.loads(row["manifest"])
                relative = Path(meta["archive_path"])
                if (not relative.parts or relative.is_absolute() or ".." in relative.parts or relative.parts[0] != kind
                        or relative.stem != key or not marker()):
                    raise ValueError("unsafe archive destination")
                source = self.queue / relative
                target = archive / relative
                if not target.resolve().is_relative_to(archive.resolve() / kind):
                    raise ValueError("unsafe archive path")
                manifest = archive / "manifests" / kind / (key + ".json")
                if manifest.exists():
                    prior = json.loads(manifest.read_bytes())
                    if prior != meta:
                        raise ValueError("archive manifest collision")
                if target.exists():
                    if hashlib.sha256(target.read_bytes()).hexdigest() != meta["sha256"]:
                        raise ValueError("archive content collision")
                else:
                    copy(source, target, meta["sha256"], row["size"])
                if row["diff"]:
                    diff = archive / "indexes" / "snapshot-diffs" / (key + ".json")
                    write_json(diff, json.loads(row["diff"]))
                    if json.loads(diff.read_bytes()) != json.loads(row["diff"]):
                        raise ValueError("archive diff verification failed")
                if not manifest.exists():
                    write_json(manifest, meta)
                if json.loads(manifest.read_bytes()) != meta or not marker():
                    raise ValueError("archive verification failed")
                with self.db() as db:
                    db.execute("UPDATE items SET pending=0 WHERE kind=? AND id=?", (kind, key))
                source.unlink(missing_ok=True)
                copied += 1
        return copied

    def expire(self, archive, marker, quotas, now):
        """Plan against the SSD catalog. Recheck only deletion candidates on Avalon."""
        removed = dict.fromkeys(KINDS, 0)
        for kind in KINDS:
            total = 0
            candidates = []
            for row in self.records(kind):
                if row["pending"]:
                    continue
                total += row["size"]
                meta = json.loads(row["manifest"])
                pinned = meta.get("retention") == "pinned"
                if pinned and meta.get("pinned_until"):
                    expiry = datetime.fromisoformat(meta["pinned_until"].replace("Z", "+00:00"))
                else:
                    field = "captured_at" if kind == "snapshots" else "verified_at" if pinned else "started_at"
                    stamp = datetime.fromisoformat(meta[field].replace("Z", "+00:00"))
                    expiry = stamp + timedelta(days=30 if pinned or kind == "snapshots" else 7)
                if not pinned or expiry <= now:
                    candidates.append((expiry, row["id"], row["size"], meta))
            for expiry, key, size, meta in sorted(candidates):
                if expiry > now and total <= quotas[kind]:
                    break
                if not marker():
                    raise ValueError("archive identity changed during retention")
                rel = Path(meta["archive_path"])
                if (not rel.parts or rel.is_absolute() or ".." in rel.parts or rel.parts[0] != kind or rel.stem != key
                        or not (archive / rel).resolve().is_relative_to(archive.resolve() / kind)):
                    raise ValueError("invalid retention path")
                manifest = archive / "manifests" / kind / (key + ".json")
                if manifest.exists():
                    if json.loads(manifest.read_bytes()) != meta:
                        raise ValueError("archive metadata changed; reindex before expiring")
                    (archive / rel).unlink(missing_ok=True)
                    if kind == "snapshots":
                        (archive / "indexes" / "snapshot-diffs" / (key + ".json")).unlink(missing_ok=True)
                    manifest.unlink()
                elif (archive / rel).exists():
                    raise ValueError("missing manifest; refusing deletion")
                with self.db() as db:
                    db.execute("DELETE FROM items WHERE kind=? AND id=? AND pending=0", (kind, key))
                total -= size
                removed[kind] += 1
        return removed
