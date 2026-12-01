# Amadeus Network Observatory (ANO)
## Phase 1 — Project Goal, Architecture & Implementation Plan

- **Repository:** `ChristmasFox/amadeus-home`
- **Branch:** `codex/network-observatory`
- **Status:** Candidate deployed; P0–P4 complete; P5 operational acceptance in progress (bounded route sampler live; game-chain and recovery checks remain)
- **Owner:** Amadeus HomeLab
- **Primary operator:** M204 (Mac mini, OrbStack)
- **Router-side collector:** ImmortalWrt / OpenWrt running OpenClash
- **Persistent archive:** Avalon, directly mounted on M204
- **Notification integration:** Existing Lab / Kurisu private-chat path; explicitly deferred from Phase 1
- **Last updated:** 2026-12-01

---

## 1. Executive summary

Amadeus Network Observatory (ANO) is a self-hosted network observability and troubleshooting evidence system for the Amadeus HomeLab.

The first phase establishes a reliable evidence pipeline:

1. Collect OpenWrt system, kernel, network, DNS and OpenClash/Mihomo logs.
2. Capture bounded rolling packet captures (PCAP) at carefully selected OpenWrt interfaces.
3. Transfer completed PCAP segments to M204, verify integrity, and archive them on Avalon.
4. Periodically and event-triggeredly capture network configuration/state snapshots.
5. Search logs in Grafana/Loki and correlate logs, PCAP files and snapshots by time and metadata.
6. Continue collecting locally during temporary M204 unavailability, then retry transfer without silently losing evidence.

The primary outcome is not merely a Grafana dashboard. It is the ability to investigate a past incident without having to reproduce it: identify the time window, inspect what the router and proxy were doing, inspect the packet exchange, and compare the network state around the incident.

### Phase 1 scope

- M204-hosted Grafana, Loki and Grafana Alloy.
- OpenWrt-side log forwarding.
- OpenWrt-side rolling PCAP capture.
- Reliable PCAP transfer, checksum verification, indexing and retention.
- Network and service state snapshots.
- Unified timestamps, metadata and correlation conventions.
- Documentation, tests, operational runbooks and acceptance tests.

### Explicitly out of scope

- Application-specific active probes for PUBG, WhatsApp or other apps.
- Automatic network repair or automatic rule changes.
- Kurisu notification delivery or a new notification sender.
- Full packet payload recording by default.
- TLS decryption, man-in-the-middle inspection, or credential interception.
- Replacing OpenClash, changing the household routing topology, changing DNS policy, or redesigning the proxy rules.
- Prometheus/ntopng/Elasticsearch/Kafka unless a measured requirement emerges.
- Changes to Lab, Gate, 9Router or other existing HomeLab services.

---

## 2. Product principles

1. **Evidence before diagnosis.** Collect raw, timestamped evidence. Do not claim a root cause from a single log line.
2. **Router observes transit traffic.** M204's own Ethernet interface cannot be assumed to see traffic forwarded between other household devices and the router. Capture on the router's actual ingress/egress/bridge paths.
3. **No blind assumptions.** Discover actual OpenWrt version, interfaces, OpenClash mode, log paths, tcpdump features, storage mounts and firewall backend before implementation.
4. **Bounded resource use.** Every queue, ring buffer, log retention period and archive has an explicit size/time cap.
5. **Offline tolerance.** Loss of M204 or Avalon must not stop router-side collection immediately or block packet forwarding.
6. **Separate data classes.** Text logs go to Loki; binary PCAP files go to the archive; structured snapshots and manifests go to the archive/index. Do not put PCAP binary data into Loki.
7. **Least privilege.** Restrict listener exposure, SSH access, file permissions and dashboard access to the management network/operator.
8. **Privacy by default.** Use a deliberately limited capture profile by default. A snaplen limit only caps the number of bytes retained per packet; it does not guarantee header-only capture. Treat captured bytes as potentially containing application data unless a separately tested capture/filtering method proves otherwise. Full-payload capture is disabled unless separately justified and explicitly enabled for a bounded diagnostic window.
9. **Reversible deployment.** No production router configuration is changed during discovery. All later router changes must have backups, a rollback procedure and a maintenance window.
10. **Existing systems remain independent.** ANO must not become a dependency for Lab, Gate, 9Router, DNS, routing or internet access.

---

## 3. Known environment and unresolved facts

### Known from the owner

- M204 is the always-on home control/monitoring machine.
- M204 uses Ethernet.
- M204 runs OrbStack.
- The UTM network mode is bridge.
- DHCP server and M204 default gateway are the main router.
- ImmortalWrt/OpenWrt runs OpenClash and is the router-side observation point.
- ImmortalWrt is the side router behind the household main router.
- Avalon is mounted directly on M204 (not a network-mounted NAS).
- Lab already has a Kurisu private-chat channel, but Phase 1 does not implement notifications.
- The main router provides DHCP and the default gateway; ImmortalWrt is the side router and ANO observation point.
- ANO's traffic scope is packets that pass through ImmortalWrt. Traffic routed directly through the main router is outside this capture path. No online-device inventory is needed to define the scope.
- The household has experienced DNS/IPv4/IPv6, Clash Verge/OpenClash, PUBG image-loading and WhatsApp connectivity incidents.

### Must be discovered during P0; do not guess

