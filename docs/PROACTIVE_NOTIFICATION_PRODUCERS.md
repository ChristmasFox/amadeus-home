# Proactive notification producer inventory

[Lab 主人通知接入规范与本地预览](OWNER_NOTIFICATIONS.md)

All producers below write a transport-neutral owner event or intent. The
producer does not choose a WhatsApp/Telegram destination; the Amadeus owner
outbox and delivery policy own that boundary.

| Producer | Source boundary | Intent / adapter | Default policy | Status |
| --- | --- | --- | --- | --- |
| Market open/close | `plugins/amadeus/src/market.ts` | Market observation adapter keeps numeric index facts and data time | D-Mail; close may carry one closing line | ACTIVE |
| PUBG telemetry sync | `plugins/pubg/src/index.ts` | Plugin boundary adapts the Domain summary; Domain remains platform/theme neutral | D-Mail | ACTIVE |
| PUBG personal highlight events | `apps/pubg-clips/clips/notify.py` → `scripts/notify-owner.sh` | Reuses registered `pubg-sync` for daily coverage and `media` for uploads, edits and optional narration. Private state and fixed messages only. | D-Mail or 世界线观测 | OPT-IN |
| Amadeus release/deploy | `scripts/deploy-openclaw.sh` → `scripts/notify-owner.sh` | After health/preflight, queues the structured release event into both checkpoint evidence and the production owner outbox, then waits for `.sent.json` | Candidate success → 🟢 世界线观测 pending acceptance. Formal release → 🟢 世界线收束. | ACTIVE |
| Codex completion hook | `integrations/openclaw/codex-notify.sh` → `scripts/notify-owner.sh` | Generic event with redacted summary and stable idempotency key | 世界线观测 | ACTIVE |
| VPS scheduled report | CasaOS cron declaration in `scripts/deploy-openclaw.sh` | Cron emits `worldline_notification_intent`, with facts supplied by bounded VPS tools | D-Mail; severity/significance remain factual | ACTIVE |
| VPS daily traffic fuse | Grafana `VpsDailyUsageWarn` and the read-only fuse probe in `plugins/amadeus/src/shared/lifecycle.ts` | Grafana sends the 40 GB warning once per Shanghai day. The worker keeps the warning in the snapshot and forwards engagement, release and failures through `adaptWorldlineNotification` | warning/engagement → 世界线偏移, verified release → 世界线收束, operation failure → IBN 5100 | ACTIVE |
| Mac Host morning/evening report | `plugins/amadeus/src/homelab.ts` + native OpenClaw cron | MacHostAgent current-day aggregates, Avalon, services and independent OpenWrt facts; stable `mac-host-report:<date>:<period>` key | D-Mail or factual divergence | ACTIVE |
| Mac Host anomaly bridge | `plugins/amadeus/src/shared/lifecycle.ts` | Deterministic MacHostAgent anomaly events become normalized owner events with cooldown and existing outbox idempotency | 世界线偏移 | ACTIVE |
| HomeLab status | `plugins/amadeus/src/homelab.ts` | MacHostAgent host facts plus bounded service/OpenWrt probes; unavailable metrics remain explicit | observation or divergence | ACTIVE |
| Storage health and maintenance | `scripts/storage-health.sh` / `scripts/storage-maintenance.sh` | External-volume identity, capacity, migration and bounded Docker-maintenance facts; missing storage remains an explicit failure | observation or divergence | ACTIVE |
| Media organizer | `plugins/amadeus/src/media.ts` | Completed operation facts from the adapter | Candidate success → 🟢 世界线观测 pending acceptance. Formal release → 🟢 世界线收束. | ACTIVE |
| NAS | `plugins/amadeus/src/nas.ts` | Interactive read-only capability; no proactive notification side effect | none | ACTIVE / no proactive event |
| Grafana alerts | `infra/network-observatory/alert-bridge/alert_bridge.py` | Structured owner events for firing, drills, reminders and recovery | alert-specific category and status | ACTIVE |
| IBM-5100 morning report | `infra/network-observatory/ibm5100/reports/morning.py` | Scheduled report via owner script | D-Mail | ACTIVE |
| OpenWrt recovery | `infra/macos/utm-openwrt-probe.py` | Local retry queue forwards incident phases via owner script | 世界线观测 | ACTIVE |
| VPS Reality switch | `infra/macos/vps_reality_failover.py` | Switch outcome as structured owner event | divergence or convergence | ACTIVE |
| Lab automatic repair | `scripts/lab-auto-repair.py` | Repair status via owner script | script-selected | ACTIVE |
| Owner native tool | `plugins/amadeus/src/capabilities/notification/register.ts` | Accepts either validated presentation or intent; intent is adapted deterministically | policy-selected | ACTIVE |
| Schedulers | OpenClaw cron with `--no-deliver` | Schedules tools and passes returned structured payloads to the owner tool | producer-specific | ACTIVE |

The `@rine-kit/presentation` worldline contracts contain the registry used
by architecture checks. Adding a proactive producer requires adding its
adapter/boundary and a registry entry; a new prose title alone is not enough.
