# ANO-016 — Snapshot schema and redaction

**Phase:** P3
**Status:** Synthetic redaction and post-update artifact checks passed.

The snapshot envelope is JSON with base64-encoded allowlisted command output, per-section status/hash, source ID, timestamp and trigger. OpenClash metadata records the detected core process name and running state; the live snapshot correctly reports `clash_meta` as running on this build. M204 recursively redacts structured secrets before durable storage. The unit suite includes synthetic token, Wi-Fi PSK and URL credential values and confirms the values do not survive redaction.

Three post-update snapshots passed the required-field/trigger/section checks and all base64 sections decoded. Manifest size/SHA-256 checks passed. Diff indexes contained section names and status only; no full section content is copied to the diff. Synthetic token, Wi-Fi PSK and URL credential redaction tests pass.
