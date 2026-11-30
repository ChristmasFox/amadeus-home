# ANO-010 — OpenClash/Mihomo log source

**Phase:** P2
**Status:** Partial; live core events remain unverified.

The candidate tails only new `/tmp/openclash.log` lines, forwards Info/Warning/Error, drops lines containing credential-bearing field names, redacts URL user-info, caps line length and rate. The forwarding/redaction path passed with synthetic log lines. OpenClash/Mihomo remained stopped during deployment; the candidate sets warning verbosity for a future owner-initiated start and does not start/restart the core.

Do not mark actual Mihomo event acceptance complete until a naturally occurring or separately scheduled core event is observed in Loki. See [acceptance evidence](../../../infra/network-observatory/docs/acceptance.md).
