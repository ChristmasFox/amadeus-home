#!/usr/bin/env python3
"""Grafana Unified Alerting webhook bridge for Amadeus owner outbox."""

from __future__ import annotations

from collections import OrderedDict
from datetime import datetime, timezone
import fcntl
import hashlib
import hmac
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import os
from pathlib import Path
import re
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

MAX_BODY_BYTES = 256 * 1024
MAX_DEDUPE_KEYS = 1024
OUTBOX_HTTP_TIMEOUT_SECONDS = 5
DEFAULT_REPEAT_SECONDS = 4 * 60 * 60
REPEAT_SECONDS_BY_ALERT = {"M204AvalonDiskLow": 720 * 60 * 60}

_BEARER_PATTERN = re.compile(
    r"(?i)\b(bearer)(\s*[:=]\s*|\s+)([A-Za-z0-9._~+/=-]+)"
)
_AUTH_HEADER_PATTERN = re.compile(
    r"(?i)\b(authorization)(\s*[:=]\s*)(?:(?:bearer|basic)\s+)?([^\s,;\"']+)"
)
_SECRET_KV_PATTERN = re.compile(
    r"(?i)\b(token|password|secret|api_key|api-key|apikey)(\s*[:=]\s*)(?:\"[^\"]*\"|'[^']*'|[^\s,;]+)"
)


class SecretUnavailableError(RuntimeError):
    """Raised when a required secret file cannot be read."""


class OutboxDeliveryError(RuntimeError):
    """Raised when forwarding an event to an outbox backend fails."""


def _clean(value: str, limit: int) -> str:
    """Strip NUL/CR, trim whitespace, and cap length to match notify-owner.sh."""
    return value.replace("\x00", "").replace("\r", "").strip()[:limit]


def redact_secrets(value: str) -> str:
    """Redact secret-like patterns from a string."""
    if not value:
        return value
    redacted = _AUTH_HEADER_PATTERN.sub(r"\1\2[REDACTED]", value)
    redacted = _BEARER_PATTERN.sub(r"\1\2[REDACTED]", redacted)
    redacted = _SECRET_KV_PATTERN.sub(r"\1\2[REDACTED]", redacted)
    return redacted


def build_event_key(fingerprint: str, status: str, starts_at: str) -> str:
    """Build a clean OpenClaw eventKey capped at 256 characters."""
    return _clean(f"grafana-alerting:{fingerprint}:{status}:{starts_at}", 256)


def compute_idempotency_key(event_key: str) -> str:
    """Return a deterministic 40-hex-char SHA-256 ID matching notify-owner.sh."""
    return hashlib.sha256(event_key.encode("utf-8")).hexdigest()[:40]


def map_severity(raw_severity: str, status: str) -> str:
    """Map Grafana alert severity and status to OpenClaw owner_notification severity."""
    if status.lower() == "resolved":
        return "success"
    normalized = raw_severity.strip().lower()
    if normalized == "critical":
        return "error"
    if normalized in ("warning", "warn"):
        return "warning"
    return "info"


def map_significance(severity: str, status: str) -> str:
    """Map severity and status to OpenClaw owner_notification significance."""
    if status.lower() == "resolved":
        return "minor"
    if severity == "error":
        return "major"
    if severity == "warning" or status.lower() == "firing":
        return "notable"
    return "minor"


