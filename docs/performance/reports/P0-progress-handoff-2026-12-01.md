# Amadeus-Home Performance P0 Progress and Handoff

Date: 2026-12-01 (Asia/Shanghai)

Phase: P0 — Baseline and model lock

Status: Paused, incomplete

Branch: `codex/amadeus-performance-p0`

## Summary

P0 established reproducible, isolated fixed-model evidence and verified the
official OpenClaw OTEL exporter. The synthetic Gateway and media-tool paths are
measurable. A real Lab WhatsApp ingress-to-delivery trace and the real media
adapter/filesystem path are still missing, so P0 exit criteria are not met and
P1 optimization should not start yet.

Lab remains available on its current healthy candidate. Trace mode is off. The
operator reported that Kurisu did not reply to one ordinary WhatsApp message;
read-only checks could not determine why. Gate is stopped and has not been
inspected or touched.

## P0 exit criteria

| Goal criterion | Status | Evidence |
| --- | --- | --- |
| Fixed test-model contract is verifiable | Met for isolated profiles | Real 9Router requests and responses match `gpt-6.1-terra / low`; see the fixed-model baselines. |
| Other model calls are zero | Met for measured isolated runs | Auxiliary calls and fallback were zero; process egress was constrained to the audit broker. This does not certify every live Lab path. |
| Major request path can be decomposed | Partial | Isolated Gateway model and synthetic tool spans are available. Lab ingress, queue, context, dispatch, and delivery are not correlated end to end. |
| Baseline is reproducible | Partial | Fixed isolated scenarios have repeatable 5-warmup/20-sample runs. The real Lab organizing path and real adapter remain unmeasured. |

The partial criteria keep P0 open.

## Completed work and evidence

- Inventoried repository service/model paths and compared them with a read-only
  Lab snapshot. See
  `docs/performance/reports/P0-service-model-inventory-2026-12-01.md`.
- Ran isolated Gateway fixed-model samples through the local 9Router. The
  Gateway agent RPC scenario produced 25/25 matching model request/response
  pairs and correlated `model.wait` spans, with no auxiliary model calls or
  fallback.
- Ran the Amadeus `amadeus_media_organize` scan tool against a synthetic,
  loopback-only adapter fixture. Tool spans correlated; this measured the
  fixture path, not the real adapter or disk.
- Validated the official `diagnostics-otel` exporter in a disposable Gateway
  profile with trace-only export and `captureContent=false`.
- Measured a host-side media-organize fixture for scan, preview, execute, and
  notification orchestration. It does not represent network or filesystem
  costs.
- Fixed ingress/tool span correlation on this branch in `048d5ca1`: inbound
  hooks can use a hashed OpenClaw `runId` when no native trace ID exists, and
  `after_tool_call` reuses its stored `toolCallId` trace link. Amadeus
  TypeScript typecheck passed. This fix is source-only, not deployed or live
  verified.
- Checked the external media-adapter state available in Lab and the inspected
  Operation Skuld backups. The current repo has no adapter implementation or
  Compose definition; the archived adapter state contains JSON state files,
  not source, Compose, or an image. A separate GitHub source search remains
  open.
- Recorded the Kurisu no-reply incident in
  `docs/performance/reports/lab-kurisu-no-reply-triage-2026-12-01.md`. Lab
  Gateway and WhatsApp showed healthy/connected status, but no inbound or
  outbound timestamp could be correlated to the reported message. The cause
  remains unknown. The trace-correlation fix affects observability only.

## Important artifacts

- `docs/performance/reports/P0-initial-readiness.md`
- `docs/performance/reports/P0-service-model-inventory-2026-12-01.md`
- `docs/performance/reports/lab-kurisu-no-reply-triage-2026-12-01.md`
- `docs/performance/baseline/fixed-model-nine-router-gateway-2026-12-01.json`
- `docs/performance/baseline/fixed-model-nine-router-gateway-media-scan-fixture-2026-12-01.json`
- `docs/performance/baseline/fixed-model-nine-router-gateway-media-scan-otel-2026-12-01.json`
- `docs/performance/baseline/media-organize-fixture-2026-12-01.json`
- `docs/performance/baseline/lab-live-hook-probe-2026-12-01.json`

The initial readiness report contains the detailed distributions, sample
limitations, and sanitized measurements. Raw traces/logs were kept outside the
repository; no message body was saved in the P0 artifacts.

## Remaining work, in order

1. Continue read-only diagnosis of the no-reply event using session update
   times and sanitized Gateway logs at the operator's message time. Distinguish
   inbound acceptance, agent run, 9Router request, and WhatsApp send. Do not
   infer the root cause from channel connectivity alone.
2. Search the project's GitHub repositories or registry for a separately
   maintained media-adapter source/image and its Compose definition. Record
   provenance before considering recovery or runtime changes.
3. Determine the real media storage mount and adapter I/O path. Keep the Lab
   organizer usable and avoid touching media files during performance
   measurement.
4. Plan a safe candidate validation for the source-only trace-correlation fix
   after the no-reply path is understood. Lab trace mode is currently off; do
   not enable it through an ad hoc restart.
5. Capture one correlated Lab request path with fixed model, ingress, queue,
   context, tool, agent-total, and delivery evidence. If a user-visible reply
   cannot be established, label delivery as unknown rather than successful.
6. Complete representative real-adapter/filesystem measurements and rerun
   the fixed baseline. Reassess all four P0 exit criteria before starting P1.

## Handoff boundaries

- Preserve Lab usage and WhatsApp availability. The last no-reply report is
  unresolved; start with read-only checks and do not repeat the prior restart
  sequence as a diagnostic shortcut.
- Gate is stopped. Do not inspect, start, restart, or modify Gate as part of
  this P0 work.
- Use the local 9Router for the authorized fixed-model benchmark. Keep all
  benchmark profiles isolated from Lab configuration, credentials, sessions,
  and user messages.
- Do not store secrets, user message bodies, raw traces, or raw logs in the
  repository.
- The Goal `执行P0` is paused, not complete. Resume only the P0 work and retain
  the current branch; do not restart planning from scratch.
