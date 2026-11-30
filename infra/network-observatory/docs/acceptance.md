# Candidate acceptance evidence

**State:** Candidate is live on M204 and ImmortalWrt. Phase acceptance still has documented gaps; do not describe this as the complete Phase 1 definition of done.

## Verified

- Compose validates; Loki, Alloy, Grafana and collector run independently of Lab/Gate. Published UI/ingest ports are loopback-only and Loki is internal.
- Router Syslog traverses the M204 source-filtering relay; actual system messages and synthetic severity/source fixtures were searchable in Loki.
- A real `br-lan` PCAP was SHA-256/size verified and archived. Wireshark/TShark decoded 24,251 packet records; the first and last packet timestamps fell within the manifest's capture interval.
- During a deliberate collector stop, a closed PCAP and snapshot remained queued on ImmortalWrt. After collector recovery, both were accepted with verified responses and removed from the source queue.
- A controlled capture-service stop closed and validated a 43,964-byte PCAP with `stop_reason=shutdown`; M204 verified and archived it. Restart restored a single capture loop/tcpdump. Upgrade handling also reaps only ANO-owned `.pcap.open` and OpenClash-tail processes; interrupted legacy segments are quarantined.
- A Loki range query over a correlated incident window returned 102 lines across two streams without printing any log contents.
- A controlled `.invalid` lookup returned NXDOMAIN and an unused local TCP port refused one connection. Loki contained both test markers; TShark found one SYN and one RST for the controlled port in the matching verified PCAP. This does not simulate resolver outage/restart.
- Time-window lookup returns overlapping PCAPs, snapshots and Loki time bounds. A PCAP pin wrote a 30-day expiry; unpin restored ordinary retention.
- Three post-update snapshots passed structure/base64 checks and source/archive manifest integrity checks. Two consecutive snapshots linked by prior ID produced `unchanged` section-only diffs; time-window lookup returned those diff paths.
- Re-uploading an existing PCAP ID with identical content returned a verified duplicate response and left the single archive artifact intact.
- Synthetic secret-redaction and retention tests pass. Collector/host-relay unit tests: 14 passed. Shell syntax, Python compilation, JSON syntax and `git diff --check` pass.
- A 60-second normal-load sample measured tcpdump CPU at approximately 0.00%; MemAvailable changed by less than 1 MiB. This is a low-load sample, not a peak measurement.
- Current UTM sizing remains 2 vCPU / 1 GiB RAM. Recent router observation showed about 740 MiB MemAvailable, about 455 MiB free in `/tmp`, and about 109 MiB free overlay.

## Gaps before full Phase 1 acceptance

- The Mihomo/OpenClash core was stopped during candidate work. The log forwarding/redaction path was exercised synthetically, but actual core warning/error events have not been observed. The candidate does not start or restart OpenClash.
- Peak-period packet rate and capture overhead have not been measured. The one low-load CPU sample is insufficient to set a peak budget.
- A real client whose gateway uses ImmortalWrt was not required for deployment and was not identified; the observed capture proves `br-lan` mechanics and packet readability, not every possible forwarded path.
- DNS resolver outage/restart, route/interface disruption, router reboot with queued artifacts, Avalon unmount/disk-full behavior, and full household recovery scenarios have not all been exercised. The TCP test covered one local connection refusal, not arbitrary retransmission behavior. Do not induce disruptive household tests without a planned window.
- The router queue is volatile. A full router reboot loses queued PCAPs/snapshots. UDP Syslog has no replay or durable receipt proof.
- Avalon backup/encryption status remains unknown.

Candidate status means the bounded collector is running and producing verifiable evidence. It does not close the open operational acceptance items above.