ALERT_DISPLAY_NAMES = {
    "M204AvalonDiskLow": "M204 Avalon 磁盘余量告急",
    "M204CriticalAnomaly": "M204 主机严重异常",
    "TtsBusyOrErrorBurst": "语音合成繁忙或报错激增",
    "VpsDailyUsageWarn": "VPS 当日流量触发 40GB 预警",
    "VpsDailyUsageFuse": "VPS 当日流量触发 50GB 熔断",
    "ObservatoryTargetDown": "观测采集目标失联",
    "ObservatoryDataMissing": "观测目标数据停止更新",
    "M204SnapshotStale": "M204 主机采样停止更新",
    "OpenWrtProbeUnavailable": "OpenWrt 探针停止更新",
    "OpenWrtOutboxStuck": "OpenWrt 探针通知队列积压",
    "RouterRouteSummaryMissing": "OpenWrt 路由采样摘要中断",
    "RouterRouteSnapshotStale": "OpenWrt 路由探针数据不新鲜",
    "RouterSnapshotMissing": "OpenWrt 快照记录中断",
    "OwnerOutboxStuck": "告警消息发送队列积压",
    "M204ServiceDown": "M204 服务不可用",
    "VPSServiceDown": "VPS 服务不可用",
    "VPSRealityProbeFailed": "VPS Reality 连接探测失败",
    "VPSRealityProbeStale": "VPS Reality 探针停止更新",
    "VPSSubscriptionProbeFailed": "VPS 订阅业务探测失败",
    "BackupJobStale": "定时备份任务超时未成功",
    "ScheduledJobFailed": "定时任务执行失败",
    "BlackboxProbeFailed": "服务与线路拨测异常",
    "TlsCertExpiringSoon": "TLS 证书即将到期",
}

STATUS_LABELS_ZH = {
    "firing": "触发中",
    "resolved": "已恢复",
}

SEVERITY_LABELS_ZH = {
    "error": "严重",
    "warning": "警告",
    "success": "恢复",
    "info": "信息",
}


def map_theme(severity: str, status: str) -> str:
    """Map alert status and severity to a Steins;Gate worldline notification theme."""
    normalized_status = status.strip().lower()
    if normalized_status == "resolved":
        return "worldline_convergence"
    if normalized_status == "firing" and severity in ("error", "warning"):
        return "worldline_divergence"
    return "worldline_observation"


def format_worldline_headline(display_name: str, status: str) -> str:
    """Build a Chinese Steins;Gate themed headline for Kurisu WhatsApp notifications."""
    normalized_status = status.strip().lower()
    if normalized_status == "resolved":
        return _clean(f"{display_name} · 世界线收束", 200) or "世界线收束"
    if normalized_status == "firing":
        return _clean(f"世界线偏移 · {display_name}", 200) or "世界线偏移"
    return _clean(f"Amadeus 世界线观测 · {display_name}", 200) or "Amadeus 世界线观测"


def validate_grafana_payload(payload: object) -> dict:
    """Validate the Grafana Unified Alerting webhook JSON object schema."""
    if not isinstance(payload, dict):
        raise ValueError("payload must be a JSON object")
    status = payload.get("status")
    if not isinstance(status, str) or not status.strip():
        raise ValueError("payload.status must be a non-empty string")
    alerts = payload.get("alerts")
    if not isinstance(alerts, list):
        raise ValueError("payload.alerts must be a list")
    for idx, alert in enumerate(alerts):
        if not isinstance(alert, dict):
            raise ValueError(f"payload.alerts[{idx}] must be an object")
    return payload


