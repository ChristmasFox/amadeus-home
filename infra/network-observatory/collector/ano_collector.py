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
import ssl
import tempfile
import threading
import time
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import unquote
from urllib.request import Request, urlopen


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

_counter_lock = threading.Lock()
_counters = {"ingest_ok": 0, "ingest_rejected": 0}
_retention_lock = threading.Lock()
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


def total_bytes(root: Path, suffix: str) -> int:
    total = 0
    if not root.exists():
        return total
    for path in root.rglob(f"*{suffix}"):
        try:
            if path.is_file() and not path.name.endswith(".part"):
                total += path.stat().st_size
        except FileNotFoundError:
            continue
    return total


def usage_report() -> dict:
    try:
        marker_ok = archive_marker_ok()
    except OSError:
        marker_ok = False
    try:
        loki_usage = sum(p.stat().st_size for p in LOKI_DATA.rglob("*") if p.is_file())
    except OSError:
        loki_usage = -1
    try:
        with _counter_lock:
            counters = dict(_counters)
        return {
            "status": "ok" if marker_ok else "degraded",
            "archive_marker": marker_ok,
            "pcap_bytes": total_bytes(ARCHIVE / "pcap", ".pcap") if marker_ok else -1,
            "pcap_quota_bytes": PCAP_QUOTA,
            "snapshot_bytes": total_bytes(ARCHIVE / "snapshots", ".json") if marker_ok else -1,
            "snapshot_quota_bytes": SNAPSHOT_QUOTA,
            "loki_disk_bytes": loki_usage,
            **counters,
        }
    except OSError:
        return {"status": "degraded", "archive_marker": False, "loki_disk_bytes": loki_usage}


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


def retention_sweep() -> dict:
    """Apply age retention, then oldest-first quota cleanup; never touch pinned-unexpired files."""
    with _retention_lock:
        if not archive_marker_ok():
            return {"status": "skipped", "reason": "archive marker check failed"}
        now = datetime.now(timezone.utc)
        removed = {"pcap": 0, "snapshots": 0}

        def parse_time(value: str) -> datetime | None:
            try:
                dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
                return dt.astimezone(timezone.utc) if dt.tzinfo else None
            except (TypeError, ValueError):
                return None

        pcap_items = []
        for manifest_path in (ARCHIVE / "manifests" / "pcap").glob("*.json"):
            try:
                record = json.loads(manifest_path.read_text(encoding="utf-8"))
                if record.get("retention") == "pinned":
                    when = parse_time(record.get("pinned_until"))
                    if when is None:
                        when = parse_time(record.get("verified_at"))
                        when = when + timedelta(days=30) if when else None
                else:
                    when = parse_time(record.get("started_at"))
                    when = when + timedelta(days=7) if when else None
                relative = Path(record.get("archive_path", ""))
                if relative.is_absolute() or ".." in relative.parts:
                    continue
                artifact = ARCHIVE / relative
                pcap_items.append((when or datetime.max.replace(tzinfo=timezone.utc), artifact, manifest_path, record.get("retention") == "pinned"))
            except (OSError, ValueError, TypeError):
                continue

        snapshot_items = []
        for manifest_path in (ARCHIVE / "manifests" / "snapshots").glob("*.json"):
            try:
                record = json.loads(manifest_path.read_text(encoding="utf-8"))
                captured = parse_time(record.get("captured_at"))
                when = captured + timedelta(days=30) if captured else None
                relative = Path(record.get("archive_path", ""))
                if relative.is_absolute() or ".." in relative.parts:
                    continue
                snapshot_items.append((when or datetime.max.replace(tzinfo=timezone.utc), ARCHIVE / relative, manifest_path, False))
            except (OSError, ValueError, TypeError):
                continue

        def remove_item(item, kind: str) -> None:
            _, artifact, manifest, _ = item
            try:
                artifact.unlink(missing_ok=True)
                manifest.unlink(missing_ok=True)
                if kind == "snapshots":
                    (ARCHIVE / "indexes" / "snapshot-diffs" / f"{manifest.stem}.json").unlink(missing_ok=True)
                removed[kind] += 1
            except OSError:
                pass

        for item in pcap_items:
            expires, _, _, pinned = item
            if not pinned and expires <= now:
                remove_item(item, "pcap")
            elif pinned and expires <= now:
                remove_item(item, "pcap")
        for item in snapshot_items:
            if item[0] <= now:
                remove_item(item, "snapshots")

        quarantine = ARCHIVE / "quarantine"
        if quarantine.exists():
            for path in quarantine.iterdir():
                try:
                    if path.is_file() and now.timestamp() - path.stat().st_mtime > 3 * 86400:
                        path.unlink(missing_ok=True)
                except OSError:
                    pass

        pcap_total = total_bytes(ARCHIVE / "pcap", ".pcap")
        if pcap_total > PCAP_QUOTA:
            for item in sorted((x for x in pcap_items if not x[3]), key=lambda x: x[0]):
                if pcap_total <= PCAP_QUOTA:
                    break
                before = item[1].stat().st_size if item[1].exists() else 0
                remove_item(item, "pcap")
                pcap_total -= before

        snapshot_total = total_bytes(ARCHIVE / "snapshots", ".json")
        if snapshot_total > SNAPSHOT_QUOTA:
            for item in sorted(snapshot_items, key=lambda x: x[0]):
                if snapshot_total <= SNAPSHOT_QUOTA:
                    break
                before = item[1].stat().st_size if item[1].exists() else 0
                remove_item(item, "snapshots")
                snapshot_total -= before
        return {"status": "ok", "removed": removed}


