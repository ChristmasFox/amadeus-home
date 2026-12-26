"""Read a single raw telemetry archive entry without changing the archive."""

import gzip
import hashlib
import io
import json
import re
import zlib
from collections import OrderedDict
from datetime import UTC, datetime
from pathlib import Path
from threading import Lock


class TelemetryError(ValueError):
    """A safe reason code for missing or unusable match evidence."""


def instant(value: str) -> datetime:
    at = datetime.fromisoformat(value)
    if at.tzinfo is None:
        raise ValueError("timezone_required")
    return at.astimezone(UTC)


def _bytes(path: Path, limit: int) -> bytes:
    if path.is_symlink() or not path.is_file() or path.stat().st_size > limit:
        raise TelemetryError("archive_invalid")
    return path.read_bytes()


def _payload(archive: Path, match_id: str) -> tuple[bytes, dict]:
    directory = archive / hashlib.sha256(match_id.encode()).hexdigest()
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", match_id) or archive.is_symlink() or directory.is_symlink():
        raise TelemetryError("archive_invalid")
    if not directory.exists():
        raise TelemetryError("archive_missing")
    manifest = json.loads(_bytes(directory / "manifest.json", 1024 * 1024))
    captures = manifest["captures"]
    if (manifest["schema"] != "pubg-raw-telemetry-archive-v1" or manifest["matchId"] != match_id
            or not isinstance(captures, list) or not captures):
        raise TelemetryError("archive_invalid")
    for item in captures:
        instant(item["archivedAt"])
        for prefix in ("raw", "gzip"):
            size = item[prefix + "Bytes"]
            if (type(size) is not int or size <= 0
                    or not re.fullmatch("[0-9a-f]{64}", item[prefix + "Sha256"])):
                raise TelemetryError("archive_invalid")
    latest = captures[-1]
    digest = latest["rawSha256"]
    compressed = _bytes(directory / (digest + ".json.gz"), 32 * 1024 * 1024)
    if len(compressed) != latest["gzipBytes"] or hashlib.sha256(compressed).hexdigest() != latest["gzipSha256"]:
        raise TelemetryError("archive_invalid")
    if latest["rawBytes"] > 96 * 1024 * 1024:
        raise TelemetryError("archive_invalid")
    return compressed, latest


_matches: OrderedDict[tuple, str] = OrderedDict()
_cache_lock = Lock()


def _checked_match(compressed: bytes, capture: dict, match_id: str, player_id: str) -> dict:
    digest = capture["rawSha256"]
    key = (match_id, player_id, capture["gzipSha256"], digest, capture["rawBytes"])
    with _cache_lock:
        if key in _matches:
            _matches.move_to_end(key)
            return json.loads(_matches[key])
    with gzip.GzipFile(fileobj=io.BytesIO(compressed)) as source:
        raw = source.read(capture["rawBytes"] + 1)
    if len(raw) != capture["rawBytes"] or hashlib.sha256(raw).hexdigest() != digest:
        raise TelemetryError("archive_invalid")
    result = {**_normalize(json.loads(raw), match_id, player_id), "raw_sha256": digest}
    with _cache_lock:
        _matches[key] = json.dumps(result)
        if len(_matches) > 128:
            _matches.popitem(last=False)
    return result


_ACTIONS = {
    "LogPlayerMakeGroggy": ("attacker", "knock", "down"),
    "LogPlayerKill": ("killer", "kill", "death"),
    "LogPlayerKillV2": ("killer", "kill", "death"),
    "LogPlayerRevive": ("reviver", "revive", None),
}


