"""Conservative Avalon retention. Only the receiver writes release permits."""
import fcntl
import json
import os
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


def _parts(drop, key, item):
    if item.get("staged_on_ssd"):
        return []
    plan = drop / f"{key}.plan.json"
    if not plan.exists():
        return []
    info = wire.plan(key, wire.read_json(plan))
    if any(item.get(k) != v for k, v in info.items() if k != "blocks"):
        raise ValueError("different_upload")
    files = []
    for i in range(len(info["blocks"])):
        path = drop / f"{key}.{i}.part"
        if os.path.lexists(path):
            ingest._part(drop, key, i, info)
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
        permit = replies / f"{key}.release.json"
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
            if wire.read_json(replies / f"{key}.receipt.json") != receipt:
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