- Exact M204 hostname, OS version, OrbStack machine name and Docker context.
- Exact Avalon mount path, filesystem, free capacity, available inode count and backup/encryption status.
- Actual OpenWrt/ImmortalWrt release, architecture, RAM, flash/storage capacity and installed package versions.
- Exact router LAN/WAN/bridge/physical/VLAN/TUN interfaces and their relationships.
- Whether OpenClash uses TUN, TProxy, redir-host/fake-IP, nftables/iptables and which Mihomo core/version.
- Exact log sources and paths for OpenClash and Mihomo; whether log verbosity can be changed safely.
- Whether OpenWrt's `logd` remote forwarding supports the desired transport and format on this installed build. Do not assume TCP support; verify actual behavior. UDP Syslog may be the practical initial transport.
- tcpdump version and support for time rotation, file-count rotation, file-size rotation, nanosecond timestamps, capture filters and snaplen.
- Actual routing path for LAN-to-WAN, router-originated, DNS and proxy traffic.
- Whether SSH is already available from M204 to OpenWrt and which account/key policy is appropriate.
- Actual management subnet and firewall policy between M204 and OpenWrt.
- NTP status and timezone on both systems.
- Current resource headroom during peak household traffic.

P0 must produce an evidence-based environment report and clearly mark unknowns. No guessed path, interface, address or port may be promoted into production configuration.

---

## 4. Target architecture

### 4.1 Logical data flow

```text
Household clients
       |
       v
ImmortalWrt / OpenWrt + OpenClash
  |             |                 |
  |             |                 |
  v             v                 v
system logs   rolling PCAP    state snapshotter
  |             |                 |
  | Syslog      | completed       | JSON
  |             | segments        |
  +-------------+-----------------+
                |
                | LAN management path
                v
M204 / OrbStack
  |
  +--> Alloy Syslog receiver --> Loki --> Grafana
  |
  +--> PCAP ingest --> checksum verification --> Avalon archive
  |
  +--> Snapshot ingest --> Avalon archive/index
  |
  +--> Manifest / incident correlation index
```

### 4.2 Component responsibilities

| Component | Responsibility | Runs on |
|---|---|---|
| OpenWrt logd / source logs | System, kernel, service and proxy logs | OpenWrt |
| OpenWrt capture agent | Bounded PCAP rotation and completed-file handoff | OpenWrt |
| OpenWrt snapshot scripts | Network/service state collection | OpenWrt |
| Alloy | Syslog receive/parse/label/forward | M204 |
| Loki | Text log storage and query | M204 |
| Grafana | Dashboards and Explore | M204 |
| PCAP ingest/archiver | Receive, validate, hash, deduplicate, index and retain PCAP | M204 |
| Snapshot ingest | Validate and store snapshots | M204 |
| Archive manifest | Record file metadata, checksums, source and time range | M204/Avalon |

### 4.3 Deployment isolation

- Deploy ANO as an independent Compose project under `infra/network-observatory/`.
- Use a dedicated Docker network.
- Do not attach ANO to Lab/Gate application networks unless a later, separately reviewed integration requires it.
- Do not reuse or modify existing service containers.
- Bind Grafana to the intended management interface or a loopback/reverse-proxy path after P0 confirms the access pattern.
- Keep Loki internal to the Compose network; do not expose Loki publicly.
- Expose the Syslog receiver only to the router/management network and firewall-allow only the router source.
- Do not expose Alloy's debug/metrics UI beyond loopback or the management network.
- Do not publish Docker socket access to Alloy, Grafana or the archiver.

### 4.4 Suggested source tree

```text
infra/network-observatory/
  README.md
  compose.yaml
  .env.example
  alloy/
    config.alloy
  loki/
    config.yaml
  grafana/
    provisioning/
    dashboards/
  openwrt/
    README.md
    config/
    scripts/
    init.d/
  collector/
    pcap-ingest/
    snapshot-ingest/
    archive/
    common/
  schemas/
    event.schema.json
    pcap-manifest.schema.json
    snapshot.schema.json
  tests/
    fixtures/
    integration/
  docs/
    architecture.md
    deployment.md
    security-privacy.md
    storage-retention.md
    troubleshooting.md
    acceptance.md
```

Do not create a new pnpm package solely for shell scripts or Compose files. Follow existing repository conventions if P0 finds a suitable shared tooling pattern.

---

## 5. Data collection design

### 5.1 Log sources

Collect the following sources where the installed system exposes them:

| Source | Content | Collection approach |
|---|---|---|
| OpenWrt system log | service lifecycle, warnings, errors | logd remote forwarding |
| Kernel log | driver, interface, conntrack and kernel warnings | logd/kernel source |
| Network services | interface up/down, DHCP, routing events | system log |
| DNS resolver | query/forwarding/failure events where available | native resolver logs; packet capture supplements |
| Firewall | dropped/rejected traffic and rule/service events where available | firewall logging and state snapshots |
| OpenClash controller | start/stop, config reload, health/errors | verified OpenClash log source |
| Mihomo core | DNS/proxy/rule/connection errors at safe verbosity | verified core log source |
| Capture agent | capture start/stop, rotation, dropped packets, disk pressure | structured local log |
| Transfer agent | queued/uploaded/retried/verified/failed files | structured local log |

Do not assume every DNS query is present in the resolver log. PCAP is the independent packet-level evidence. Do not enable verbose DNS query logging indefinitely without measuring volume and privacy implications.

### 5.2 Log transport

