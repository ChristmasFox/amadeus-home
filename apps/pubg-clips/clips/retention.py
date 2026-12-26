"""Conservative Avalon retention. Only the receiver writes release permits."""
import fcntl
import json
import os
import re
from contextlib import closing
from datetime import timedelta

from . import daily, ingest, ingest_wire as wire, jobs


def completed(home):
    """An edition must still be current, playable and free of unfinished jobs."""
    result = set()
    with closing(jobs._database(home.state)) as db:
        for date, job in db.execute("SELECT day,id FROM intents WHERE kind='original'"):
            record = daily._marker(home, date, "completed")
            if record.get("job") != job or daily._marker(home, date, "lock").get("pinned"):
                continue
            if db.execute("""SELECT 1 FROM intents LEFT JOIN attempts USING(id)
                             WHERE day=? AND (stage IS NULL OR stage!='ready')""", (date,)).fetchone():
                continue
            edition = jobs.latest(home.exports, date)
            if edition and edition["id"] == job and record["choices"] == daily._choices(home, date):
                result.update(record["keys"])
    return result


def compact_inbox(home, db):
    """Move completed transfer files by rename under the ingest lock. No deletions."""
    drop, replies = home.inbox / "drop", home.inbox / "replies"
    moved = 0
    with (home.state / "ingest.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        rows = dict(db.execute("SELECT id,item FROM library WHERE id NOT IN (SELECT id FROM incoming)"))
        candidates = {}
        for root, pattern in ((drop, r"(?:pending|plan|ready)\.json|[0-9]+\.part"),
                              (replies, r"(?:ack|progress|receipt|release)\.json")):
            for path in root.iterdir():
                key, _, suffix = path.name.partition(".")
                if key in rows and wire.KEY.fullmatch(key) and re.fullmatch(pattern, suffix):
                    candidates.setdefault(key, []).append(path)
        for key, paths in candidates.items():
            if (drop / f"{key}.discard.json").exists():
                continue
            receipt = wire.reply_path(replies, key, "receipt")
            if not receipt.exists() or wire.read_json(receipt) != wire.receipt(json.loads(rows[key])):
                continue
            folders = {}
            for path in paths:
                # The writable drop is untrusted. Store completed blocks outside its share.
                root = home.inbox if path.parent == drop else replies
                if root not in folders:
                    folders[root] = wire.archive_folder(root, key, create=True)
                dest = folders[root] / path.name
                if path.is_symlink() or not path.is_file() or os.path.lexists(dest):
                    # A reconnect can create another pending notice. Never replace the original.
                    continue
                path.rename(dest)
                moved += 1
    return moved


def _parts(drop, key, item):
    if item.get("staged_on_ssd"):
        return []
    archived = wire.archive_folder(drop.parent, key)
    plan = archived / f"{key}.plan.json"
    if not plan.exists():
        plan = drop / plan.name
    if not plan.exists():
        return []
    info = wire.plan(key, wire.read_json(plan))
    if any(item.get(k) != v for k, v in info.items() if k != "blocks"):
        raise ValueError("different_upload")
    files = []
    for i in range(len(info["blocks"])):
        path = archived / f"{key}.{i}.part"
        if not os.path.lexists(path):
            path = drop / path.name
        if os.path.lexists(path):
            ingest._part(path.parent, key, i, info)
            files.append(path)
    return files


def _identity(path):
    info = path.lstat()
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _sweep(home, db, now, apply):
    drop, replies = home.inbox / "drop", home.inbox / "replies"
    folders = ingest._folders(home.library)
    ready = completed(home)
    stats = dict(released=0, originals=0, blocks=0, protected=0, missing=0, errors=0)
    rows = db.execute("""SELECT id,item FROM library WHERE id NOT IN (SELECT id FROM retired)
                         AND id NOT IN (SELECT id FROM incoming)""").fetchall()
    for key, raw in rows:
        if not wire.KEY.fullmatch(key):
            continue
        item = json.loads(raw)
        age = now - wire.timestamp(item["stored_at"])
        folder = folders.get(key)
        permit = wire.reply_path(replies, key, "release")
        try:
            if not folder or not (folder / "original.mkv").exists():
                stats["missing"] += 1
                if apply:
                    permit.unlink(missing_ok=True)
                continue
            if age < timedelta(days=1) or key not in ready or os.path.lexists(folder / "KEEP"):
                stats["protected"] += 1
                if apply:
                    permit.unlink(missing_ok=True)
                continue
            expire = age >= timedelta(days=7)
            receipt = wire.receipt(item)
            if wire.read_json(wire.reply_path(replies, key, "receipt")) != receipt:
                raise ValueError("receipt_mismatch")
            if permit.exists() and wire.read_json(permit) == receipt and not expire:
                continue
            original = folder / "original.mkv"
            signature = _identity(original)
            if ingest._recover(folder, key) != item:
                raise ValueError("changed_original")
            files = _parts(drop, key, item)
            if os.path.lexists(folder / "KEEP"):
                continue
            stats["blocks"] += len(files)
            stats["released"] += int(not permit.exists())
            stats["originals"] += int(expire)
            if not apply:
                continue
            # Hashing multi-GB files must not block the F10 receiver.
            with (home.state / "ingest.lock").open("a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                if os.path.lexists(folder / "KEEP") or _identity(original) != signature:
                    raise ValueError("changed_during_check")
                for path in files:
                    path.unlink()
                wire.publish(permit, receipt, shared=True)
                if expire:
                    # Preserve ledger and receipts. Never recursively remove a user's folder.
                    with db:
                        db.execute("INSERT INTO retired VALUES (?,?)", (key, now.isoformat()))
                        (folder / "original.mkv").unlink()
                    (folder / "manifest.json").unlink()
                    if not any(folder.iterdir()):
                        folder.rmdir()
        except (OSError, ValueError, KeyError, TypeError):
            stats["errors"] += 1
            if apply:
                permit.unlink(missing_ok=True)
    return stats


def sweep(home, now, *, apply=False):
    home.check_storage()
    with (home.state / "render.lock").open("a") as render:
        fcntl.flock(render, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with closing(ingest._database(home.state)) as db:
            if apply and getattr(home, "staging", None):
                compact_inbox(home, db)
            return _sweep(home, db, now, apply)


def scheduled(home, now):
    flag = home.state / "retention.json"
    if not flag.exists():
        return None
    policy = wire.read_json(flag)
    due = (now - timedelta(hours=4)).date().isoformat()
    if due <= policy["through"]:
        return None
    result = sweep(home, now, apply=True)
    if not result["errors"]:
        wire.publish(flag, {"through": due, "last": result})
    return result
