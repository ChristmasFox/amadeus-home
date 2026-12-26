# ANO architecture

## Observation scope

The main router remains the household gateway. ImmortalWrt is the side router. ANO records packets visible on ImmortalWrt's `br-lan`; traffic is in scope when it actually traverses that router. No device inventory or currently-online endpoint is required. Traffic that takes another path is outside the capture point.

## Data flow

```text
Household traffic routed through ImmortalWrt
  ├─ br-lan packet capture ── TLS upload ──> collector ──> SSD ── daily ──> Avalon PCAP archive
  ├─ router snapshots ─────── TLS upload ──> collector ──> SSD ── daily ──> Avalon JSON archive/index
  ├─ system/OpenClash logs ── UDP Syslog ─> host source filter ─> Alloy ─> Loki
  └─ operator queries ───────────────────────────────────────────> Grafana
```

The M204 host relay checks the router source before forwarding to loopback-only OrbStack ports. PCAP and snapshots use TLS, a bearer token, and source-to-destination size/SHA-256 verification. Syslog uses UDP and remains best-effort.

## Isolation

- ANO runs as an independent Compose project on `nyannyan`.
- Grafana requires authentication and remains loopback-bound in OrbStack. An optional macOS TCP forwarder can bind only the M204 LAN address and pass TLS through to Grafana. Loki has no published host port.
- Alloy and the collector use loopback-only host ports behind the source-filtering relay.
- ANO does not join Lab or Gate networks and is not required for routing or DNS.
- Archive writes require the Avalon identity marker; a missing or mismatched marker fails closed.

## Capture profile

The candidate records all packets visible on `br-lan` with snaplen 96, rotating at five minutes or the 6 MiB target, with a 24 MiB per-file hard limit. Snaplen limits bytes per packet; it does not parse protocol headers. Some application bytes may be retained. PCAPs are sensitive household data and are not decrypted.