- Prefer the simplest transport actually supported by the installed OpenWrt build.
- Verify whether logd supports UDP or TCP forwarding before configuring Alloy.
- UDP Syslog is best-effort only: it has no receiver acknowledgement or retransmission, and messages can be lost during congestion, packet loss or M204 outage. It must never be described as reliable delivery.
- TCP Syslog improves transport delivery while a connection is healthy, but a successful TCP write/connection does not prove that Alloy or Loki durably stored the message. It also does not by itself provide replay after a disconnection.
- P0 must decide whether the installed router can support a bounded persistent local queue/forwarder without unacceptable flash wear, RAM use or CPU overhead. Evaluate queue durability, acknowledgement semantics, retry behavior, queue-full policy and crash recovery before selecting it.
- If no safe persistent queue is viable on the router, explicitly document the resulting loss window and best-effort guarantee. Consider complementary local log retention/pull-based recovery where supported, but do not claim complete recovery unless the source can prove which records remain available.
- Define a measurable delivery contract: what is acknowledged (transport receipt vs durable Loki persistence), maximum offline buffer duration/bytes, retry/backoff behavior, duplicate handling, and expected/maximum loss under queue exhaustion. Add sequence/gap detection only if the source can generate stable sequence identifiers; do not infer missing records from timestamps alone.
- Parse the actual RFC3164/RFC5424 or BusyBox-specific format emitted by the router; test with captured sample messages.
- Keep the Syslog listener private and source-restricted.

### 5.2.1 Delivery guarantees, buffering and loss accounting

ANO must publish an explicit delivery contract for router logs. Do not use the unqualified word “reliable” for a transport that cannot prove durable receipt.

The contract must separately describe:

1. **Source retention:** how long the original router log records remain available locally and what happens on reboot.
2. **Transport receipt:** whether the receiver acknowledged a message or only accepted bytes on a socket.
3. **Durable ingestion:** what evidence proves Alloy/Loki has persisted the record; a TCP acknowledgement alone is not this proof.
4. **Offline buffering:** maximum bytes/records and duration retained while M204 is unavailable.
5. **Queue exhaustion:** whether oldest records are dropped, newest records are rejected, or capture/logging is throttled; the policy must be explicit and observable.
6. **Replay and duplicates:** how queued records are resent and how duplicate delivery is handled.
7. **Loss detection:** stable source sequence numbers or queue counters where available. Timestamps alone are not a reliable sequence/gap detector.
8. **Crash recovery:** whether the queue survives router service restart and full router reboot.

P0 must inspect available RAM, writable flash, external storage and installed packages before choosing a queue. Avoid high-frequency persistent writes to internal flash unless endurance and write volume are assessed. A bounded RAM queue may protect against brief receiver outages but will not survive reboot; this limitation must be stated.

Acceptance tests must interrupt the M204 receiver, restore it, restart the forwarding process and reboot the router where safe. Record which messages are recovered, duplicated or lost. If the chosen source cannot provide durable replay, Phase 1 must document the residual loss window rather than claim zero-loss logging.

### 5.3 Log labels and cardinality

Use stable, low-cardinality Loki labels:

- `device`
- `role`
- `component`
- `service`
- `severity`
- `environment`

Keep source IP, destination IP, domain, port, connection ID, raw message and other high-cardinality values as structured metadata or log content, not as unbounded Loki labels.

Recommended labels:

- `device="immortalwrt"`
- `role="gateway"`
- `environment="home"`
- `component="openclash"` / `component="system"` / `component="kernel"`

### 5.4 Log retention

Initial target: 14 days for ordinary logs. Adjust after measuring daily ingestion volume and Avalon/local disk capacity. If Loki's storage is on Avalon, confirm its filesystem and supported storage behavior first. Do not put Loki data on a temporary or removable path without recovery behavior.

### 5.5 OpenClash/Mihomo verbosity

- Start with Info, Warning and Error levels.
- Do not leave Debug enabled as a default.
- Do not log subscription URLs, proxy credentials, API secrets, UUIDs or full sensitive configuration.
- Treat connection API polling as optional follow-on work; the API reports current connections, not a durable historical connection log.
- If polling is implemented, bound frequency, response size and stored fields, and redact secrets.

---

## 6. Rolling PCAP design

### 6.1 Capture goals

PCAP should help establish:

- Which interface observed a packet.
- DNS query/response timing and A/AAAA answers when visible.
- TCP handshake behavior (SYN/SYN-ACK/RST/retransmissions).
- ICMP/ICMPv6 errors.
- Which side of the router observed a flow.
- Whether traffic reached the router, left the router, or returned.
- Whether packet loss or asymmetric behavior is plausible.

PCAP alone does not prove which Clash rule matched or what an encrypted application payload contains. Correlate with Mihomo/OpenClash logs and snapshots.

### 6.2 Capture points

P0 must map the actual packet path. Select the smallest set of interfaces that gives useful ingress/egress visibility without duplicating every packet unnecessarily.

Candidate capture points to investigate:

- LAN bridge (e.g. `br-lan`, only if confirmed).
- WAN interface (actual device/VLAN, only if confirmed).
- OpenClash TUN interface, if present and useful.
- Router-originated traffic path where needed.

Document duplication and NAT implications. Do not assume M204 sees all transit traffic. Do not assume a single bridge capture sees every packet after TUN/TProxy processing.

### 6.3 Default privacy profile

- Default to a conservative, measured snaplen (128–256 bytes may be evaluated as an initial candidate, not treated as a guarantee of header-only capture).
- Snaplen means the maximum number of bytes retained from each packet. Depending on link encapsulation, IP options/extensions, transport headers and packet layout, the retained bytes may extend beyond protocol headers into application payload. DNS names, HTTP metadata or other sensitive content may therefore be present even with a small snaplen.
- Do not describe a snaplen-limited capture as “headers only” unless a separate, tested mechanism actually enforces that property.
- Do not capture full payload by default. Use capture filters selected from measured requirements: DNS, ICMP/ICMPv6, TCP connection setup/teardown indicators, and selected traffic metadata.
- If strict header-only capture is required, design and test an explicit packet-truncation/filtering method against IPv4, IPv6, VLAN, IPv4 options, IPv6 extension headers, TCP options and relevant tunnel encapsulations. Document cases it cannot safely parse. Otherwise describe the profile honestly as “snaplen-limited packet capture; payload bytes may be included.”
- Measure throughput, CPU, storage and privacy impact before enabling a broad capture. Do not silently deploy unrestricted full-packet capture.
- Never decrypt TLS or collect credentials.
- Protect PCAP files as sensitive household data; restrict read access and never commit them to Git.

