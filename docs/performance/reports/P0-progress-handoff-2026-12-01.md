# Amadeus-Home Performance P0 Progress and Handoff

Date: 2026-12-01 (Asia/Shanghai)

Phase: P0 — Baseline and model lock

Status: Paused, incomplete

Branch: `codex/amadeus-performance-p0`

## Summary

P0 established reproducible, isolated fixed-model evidence, verified the
official OpenClaw OTEL exporter, confirmed `media-organizer-adapter` provenance
is absent from GitHub and local Docker, and measured the real `/Volumes/Avalon`
media storage mount and read-only scan I/O across macOS and the `nyannyan`
OrbStack VirtioFS boundary. The synthetic Gateway and media-tool paths are
measurable, and the source-only trace-correlation fix (`048d5ca1`) now has a
dedicated unit test. A real Lab WhatsApp ingress-to-delivery trace and a real
`media-organizer-adapter` HTTP/execution path are still missing, so P0 exit
criteria are not met and P1 optimization must not start yet.

Per operator handoff instructions, Lab remains untouched and available on its
current healthy candidate (no restart, no config edit, no WhatsApp messages),
no-reply triage was skipped, and Gate remains stopped and untouched.

## P0 exit criteria

| Goal criterion | Status | Evidence |
| --- | --- | --- |
| Fixed test-model contract is verifiable | Met for isolated profiles | Real 9Router requests and responses match `gpt-6.1-terra / low`; see the fixed-model baselines. |
| Other model calls are zero | Met for measured isolated runs | Auxiliary calls and fallback were zero; process egress was constrained to the audit broker. This does not certify every live Lab path. |
| Major request path can be decomposed | Partial | Isolated Gateway model and synthetic tool spans are available, and `048d5ca1` + its unit test verify run-scoped ingress and `toolCallId` correlation locally. Live Lab ingress, queue, context, dispatch, and delivery remain uncorrelated end to end. |
| Baseline is reproducible | Partial | Fixed isolated scenarios have repeatable 5-warmup/20-sample runs, and `/Volumes/Avalon` read-only storage traversal is baselined on host and `nyannyan` VirtioFS (`media-storage-scan-readonly-2026-12-01.json`). The real `media-organizer-adapter` service and live Lab organizing path remain unmeasured. |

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
  outbound timestamp could be correlated to the reported message. Further
  no-reply triage was explicitly skipped by the operator.
- Completed GitHub and local provenance search for `media-organizer-adapter`:
  listed all 14 `@ChristmasFox` repositories and searched code for
  `media-organizer-adapter` and `8765` (0 matches), checked macOS and `nyannyan`
  Docker images (no `media-organizer-adapter` image), checked
  `/var/lib/casaos/apps` (no Compose directory), and inspected
  `/DATA/AppData/media-organizer-adapter` (`manifests/` and `previews/` state
  only) plus Operation Skuld backups (`media-organizer-adapter-state.tar.gz`
  only). No source, Compose, or recoverable image exists in GitHub or on M204.
- Verified real media storage mounts and ran a strictly read-only filesystem
  scan baseline (`scripts/performance/scenarios/media-storage-scan-readonly.py`,
  5 warmups + 20 formal samples, zero files opened/modified): `/Volumes/Avalon`
  (`downloads/complete`: 8 dirs, 2 files; `media/{movies,music,photos,tv}`:
  204 dirs, 5,072 files) is shared into `nyannyan` via OrbStack VirtioFS at
  `/Volumes`. Host P50/P95: `0.084/0.087 ms` (`downloads_complete`) and
  `7.404/7.566 ms` (`media_library`, cold first probe `822.658 ms`).
  `nyannyan` VirtioFS P50/P95: `0.290/0.342 ms` (`downloads_complete`) and
  `11.705/12.247 ms` (`media_library`, first warmup max `57.702 ms`).
- Added a focused unit test in
  `plugins/amadeus/tests/performance-observability.test.ts` verifying `048d5ca1`
  (`message_received` run-scoped correlation and `after_tool_call` fallback via
  `toolCallId` when `context` lacks `traceId`/`runId`), and prepared the
  candidate validation plan below without touching Lab.

## Important artifacts

- `docs/performance/reports/P0-initial-readiness.md`
- `docs/performance/reports/P0-service-model-inventory-2026-12-01.md`
- `docs/performance/reports/lab-kurisu-no-reply-triage-2026-12-01.md`
- `docs/performance/baseline/fixed-model-nine-router-gateway-2026-12-01.json`
- `docs/performance/baseline/fixed-model-nine-router-gateway-media-scan-fixture-2026-12-01.json`
- `docs/performance/baseline/fixed-model-nine-router-gateway-media-scan-otel-2026-12-01.json`
- `docs/performance/baseline/media-organize-fixture-2026-12-01.json`
- `docs/performance/baseline/media-storage-scan-readonly-2026-12-01.json`
- `docs/performance/baseline/lab-live-hook-probe-2026-12-01.json`

The initial readiness report contains the detailed distributions, sample
limitations, and sanitized measurements. Raw traces/logs were kept outside the
repository; no message body was saved in the P0 artifacts.

## Candidate validation plan for `048d5ca1` (pending operator authorization)

1. Merge `codex/amadeus-performance-p0` (including `048d5ca1` and the unit test)
   to `main` only when the operator authorizes a Lab candidate rollout.
2. Let the standard `release-lab.sh` / `lab-auto-release` candidate pipeline
   build and switch the Lab OpenClaw image with its normal health and WhatsApp
   connectivity checks (do not use ad hoc restarts).
3. During an operator-approved trace window, enable sampled trace mode via the
   standard Compose override, capture one correlated request path (ingress ->
   context -> tool -> agent -> delivery), then immediately remove the override
   and restore the canonical Compose definition.

## Remaining work, in order

1. ~~No-reply diagnosis~~ — Skipped per operator instruction.
2. ~~GitHub/registry provenance search for `media-organizer-adapter`~~ — Done
   (no source, Compose, or image found; only migrated state exists).
3. ~~Real media storage mount and read-only I/O scan baseline~~ — Done
   (`media-storage-scan-readonly-2026-12-01.json`). Decision needed from
   operator on whether to rebuild/replace `media-organizer-adapter` or keep
   it out of P0 scope.
4. Execute the candidate validation plan above for `048d5ca1` once Lab
   candidate deployment and a trace window are authorized.
5. Capture one correlated Lab request path with fixed model, ingress, queue,
   context, tool, agent-total, and delivery evidence. If a user-visible reply
   cannot be established, label delivery as unknown rather than successful.
6. Re-run the isolated 9Router fixed-model baseline once
   `AMADEUS_PERFORMANCE_UPSTREAM_API_KEY` is provided in the benchmark runner
   environment, add real adapter measurements if `media-organizer-adapter` is
   restored/replaced, and reassess all four P0 exit criteria before starting P1.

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
