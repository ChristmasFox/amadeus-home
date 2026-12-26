#!/usr/bin/env python3
"""Small authenticated, quota-bounded ANO ingest service."""

from __future__ import annotations

import hashlib
import hmac
import http.server
import json
import os
import re
import shutil
import sqlite3
import ssl
import sys
import tempfile
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import unquote
from urllib.request import Request, urlopen

import storage


TOKEN_FILE = Path(os.environ["ANO_INGEST_TOKEN_FILE"])
MARKER_FILE = Path(os.environ["ANO_ARCHIVE_MARKER_FILE"])
TLS_CERT = Path(os.environ["ANO_TLS_CERT_FILE"])
TLS_KEY = Path(os.environ["ANO_TLS_KEY_FILE"])
ARCHIVE = Path(os.environ.get("ANO_ARCHIVE_DIR", "/archive"))
STATE = Path(os.environ.get("ANO_STATE_DIR", "/state"))
TEMP = Path(os.environ.get("ANO_TEMP_DIR", "/tmp/ingest"))
MAX_PCAP_BYTES = int(os.environ.get("ANO_MAX_PCAP_BYTES", "104857600"))
PCAP_QUOTA = int(os.environ.get("ANO_PCAP_QUOTA_BYTES", "21474836480"))
SNAPSHOT_QUOTA = int(os.environ.get("ANO_SNAPSHOT_QUOTA_BYTES", "2147483648"))
QUARANTINE_QUOTA = int(os.environ.get("ANO_QUARANTINE_QUOTA_BYTES", "536870912"))
ALLOWLISTED_INTERFACE = os.environ.get("ANO_ALLOWLISTED_INTERFACE", "br-lan")
LOKI_URL = os.environ.get("ANO_LOKI_PUSH_URL", "http://loki:3100/loki/api/v1/push")
LOKI_DATA = Path(os.environ.get("ANO_LOKI_DATA_DIR", "/loki_observe"))

CAPTURE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$")
SHA256_RE = re.compile(r"^[a-f0-9]{64}$")
IFACE_RE = re.compile(r"^[A-Za-z0-9_.-]{1,15}$")
SENSITIVE_KEY_RE = re.compile(
    r"(?i)(password|passwd|psk|secret|token|api[_-]?key|authorization|cookie|uuid|subscription|private[_-]?key)"
)

STORE: storage.Store
_counter_lock = threading.Lock()
_counters = {"ingest_ok": 0, "ingest_rejected": 0}
_ingest_lock = threading.Lock()


def count(name: str, amount: int = 1) -> None:
    with _counter_lock:
        _counters[name] += amount


def safe_id(value: str) -> str:
    value = unquote(value)
    if not CAPTURE_ID_RE.fullmatch(value) or value in {".", ".."}:
        raise ValueError("invalid artifact id")
    return value


def safe_interface(value: str) -> str:
    if not IFACE_RE.fullmatch(value):
        raise ValueError("invalid interface")
    return value


def safe_stop_reason(value: str) -> str:
    if value not in {"time", "size", "hard_cap", "shutdown", "unknown"}:
        raise ValueError("invalid capture stop reason")
    return value


def utc_day(value: str) -> tuple[str, str]:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("timestamp must include timezone")
    parsed = parsed.astimezone(timezone.utc)
    return parsed.strftime("%Y-%m-%d"), parsed.isoformat(timespec="seconds").replace("+00:00", "Z")


def archive_marker_ok() -> bool:
    expected = MARKER_FILE.read_text(encoding="utf-8").strip()
    actual = (ARCHIVE / ".ano-volume-id").read_text(encoding="utf-8").strip()
    return bool(expected) and hmac.compare_digest(expected, actual)


def usage_report() -> dict:
    try:
        loki_usage = sum(p.stat().st_size for p in LOKI_DATA.rglob("*") if p.is_file())
    except OSError:
        loki_usage = -1
    state = STORE.status()
    usage = STORE.usage()
    with _counter_lock:
        counters = dict(_counters)
    ok = state.get("result") == "ok"
    return {
        "status": "ok" if ok and STORE.ready() else "degraded",
        "archive_marker": state.get("marker") == "ok",
        "last_archive_check": state.get("checked"),
        "last_archive_success": state.get("success"),
        "archive_result": state.get("result", "unindexed"),
        "pcap_bytes": usage.get((0, "pcap"), 0) if "indexed" in state else -1,
        "pcap_quota_bytes": PCAP_QUOTA,
        "snapshot_bytes": usage.get((0, "snapshots"), 0) if "indexed" in state else -1,
        "snapshot_quota_bytes": SNAPSHOT_QUOTA,
        "pending_pcap_bytes": usage.get((1, "pcap"), 0),
        "pending_snapshot_bytes": usage.get((1, "snapshots"), 0),
        "pending_limit_bytes": storage.LIMIT,
        "loki_disk_bytes": loki_usage,
        **counters,
    }