### 6.3.1 Snaplen semantics and privacy verification

Snaplen is a byte-count truncation limit per packet, not a protocol-aware header selector. For example, a snaplen of 128 bytes can retain bytes beyond the Ethernet/IP/TCP headers and into application data. The exact boundary varies with VLAN tags, IPv4 options, IPv6 extension headers, TCP options, tunnels and encapsulation.

Therefore:
- Use “snaplen-limited capture” in configuration and documentation unless strict header-only behavior has been demonstrated.
- Maintain a documented test corpus of representative Ethernet, VLAN, IPv4, IPv6, TCP, UDP, DNS and tunnel packets.
- Inspect captured output to determine which payload bytes remain at the selected snaplen.
- Confirm that the chosen profile does not unintentionally retain credentials, tokens, cookies or sensitive application content.
- If strict header-only capture is a requirement, implement a protocol-aware truncation stage or a sufficiently precise capture mechanism and test malformed/unusual packets. Do not assume a fixed snaplen achieves it.
- Store the effective snaplen and capture profile identifier in each PCAP manifest.

### 6.4 Rotation and bounded buffers

Initial design targets (must be tuned in P0/P2):

- Time segment: 5 minutes.
- Segment size target: 50–100 MiB, whichever limit is reached first.
- Router-side ring: bounded by both file count and total bytes; initial target 60 minutes only if RAM/storage budget permits.
- Separate capture profiles only when their incremental cost is justified.
- Ensure the capture process does not block routing if storage fills or the archiver is offline.
- Use tcpdump rotation flags only after validating exact behavior on the installed tcpdump version. Do not assume `-G` and `-W` provide the desired ring semantics in every version/build.
- If native tcpdump rotation cannot enforce both time and size limits reliably, implement a small supervisor that rotates safely and records each completed segment.

### 6.5 File lifecycle

Each segment follows:

```text
OPEN -> CLOSED -> QUEUED -> TRANSFERRING -> VERIFIED -> ARCHIVED
                         -> RETRY_WAIT -> TRANSFERRING
                         -> QUARANTINED (invalid/corrupt)
```

Rules:

- Never transfer a file while tcpdump is still writing it.
- Write a sidecar manifest only after the file is closed.
- Calculate the source SHA-256 on OpenWrt after the PCAP is closed and before transfer; include it in the sidecar manifest together with source file size and capture ID.
- Calculate SHA-256 independently on M204 after the transfer completes. Compare destination size and digest against the source manifest before marking the artifact VERIFIED.
- A second read/checksum of the destination alone proves only that the destination can be read consistently; it does not prove that it matches the original source. Never describe destination-only re-reading as end-to-end integrity verification.
- If source-side hashing is not feasible on the router, P0/P2 must specify and test an alternative protocol that provides equivalent source-to-destination integrity evidence. If no such method is implemented, mark the artifact integrity as UNVERIFIED and do not silently promote it to VERIFIED.
- Use temporary destination names during transfer, then atomically rename after validation.
- Make ingestion idempotent using source device + capture ID + checksum.
- Do not delete the router copy until the destination is verified and the configured local retention permits deletion.
- Preserve a bounded queue during M204 outage.
- If the queue reaches its cap, follow a documented oldest-first or priority policy and emit a local warning; never allow unbounded growth.
- Record tcpdump dropped-packet counters where available.

### 6.5.1 End-to-end integrity protocol

The integrity state machine must distinguish at least `SOURCE_HASHED`, `TRANSFERRED`, `VERIFIED`, `UNVERIFIED` and `QUARANTINED`.

Required protocol:

1. Stop/close the capture segment and ensure tcpdump no longer has it open.
2. Record source file size and calculate source SHA-256 on OpenWrt.
3. Write a manifest containing capture ID, source path, size, SHA-256, timestamps, interface, snaplen and capture profile.
4. Transfer the closed file and manifest to a temporary M204 staging name.
5. M204 calculates its own SHA-256 and file size.
6. Compare both values with the source manifest.
7. Only on exact match, atomically promote the file to the final archive path and mark it `VERIFIED`.
8. On mismatch, preserve diagnostic metadata, quarantine the destination and retry from the source if it remains available.
9. Delete the source copy only after verified archive state and local-retention rules permit deletion.

A destination checksum calculated twice without a source digest does not establish that the transfer preserved the original source bytes. If router-side hashing is too expensive, benchmark it; if it is not viable, propose an alternative with equivalent end-to-end integrity semantics and test it before implementation. Do not silently downgrade verification.

### 6.6 PCAP archive layout

```text
<AVALON_MOUNT>/Amadeus/network-observatory/
  pcap/
    device=immortalwrt/
      date=YYYY-MM-DD/
        interface=<safe-name>/
          <capture-id>.pcap
  snapshots/
    device=immortalwrt/
      date=YYYY-MM-DD/
        <snapshot-id>.json
  manifests/
    pcap/
    snapshots/
  indexes/
  quarantine/
```

The exact Avalon mount path must be discovered and injected through protected runtime configuration. Never hardcode an unverified path in scripts or Compose.

### 6.7 PCAP retention

Initial proposal:

- Ordinary PCAP: 7 days.
- PCAP explicitly pinned to an incident: 30 days.
- Archive quota: initial planning ceiling 20 GiB, subject to P0 capacity verification.
- Router-side temporary ring: approximately 60 minutes only if safe.
- Quarantine: short, bounded retention (e.g. 3 days) with a visible error record.

