# ANO-010 — OpenClash/Mihomo log source

**Phase:** P2
**Status:** Live lifecycle and warning/error forwarding verified.

The candidate tails only new `/tmp/openclash.log` lines, forwards Info/Warning/Error, drops lines containing credential-bearing field names, redacts URL user-info, caps line length and rate. The forwarding/redaction path passed synthetic checks, and an actual warning/error-level core event plus lifecycle markers were searchable in Loki.

On this ImmortalWrt build the core executable is `clash_meta`; checking only `pidof mihomo` incorrectly reported it stopped. Snapshot collection now recognizes `mihomo`, `clash_meta` and `clash`, and records the detected process name as well as the running flag. A live snapshot reports `core_process=clash_meta` and `mihomo_running=yes`. The lifecycle test restored the pre-test UCI, policy-route and firewall state; OpenClash is running with one core process. See [acceptance evidence](../../../infra/network-observatory/docs/acceptance.md).
