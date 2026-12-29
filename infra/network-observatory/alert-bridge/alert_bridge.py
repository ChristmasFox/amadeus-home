#!/usr/bin/env python3
"""Grafana Unified Alerting webhook bridge for Amadeus owner outbox."""

from __future__ import annotations

from collections import OrderedDict
from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
import hmac
import http.client
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import math
import os
from pathlib import Path
import re
import sys
import tempfile
import threading
import time
from typing import NamedTuple
import urllib.error
import urllib.parse
import urllib.request

NOTIFICATION_BRAND = "Amadeus · "
NOTIFICATION_CLOSING = "El Psy Kongroo"

MAX_BODY_BYTES = 256 * 1024
MAX_DEDUPE_KEYS = 1024
OUTBOX_HTTP_TIMEOUT_SECONDS = 5
DEFAULT_REPEAT_SECONDS = 4 * 60 * 60
REPEAT_SECONDS_BY_ALERT = {"M204AvalonDiskLow": 720 * 60 * 60}
SHANGHAI = timezone(timedelta(hours=8))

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


def event_time(value: str) -> datetime | None:
    try:
        instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return instant if instant.tzinfo and instant.year > 1 else None
    except (ValueError, AttributeError):
        return None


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


class AlertCopy(NamedTuple):
    category: str
    firing: str
    resolved: str
    detail: str = ""
    impact: str = ""
    release_plan: str = ""


