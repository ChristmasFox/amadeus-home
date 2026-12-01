# ANO-004 — Topology, transport and capture-point map

**Checked:** 2026-11-30 (read-only)
**Goal revision:** `ef61c3af762c`
**Status:** User-defined capture scope is all traffic routed through the side router; device inventory is not required.

## Verified path

```text
Home LAN / primary router
        |
        +--- M204 Ethernet (en0)
        |       |
        |       +--- UTM vmnet bridged adapter
        |               |
        |               +--- ImmortalWrt eth0 -> br-lan
        |
        +--- LAN clients (in scope when their default gateway is ImmortalWrt)
```

ImmortalWrt has one bridged LAN interface and an upstream default route through the primary router. Its own LAN DHCP server is disabled. The operator confirms the primary/side-router roles; scope is every packet routed through ImmortalWrt by devices configured to use it as their default gateway. A device roster or online client is not required. Addresses remain in the local host instructions and runtime environment, not in this repository.

## Capture-point decision

| Point | What it can establish | Limit |
|---|---|---|
| ImmortalWrt `br-lan` | Router-originated packets, traffic to router services, and packets from clients whose traffic actually traverses this VM | Does not see unrelated switched-LAN transit merely because the VM is bridged to `en0`; no separate WAN/TUN interface exists |
| M204 `en0` | M204's own traffic and packets delivered to the host/VM | Do not assume promiscuous visibility into other devices' unicast traffic |

Capture on `br-lan` is the correct candidate for packets entering or leaving ImmortalWrt, including traffic from any device that uses it as the gateway. Traffic that bypasses ImmortalWrt is outside the requested scope. No device-by-device inventory or online client is a prerequisite; a bounded sample validates capture mechanics, and a naturally available forwarded flow can add evidence. No persistent capture is enabled in P0.

## Transport and endpoint plan

- Router log forwarding can request TCP or UDP through `logread`; UDP is best-effort. TCP delivery would still not prove durable Loki storage or replay after disconnection. The router has only a 128 KiB volatile system log buffer and no verified durable queue. Define the loss window honestly; do not claim reliable or zero-loss delivery.
- Candidate endpoints are Grafana TCP 3000 (M204 loopback only), Loki TCP 3100 (Compose-internal), and host-relayed Syslog UDP 5514 plus TLS ingest TCP 8443 (router source filtered on M204 before OrbStack translation). Recheck the ports before each deployment.
- No ingest port or SSH drop account is selected yet. The transport, authentication, source restriction and source-to-destination integrity protocol need a concrete test before choosing it.
- The Goal's 5-minute/50–100 MiB segment and 60-minute ring are not approved settings. Current `/tmp` headroom is about 468 MiB and volatile; the 60-minute proposal may require a smaller measured capture profile, faster transfer, a different queue design or more VM RAM. Do not grow VM RAM until packet-volume measurement shows it is necessary.

## Remaining P0 evidence

- Validate `br-lan` capture mechanics with a bounded sample; device enumeration and an online client are unnecessary. A forwarded-flow check is optional when such a flow is naturally available.
- Test a router-originated path and the OpenClash redirect/TProxy path safely.
- Measure actual packet rates before finalizing CPU, memory, buffer and privacy budgets.
- Confirm NTP sync, main-router firewall behavior and an archive backup plan.

## P0 deployment decisions

- Compose source: `infra/network-observatory/compose.yaml`; CasaOS runtime copy: `/var/lib/casaos/apps/network-observatory/docker-compose.yml`; persistent local state: `/DATA/AppData/network-observatory`; PCAP/snapshot archive: `/Volumes/Avalon/Amadeus/network-observatory`.
- Candidate target is the running CasaOS machine `nyannyan`, explicitly selected for this Goal. Do not use the absent `example-node` or the host-profile sample default `community`, and do not modify the shared host profile.
- Use one dedicated `ano_internal` Compose network plus a narrow ingress network for OrbStack's loopback published-port proxy. Loki and Alloy UI stay unpublished. Grafana uses authenticated HTTPS published to loopback; the native M204 relay source-filters UDP 5514 and TCP 8443 before OrbStack translation; TLS passes end-to-end to the collector, which additionally requires an external bearer-token secret. No Cloudflare tunnel or existing application network is attached.
- Keep the ImmortalWrt VM at 1 GiB for initial rollout. Its current `/tmp` free space is about 468 MiB, so cap total router-side PCAP spool at 256 MiB and preserve at least 128 MiB for other tmpfs use. The proposed 5-minute / 50–100 MiB segments and 60-minute ring do not fit; use measured size rotation and oldest-first eviction. Increase VM RAM only if the bounded capture measurement shows this cap cannot preserve the required outage window.
- Loki: local CasaOS data path, 14-day retention, 10 GiB planning ceiling. PCAP: Avalon archive, 7-day ordinary / 30-day pinned retention, 20 GiB hard quota. Snapshots/manifests: Avalon with a 2 GiB planning ceiling. The collector must fail closed on missing mount marker and enforce PCAP/snapshot quotas before promotion.
- Avalon is unencrypted and no Time Machine destination exists; another backup is unknown. Document this in operator procedures and do not describe the archive as backed up.