Implement a quota-aware cleanup policy. Pinned incident artifacts must not be deleted by ordinary retention. Do not rely on age-only cleanup when the volume is near full.

---

## 7. State snapshot design

### 7.1 Snapshot categories

Collect only the minimum state required to explain routing/proxy behavior:

**System**
- timestamp, uptime, hostname, firmware/release metadata
- CPU load, memory, filesystem usage
- NTP synchronization status

**Interfaces**
- interface names, administrative/operational state
- addresses, MTU, counters, link state
- bridge membership and VLAN relationships where available

**Routing**
- IPv4 routes
- IPv6 routes
- policy routing rules
- relevant route table identifiers

**Firewall/NAT**
- nftables ruleset or iptables state, depending on actual backend
- relevant counters and chain/hook information
- OpenClash-created rules, with secrets and irrelevant volatile counters normalized where practical

**DNS**
- resolver configuration and upstream definitions (redacted)
- listener addresses/ports
- relevant resolver process state
- DNS cache statistics only if safely available

**OpenClash/Mihomo**
- process status and version
- service status
- safe configuration metadata/hash
- selected mode and DNS mode if discoverable without exposing credentials
- configuration reload/start/stop events

**Conntrack**
- summary counters and table utilization
- optionally bounded, filtered connection samples for incident snapshots
- never dump unlimited full conntrack tables every minute

### 7.2 Collection cadence

Initial proposal:

- Lightweight health summary: every 60 seconds.
- Full state snapshot: every 5 minutes.
- Event-triggered snapshot: immediately after detected interface/service/DNS/firewall/route anomalies.
- Full firewall ruleset snapshot: on change or at a lower cadence, not every minute.

P0/P3 must check CPU, flash wear and output size before enabling the schedule.

### 7.3 Change detection

- Normalize nondeterministic fields (timestamps, counters, ordering) where appropriate.
- Compute hashes for stable configuration/state sections.
- Save a new full snapshot on detected material change.
- Save a compact diff/event linking previous and new snapshot IDs.
- Preserve the original full snapshot for audit; never store only the diff.

### 7.4 Secret redaction

Never store or emit:
- proxy subscription URLs/tokens
- passwords, private keys, UUIDs and API secrets
- Wi-Fi PSKs
- authentication cookies or bearer tokens
- full OpenClash profiles if they contain credentials

Snapshot scripts must use allowlisted commands/fields, not indiscriminately archive `uci show`, environment variables or entire configuration directories. Include tests with synthetic secrets to prove redaction.

---

## 8. Event, timestamp and correlation model

### 8.1 Time

- M204 and OpenWrt must use NTP.
- Store event timestamps in UTC RFC3339 with timezone/offset retained where useful.
- Grafana displays in the operator's chosen local timezone.
- Preserve packet timestamps from PCAP; record capture clock source and clock synchronization status.
- P0 verifies clock offset between M204 and OpenWrt.
- If clock quality is unknown, mark it; do not pretend timestamps are exact.

### 8.2 Event schema

Suggested event envelope:

```json
{
  "schema_version": 1,
  "event_id": "UUID",
  "occurred_at": "RFC3339 timestamp",
  "observed_at": "RFC3339 timestamp",
  "source_device": "immortalwrt",
  "component": "openclash",
  "event_type": "service_state_change",
  "severity": "warning",
  "summary": "Mihomo process exited",
  "interface": null,
  "correlation_window": {
    "start": "RFC3339 timestamp",
    "end": "RFC3339 timestamp"
  },
  "related_snapshot_ids": [],
  "related_pcap_ids": [],
  "attributes": {}
}
```

An event ID is generated by ANO's event/ingest layer; original syslog lines and PCAP packets do not inherently share it. Correlation uses source, timestamps, interfaces, tuple metadata and explicit artifact references.

### 8.3 PCAP manifest

Each archived PCAP must have a manifest containing:

- schema version
- capture ID
- source device
- interface
- capture profile/filter identifier (not an arbitrary untrusted command string)
- start/end timestamps
- snaplen
- file size
- SHA-256
- tcpdump version
- packet count if available
- dropped-packet count if available
- transfer/verification timestamps
- archive path
- pin/retention status

### 8.4 Snapshot manifest

Each snapshot must include:

- snapshot ID
- source device
- captured_at
- trigger (scheduled, interface event, DNS anomaly, service event, manual)
- collector version
- snapshot schema version
- per-section status (ok, unavailable, redacted, failed)
- checksums
- links to related events and PCAP intervals

Unknown or unavailable values must remain explicit; do not replace them with guessed values.

---

## 9. M204 deployment and storage

### 9.1 Compose services

Initial service set:

1. `alloy`
2. `loki`
3. `grafana`
4. `pcap-ingest` (small dedicated receiver/archiver; implementation language follows repository conventions)
5. `snapshot-ingest` (may share the archiver process if separation is unnecessary)

Do not split into microservices without a concrete reason. A single small ingestion/archival process may own PCAP and snapshot intake while keeping schemas and modules separated.

### 9.2 Port policy

Candidate ports, to be finalized after P0 and checked for conflicts:

- Grafana: TCP 3000, management access only.
- Loki: TCP 3100, Compose-internal only.
- Alloy Syslog: candidate TCP/UDP 5514, whichever verified source transport requires.
- Alloy UI/metrics: loopback or internal only.
- PCAP/snapshot ingest: dedicated management-only port or SSH/SFTP drop location; choose the simplest secure transport.

Do not expose any port to WAN or public Cloudflare tunnels.