ALERT_COPY = {
    "M204AvalonDiskLow": AlertCopy("世界线档案", "Avalon 剩余空间告急", "Avalon 容量告警解除",
                                 "M204 的 Avalon 剩余空间低于 10%，已持续 5 分钟。",
                                 impact="空间用尽后，写入 Avalon 的下载、上传和备份会失败。"),
    "M204CriticalAnomaly": AlertCopy("世界线偏移", "M204 上报严重异常", "M204 严重异常告警解除",
                                   "查看 M204 主机面板的活动异常。"),
    "TtsBusyOrErrorBurst": AlertCopy("世界线偏移", "语音合成异常增多", "语音合成告警解除",
                                   "过去 5 分钟，繁忙与合成失败平均每分钟合计超过 3 次。",
                                   impact="发送语音的请求可能需要重试。"),
    "VpsDailyUsageWarn": AlertCopy("世界线偏移", "VPS 流量达到预警线", "VPS 流量预警解除",
                                 "今日用量已达 40 GB。",
                                 impact="达到 50 GB 熔断线后可能触发 VPS 出口限速。"),
    "VpsDailyUsageFuse": AlertCopy("世界线偏移", "VPS 流量达到熔断线", "VPS 流量阈值告警解除",
                                 "今日用量已达 50 GB。",
                                 impact="熔断生效后，VPN 等 VPS 业务共享 2 Mbps 出口。",
                                 release_plan="北京时间 00:00 日切时尝试解除限速。"),
    "ObservatoryTargetDown": AlertCopy("世界线观测", "{target} 指标采集失败", "{target} 采集告警解除",
                                      "指标抓取已连续失败 2 分钟。",
                                      impact="该目标的指标面板和依赖这些指标的告警可能缺数据。"),
    "ObservatoryDataMissing": AlertCopy("世界线观测", "{target} {signal}缺失", "{target} {signal}缺失告警解除",
                                       "已连续 5 分钟未收到数据。",
                                       impact="依赖这项数据的告警可能漏报。"),
    "M204SnapshotStale": AlertCopy("世界线观测", "M204 主机采样时间异常", "M204 采样时间告警解除",
                                 "采样已超过 3 分钟未更新，或时间戳比当前时间快超过 1 分钟。",
                                 impact="主机面板可能显示过期或时间错位的数据。"),
    "OpenWrtProbeUnavailable": AlertCopy("世界线观测", "OpenWrt 探针停报", "OpenWrt 探针状态告警解除",
                                       "探针状态缺失或超过 3 分钟未更新。",
                                       impact="OpenWrt 故障发现和自动恢复可能延迟。"),
    "OpenWrtOutboxStuck": AlertCopy("世界线偏移", "OpenWrt 通知积压", "OpenWrt 通知积压告警解除",
                                  "探针本地队列中有消息等待超过 5 分钟。",
                                  impact="OpenWrt 故障或恢复消息可能延迟送达。"),
    "RouterRouteSummaryMissing": AlertCopy("世界线观测", "OpenWrt 路由摘要缺失", "OpenWrt 路由摘要告警解除",
                                          "Loki 已连续 5 分钟未收到路由采样摘要。",
                                          impact="路由面板缺少最近的采样记录。"),
    "RouterSnapshotMissing": AlertCopy("世界线观测", "OpenWrt 快照校验记录缺失", "OpenWrt 快照记录告警解除",
                                      "Loki 已连续 15 分钟未收到快照校验记录。",
                                      impact="面板无法用近期记录确认路由快照校验通过。"),
    "RouterRouteSnapshotStale": AlertCopy("世界线观测", "OpenWrt 路由快照陈旧", "OpenWrt 路由数据陈旧告警解除",
                                         "最近 5 分钟内，探针至少 3 次报告路由快照未更新。",
                                         impact="当前路由变化可能尚未反映到面板。"),
    "OwnerOutboxStuck": AlertCopy("世界线偏移", "Lab 通知积压", "Lab 通知积压告警解除",
                                "OpenClaw 通知队列中有消息等待超过 5 分钟。",
                                impact="故障通知和定时报表可能延迟送达 WhatsApp。"),
    "M204ServiceDown": AlertCopy("世界线偏移", "M204 {target} 不可用", "M204 {target} 不可用告警解除",
                               "服务状态检查已连续失败 2 分钟。",
                               impact="可能无法通过 SSH 远程管理 M204。"),
    "VPSServiceDown": AlertCopy("世界线偏移", "VPS {target} 未运行", "VPS {target} 状态告警解除",
                              "systemd 连续 2 分钟报告该服务未处于活动状态。"),
    "VPSRealityProbeFailed": AlertCopy("世界线观测", "VPS Reality 拨测失败", "VPS Reality 拨测告警解除",
                                      "M204 经 Reality 节点发起的 HTTPS 拨测连续 3 次失败。",
                                      impact="使用该节点的代理请求可能连接失败。"),
    "VPSRealitySwitchError": AlertCopy("世界线观测", "VPS Reality 主备切换持续异常", "VPS Reality 主备检查已恢复",
                                      "M204 的主备切换或控制器检查已持续异常至少 6 分钟。",
                                      impact="请检查本机 Clash 的自动切换组和线路拨测结果。"),
    "VPSRealityNoticePending": AlertCopy("世界线观测", "VPS Reality 通知积压", "VPS Reality 本机通知积压已清零",
                                        "M204 已有至少 6 分钟未能将全部主备通知写入 Lab 通知队列。",
                                        impact="请检查本机探针与 Lab 通知目录的连通性和写入权限。"),
    "VPSRealityProbeStale": AlertCopy("世界线观测", "VPS Reality 探针停报", "VPS Reality 探针超时告警解除",
                                     "超过 10 分钟未收到 M204 的探针更新。",
                                     impact="节点和订阅服务的故障告警可能漏报。"),
    "VPSSubscriptionProbeFailed": AlertCopy("世界线观测", "VPS 订阅检查失败", "VPS 订阅检查告警解除",
                                            "M204 的订阅可用性检查连续 3 次失败。",
                                            impact="客户端可能无法刷新订阅。"),
    "BackupJobStale": AlertCopy("世界线档案", "Lab 备份超期", "Lab 备份超期告警解除",
                               "超过 8 天未记录到 Lab 服务配置及数据库备份成功。",
                               impact="从已有备份恢复时，可能丢失最近的配置和数据库变更。"),
    "ScheduledJobFailed": AlertCopy("世界线偏移", "{target} 执行失败", "{target} 失败告警解除"),
    "HabitatUnavailable": AlertCopy("世界线偏移", "Habitat 家居控制链路异常", "Habitat 家居控制链路已恢复",
                                    "服务探针、Home Assistant 连接或指标采集异常。",
                                    impact="Kurisu 可能无法查询或控制家居设备。请查看 Grafana 的 Habitat 面板。"),
    "BlackboxProbeFailed": AlertCopy("世界线观测", "{target} 拨测失败", "{target} 拨测告警解除",
                                    "拨测已连续失败 4 分钟。"),
    "TlsCertExpiringSoon": AlertCopy("世界线偏移", "{target} 证书即将到期", "{target} 证书到期预警解除",
                                    "TLS 证书有效期不足 14 天。",
                                    impact="证书到期后，客户端可能拒绝 HTTPS 连接。"),
}