def build_outbox_events(payload: dict) -> list[dict]:
    """Transform a Grafana Unified Alerting payload into Chinese Steins;Gate owner_notification events."""
    validated = validate_grafana_payload(payload)
    top_status = validated["status"].strip()
    events: list[dict] = []

    for alert in validated["alerts"]:
        raw_status = alert.get("status")
        status_candidate = (
            raw_status.strip() if isinstance(raw_status, str) and raw_status.strip() else top_status
        )
        status = _clean(redact_secrets(status_candidate), 32) or "unknown"

        labels = alert.get("labels") if isinstance(alert.get("labels"), dict) else {}
        annotations = alert.get("annotations") if isinstance(alert.get("annotations"), dict) else {}

        alertname = _clean(redact_secrets(str(labels.get("alertname") or "unknown")), 180) or "unknown"
        display_name = ALERT_DISPLAY_NAMES.get(alertname, alertname)
        raw_severity = str(labels.get("severity") or "info")
        severity = map_severity(raw_severity, status)
        significance = map_significance(severity, status)
        theme = map_theme(severity, status)
        service = _clean(redact_secrets(str(labels.get("service") or "")), 1000)

        status_zh = STATUS_LABELS_ZH.get(status.lower(), status)
        severity_zh = SEVERITY_LABELS_ZH.get(severity, severity)
        headline = format_worldline_headline(display_name, status)

        raw_summary = annotations.get("summary")
        if isinstance(raw_summary, str) and raw_summary.strip():
            clean_detail = _clean(redact_secrets(raw_summary), 15000)
            summary = _clean(f"【{status_zh}】{display_name}：{clean_detail}", 16000)
        elif service:
            summary = _clean(f"观测到「{display_name}」（服务：{service}）状态变为{status_zh}，请前往观测面板核实。", 16000)
        else:
            summary = _clean(f"观测到「{display_name}」状态变为{status_zh}，请前往观测面板核实。", 16000)
        if not summary:
            summary = headline

        facts: list[dict] = [
            {"label": "告警规则", "value": display_name, "evidenceRefs": []},
            {"label": "状态", "value": status_zh, "evidenceRefs": []},
            {"label": "级别", "value": severity_zh, "evidenceRefs": []},
        ]
        if service:
            facts.append({"label": "服务", "value": service, "evidenceRefs": []})

        fingerprint = _clean(str(alert.get("fingerprint") or ""), 128)
        starts_at = _clean(str(alert.get("startsAt") or ""), 64)
        ends_at = _clean(str(alert.get("endsAt") or ""), 64)

        if status.lower() == "resolved" and ends_at and not ends_at.startswith("0001-01-01"):
            raw_occurred_at = ends_at
        else:
            raw_occurred_at = starts_at
        occurred_at = _clean(redact_secrets(raw_occurred_at), 64)
        if not occurred_at or occurred_at.startswith("0001-01-01"):
            occurred_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

        event_key = build_event_key(fingerprint, status, starts_at)
        idempotency_key = compute_idempotency_key(event_key)
        event = {
            "version": 1,
            "type": "owner_notification",
            "eventType": "grafana-alerting",
            "source": "grafana-alerting",
            "eventKey": event_key,
            "idempotencyKey": idempotency_key,
            "severity": severity,
            "significance": significance,
            "theme": theme,
            "headline": headline,
            "facts": facts,
            "summary": summary,
            "occurredAt": occurred_at,
            "worldLineClosing": True,
        }
        events.append(event)

    return events


def read_secret_file(path: str | None) -> str:
    """Read and strip a secret from disk, raising SecretUnavailableError on failure."""
    if not path:
        raise SecretUnavailableError("secret file path is not configured")
    try:
        secret = Path(path).read_text(encoding="utf-8").strip()
    except OSError as exc:
        raise SecretUnavailableError(f"cannot read secret file: {exc}") from exc
    if not secret:
        raise SecretUnavailableError("secret file is empty")
    return secret


class BoundedDedupeCache:
    """Thread-safe bounded LRU set of recently accepted idempotency keys."""

    def __init__(self, max_size: int = MAX_DEDUPE_KEYS) -> None:
        self._max_size = max(1, max_size)
        self._keys: OrderedDict[str, None] = OrderedDict()
        self._lock = threading.Lock()

    def contains(self, key: str) -> bool:
        with self._lock:
            if key in self._keys:
                self._keys.move_to_end(key)
                return True
            return False

    def add(self, key: str) -> None:
        with self._lock:
            self._keys[key] = None
            self._keys.move_to_end(key)
            while len(self._keys) > self._max_size:
                self._keys.popitem(last=False)


class BridgeConfig:
    """Runtime configuration loaded from environment variables."""

    def __init__(
        self,
        bind: str = "0.0.0.0",
        port: int = 8090,
        token_file: str | None = None,
        outbox_url: str | None = None,
        outbox_token_file: str | None = None,
        outbox_dir: str | None = None,
        max_dedupe_keys: int = MAX_DEDUPE_KEYS,
        reminder_state_dir: str | None = None,
    ) -> None:
        self.bind = bind
        self.port = port
        self.token_file = token_file
        self.outbox_url = outbox_url.strip() if outbox_url else None
        self.outbox_token_file = outbox_token_file.strip() if outbox_token_file else None
        self.outbox_dir = outbox_dir.strip() if outbox_dir else None
        self.max_dedupe_keys = max_dedupe_keys
        self.reminder_state_dir = reminder_state_dir

    @classmethod
    def from_env(cls) -> "BridgeConfig":
        return cls(
            bind=os.environ.get("ALERT_BRIDGE_BIND", "0.0.0.0"),
            port=int(os.environ.get("ALERT_BRIDGE_PORT", "8090")),
            token_file=os.environ.get("ALERT_BRIDGE_TOKEN_FILE"),
            outbox_url=os.environ.get("ALERT_BRIDGE_OUTBOX_URL"),
            outbox_token_file=os.environ.get("ALERT_BRIDGE_OUTBOX_TOKEN_FILE"),
            outbox_dir=os.environ.get("ALERT_BRIDGE_OUTBOX_DIR"),
            reminder_state_dir=os.environ.get("ALERT_BRIDGE_REMINDER_STATE_DIR"),
        )