### 9.3 Storage layout

Use configurable paths:

- Loki data: durable local or Avalon path selected after filesystem/capacity assessment.
- Grafana state: durable path.
- PCAP archive: Avalon direct mount.
- Snapshot archive: Avalon direct mount.
- Ingest staging/temporary files: M204 local disk where possible, then atomic move to Avalon if same-filesystem constraints permit; otherwise copy/verify/rename carefully.
- Secrets: protected runtime-only configuration outside Git.

The user confirms Avalon is directly mounted on M204. This reduces network-filesystem failure modes but does not eliminate mount disappearance, disk-full, filesystem or device failure. Add mount-health checks and fail closed for archival writes when the expected mount is absent; never silently write a large archive into the macOS root filesystem because a mount path disappeared.

### 9.4 Capacity planning

Before selecting final retention, measure:
- daily log ingestion (bytes/day)
- PCAP bytes/minute by interface/profile at quiet and peak periods
- snapshot size and cadence
- Avalon free space and backup policy
- M204 local staging capacity
- OpenWrt RAM and writable storage

Initial planning ceilings (not commitments):
- Loki logs: 10 GiB budget.
- PCAP archive: 20 GiB budget.
- Snapshots/manifests/config: 2 GiB budget.
- Temporary staging/backup reserve: 5 GiB budget.

Retention must be quota-aware and configurable. Keep headroom for existing HomeLab workloads.

---

## 10. Security and privacy

- All management traffic stays on the private management network.
- Restrict Syslog receiver source to the OpenWrt address.
- Restrict SSH/SFTP keys to a dedicated ingest account and a constrained destination where practical.
- Prefer write-only/drop-box semantics for router uploads; router should not receive broad M204 filesystem access.
- Use atomic file promotion and checksum validation.
- Grafana admin credentials are secrets and must not be committed.
- Loki has no public listener.
- Do not mount the Docker socket into any ANO container.
- Use non-root containers where supported; document unavoidable capabilities.
- PCAP and snapshots are sensitive. Restrict permissions and do not expose download links publicly.
- Encrypt backups and confirm whether Avalon itself is encrypted.
- No raw packet data, logs, snapshots, secrets or runtime data in Git.
- Provide a documented purge process for sensitive captures.
- Avoid collecting full payloads by default; use bounded header-only captures and explicit incident windows.
- Redact secrets in logs and snapshots before persistence, not merely in Grafana display.

---

## 11. Reliability and recovery

### 11.0 Log delivery failure model

- The system must expose the selected log transport's actual guarantee: best-effort datagram, ordered connection delivery, or durable queued/replayable delivery.
- A healthy TCP socket is not proof of durable Loki persistence.
- If logs are queued on OpenWrt, bound the queue by bytes and age, record queue depth and oldest-record age, and expose overflow/drop counters.
- On recovery, replay queued records in a bounded manner so log delivery does not overload the router or Loki.
- Make ingestion tolerant of duplicates; do not promise exactly-once delivery unless a concrete deduplication key and persistence protocol prove it.
- When the queue overflows or source retention expires, emit an explicit loss event/counter where possible and record the estimated loss window.
- The router's packet forwarding must remain independent of log forwarding health.

### 11.1 M204 unavailable

- OpenWrt keeps bounded local logs and PCAP segments.
- Transfer queue remains durable within the router's storage budget.
- Retry with backoff after M204 returns.
- No infinite retry log spam.
- Queue pressure emits a local warning and follows a documented eviction policy.
- Packet forwarding must continue if the capture or transfer process fails.

### 11.2 Avalon unavailable or unmounted

- Verify the expected mount identity before every archive write.
- Stop archival promotion if the mount is absent or wrong.
- Keep a bounded M204 staging queue.
- Never silently create the archive tree on the root filesystem.
- Alerting is out of Phase 1; write a clear local service error and expose it in Grafana when possible.

### 11.3 OpenWrt reboot

- Capture/snapshot services start after required network and storage prerequisites.
- On boot, reconcile queued files and manifests.
- Record boot ID, uptime and clock synchronization.
- Do not delete unverified queued captures.
- Recover from truncated/incomplete current PCAP by quarantining it and recording the reason.

### 11.4 Collector restart

- Loki uses persistent storage.
- Ingest uses idempotent IDs/checksums.
- Partial uploads remain temporary and are never indexed as complete.
- On restart, reconcile staging files, manifests and archive records.
- Retention cleanup must never delete a file still queued or pinned.

---

## 12. Grafana operator experience

Create a small number of high-value dashboards:

### Dashboard A — Home Network Health
- router and collector last-seen
- OpenClash/Mihomo process state
- recent warning/error counts
- DNS failure indicators where logs expose them
- interface state/counters
- capture agent state and dropped packets
- archive queue depth and last successful transfer

### Dashboard B — OpenClash / DNS
- OpenClash lifecycle
- Mihomo errors and restarts
- DNS resolver errors
- log volume by component/severity
- time-linked service/config changes

### Dashboard C — Incident Timeline
- selected time window
- system/OpenClash/kernel logs
- state snapshot IDs around the window
- PCAP files whose capture intervals overlap the window
- links or instructions to open PCAP in Wireshark

### Dashboard D — Observatory Self-Monitoring
- Alloy receiver health
- Loki availability and disk usage
- ingest failures/retries
- Avalon mount health
- PCAP queue depth
- archive quota and retention activity

Do not overbuild dashboards before real data is flowing. Start with useful Explore queries and a minimal health dashboard.

---

## 13. Implementation phases and work breakdown

### P0 — Environment discovery and architecture freeze

**Tasks**