def push_loki_health() -> None:
    report = usage_report()
    timestamp_ns = str(time.time_ns())
    line = json.dumps(report, separators=(",", ":"), sort_keys=True)
    payload = json.dumps({
        "streams": [{
            "stream": {"device": "ano", "role": "observatory", "component": "collector", "environment": "home", "severity": "info"},
            "values": [[timestamp_ns, line]],
        }]
    }).encode()
    request = Request(LOKI_URL, data=payload, headers={"Content-Type": "application/json"}, method="POST")
    with urlopen(request, timeout=4) as response:
        if response.status not in (200, 204):
            raise OSError(f"Loki push returned HTTP {response.status}")


def expire_quarantine(root, now):
    for path in (root / "quarantine").glob("*"):
        if path.is_file() and now.timestamp() - path.stat().st_mtime > 3 * 86400:
            path.unlink(missing_ok=True)


def retention_sweep() -> dict:
    if not archive_marker_ok() or not STORE.status().get("indexed"):
        return {"status": "skipped", "reason": "archive unavailable or not indexed"}
    now = datetime.now(timezone.utc)
    quotas = {"pcap": PCAP_QUOTA, "snapshots": SNAPSHOT_QUOTA}
    removed = STORE.expire(ARCHIVE, archive_marker_ok, quotas, now)
    expire_quarantine(ARCHIVE, now)
    return {"status": "ok", "removed": removed}


def archive_batch(now, *, force=False, index_only=False):
    with STORE.maintenance():
        state = STORE.status()
        today = storage.slot(now)
        if not force and state.get("slot", "") >= today:
            return {"status": "not_due"}
        STORE.update(slot=today, checked=now.isoformat(), result="running", marker="unknown")
        try:
            expire_quarantine(STATE, now)
            if not archive_marker_ok():
                raise ValueError("archive marker check failed")
            STORE.update(marker="ok")
            if index_only or not state.get("indexed"):
                STORE.index_archive(ARCHIVE, incremental=not index_only)
                STORE.update(indexed="yes")
                if index_only or (not force and "slot" not in state):
                    STORE.update(result="ok")
                    return {"status": "indexed"}
            copied = STORE.flush(ARCHIVE, archive_marker_ok, archive_copy_verified, atomic_json)
            result = retention_sweep()
            if result["status"] != "ok" or not archive_marker_ok():
                raise ValueError("archive identity changed")
            STORE.update(result="ok", success=datetime.now(timezone.utc).isoformat())
            return {**result, "copied": copied}
        except Exception:
            STORE.update(result="failed", marker="unknown")
            raise


def background_services() -> None:
    def health_loop() -> None:
        while True:
            try:
                push_loki_health()
            except Exception as exc:
                print(f"ANO health event push failed: {type(exc).__name__}", flush=True)
            time.sleep(60)

    def archive_loop() -> None:
        while True:
            try:
                result = archive_batch(datetime.now(timezone.utc))
                if result["status"] != "not_due":
                    print(f"ANO archive: {result}", flush=True)
            except Exception as exc:
                print(f"ANO daily archive failed: {type(exc).__name__}", flush=True)
            time.sleep(60)

    threading.Thread(target=health_loop, daemon=True).start()
    threading.Thread(target=archive_loop, daemon=True).start()