def background_services() -> None:
    def health_loop() -> None:
        while True:
            try:
                push_loki_health()
            except Exception as exc:
                print(f"ANO health event push failed: {type(exc).__name__}", flush=True)
            time.sleep(60)

    def retention_loop() -> None:
        while True:
            try:
                result = retention_sweep()
                if result.get("removed", {}).get("pcap") or result.get("removed", {}).get("snapshots"):
                    print(f"ANO retention sweep: {result}", flush=True)
            except Exception as exc:
                print(f"ANO retention sweep failed: {type(exc).__name__}", flush=True)
            time.sleep(3600)

    threading.Thread(target=health_loop, daemon=True).start()
    threading.Thread(target=retention_loop, daemon=True).start()


def fsync_dir(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_json(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".part", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(payload, stream, ensure_ascii=False, sort_keys=True, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
        fsync_dir(path.parent)
    finally:
        try:
            os.unlink(name)
        except FileNotFoundError:
            pass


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


def write_snapshot_diff(payload: dict) -> Path:
    previous = None
    previous_id = payload.get("previous_snapshot_id")
    if previous_id:
        safe_id(previous_id)
        root = ARCHIVE / "snapshots" / "device=immortalwrt"
        for path in root.glob(f"date=*/{previous_id}.json"):
            try:
                previous = json.loads(path.read_text(encoding="utf-8"))
                break
            except (OSError, json.JSONDecodeError):
                continue
    diff = snapshot_diff_data(payload, previous)
    target = ARCHIVE / "indexes" / "snapshot-diffs" / f"{payload['snapshot_id']}.json"
    atomic_json(target, diff)
    return target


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
    for path in (ARCHIVE / "manifests" / "pcap").glob("*.json"):
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
            capture_start = parse_instant(record["started_at"])
            capture_end = parse_instant(record["ended_at"])
            if capture_start <= end and capture_end >= start:
                pcaps.append({key: record.get(key) for key in (
                    "capture_id", "started_at", "ended_at", "interface", "profile",
                    "file_size", "sha256", "integrity_status", "retention", "archive_path",
                )})
        except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError):
            continue

    snapshots = []
    for path in (ARCHIVE / "manifests" / "snapshots").glob("*.json"):
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
            captured = parse_instant(record["captured_at"])
            if start <= captured <= end:
                item = {key: record.get(key) for key in (
                    "snapshot_id", "captured_at", "sha256", "integrity_status", "archive_path",
                )}
                diff = ARCHIVE / "indexes" / "snapshot-diffs" / f"{record['snapshot_id']}.json"
                item["diff_path"] = str(diff.relative_to(ARCHIVE)) if diff.is_file() else None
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
                marker_ok = archive_marker_ok()
            except OSError:
                marker_ok = False
            self._json(200 if marker_ok else 503, {"status": "ok" if marker_ok else "degraded", "archive_marker": marker_ok})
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
        if not archive_marker_ok():
            self._json(503, {"error": "archive volume identity check failed"})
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
        except (ValueError, OSError, json.JSONDecodeError) as exc:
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
            root = ARCHIVE / "pcap" / "device=immortalwrt" / f"date={day}" / f"interface={interface}"
            final = root / f"{capture_id}.pcap"
            manifest = ARCHIVE / "manifests" / "pcap" / f"{capture_id}.json"
            if final.exists():
                existing = hashlib.sha256(final.read_bytes()).hexdigest()
                if existing == digest:
                    if not manifest.exists():
                        atomic_json(manifest, self._pcap_manifest_data(capture_id, interface, profile, started_at, ended_at, snaplen, size, digest, final))
                    self._json(200, {"status": "verified", "duplicate": True, "sha256": digest})
                    count("ingest_ok")
                    return
                self._quarantine(temp, capture_id, "capture id already exists with different content")
                raise ValueError("capture id conflicts with an existing artifact")
            if total_bytes(ARCHIVE / "pcap", ".pcap") + size > PCAP_QUOTA:
                retention_sweep()
            if total_bytes(ARCHIVE / "pcap", ".pcap") + size > PCAP_QUOTA:
                raise ValueError("PCAP archive quota exceeded")
            if not archive_marker_ok():
                raise ValueError("archive volume identity changed before promotion")
            root.mkdir(parents=True, exist_ok=True)
            temp_final = root / f".{capture_id}.pcap.part"
            shutil.copyfile(temp, temp_final)
            with temp_final.open("rb") as stream:
                os.fsync(stream.fileno())
            copied_hash = hashlib.sha256(temp_final.read_bytes()).hexdigest()
            if copied_hash != digest or temp_final.stat().st_size != size:
                self._quarantine(temp_final, capture_id, "archive copy verification failed")
                raise ValueError("archive copy verification failed")
            manifest_data = self._pcap_manifest_data(capture_id, interface, profile, started_at, ended_at, snaplen, size, digest, final)
            os.replace(temp_final, final)
            fsync_dir(root)
            atomic_json(manifest, manifest_data)
            self._json(201, {"status": "verified", "duplicate": False, "sha256": digest, "size": size})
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
            "archive_path": str(final.relative_to(ARCHIVE)),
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
            redacted = redact(payload)
            canonical = (json.dumps(redacted, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode()
            digest = hashlib.sha256(canonical).hexdigest()
            day, captured_at = utc_day(str(payload.get("captured_at", "")))
            root = ARCHIVE / "snapshots" / "device=immortalwrt" / f"date={day}"
            final = root / f"{snapshot_id}.json"
            manifest = ARCHIVE / "manifests" / "snapshots" / f"{snapshot_id}.json"
            if final.exists():
                existing = hashlib.sha256(final.read_bytes()).hexdigest()
                if existing == digest:
                    if not manifest.exists():
                        atomic_json(manifest, {
                            "schema_version": 1,
                            "snapshot_id": snapshot_id,
                            "source_device": "immortalwrt",
                            "captured_at": captured_at,
                            "file_size": len(canonical),
                            "sha256": digest,
                            "source_file_size": source_size,
                            "source_sha256": source_digest,
                            "integrity_status": "VERIFIED",
                            "archive_path": str(final.relative_to(ARCHIVE)),
                            "state_hash": redacted.get("state_hash", ""),
                            "previous_state_hash": redacted.get("previous_state_hash", ""),
                            "previous_snapshot_id": redacted.get("previous_snapshot_id", ""),
                            "retention": "ordinary",
                        })
                    write_snapshot_diff(redacted)
                    self._json(200, {"status": "verified", "duplicate": True, "sha256": digest})
                    count("ingest_ok")
                    return
                raise ValueError("snapshot id conflicts with an existing artifact")
            if total_bytes(ARCHIVE / "snapshots", ".json") + len(canonical) > SNAPSHOT_QUOTA:
                retention_sweep()
            if total_bytes(ARCHIVE / "snapshots", ".json") + len(canonical) > SNAPSHOT_QUOTA:
                raise ValueError("snapshot archive quota exceeded")
            if not archive_marker_ok():
                raise ValueError("archive volume identity changed before promotion")
            root.mkdir(parents=True, exist_ok=True)
            fd, part_name = tempfile.mkstemp(prefix=f".{snapshot_id}.", suffix=".part", dir=root)
            with os.fdopen(fd, "wb") as output:
                output.write(canonical)
                output.flush()
                os.fsync(output.fileno())
            os.replace(part_name, final)
            fsync_dir(root)
            atomic_json(manifest, {
                "schema_version": 1,
                "snapshot_id": snapshot_id,
                "source_device": "immortalwrt",
                "captured_at": captured_at,
                "file_size": len(canonical),
                "sha256": digest,
                "source_file_size": source_size,
                "source_sha256": source_digest,
                "integrity_status": "VERIFIED",
                "archive_path": str(final.relative_to(ARCHIVE)),
                "state_hash": redacted.get("state_hash", ""),
                "previous_state_hash": redacted.get("previous_state_hash", ""),
                "previous_snapshot_id": redacted.get("previous_snapshot_id", ""),
                "retention": "ordinary",
            })
            write_snapshot_diff(redacted)
            self._json(201, {"status": "verified", "duplicate": False, "sha256": digest})
            count("ingest_ok")
        finally:
            temp.unlink(missing_ok=True)

    def _quarantine(self, source: Path, artifact_id: str, reason: str) -> None:
        root = ARCHIVE / "quarantine"
        root.mkdir(parents=True, exist_ok=True)
        size = source.stat().st_size if source.exists() else 0
        used = sum(path.stat().st_size for path in root.iterdir() if path.is_file())
        if used + size + 1024 > QUARANTINE_QUOTA:
            source.unlink(missing_ok=True)
            atomic_json(root / ".overflow.json", {"status": "QUARANTINE_QUOTA_REACHED", "dropped_bytes": size})
            return
        target = root / f"{artifact_id}-{int(time.time())}.part"
        if source.exists():
            os.replace(source, target)
        atomic_json(target.with_suffix(".json"), {"artifact_id": artifact_id, "reason": reason, "status": "QUARANTINED", "file_size": size})


def main() -> None:
    for required in (TOKEN_FILE, MARKER_FILE, TLS_CERT, TLS_KEY):
        if not required.is_file():
            raise SystemExit(f"required runtime secret missing: {required.name}")
    STATE.mkdir(parents=True, exist_ok=True)
    TEMP.mkdir(parents=True, exist_ok=True)
    if len(sys.argv) > 1:
        if sys.argv[1] == "--time-window" and len(sys.argv) == 4:
            if not archive_marker_ok():
                raise SystemExit("archive marker check failed")
            print(json.dumps(find_time_window(sys.argv[2], sys.argv[3]), ensure_ascii=False, sort_keys=True, indent=2))
            return
        if sys.argv[1] == "--retention-once":
            print(json.dumps(retention_sweep(), sort_keys=True))
            return
        if sys.argv[1] in {"--pin", "--unpin"} and len(sys.argv) == 3:
            capture_id = safe_id(sys.argv[2])
            path = ARCHIVE / "manifests" / "pcap" / f"{capture_id}.json"
            if not archive_marker_ok() or not path.is_file():
                raise SystemExit("archive marker failed or manifest does not exist")
            record = json.loads(path.read_text(encoding="utf-8"))
            if sys.argv[1] == "--pin":
                record["retention"] = "pinned"
                record["pinned_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
                record["pinned_until"] = (datetime.now(timezone.utc) + timedelta(days=30)).isoformat(timespec="seconds").replace("+00:00", "Z")
            else:
                record["retention"] = "ordinary"
                record.pop("pinned_at", None)
                record.pop("pinned_until", None)
            atomic_json(path, record)
            print(f"{record['capture_id']} retention={record['retention']}")
            return
        raise SystemExit("usage: ano_collector.py [--time-window START END | --retention-once | --pin CAPTURE_ID | --unpin CAPTURE_ID]")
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