- ANO-001: M204 / OrbStack / Docker environment inventory.
- ANO-002: OpenWrt / OpenClash / tcpdump / interface inventory.
- ANO-003: Avalon mount, filesystem, capacity and backup assessment.
- ANO-004: Network path, firewall, transport and capture-point map.

**Deliverables**

- environment report
- verified network topology
- interface/capture-point matrix
- storage and capacity report
- transport decision record
- final port/path/configuration plan

**Acceptance**

- All runtime paths and interfaces used by implementation are verified.
- Unknowns are explicitly documented.
- No router configuration or running HomeLab service was changed during P0.
- A resource budget is approved before capture is enabled.

### P1 — M204 observability foundation

**Tasks**

- ANO-005: Compose project and isolated network.
- ANO-006: Grafana provisioning and private access.
- ANO-007: Loki configuration, persistent storage and retention.
- ANO-008: Alloy receiver, parsing, labels and Loki forwarding.

**Acceptance**

- Compose config validates.
- Services start/restart without losing persistent state.
- A synthetic Syslog message reaches Loki and is searchable.
- Listener is restricted to the management network/router source.
- Loki is not publicly exposed.
- Disk usage and retention are observable.
- No existing Lab/Gate/9Router container or network was changed.

### P2 — OpenWrt log and PCAP collection

**Tasks**

- ANO-009: Remote Syslog setup and verified parser.
- ANO-010: OpenClash/Mihomo source integration at safe verbosity.
- ANO-011: bounded tcpdump rotation/supervisor.
- ANO-012: local queue, transfer retries and recovery.

**Acceptance**

- System, kernel, network and OpenClash events are searchable in Loki.
- Test log messages preserve timestamp, source and severity.
- PCAP segments rotate and remain within configured count/byte caps.
- Capture profile documentation accurately distinguishes snaplen-limited capture from strict header-only capture; privacy tests/inspection confirm the actual retained bytes.
- Capture failure does not interrupt packet forwarding.
- M204 offline does not immediately destroy the router-side evidence queue.
- A completed PCAP is not deleted before source-to-destination size and SHA-256 verification (or a documented equivalent integrity protocol) succeeds.
- Captured packets can be opened by Wireshark and show correct timestamps/interface metadata.
- Capture overhead is measured under normal and peak traffic.

### P3 — State snapshots

**Tasks**

- ANO-013: interface and system snapshots.
- ANO-014: IPv4/IPv6 route and policy-rule snapshots.
- ANO-015: firewall and conntrack summaries.
- ANO-016: DNS and OpenClash safe metadata snapshots.

**Acceptance**

- Snapshots are valid against their JSON schemas.
- Scheduled and event-triggered snapshots are distinguishable.
- Material configuration changes create a new snapshot and diff.
- Sensitive values are redacted; tests prove synthetic secrets do not leak.
- Snapshot collection does not cause material router CPU/storage impact.
- Missing commands/fields are represented as unavailable, not guessed.

### P4 — Archive, index and correlation

**Tasks**

- ANO-017: event, time and artifact correlation model.
- ANO-018: archive manifests, checksum validation, deduplication, retention and recovery.

**Acceptance**

- Each PCAP has a validated manifest containing the source-side SHA-256; M204 independently computes and compares the destination SHA-256 and size before marking the artifact verified. Destination-only checksums are insufficient.
- Each snapshot has an ID, timestamp, schema version and checksum.
- Re-uploading the same artifact is idempotent.
- Partial/corrupt files are quarantined and never shown as verified.
- A query by time window can identify overlapping logs, PCAP segments and snapshots.
- Avalon unmount/disk-full simulations do not cause silent writes to the M204 root filesystem.
- Pinned incident evidence survives normal retention cleanup.

### P5 — Integration and operational acceptance

**Current progress (2026-12-01):** The bounded Mihomo route-event sampler is deployed and its health/traffic summaries are reaching Loki. The user reported no devices were in use; the live API nevertheless showed non-target active connections, while the configured gaming target remained at zero. No PUBG chain was observed. An all-ANO-container outage/recovery, physical Avalon unmount/fail-closed check and live Avalon retention sweep now pass. Full-M204 host/network outage, natural peak traffic, client-traffic recovery and Loki's 14-day compactor expiry remain unverified. See [P5 live acceptance](../.agent/tasks/network-observatory/ANO-019-candidate-live-acceptance.md) and [route sampler](../.agent/tasks/network-observatory/ANO-020-route-event-sampler.md).

**Test scenarios**

1. OpenClash/Mihomo process stop and restart.
2. DNS query failure or resolver restart.
3. Route/interface state change.
4. TCP connection failure/reset/retransmission in a controlled test.
5. M204 offline while router continues collecting.
6. Avalon unavailable/unmounted.
7. OpenWrt reboot with queued artifacts.
8. Collector/Loki restart.
9. Disk pressure and retention cleanup.
10. Synthetic secret redaction test.

**Acceptance**

- Evidence can be retrieved for every controlled test.
- The time window aligns across logs, PCAP and snapshots within measured clock offset.
- No test causes household routing to depend on ANO.
- No unbounded queue/disk growth occurs.
- Recovery and operator runbooks are complete.
- Remaining gaps are documented; do not claim complete if any critical acceptance is untested.

---

## 14. Initial task definitions

Each task must have its own focused implementation notes under `.agent/tasks/network-observatory/`.

