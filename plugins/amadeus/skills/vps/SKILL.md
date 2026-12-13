---
name: vps
description: Use the bounded read-only KiwiVM and SSH tools for VPS facts, traffic, resources, and critical service health, including morning/evening owner reports.
---

# Read-only VPS capability

OpenClaw chooses these tools from the user's meaning. Do not create a keyword
router, command parser, generic shell bridge, or control fallback.

The VPS facts and account-usage tools are read-only. They do not accept an
endpoint, shell command, SQL, credential, channel, or recipient:

- `amadeus_vps_service_info`: fixed KiwiVM service/plan facts.
- `amadeus_vps_live_status`: fixed KiwiVM live state, mapped disk facts, and CPU
  throttling.
- `amadeus_vps_usage`: fixed KiwiVM traffic counters, quota, reset time, bounded
  history, and `deltaSincePreviousSampleBytes` from the persisted successful
  sample.
- `amadeus_vps_system_status`: fixed SSH probe for uptime, load average,
  memory, and `/` filesystem usage.
- `amadeus_vps_services`: fixed SSH probe for Caddy, Xray, and frps.
- `amadeus_vps_subscription_overview`: empty input; returns every active identity and dedicated operator identity from the
  protected account map, plus retired legacy
  history, protocol totals, Shanghai today and yesterday under `dailyUsage`, the rolling diagnostic window, freshness, each
  account's monitoring start time, and sanitized proxy-security facts. The
  window also exposes the whole-provider bytes, active subscription-account
  bytes, legacy bytes when complete, and an explicitly uncalibrated
  other-service/unattributed residual.
- `amadeus_vps_subscription_detail`: requires one `accountId` from the protected account map (or its retired
  legacy ID); returns one account's
  monitored total and known activity facts. Legacy is historical and
  disabled after its retirement.
- `amadeus_vps_traffic_fuse`: owner-only fixed read-only status for the
  Shanghai-local daily fuse, including whole-VPS provider/local-WAN counters,
  coverage and freshness, thresholds, state, verified shared rate, next
  midnight recovery time, and bounded durable events. It cannot change `tc`.

Subscription usage is owner-private. The plugin enforces a trusted direct-owner
context or scheduled-report context and rejects group sessions, including when
the owner is speaking in a group. The tools are also absent from group allowlists.

Select one or combine tools according to the request. Whole-plan traffic
questions use `amadeus_vps_usage` for KiwiVM truth and its progress bar, plus
`amadeus_vps_subscription_overview` for the T0-forward account breakdown.
Questions about today's Shanghai calendar-day usage, protection state, why egress is
limited, or when it recovers use `amadeus_vps_traffic_fuse`. Explain its source
and coverage in plain Chinese; do not expose raw status codes. A verified cap is only the shared business
egress rate; it does not guarantee a 50 GB provider-billed ceiling because
ingress may already be billed before Linux can shape it. Never infer `CAPPED`
from a threshold alone: require the tool's verified state and rate.
Security and suspected proxy-usage questions such as “VPS 有没有被盗用” and
“哪个订阅流量异常” use
`amadeus_vps_subscription_overview`; use its typed security facts and signals,
not model estimates. The dedicated operator identity's online status uses
`amadeus_vps_subscription_detail` for that account's online facts.
Account-specific questions use `amadeus_vps_subscription_detail`. Do not
volunteer inactive protocol details or their authentication counters; only
discuss them if the owner asks directly. Only call the reported
`totalMonitoredBytes` a total when `totalsComplete` is true. Otherwise
say the complete total is unknown and label `knownMonitoredBytes` as observed
traffic so far. Treat `knownProxyAccountedBytes` the same way when
`proxyAccountedComplete` is false; do not present it as a complete proxy total.
“现在谁在线” uses an account's online count only when `onlineStatus` is
`ok`. The count does not prove physical-device ownership, and the snapshot
never includes client IP addresses.
“服务器正常吗” normally combines live
status, system status, and services; “Xray 挂了吗” uses the services tool.
Do not call a write action: restart, stop, start, reinstall, password reset,
or arbitrary shell execution are outside this capability. Account tools are
not added to WhatsApp/Telegram group or non-owner DM tool profiles.

Treat every result's status and source as factual. `stale`, `partial`,
`degraded`, `error`, `unknown`, inactive services, offline/stopped state, API
failure, SSH failure, high root filesystem usage, low remaining traffic, and CPU
throttling must not be described as healthy. A stale traffic result keeps the
last successful counter only; never replace unavailable values with zero.

For a traffic report, keep formatting in Kurisu's final response rather than in
the tool. Use a ten-cell bar from the numeric `usedPercent`:
`filled = clamp(floor(usedPercent / 10), 0, 10)`, then
`"█".repeat(filled) + "░".repeat(10 - filled)`. Show used/total, remaining,
`deltaSincePreviousSampleBytes`, and `resetAt` only when those values are
known. Convert bytes consistently and say when a value is unavailable. A
traffic report is invalid without one dedicated line containing exactly ten
`█`/`░` cells followed by the percentage, including when the percentage is
below 1% (for example `░░░░░░░░░░ 0.9%`).

For daily traffic questions, read `dailyUsage.today` or `dailyUsage.yesterday`
from `amadeus_vps_subscription_overview`. Use the Shanghai date and the exact
start and end of that entry. The diagnostic `reportWindow` rolls continuously.
Never substitute it for a calendar day or reconstruct a day from two reports.

`effectiveBytes` is the whole VPS reading used for protection. `localWanBytes`
is the separate network interface receive plus transmit reading. Never add them.
For each account, `payloadBytes` is observed upload plus download.
`estimatedBytes` estimates both legs of forwarding. The collector limits the
sum to the whole VPS reading. Call the remainder unattributed. A zero remainder
does not establish that every byte came from subscriptions. Keep missing values
unknown and flag partial observations. Only discuss active protocol facts unless
the owner asks for inactive protocols. Keep addresses and credentials private.

Describe a configured threshold crossing as an “observed suspicious signal”.
Traffic volume, one online-count sample, failed-auth counts, or fallback bytes
alone do not prove credential theft or VPS compromise. Do not call a credential
“leaked” or the VPS “compromised” without direct evidence. Provider/proxy
differences remain unknown while reconciliation is `uncalibrated`.

## Scheduled and on-demand report card

Use `amadeus_vps_report` for the scheduled reports and owner requests for
a VPS status report. The morning card covers the previous Shanghai calendar
day, midnight to midnight. Evening and manual cards cover today from midnight
to the latest sample. The current protection state always belongs to today.
The card uses decimal traffic units to match the 40 GB warning and 50 GB cap,
and binary units for memory and disk.

Scheduled runs pass `notifyOwner=true` and `reportPeriod`. The tool delivers
the card to the owner DM and handles scheduled and manual event keys. Do not
send a second notification. For chat requests, call it with no parameters
and return its `text` unchanged. Use the individual tools for narrower questions.