def fsync_dir(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_bytes(path: Path, payload: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".part", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
        fsync_dir(path.parent)
    finally:
        try:
            os.unlink(name)
        except FileNotFoundError:
            pass


def atomic_json(path: Path, payload: dict) -> None:
    encoded = (json.dumps(payload, ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode("utf-8")
    atomic_bytes(path, encoded)


def archive_copy_verified(source: Path, target: Path, expected_hash: str, expected_size: int) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_name(f".{target.name}.part")
    try:
        shutil.copyfile(source, part)
        with part.open("rb") as stream:
            os.fsync(stream.fileno())
        copied_hash = hashlib.sha256(part.read_bytes()).hexdigest()
        if copied_hash != expected_hash or part.stat().st_size != expected_size:
            raise ValueError("archive copy verification failed")
        os.replace(part, target)
        fsync_dir(target.parent)
    finally:
        part.unlink(missing_ok=True)


def snapshot_diff_data(payload: dict, previous: dict | None) -> dict:
    previous_sections = previous.get("sections", {}) if isinstance(previous, dict) else {}
    current_sections = payload.get("sections", {})
    previous_id = payload.get("previous_snapshot_id") or None
    if previous is None:
        status = "previous_missing" if previous_id else "baseline"
        changed = sorted(current_sections)
        added = sorted(current_sections)
        removed = []
    else:
        changed = sorted(
            name for name in current_sections.keys() & previous_sections.keys()
            if current_sections[name].get("sha256") != previous_sections[name].get("sha256")
        )
        added = sorted(current_sections.keys() - previous_sections.keys())
        removed = sorted(previous_sections.keys() - current_sections.keys())
        status = "changed" if changed or added or removed else "unchanged"
    return {
        "schema_version": 1,
        "snapshot_id": payload.get("snapshot_id"),
        "captured_at": payload.get("captured_at"),
        "previous_snapshot_id": previous_id,
        "state_hash": payload.get("state_hash", ""),
        "previous_state_hash": payload.get("previous_state_hash", ""),
        "status": status,
        "changed_sections": changed,
        "added_sections": added,
        "removed_sections": removed,
    }


def parse_instant(value: str) -> datetime:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("time window must include a timezone")
    return parsed.astimezone(timezone.utc)


def find_time_window(start_text: str, end_text: str) -> dict:
    start = parse_instant(start_text)
    end = parse_instant(end_text)
    if end < start:
        raise ValueError("time window end precedes start")

    pcaps = []
    for row in STORE.records("pcap"):
        try:
            record = json.loads(row["manifest"])
            record["storage"] = "ssd" if row["pending"] else "avalon"
            capture_start = parse_instant(record["started_at"])
            capture_end = parse_instant(record["ended_at"])
            if capture_start <= end and capture_end >= start:
                pcaps.append({key: record.get(key) for key in (
                    "capture_id", "started_at", "ended_at", "interface", "profile",
                    "file_size", "sha256", "integrity_status", "retention", "archive_path", "storage",
                )})
        except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError):
            continue

    snapshots = []
    for row in STORE.records("snapshots"):
        try:
            record = json.loads(row["manifest"])
            record["storage"] = "ssd" if row["pending"] else "avalon"
            captured = parse_instant(record["captured_at"])
            if start <= captured <= end:
                item = {key: record.get(key) for key in (
                    "snapshot_id", "captured_at", "sha256", "integrity_status", "archive_path", "storage",
                )}
                if row["pending"]:
                    item["diff"] = json.loads(row["diff"])
                else:
                    item["diff_path"] = f"indexes/snapshot-diffs/{record['snapshot_id']}.json"
                snapshots.append(item)
        except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError):
            continue

    return {
        "start": start.isoformat(timespec="seconds").replace("+00:00", "Z"),
        "end": end.isoformat(timespec="seconds").replace("+00:00", "Z"),
        "logs": {
            "loki_query": "{device=\"immortalwrt\"}",
            "start_ns": str(int(start.timestamp() * 1_000_000_000)),
            "end_ns": str(int(end.timestamp() * 1_000_000_000)),
        },
        "pcaps": sorted(pcaps, key=lambda item: item["started_at"]),
        "snapshots": sorted(snapshots, key=lambda item: item["captured_at"]),
    }


def redact(value):
    if isinstance(value, dict):
        return {
            key: "<redacted>" if SENSITIVE_KEY_RE.search(str(key)) else redact(item)
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [redact(item) for item in value]
    if isinstance(value, str):
        # Large base64 snapshot sections cannot contain a URL scheme delimiter.
        if "://" in value:
            value = re.sub(
                r"(?i)([a-z][a-z0-9+.-]*://)[^/@\s]+:[^/@\s]+@",
                r"\1<redacted>@",
                value,
            )
        return re.sub(
            r"(?i)(password|passwd|psk|secret|token|api[_-]?key|authorization|cookie)([=:][\s]*|[\s]+)(bearer[\s]+)?([^\s&;,]+)",
            r"\1\2<redacted>",
            value,
        )
    return value


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "ANOCollector/0.1"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args) -> None:
        # Avoid recording authorization headers, query strings, or untrusted payloads.
        print(f"{self.log_date_time_string()} {self.client_address[0]} {fmt % args}", flush=True)

    def _json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self) -> bool:
        try:
            expected = TOKEN_FILE.read_bytes().strip()
            supplied = self.headers.get("Authorization", "").removeprefix("Bearer ").encode()
            return bool(expected) and hmac.compare_digest(expected, supplied)
        except (OSError, ValueError):
            return False

    def do_GET(self) -> None:
        if self.path == "/healthz":
            try:
                ready = STORE.ready()
            except (OSError, sqlite3.Error):
                ready = False
            self._json(200 if ready else 503, {"status": "ok" if ready else "degraded", "storage": "ssd"})
            return
        if self.path == "/v1/status" and self._authorized():
            state = usage_report()
            self._json(200, state)
            return
        self._json(404 if self.path == "/v1/status" else 404, {"error": "not found"})

    def do_PUT(self) -> None:
        if not self._authorized():
            self.close_connection = True
            self._json(403, {"error": "authentication rejected"})
            count("ingest_rejected")
            return
        route = self.path.split("?", 1)[0]
        try:
            with _ingest_lock:
                if route.startswith("/v1/pcap/"):
                    self._receive_pcap(safe_id(route.removeprefix("/v1/pcap/")))
                elif route.startswith("/v1/snapshot/"):
                    self._receive_snapshot(safe_id(route.removeprefix("/v1/snapshot/")))
                else:
                    self._json(404, {"error": "unknown endpoint"})
        except (OSError, sqlite3.Error):
            self.close_connection = True
            self._json(503, {"error": "SSD queue unavailable"})
            count("ingest_rejected")
        except ValueError as exc:
            # A rejected upload may leave unread request bytes on the socket. Do not
            # let http.server parse those bytes as a second request line.
            self.close_connection = True
            self._json(400, {"error": str(exc)[:200]})
            count("ingest_rejected")

    def _body_to_temp(self, maximum: int) -> tuple[Path, str, int]:
        try:
            size = int(self.headers.get("Content-Length", "-1"))
        except ValueError as exc:
            raise ValueError("invalid content length") from exc
        if size < 0 or size > maximum:
            raise ValueError("content length outside configured limit")
        TEMP.mkdir(parents=True, exist_ok=True)
        fd, name = tempfile.mkstemp(prefix="ano-", suffix=".part", dir=TEMP)
        digest = hashlib.sha256()
        written = 0
        try:
            with os.fdopen(fd, "wb") as output:
                remaining = size
                while remaining:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        raise ValueError("request body ended early")
                    output.write(chunk)
                    digest.update(chunk)
                    written += len(chunk)
                    remaining -= len(chunk)
                output.flush()
                os.fsync(output.fileno())
            return Path(name), digest.hexdigest(), written
        except Exception:
            Path(name).unlink(missing_ok=True)
            raise

    def _validate_digest(self, actual: str, size: int) -> None:
        expected_hash = self.headers.get("X-ANO-SHA256", "").lower()
        try:
            expected_size = int(self.headers.get("X-ANO-Source-Size", "-1"))
        except ValueError as exc:
            raise ValueError("invalid source size") from exc
        if not SHA256_RE.fullmatch(expected_hash) or not hmac.compare_digest(actual, expected_hash):
            raise ValueError("source-to-destination SHA-256 mismatch")
        if size != expected_size:
            raise ValueError("source-to-destination size mismatch")

    def _receive_pcap(self, capture_id: str) -> None:
        safe_stop_reason(self.headers.get("X-ANO-Stop-Reason", "unknown"))
        day, started_at = utc_day(self.headers.get("X-ANO-Started-At", ""))
        _, ended_at = utc_day(self.headers.get("X-ANO-Ended-At", self.headers.get("X-ANO-Started-At", "")))
        if datetime.fromisoformat(ended_at.replace("Z", "+00:00")) < datetime.fromisoformat(started_at.replace("Z", "+00:00")):
            raise ValueError("capture end timestamp precedes start")
        interface = safe_interface(self.headers.get("X-ANO-Interface", ""))
        if interface != ALLOWLISTED_INTERFACE:
            raise ValueError("interface is not allowlisted")
        profile = self.headers.get("X-ANO-Profile", "")
        if profile not in {"br-lan-all-packets-snaplen-96-v1", "br-lan-all-packets-snaplen-128-v1"}:
            raise ValueError("unknown capture profile")
        try:
            snaplen = int(self.headers.get("X-ANO-Snaplen", "0"))
        except ValueError as exc:
            raise ValueError("invalid snaplen") from exc
        if snaplen not in {96, 128}:
            raise ValueError("snaplen does not match an approved profile")
        if (snaplen == 96) != (profile == "br-lan-all-packets-snaplen-96-v1"):
            raise ValueError("capture profile and snaplen do not match")
        temp, digest, size = self._body_to_temp(MAX_PCAP_BYTES)
        try:
            try:
                self._validate_digest(digest, size)
            except ValueError as exc:
                self._quarantine(temp, capture_id, str(exc))
                raise
            with temp.open("rb") as stream:
                magic = stream.read(4)
            if size < 24 or magic not in {b"\xd4\xc3\xb2\xa1", b"\xa1\xb2\xc3\xd4", b"\x4d\x3c\xb2\xa1", b"\xa1\xb2\x3c\x4d"}:
                self._quarantine(temp, capture_id, "invalid classic PCAP header")
                raise ValueError("uploaded artifact is not a valid classic PCAP")
            final = Path("pcap") / "device=immortalwrt" / f"date={day}" / f"interface={interface}" / f"{capture_id}.pcap"
            meta = self._pcap_manifest_data(capture_id, interface, profile, started_at, ended_at, snaplen, size, digest, final)
            try:
                duplicate = STORE.stage("pcap", capture_id, meta, temp.read_bytes(), atomic_bytes)
            except ValueError as exc:
                self._quarantine(temp, capture_id, str(exc))
                raise
            self._json(200 if duplicate else 201, {"status": "verified", "duplicate": duplicate,
                                                  "storage": "ssd", "sha256": digest, "size": size})
            count("ingest_ok")
        finally:
            temp.unlink(missing_ok=True)

    def _pcap_manifest_data(self, capture_id, interface, profile, started_at, ended_at, snaplen, size, digest, final):
        return {
            "schema_version": 1,
            "capture_id": capture_id,
            "source_device": "immortalwrt",
            "interface": interface,
            "profile": profile,
            "started_at": started_at,
            "ended_at": ended_at,
            "snaplen": snaplen,
            "file_size": size,
            "sha256": digest,
            "integrity_status": "VERIFIED",
            "verified_at": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
            "archive_path": str(final),
            "retention": "ordinary",
            "router_dropped_packets": self.headers.get("X-ANO-Dropped", "unknown"),
            "stop_reason": self.headers.get("X-ANO-Stop-Reason", "unknown"),
        }

    def _receive_snapshot(self, snapshot_id: str) -> None:
        temp, digest, size = self._body_to_temp(2 * 1024 * 1024)
        try:
            source_digest = digest
            source_size = size
            self._validate_digest(digest, size)
            payload = json.loads(temp.read_text(encoding="utf-8"))
            if not isinstance(payload, dict) or payload.get("schema_version") != 1:
                raise ValueError("snapshot must be a schema_version 1 object")
            if payload.get("snapshot_id") != snapshot_id:
                raise ValueError("snapshot id does not match endpoint")
            if payload.get("source_device") != "immortalwrt":
                raise ValueError("snapshot source_device must be immortalwrt")
            if payload.get("trigger") not in {"scheduled", "interface_event", "service_event", "manual"}:
                raise ValueError("snapshot trigger is invalid")
            if not isinstance(payload.get("collector_version"), str) or not isinstance(payload.get("sections"), dict):
                raise ValueError("snapshot requires collector_version and sections")
            previous_snapshot_id = payload.get("previous_snapshot_id", "")
            if not isinstance(previous_snapshot_id, str):
                raise ValueError("previous_snapshot_id must be a string")
            if previous_snapshot_id:
                safe_id(previous_snapshot_id)
            if not all(isinstance(section, dict) for section in payload["sections"].values()):
                raise ValueError("invalid snapshot section")
            redacted = redact(payload)
            canonical = (json.dumps(redacted, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode()
            digest = hashlib.sha256(canonical).hexdigest()
            day, captured_at = utc_day(str(payload.get("captured_at", "")))
            final = Path("snapshots") / "device=immortalwrt" / f"date={day}" / f"{snapshot_id}.json"
            meta = {
                "schema_version": 1,
                "snapshot_id": snapshot_id,
                "source_device": "immortalwrt",
                "captured_at": captured_at,
                "file_size": len(canonical),
                "sha256": digest,
                "source_file_size": source_size,
                "source_sha256": source_digest,
                "integrity_status": "VERIFIED",
                "archive_path": str(final),
                "state_hash": redacted.get("state_hash", ""),
                "previous_state_hash": redacted.get("previous_state_hash", ""),
                "previous_snapshot_id": redacted.get("previous_snapshot_id", ""),
                "retention": "ordinary",
            }
            previous = STORE.lookup("snapshots", previous_snapshot_id)
            baseline = json.loads(previous["hashes"]) if previous and previous["hashes"] else None
            diff = snapshot_diff_data(redacted, baseline)
            duplicate = STORE.stage("snapshots", snapshot_id, meta, canonical, atomic_bytes,
                                    diff, storage.hashes(redacted))
            self._json(200 if duplicate else 201, {"status": "verified", "duplicate": duplicate,
                                                  "storage": "ssd", "sha256": digest})
            count("ingest_ok")
        finally:
            temp.unlink(missing_ok=True)

    def _quarantine(self, source: Path, artifact_id: str, reason: str) -> None:
        root = STATE / "quarantine"
        root.mkdir(parents=True, exist_ok=True)
        size = source.stat().st_size if source.exists() else 0
        used = sum(path.stat().st_size for path in root.iterdir() if path.is_file())
        if used + size + 1024 > QUARANTINE_QUOTA or shutil.disk_usage(STATE).free < storage.RESERVE + size:
            source.unlink(missing_ok=True)
            atomic_json(root / ".overflow.json", {"status": "QUARANTINE_QUOTA_REACHED", "dropped_bytes": size})
            return
        target = root / f"{artifact_id}-{int(time.time())}.part"
        if source.exists():
            atomic_bytes(target, source.read_bytes())
        atomic_json(target.with_suffix(".json"), {"artifact_id": artifact_id, "reason": reason, "status": "QUARANTINED", "file_size": size})


def main() -> None:
    global STORE
    os.umask(0o077)
    for required in (TOKEN_FILE, MARKER_FILE, TLS_CERT, TLS_KEY):
        if not required.is_file():
            raise SystemExit(f"required runtime secret missing: {required.name}")
    STATE.mkdir(parents=True, exist_ok=True)
    TEMP.mkdir(parents=True, exist_ok=True)
    STORE = storage.Store(STATE)
    if len(sys.argv) > 1:
        if sys.argv[1] == "--time-window" and len(sys.argv) == 4:
            print(json.dumps(find_time_window(sys.argv[2], sys.argv[3]), ensure_ascii=False, sort_keys=True, indent=2))
            return
        if sys.argv[1] in {"--archive-once", "--index-only"}:
            print(json.dumps(archive_batch(datetime.now(timezone.utc), force=True,
                                           index_only=sys.argv[1] == "--index-only")))
            return
        if sys.argv[1] == "--retention-once":
            with STORE.maintenance():
                result = retention_sweep()
                print(json.dumps(result, sort_keys=True))
            return
        if sys.argv[1] in {"--pin", "--unpin"} and len(sys.argv) == 3:
            capture_id = safe_id(sys.argv[2])
            with STORE.maintenance():
                path = ARCHIVE / "manifests" / "pcap" / f"{capture_id}.json"
                row = STORE.lookup("pcap", capture_id)
                if not row or (not row["pending"] and (not archive_marker_ok() or not path.is_file())):
                    raise SystemExit("archive marker failed or manifest does not exist")
                record = json.loads(row["manifest"] if row["pending"] else path.read_text())
                if sys.argv[1] == "--pin":
                    record["retention"] = "pinned"
                    record["pinned_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
                    record["pinned_until"] = (datetime.now(timezone.utc) + timedelta(days=30)).isoformat(timespec="seconds").replace("+00:00", "Z")
                else:
                    record["retention"] = "ordinary"
                    record.pop("pinned_at", None)
                    record.pop("pinned_until", None)
                if not row["pending"]:
                    atomic_json(path, record)
                with STORE.db() as db:
                    db.execute("UPDATE items SET manifest=? WHERE kind='pcap' AND id=?", (json.dumps(record), capture_id))
            print(f"{record['capture_id']} retention={record['retention']}")
            return
        raise SystemExit("usage: ano_collector.py [--time-window START END | --archive-once | --index-only | --retention-once | --pin CAPTURE_ID | --unpin CAPTURE_ID]")
    background_services()
    server = http.server.ThreadingHTTPServer(("0.0.0.0", 8443), Handler)
    server.daemon_threads = True
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_cert_chain(TLS_CERT, TLS_KEY)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    print("ANO collector listening on TLS 8443 behind the M204 source-filtering relay", flush=True)
    server.serve_forever(poll_interval=0.5)


if __name__ == "__main__":
    main()
