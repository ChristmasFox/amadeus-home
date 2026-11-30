# ANO-008 — Alloy Syslog receiver

**Phase:** P1
**Status:** Complete for P1 candidate deployment.

Alloy receives RFC5424 UDP on loopback-only host port 15514, mapped to Compose port 1514, and forwards to Loki with stable labels. The native M204 host relay converts ImmortalWrt's RFC3164 local timestamps to RFC5424 with an explicit Asia/Shanghai offset, then forwards only after checking the exact router source address. It also passes TLS uploads through only from that source. Syslog remains best-effort UDP; the design does not promise durable delivery or replay. Alloy redacts common credential assignments and URL user-info before forwarding.

An actual `logread -f -r` router message was searchable in Loki with `device=immortalwrt`, `severity=info`, and a timestamp converted from router local time to UTC. A source-address check accepted traffic from the router at the M204 host before OrbStack translation; an RFC3164 fixture and strict-source tests pass on macOS Python 3.9. Alloy validation passes. Syslog remains UDP best-effort with no durable router-side replay.
