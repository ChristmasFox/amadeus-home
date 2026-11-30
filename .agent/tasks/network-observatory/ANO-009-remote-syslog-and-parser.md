# ANO-009 — Remote Syslog and parser

**Phase:** P2
**Status:** Candidate live; UDP delivery limits documented.

The router forwards RFC3164 Syslog over UDP to the M204 host relay. The relay accepts only the configured router source, converts router local time to RFC5424 with an explicit Shanghai offset, then sends to Alloy. Actual router system messages and synthetic source/severity fixtures were searchable in Loki.

UDP has no durable receiver acknowledgement, replay or zero-loss guarantee. The router retains only its existing volatile logd buffer. See [acceptance evidence](../../../infra/network-observatory/docs/acceptance.md).