TARGET_DISPLAY_NAMES = {
    "collector_tcp": "日志接收端",
    "dns_public": "公共 DNS",
    "emby_public": "Emby 公网入口",
    "bitwarden_public": "Bitwarden 公网入口",
    "immich_public": "Immich 公网入口",
    "loki_ready": "Loki",
    "ninerouter_health": "9Router",
    "openclaw_health": "OpenClaw",
    "victoriametrics_health": "VictoriaMetrics",
    "vps_derp_public": "VPS DERP 公网入口",
    "m204": "M204",
    "alloy": "Alloy",
    "victoriametrics": "VictoriaMetrics",
    "amadeus-image": "图像服务",
    "alert-bridge": "告警桥接器",
    "grafana-alerting": "Grafana",
    "tts": "语音合成",
    "vps": "VPS",
    "ssh": "SSH",
    "caddy": "Caddy",
    "frps": "frps",
    "haproxy": "HAProxy",
    "subscription": "订阅服务",
    "xray": "Xray",
    "full-homelab-backup": "Lab 服务备份",
}

TARGET_IMPACTS = {
    "BlackboxProbeFailed": {
        "collector_tcp": "发往接收端的日志可能延迟或丢失。",
        "dns_public": "使用该 DNS 的客户端可能无法解析域名。",
        "emby_public": "公网用户可能无法打开 Emby 或播放媒体。",
        "bitwarden_public": "请检查密码库同步入口是否可用、公开注册是否仍关闭。",
        "immich_public": "公网用户可能无法打开 Immich 或同步照片。",
        "loki_ready": "日志查询和依赖日志的告警可能受影响。",
        "ninerouter_health": "经 9Router 转发的模型请求可能失败。",
        "openclaw_health": "Lab 可能无法回复消息或发送通知。",
        "victoriametrics_health": "指标查询和依赖指标的告警可能受影响。",
        "vps_derp_public": "依赖该 DERP 中继的 Tailscale 连接可能变慢或中断。",
    },
    "VPSServiceDown": {
        "caddy": "经 VPS 反代的公网 HTTPS 入口可能不可用。",
        "frps": "依赖 frp 穿透的服务可能无法从公网访问。",
        "haproxy": "经 HAProxy 转发的连接可能失败。",
        "subscription": "客户端可能无法下载或刷新订阅。",
        "xray": "经 VPS Xray 节点发起的代理连接可能失败。",
    },
    "ScheduledJobFailed": {
        "full-homelab-backup": "本次运行未确认生成可用的新备份。",
    },
}

SIGNAL_DISPLAY_NAMES = {
    "scrape": "指标",
    "blackbox": "拨测数据",
    "host_snapshot": "主机采样",
    "openwrt_probe": "OpenWrt 探针状态",
    "openwrt_outbox": "OpenWrt 通知队列数据",
    "owner_outbox": "通知队列数据",
    "ssh_service": "服务状态",
    "systemd": "服务状态",
}


def map_theme(severity: str, status: str) -> str:
    """Map alert status and severity to a Steins;Gate worldline notification theme."""
    normalized_status = status.strip().lower()
    if normalized_status == "resolved":
        return "worldline_convergence"
    if normalized_status == "firing" and severity in ("error", "warning"):
        return "worldline_divergence"
    return "worldline_observation"


def display_target(raw: object, fallback: str) -> str:
    if not isinstance(raw, str):
        return fallback
    key = raw.removeprefix("integrations/blackbox/")
    known_name = TARGET_DISPLAY_NAMES.get(key)
    if known_name:
        return known_name
    if re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_-]{0,63}", key):
        return key
    return fallback