def _normalize(logs: list[dict], match_id: str, player_id: str) -> dict:
    definition, = [x for x in logs if x["_T"] == "LogMatchDefinition"]
    opening, = [x for x in logs if x["_T"] == "LogMatchStart"]
    ending, = [x for x in logs if x["_T"] == "LogMatchEnd"]
    start, end = instant(opening["_D"]), instant(ending["_D"])
    if definition["MatchId"].split(".")[-1] != match_id or start >= end:
        raise TelemetryError("match_invalid")

    roster = [c["character"] for c in opening["characters"]]
    team, = [p["teamId"] for p in roster if p.get("accountId") == player_id]
    if type(team) is not int or team < 0 or not player_id:
        raise TelemetryError("player_unknown")
    squad = {p["accountId"] for p in roster if p.get("teamId") == team and p.get("accountId")}

    def role(identity):
        return "self" if identity == player_id else "squad" if identity in squad else "other"

    events = {}

    def add(at, kind, actor, target=None, special=False):
        key = json.dumps([match_id, at.isoformat(), kind, actor, target])
        uid = hashlib.sha256(key.encode()).hexdigest()
        events[uid] = {"id": uid, "at": at.isoformat(), "kind": kind,
                       "actor": role(actor) if actor else "squad"}
        if special:
            events[uid]["special"] = True
        if target:
            events[uid]["target"] = role(target)
        if actor == player_id and kind == "knock":
            knocks[target] = uid
        elif kind == "kill" and target in knocks:
            events[uid]["knock_id"] = knocks.pop(target)

    knocks = {}
    attacks = []
    for item in logs:
        if item["_T"] in ("LogPlayerUseThrowable", "LogPlayerAttack"):
            owner = item.get("attacker") or item.get("character") or {}
            if isinstance(owner, dict) and owner.get("accountId") == player_id:
                attacks.append((instant(item["_D"]), item["_T"] == "LogPlayerUseThrowable"))
            continue
        if item["_T"] == "LogPlayerCreate" and (item.get("character") or {}).get("accountId") == player_id:
            at = instant(item["_D"])
            if start < at < end:
                add(at, "respawn", player_id)
            continue
        if item["_T"] not in _ACTIONS:
            continue
        at = instant(item["_D"])
        if not start <= at <= end:
            continue
        source, kind, loss = _ACTIONS[item["_T"]]
        actor = (item.get(source) or {}).get("accountId")
        victim = item["victim"].get("accountId")
        if kind == "revive":
            knocks.pop(victim, None)
            if actor in squad and victim in squad:
                add(at, kind, actor, victim)
        elif victim in squad:
            add(at, loss, victim)
        elif actor in squad and victim:
            damage = item.get("killerDamageInfo") or item.get("finishDamageInfo") or item
            category = str(damage.get("damageTypeCategory", "")) if isinstance(damage, dict) else ""
            add(at, kind, actor, victim, special=category.startswith(("Damage_Explosion", "Damage_Vehicle", "Damage_Groggy")))
    results = (ending.get("gameResultOnFinished") or {}).get("results", [])
    if any(r.get("teamId") == team and r.get("rank") == 1 for r in results):
        add(end, "win", None)
    timeline = sorted(events.values(), key=lambda e: instant(e["at"]))
    # Preserve the approach to a confirmed action without adding speculative kills.
    for event in timeline:
        if event["actor"] != "self" or event["kind"] not in ("knock", "kill") or event.get("knock_id"):
            continue
        at = instant(event["at"])
        nearby = sorted((round((at-t).total_seconds()*1000), thrown) for t, thrown in attacks
                        if 0 <= (at-t).total_seconds() <= 12000)
        previous = 0
        for ms, thrown in nearby:
            if thrown and ms <= 8000:
                event["throw_ms"] = ms
            if ms - previous <= 1800:
                previous = ms
                event["attack_ms"] = ms
    # Start alive. A knock is not a death. Include earlier life transitions even
    # when the OBS replay starts long after the player switched to spectating.
    dead_since = None
    for event in timeline:
        if event["actor"] == "self" and event["kind"] == "death":
            dead_since = instant(event["at"])
        elif ((event["actor"] == "self" and event["kind"] in ("respawn", "down"))
              or (event["kind"] == "revive" and event.get("target") == "self")):
            dead_since = None
        elif (event["actor"] == "squad" and event["kind"] in ("kill", "knock")
              and dead_since is not None and instant(event["at"]) > dead_since):
            event["after_death"] = True
    return {"match_id": match_id, "start": start.isoformat(), "end": end.isoformat(),
            "events": timeline}


def read_match(archive: Path, match_id: str, player_id: str) -> dict:
    try:
        compressed, capture = _payload(archive, match_id)
        return _checked_match(compressed, capture, match_id, player_id)
    except TelemetryError:
        raise
    except (OSError, EOFError, zlib.error, ValueError, KeyError, AttributeError,
            TypeError, OverflowError, RecursionError):
        raise TelemetryError("match_invalid") from None
