# Security and privacy

## Packet data

- Capture is limited to the `br-lan` interface and snaplen 96.
- A snaplen cap is not a header-only guarantee; packets may contain a small amount of application data.
- TLS is not decrypted. PCAPs can still contain sensitive addresses, metadata and application bytes.
- Do not attach PCAPs to tickets or send them to third parties without reviewing them first.

## Credentials and access

- Router tokens, TLS private keys, Grafana credentials, runtime addresses and `.env` files stay outside Git.
- The router-facing Syslog and TLS listeners are source-filtered by the M204 host relay before OrbStack translation.
- Grafana requires authentication and remains loopback-bound in OrbStack. Optional LAN access uses a host TCP forwarder bound only to the M204 LAN address; clients on that LAN still authenticate to Grafana. Loki is Compose-internal. The collector requires TLS and a bearer token.
- Router secrets are mode-restricted. OpenClash forwarding drops lines containing credential-bearing field names and redacts URL user-info; line length and rate are capped.
- Snapshots use allowlisted commands rather than archiving full router configuration or OpenClash profiles. M204 redacts structured fields again before archive promotion.

## Retention and backup

PCAP retention is seven days by default and 30 days when pinned. Snapshots retain for 30 days. Avalon's backup and encryption status is unconfirmed; treat it as the only archive copy, not as a backup. Both the SSD queue and Avalon contain sensitive network evidence. Keep the state directory private and exclude it from public diagnostics.