def deliver_to_http(
    event: dict,
    outbox_url: str,
    outbox_token_file: str | None = None,
    timeout: int = OUTBOX_HTTP_TIMEOUT_SECONDS,
) -> None:
    """POST a single event JSON document to the configured outbox URL."""
    body = json.dumps(event, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if outbox_token_file:
        token = read_secret_file(outbox_token_file)
        headers["Authorization"] = f"Bearer {token}"

    req = urllib.request.Request(outbox_url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status < 200 or resp.status >= 300:
                raise OutboxDeliveryError(f"outbox HTTP status {resp.status}")
    except (urllib.error.URLError, OSError) as exc:
        raise OutboxDeliveryError(f"outbox HTTP delivery failed: {exc}") from exc


def deliver_to_dir(event: dict, outbox_dir: str) -> bool:
    """Atomically write `<idempotencyKey>.pending.json` into outbox_dir.

    Returns True if written, False if a pending, gateway-owned or sent marker exists.
    """
    target_dir = Path(outbox_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    key = event["idempotencyKey"]
    if not re.fullmatch(r"[0-9a-f]{40}", key):
        raise ValueError("invalid idempotencyKey format")
    pending_path = target_dir / f"{key}.pending.json"
    gateway_owned_path = target_dir / f"{key}.gateway-owned.pending.json"
    sent_path = target_dir / f"{key}.sent.json"
    if pending_path.exists() or gateway_owned_path.exists() or sent_path.exists():
        return False

    payload = (
        json.dumps(event, ensure_ascii=False, separators=(",", ":"), sort_keys=True) + "\n"
    ).encode("utf-8")
    fd, tmp_name = tempfile.mkstemp(prefix=f".{key}.", suffix=".tmp", dir=str(target_dir))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            os.fchmod(handle.fileno(), 0o600)
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        if pending_path.exists() or gateway_owned_path.exists() or sent_path.exists():
            tmp_path.unlink(missing_ok=True)
            return False
        os.replace(tmp_path, pending_path)
        return True
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


def outbox_metrics(directory: str | None) -> str:
    if not directory:
        return 'ano_alert_outbox_enabled 0\n'
    counts = {"pending": 0, "sent": 0}
    oldest_pending = None
    owner_counts = {"pending": 0, "sent": 0}
    owner_oldest_pending = None
    with os.scandir(directory) as entries:
        for entry in entries:
            owner_state = next((state for state in owner_counts if entry.name.endswith(f".{state}.json")), None)
            if owner_state:
                try:
                    if entry.is_file(follow_symlinks=False):
                        owner_counts[owner_state] += 1
                        if owner_state == "pending":
                            modified = entry.stat(follow_symlinks=False).st_mtime
                            owner_oldest_pending = modified if owner_oldest_pending is None else min(modified, owner_oldest_pending)
                except FileNotFoundError:
                    continue
            match = re.fullmatch(r"[0-9a-f]{40}\.(pending|sent)\.json", entry.name)
            if not match or not entry.is_file(follow_symlinks=False):
                continue
            try:
                with open(entry.path, "rb") as handle:
                    payload = json.loads(handle.read(MAX_BODY_BYTES))
                if not isinstance(payload, dict) or payload.get("eventType") != "grafana-alerting":
                    continue
                state = match[1]
                modified = entry.stat(follow_symlinks=False).st_mtime if state == "pending" else None
            except (FileNotFoundError, ValueError):
                continue  # The consumer may acknowledge this file during the scan.
            counts[state] += 1
            if modified is not None:
                oldest_pending = modified if oldest_pending is None else min(oldest_pending, modified)
    lines = [
        'ano_alert_outbox_enabled 1',
        '# TYPE ano_alert_outbox_files gauge',
        *(f'ano_alert_outbox_files{{state="{state}"}} {count}' for state, count in counts.items()),
        '# TYPE ano_alert_outbox_oldest_pending_seconds gauge',
        f'ano_alert_outbox_oldest_pending_seconds {max(0, int(datetime.now(timezone.utc).timestamp() - oldest_pending)) if oldest_pending is not None else 0}',
        '# TYPE ano_owner_outbox_files gauge',
        *(f'ano_owner_outbox_files{{state="{state}"}} {count}' for state, count in owner_counts.items()),
        '# TYPE ano_owner_outbox_oldest_pending_seconds gauge',
        f'ano_owner_outbox_oldest_pending_seconds {max(0, int(datetime.now(timezone.utc).timestamp() - owner_oldest_pending)) if owner_oldest_pending is not None else 0}',
    ]
    return "\n".join(lines) + "\n"


class ReminderStore:
    """Persist each incident and serialize the webhook and reminder worker."""

    def __init__(self, directory: str, outbox_dir: str) -> None:
        self.directory = Path(directory)
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.directory.is_symlink() or self.directory.stat().st_mode & 0o077:
            raise ValueError("reminder state directory must be private")
        self.outbox_dir = Path(outbox_dir)
        self.lock = threading.RLock()
        self._process_lock = (self.directory / ".lock").open("a")
        try:
            fcntl.flock(self._process_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            self._process_lock.close()
            raise RuntimeError("reminder state is already owned by another bridge")

    def close(self) -> None:
        self._process_lock.close()

    def _path(self, incident_id: str) -> Path:
        if not re.fullmatch(r"[0-9a-f]{40}", incident_id):
            raise ValueError("invalid incident identifier")
        return self.directory / f"{incident_id}.json"

    def _read(self, incident_id: str) -> dict | None:
        try:
            fd = os.open(self._path(incident_id), os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(fd, "rb") as handle:
                data = handle.read(MAX_BODY_BYTES + 1)
        except FileNotFoundError:
            return None
        if len(data) > MAX_BODY_BYTES:
            raise ValueError("reminder state is too large")
        value = json.loads(data)
        if (not isinstance(value, dict) or value.get("version") != 1
                or value.get("status") not in ("firing", "resolved")):
            raise ValueError("invalid reminder state")
        return value

    def _write(self, incident_id: str, state: dict) -> None:
        fd, name = tempfile.mkstemp(prefix=".reminder-", suffix=".tmp", dir=self.directory)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                os.fchmod(handle.fileno(), 0o600)
                json.dump(state, handle, ensure_ascii=False, separators=(",", ":"))
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(name, self._path(incident_id))
            directory_fd = os.open(self.directory, os.O_RDONLY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        finally:
            Path(name).unlink(missing_ok=True)

    def observe(self, incident_id: str, status: str, event: dict, alertname: str, now: float) -> bool:
        """Save state and return false for a delayed firing after resolution."""
        state = self._read(incident_id)
        if status == "resolved":
            self._write(incident_id, {"version": 1, "status": "resolved"})
            return True
        if status != "firing":
            return True
        if state is not None:
            return state.get("status") != "resolved"
        interval = REPEAT_SECONDS_BY_ALERT.get(alertname, DEFAULT_REPEAT_SECONDS)
        self._write(incident_id, {
            "version": 1, "status": "firing", "event": event,
            "interval": interval, "next_due": int(now) + interval,
            "last_key": event["idempotencyKey"],
        })
        return True

    def due(self, dispatch, now: float, logger: logging.Logger | None = None) -> None:
        with self.lock:
            for path in sorted(self.directory.glob("[0-9a-f]" * 40 + ".json")):
                try:
                    self._due_one(path.stem, dispatch, now)
                except (OSError, ValueError, KeyError, TypeError, ZeroDivisionError):
                    if logger is None:
                        raise
                    logger.exception("reminder processing failed for %s", path.stem)

    def _due_one(self, incident_id: str, dispatch, now: float) -> None:
        state = self._read(incident_id)
        if not state or state.get("status") != "firing":
            return
        due = state["next_due"]
        interval = state["interval"]
        if not isinstance(due, int) or not isinstance(interval, int) or interval <= 0:
            raise ValueError("invalid reminder schedule")
        if now < due:
            return
        last_key = state["last_key"]
        if not re.fullmatch(r"[0-9a-f]{40}", last_key):
            raise ValueError("invalid reminder outbox key")
        # No new reminder while the preceding event is pending or unconfirmed.
        if ((self.outbox_dir / f"{last_key}.pending.json").exists()
                or (self.outbox_dir / f"{last_key}.gateway-owned.pending.json").exists()
                or not (self.outbox_dir / f"{last_key}.sent.json").is_file()):
            if not state.get("waiting_delivery"):
                state["waiting_delivery"] = True
                self._write(incident_id, state)
            return
        if state.pop("waiting_delivery", False):
            state["next_due"] = int(now) + interval
            self._write(incident_id, state)
            return
        event = dict(state["event"])
        event_key = f"grafana-reminder:{incident_id}:{due}"
        event["eventKey"] = event_key
        event["idempotencyKey"] = compute_idempotency_key(event_key)
        event["summary"] = _clean("【持续故障提醒】" + event["summary"], 16000)
        event["occurredAt"] = datetime.fromtimestamp(now, timezone.utc).isoformat().replace("+00:00", "Z")
        dispatch(event)
        state["next_due"] = int(now) + interval
        state["last_key"] = event["idempotencyKey"]
        self._write(incident_id, state)


class AlertBridgeServer(ThreadingHTTPServer):
    """ThreadingHTTPServer carrying bridge configuration and dedupe state."""

    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, config: BridgeConfig, logger: logging.Logger | None = None) -> None:
        self.config = config
        self.dedupe = BoundedDedupeCache(max_size=config.max_dedupe_keys)
        self.logger = logger or logging.getLogger("alert_bridge")
        self.reminders = None
        self._reminder_stop = threading.Event()
        self._reminder_thread = None
        super().__init__((config.bind, config.port), AlertBridgeHandler)
        if config.reminder_state_dir:
            if not config.outbox_dir or config.outbox_url:
                self.server_close()
                raise ValueError("reminders require the directory outbox")
            try:
                self.reminders = ReminderStore(config.reminder_state_dir, config.outbox_dir)
            except BaseException:
                super().server_close()
                raise
            self._reminder_thread = threading.Thread(target=self._reminder_loop, daemon=True)
            self._reminder_thread.start()

    def _reminder_loop(self) -> None:
        while not self._reminder_stop.wait(30):
            try:
                self.reminders.due(self.dispatch_event, time.time(), self.logger)
            except Exception:
                self.logger.exception("reminder worker failed")

    def server_close(self) -> None:
        self._reminder_stop.set()
        if self._reminder_thread:
            self._reminder_thread.join(timeout=5)
        if self.reminders and (not self._reminder_thread or not self._reminder_thread.is_alive()):
            self.reminders.close()
            self.reminders = None
        super().server_close()

    def dispatch_event(self, event: dict) -> bool:
        """Deliver event to configured backend; return True if newly accepted."""
        key = event["idempotencyKey"]
        if self.dedupe.contains(key):
            return False

        if self.config.outbox_url:
            deliver_to_http(
                event,
                outbox_url=self.config.outbox_url,
                outbox_token_file=self.config.outbox_token_file,
            )
            self.dedupe.add(key)
            return True

        if self.config.outbox_dir:
            written = deliver_to_dir(event, self.config.outbox_dir)
            self.dedupe.add(key)
            return written

        self.logger.info(
            "dry-run outbox event: %s",
            json.dumps(event, ensure_ascii=False, separators=(",", ":"), sort_keys=True),
        )
        self.dedupe.add(key)
        return True

    def process_alert(self, alert: dict, event: dict, top_status: str) -> bool:
        if not self.reminders:
            return self.dispatch_event(event)
        fingerprint = _clean(str(alert.get("fingerprint") or ""), 128)
        starts_at = _clean(str(alert.get("startsAt") or ""), 64)
        status = str(alert.get("status") or top_status).strip().lower()
        if not fingerprint or not starts_at or status not in ("firing", "resolved"):
            self.logger.warning("alert lacks stable identity; periodic reminders unavailable")
            return self.dispatch_event(event)
        incident_id = compute_idempotency_key(build_event_key(fingerprint, "firing", starts_at))
        labels = alert.get("labels") if isinstance(alert.get("labels"), dict) else {}
        alertname = _clean(redact_secrets(str(labels.get("alertname") or "unknown")), 180)
        with self.reminders.lock:
            state = self.reminders._read(incident_id)
            if status == "firing" and state and state.get("status") == "resolved":
                return False
            if status == "resolved":
                self.reminders.observe(incident_id, status, event, alertname, time.time())
            accepted = self.dispatch_event(event)
            if status == "firing":
                self.reminders.observe(incident_id, status, event, alertname, time.time())
            return accepted


class AlertBridgeHandler(BaseHTTPRequestHandler):
    """HTTP request handler for the alert webhook and internal monitoring."""

    server: AlertBridgeServer

    def log_message(self, format: str, *args: object) -> None:
        self.server.logger.info("%s - %s", self.address_string(), format % args)

    def _send_json(self, status: int, body: dict) -> None:
        encoded = json.dumps(body, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def do_GET(self) -> None:
        if self.path == "/healthz":
            self._send_json(HTTPStatus.OK, {"status": "ok"})
            return
        if self.path == "/metrics":
            try:
                metrics = outbox_metrics(self.server.config.outbox_dir).encode("ascii")
            except OSError:
                self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": "outbox_unavailable"})
                return
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/plain; version=0.0.4")
            self.send_header("Content-Length", str(len(metrics)))
            self.end_headers()
            self.wfile.write(metrics)
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})

    def do_POST(self) -> None:
        if self.path != "/webhook/grafana":
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})
            return

        try:
            expected_token = read_secret_file(self.server.config.token_file)
        except SecretUnavailableError:
            self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": "bridge_token_unavailable"})
            return

        auth_header = self.headers.get("Authorization", "")
        prefix = "Bearer "
        if not auth_header.startswith(prefix):
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "unauthorized"})
            return
        presented_token = auth_header[len(prefix) :].strip()
        if not presented_token or not hmac.compare_digest(presented_token, expected_token):
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "unauthorized"})
            return

        content_length_raw = self.headers.get("Content-Length")
        if content_length_raw is not None:
            try:
                content_length = int(content_length_raw)
            except ValueError:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_content_length"})
                return
            if content_length < 0:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_content_length"})
                return
            if content_length > MAX_BODY_BYTES:
                self._send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": "payload_too_large"})
                return
            raw_body = self.rfile.read(content_length)
        else:
            raw_body = self.rfile.read(MAX_BODY_BYTES + 1)
            if len(raw_body) > MAX_BODY_BYTES:
                self._send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": "payload_too_large"})
                return

        try:
            payload = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_json"})
            return

        try:
            events = build_outbox_events(payload)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        accepted = 0
        deduplicated = 0
        for alert, event in zip(payload["alerts"], events):
            try:
                was_accepted = self.server.process_alert(alert, event, payload["status"])
            except (OutboxDeliveryError, SecretUnavailableError, OSError, ValueError) as exc:
                self.server.logger.error("outbox dispatch failed: %s", exc)
                self._send_json(HTTPStatus.BAD_GATEWAY, {"error": "outbox_delivery_failed"})
                return
            if was_accepted:
                accepted += 1
            else:
                deduplicated += 1

        self._send_json(
            HTTPStatus.OK,
            {"accepted": accepted, "deduplicated": deduplicated},
        )


def main() -> int:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
        stream=sys.stdout,
    )
    config = BridgeConfig.from_env()
    server = AlertBridgeServer(config)
    server.logger.info(
        "alert-bridge listening on %s:%d (mode=%s)",
        config.bind,
        config.port,
        "http" if config.outbox_url else ("dir" if config.outbox_dir else "dry-run"),
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