# These keys are Grafana job identifiers, never chat content.
MEMORY_JOBS = {
    "LabMemory-daily": ("每日记忆整理", "主群的每日整理未通过检查。近期对话可能还没进入长期记忆。",
                        "后台会在后续巡检中补查遗漏的日期。", "最近一次巡检已通过，当前没有待补的重置窗口。"),
    "LabMemory-index": ("记忆同步", "暂时无法确认主群的长期记忆和向量索引一致。自然联想和主动冒泡可能漏掉最近的事。",
                        "后台会自动复查，发现索引落后时会尝试同步。", "最近一次巡检已确认长期记忆与向量索引一致。"),
    "LabMemory-facts": ("逐条记忆检索", "后台未能按时确认逐条检索已就绪。相近的回忆可能更难区分。",
                        "后台会继续检查检索状态。", "后台已通过检索准备检查。"),
    "LabMemory-digest": ("群聊摘要", "生成或保存群聊摘要时出错。下次接话时可能缺少前文。", "", ""),
    "LabMemory-write": ("长期记忆写入", "整理出的新记忆未能确认写入，稍后回忆时可能找不到。",
                        "后续巡检会重新核对未完成的记录。", ""),
    "LabMemory-lookup": ("向量检索", "检索相关记忆时出错或超时。红莉栖可能要从更多笔记里查找答案。", "", ""),
    "LabMemory-recall": ("自然联想", "近 10 分钟内，记忆筛选连续失败或失败率偏高。红莉栖可能接不上之前聊过的话题。", "", ""),
    "LabMemory-post": ("主动冒泡", "红莉栖没能为主动发言选出可用的记忆，可能不会提起相关往事。", "", ""),
}


def memory_snapshot(now: float) -> str:
    # Match the latest completed index check to counts from the same collector minute.
    query = urllib.parse.urlencode([("match[]", "lab_memory_snapshot"),
                                    ("match[]", 'lab_memory_ready{job="LabMemory-index"}'),
                                    ("start", int(now)-180), ("end", int(now))])
    url = "http://victoriametrics:8428/api/v1/export?" + query
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(url, timeout=1) as response:
        lines = response.read(16384).splitlines()
    latest = {}
    for line in lines:
        row = json.loads(line)
        metric = row["metric"]
        kind = "ready" if metric["__name__"] == "lab_memory_ready" else metric["kind"]
        for stamp, value in zip(row["timestamps"], row["values"], strict=True):
            if (type(stamp) is not int or not (now-180)*1000 <= stamp <= now*1000 or
                    type(value) is not int or not 0 <= value < 10**15):
                return ""
            if kind not in latest or stamp > latest[kind][0]:
                latest[kind] = (stamp, value)
    if set(latest) != {"ready", "facts", "chunks"} or len({v[0] for v in latest.values()}) != 1:
        return ""
    facts, chunks = latest["facts"][1], latest["chunks"][1]
    if latest["ready"][1] != 1 or not facts or not chunks:
        return ""
    return f"长期记忆 {facts} 条\n向量分块 {chunks}/{chunks}，覆盖率 100%"


def memory_notification(job: str, resolved: bool, alert: dict) -> tuple[str, str]:
    name, impact, follow_up, confirmation = MEMORY_JOBS[job]
    if not resolved:
        return (f"{NOTIFICATION_BRAND}世界线偏移 · 🟠 红莉栖的{name}异常",
                "\n\n".join(filter(None, (impact, follow_up))))
    annotations = alert.get("annotations")
    if isinstance(annotations, dict) and annotations.get("grafana_state_reason"):
        confirmation = ""
        body = "Grafana 已解除这条告警，实际状态仍需下一次检查确认。"
    else:
        body = confirmation or "最近 10 分钟没有再记录到失败。实际效果还需下一次调用确认。"
        if job == "LabMemory-recall":
            body = "近 10 分钟内的失败情况已低于告警阈值。实际效果还需下一次调用确认。"
        if job == "LabMemory-index":
            try:
                snapshot = memory_snapshot(time.time())
            except (OSError, ValueError, TypeError, KeyError, AttributeError, http.client.HTTPException):
                snapshot = ""
            if snapshot:
                body += "\n\n" + snapshot
    suffix = "已恢复" if confirmation else "告警解除"
    return f"{NOTIFICATION_BRAND}世界线收束 · 🟢 红莉栖的{name}{suffix}", body