| ID | Task | Depends on | Risk |
|---|---|---|---|
| ANO-001 | M204/OrbStack inventory | — | Low |
| ANO-002 | OpenWrt/OpenClash/interface inventory | — | Low |
| ANO-003 | Avalon storage assessment | — | Low |
| ANO-004 | Topology and packet-path map | 001–003 | Low |
| ANO-005 | Compose foundation | 001,003,004 | Medium |
| ANO-006 | Grafana provisioning | 005 | Low |
| ANO-007 | Loki storage/retention | 005 | Medium |
| ANO-008 | Alloy Syslog receiver | 005 | Medium |
| ANO-009 | OpenWrt remote log forwarding | 002,008 | Medium |
| ANO-010 | OpenClash/Mihomo log integration | 002,009 | Medium |
| ANO-011 | PCAP rolling capture | 002,004 | High |
| ANO-012 | PCAP transfer/retry queue | 003,011 | High |
| ANO-013 | System/interface snapshots | 002 | Medium |
| ANO-014 | Route/rule snapshots | 002 | Medium |
| ANO-015 | Firewall/conntrack snapshots | 002 | Medium |
| ANO-016 | DNS/OpenClash snapshots | 002 | Medium |
| ANO-017 | Event/time correlation | 009–016 | Medium |
| ANO-018 | Archive/index/retention/recovery | 003,012,013–017 | High |

---

## 15. Operational commands and runbooks

The implementation must document safe operator procedures for:

- checking ANO service health
- searching logs by device/component/time
- finding PCAP files overlapping a time window
- opening a PCAP in Wireshark
- pinning/unpinning incident artifacts
- checking router-side capture queue
- checking M204 ingest/transfer queue
- checking Avalon mount and free space
- pausing/resuming capture safely
- rotating/reloading configuration
- restoring previous OpenWrt collector configuration
- recovering after M204, Avalon or OpenWrt reboot
- securely purging a sensitive capture

All destructive commands must state their scope and require an explicit operator action.

---

## 16. Development workflow and repository constraints

- Work only in the dedicated M204 Codex worktree for branch `codex/network-observatory`.
- Keep the primary main worktree untouched.
- Follow `AGENTS.md`, `docs/ENGINEERING_POLICY.md` and the existing `pnpm devctl` Goal workflow.
- Start the Goal using:
  `pnpm devctl goal start docs/AMADEUS_NETWORK_OBSERVATORY_GOAL.md`
- Implement one narrow task at a time.
- Use focused checks for each task and phase checks at phase boundaries.
- Do not invent a second task tracker or modify global agent instructions for this project.
- Keep runtime data, logs, PCAP, snapshots, credentials and local state outside Git.
- Do not deploy to or alter OpenWrt until P0 is complete and the deployment plan has been reviewed.
- Do not modify Lab, Gate, 9Router, existing notification outbox or existing runtime secrets.
- No automatic deployment or release is implied by this Goal.
- Record evidence and unresolved items in the repository's existing Goal/checkpoint/task mechanisms.

---

## 17. Phase 1 definition of done

Phase 1 is complete only when:

1. OpenWrt logs reach Loki under a documented, tested delivery contract. The contract distinguishes best-effort UDP, connected TCP transport and durable downstream persistence; offline buffering, loss detection and recovery limitations are explicit.
2. OpenClash/Mihomo logs are included without leaking credentials.
3. Rolling PCAP operates within measured router CPU/RAM/storage limits, and its privacy description accurately reflects snaplen behavior and any application bytes retained.
4. PCAP files are transferred and verified end-to-end by comparing source-side and destination-side SHA-256 and size (or an explicitly tested equivalent), then archived on Avalon.
5. State snapshots cover interfaces, IPv4/IPv6 routes, policy rules, firewall, conntrack summary, DNS and OpenClash safe metadata.
6. Logs, PCAP and snapshots can be correlated by a requested time window.
7. Offline buffering and recovery work for M204 and Avalon interruption scenarios.
8. Retention and quotas prevent unbounded disk growth.
9. Grafana provides useful log exploration and incident timeline views.
10. Operational, security, privacy, backup and rollback documentation exists.
11. Controlled acceptance scenarios pass with evidence.
12. Lab, Gate, 9Router and household routing remain independent and unaffected.

**No application-specific probes or Kurisu notification integration are required for this Phase 1 definition of done.**

---

## 18. Immediate next action for Codex

1. Read repository `AGENTS.md`, `docs/ENGINEERING_POLICY.md`, `docs/ARCHITECTURE.md` and this Goal.
2. Inspect the current worktree and branch state; do not overwrite existing user changes.
3. Verify this Goal file is present on the expected branch.
4. Run `pnpm devctl goal start docs/AMADEUS_NETWORK_OBSERVATORY_GOAL.md`.
5. Execute P0 only.
6. Report verified facts, unknowns, risks, recommended capture points, actual storage paths and the proposed deployment plan.
7. Stop before modifying router runtime configuration or starting persistent capture. Await the operator's review of P0 findings before P1/P2 deployment.

**The first Codex session is a discovery and planning session, not a deployment session.**


---

## 19. Review revision — reliability and capture semantics

This revision addresses the three design-review findings raised before P0:

1. **Snaplen is not header-only capture.** The privacy and PCAP sections now explicitly define snaplen as a byte limit, warn that application bytes may be retained, and require protocol-aware tests before using the phrase “header-only.”
2. **PCAP integrity is end-to-end.** The source file must be hashed after closure on OpenWrt; M204 independently hashes the received file and compares both digest and size before promotion. Destination-only re-reading is explicitly not accepted as source-to-destination verification.
3. **Syslog delivery guarantees are explicit.** UDP is best-effort; TCP connection delivery is not proof of durable Loki persistence. P0 must choose and test buffering/replay semantics, bounded queues, overflow/loss accounting and crash recovery. If zero-loss replay cannot be proven, the residual loss window must be documented.

No runtime code, router configuration, deployment or persistent capture has been started by this document revision. P0 remains the next execution phase.