def notification_copy(alertname: str, labels: dict, alert: dict, status: str, severity: str) -> tuple[str, str]:
    resolved = status == "resolved"
    if alertname.startswith("E2E") or labels.get("service") == "E2E_TEST_ONLY":
        subject = "告警已解除" if resolved else "告警已触发"
        return f"{NOTIFICATION_BRAND}演练 · 🧪 {subject}", ""

    job = labels.get("job")
    if (alertname == "ScheduledJobFailed" and labels.get("subsystem") == "lab-memory"
            and isinstance(job, str) and job in MEMORY_JOBS):
        return memory_notification(job, resolved, alert)

    copy = ALERT_COPY.get(alertname)
    if copy is None:
        copy = {
            "DatasourceError": AlertCopy("世界线观测", "Grafana 规则求值失败", "Grafana 求值错误告警解除"),
            "DatasourceNoData": AlertCopy("世界线观测", "Grafana 查询无数据", "Grafana 无数据告警解除"),
        }.get(alertname, AlertCopy("世界线观测", "Grafana 发出告警", "Grafana 告警解除"))

    target_key = labels.get("service") if alertname in ("M204ServiceDown", "VPSServiceDown") else labels.get("job")
    target = display_target(target_key, "定时任务" if alertname == "ScheduledJobFailed" else "目标")
    if alertname in ("M204ServiceDown", "VPSServiceDown"):
        target = display_target(target_key, "服务")
    elif alertname == "ObservatoryDataMissing" and labels.get("service"):
        target += " " + display_target(labels["service"], "服务")
    signal = SIGNAL_DISPLAY_NAMES.get(str(labels.get("signal")), "数据")

    if alertname == "M204CriticalAnomaly" and labels.get("reason"):
        reason = _clean(redact_secrets(str(labels["reason"])), 96)
        if resolved:
            return f"{NOTIFICATION_BRAND}世界线收束 · 🟢 M204 告警解除 · {reason}", ""
        values = alert.get("values")
        reading = values.get("B") if isinstance(values, dict) else None
        detail = ""
        if labels.get("unit") == "%" and type(reading) in (float, int) and 0 <= reading <= 100:
            detail = f"当前剩余 {reading:.1f}%。" if str(labels.get("cause")).startswith("storage_") else f"当前 {reading:.1f}%。"
        return f"{NOTIFICATION_BRAND}世界线偏移 · 🔴 M204 · {reason}", detail

    if resolved:
        subject = copy.resolved.format(target=target, signal=signal)
        return f"{NOTIFICATION_BRAND}世界线收束 · 🟢 {subject}", ""

    icon = {"error": "🔴", "warning": "🟠"}.get(severity, "🔔")
    category = copy.category
    if alertname == "ScheduledJobFailed" and target_key == "full-homelab-backup":
        category = "世界线档案"
    subject = copy.firing.format(target=target, signal=signal)
    headline = f"{NOTIFICATION_BRAND}{category} · {icon} {subject}"
    detail = copy.detail
    if alertname == "ScheduledJobFailed":
        values = alert.get("values")
        exit_code = values.get("B") if isinstance(values, dict) else None
        if (type(exit_code) in (int, float) and 0 < exit_code <= 255
                and math.floor(exit_code) == exit_code):
            detail = f"退出码 {int(exit_code)}。"
    impact_key = str(target_key).removeprefix("integrations/blackbox/")
    impact = TARGET_IMPACTS.get(alertname, {}).get(impact_key, copy.impact)
    return headline, "\n".join(filter(None, (detail, impact, copy.release_plan)))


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
        alertname = _clean(redact_secrets(str(labels.get("alertname") or "unknown")), 180) or "unknown"
        raw_severity = str(labels.get("severity") or "info")
        severity = map_severity(raw_severity, status)
        significance = map_significance(severity, status)
        theme = map_theme(severity, status)
        headline, summary = notification_copy(alertname, labels, alert, status.lower(), severity)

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
            "facts": [],
            "occurredAt": occurred_at,
            "summary": "\n\n".join(filter(None, (summary, NOTIFICATION_CLOSING))),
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
        # Grafana can coalesce several transitions into a single recovery with
        # a different startsAt. Order transitions by source time, never arrival.
        self.latest: dict[str, tuple[datetime, bool]] = {}
        for path in self.directory.glob("[0-9a-f]" * 40 + ".json"):
            try:
                state = self._read(path.stem)
                if state:
                    self._remember(state)
            except (OSError, ValueError, TypeError, KeyError):
                logging.getLogger("alert_bridge").exception("cannot index incident %s", path.stem)

    def close(self) -> None:
        self._process_lock.close()

    @staticmethod
    def _transition(event: dict) -> tuple[str, datetime, bool] | None:
        if not isinstance(event, dict):
            return None
        match = re.fullmatch(r"grafana-alerting:([^:]+):(firing|resolved):(.+)", event.get("eventKey", ""))
        if not match:
            return None
        resolved = match[2] == "resolved"
        at = event_time(event.get("occurredAt", "") if resolved else match[3])
        return (match[1], at, resolved) if at else None

    def _remember(self, state: dict) -> None:
        transition = self._transition(state.get("event", {}))
        if transition:
            fingerprint, at, resolved = transition
            if fingerprint not in self.latest or self.latest[fingerprint] < (at, resolved):
                self.latest[fingerprint] = (at, resolved)

    def superseded(self, event: dict) -> bool:
        transition = self._transition(event)
        if not transition:
            return False
        fingerprint, at, resolved = transition
        return fingerprint in self.latest and self.latest[fingerprint] > (at, resolved)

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
            self._remember(state)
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
            self._write(incident_id, {"version": 1, "status": "resolved", "event": {
                "eventKey": event["eventKey"], "occurredAt": event["occurredAt"],
            }})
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
        if self.superseded(state["event"]):
            self._write(incident_id, {"version": 1, "status": "resolved"})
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
        previous = event["headline"].lstrip("🔴🟠🔔🧪 ")
        category, separator, subject = previous.removeprefix(NOTIFICATION_BRAND).partition(" · ")
        if not separator:
            category, subject = "世界线观测", category
        icon = "🧪" if category == "演练" else "🔁"
        prefix = f"{NOTIFICATION_BRAND}{category} · {icon} "
        suffix = "（持续故障提醒）"
        title = _clean(subject.lstrip("🔴🟠🔔🧪 "), 200 - len(prefix + suffix))
        event["headline"] = prefix + title + suffix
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
        labels = alert.get("labels") if isinstance(alert.get("labels"), dict) else {}
        alertname = _clean(redact_secrets(str(labels.get("alertname") or "unknown")), 180)
        status = str(alert.get("status") or top_status).strip().lower()
        daily_warning = alertname == "VpsDailyUsageWarn" and status == "firing"
        if daily_warning:
            # One threshold crossing per Shanghai day, even if Grafana restarts
            # the alert after a missing sample. Never schedule a recurring fault.
            started = event_time(alert.get("startsAt", ""))
            today = datetime.fromtimestamp(time.time(), SHANGHAI).date()
            if not started or started.astimezone(SHANGHAI).date() != today:
                return False
            key = f"grafana-alerting:VpsDailyUsageWarn:firing:{today}"
            outgoing = dict(event, eventKey=key, idempotencyKey=compute_idempotency_key(key))
        else:
            outgoing = event
        if not self.reminders:
            return self.dispatch_event(outgoing)
        fingerprint = _clean(str(alert.get("fingerprint") or ""), 128)
        starts_at = _clean(str(alert.get("startsAt") or ""), 64)
        if not fingerprint or not starts_at or status not in ("firing", "resolved"):
            self.logger.warning("alert lacks stable identity; periodic reminders unavailable")
            return self.dispatch_event(outgoing)
        incident_id = compute_idempotency_key(build_event_key(fingerprint, "firing", starts_at))
        with self.reminders.lock:
            state = self.reminders._read(incident_id)
            if self.reminders.superseded(event):
                return False
            if status == "firing" and state and state.get("status") == "resolved":
                return False
            if status == "resolved":
                self.reminders.observe(incident_id, status, event, alertname, time.time())
            accepted = self.dispatch_event(outgoing)
            if status == "firing" and not daily_warning:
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
