# Candidate acceptance evidence

**State:** Candidate is live on M204 and ImmortalWrt. Phase acceptance still has documented gaps; do not describe this as the complete Phase 1 definition of done.

## Verified

- Compose validates; Loki, Alloy, Grafana and collector run independently of Lab/Gate. Published UI/ingest ports are loopback-only and Loki is internal.
- Router Syslog traverses the M204 source-filtering relay; actual system messages and synthetic severity/source fixtures were searchable in Loki.
- A real `br-lan` PCAP was SHA-256/size verified and archived. Wireshark/TShark decoded 24,251 packet records; the first and last packet timestamps fell within the manifest's capture interval.
- During a deliberate collector stop, a closed PCAP and snapshot remained queued on ImmortalWrt. After collector recovery, both were accepted with verified responses and removed from the source queue.
- A controlled capture-service stop closed and validated a 43,964-byte PCAP with `stop_reason=shutdown`; M204 verified and archived it. Restart restored a single capture loop/tcpdump. Upgrade handling also reaps only ANO-owned `.pcap.open` and OpenClash-tail processes; interrupted legacy segments are quarantined.
- An OpenClash lifecycle check exercised stop/start and observed one core process while active. A real warning/error-level entry reached Loki, and all lifecycle markers were searchable. Snapshot detection now recognizes the installed `clash_meta` executable and its live snapshot reports the core running. The service was returned to its pre-check UCI, policy-route and firewall state and is running with one core process.
- A Loki range query over a correlated incident window returned 102 lines across two streams without printing any log contents.
- A controlled `.invalid` lookup returned NXDOMAIN and an unused local TCP port refused one connection. Loki contained both test markers; TShark found one SYN and one RST for the controlled port in the matching verified PCAP. This does not simulate resolver outage/restart.
- A separate direct DNS query to a reserved test resolver timed out and its start/result markers were searchable in Loki. This router-originated query did not appear in the `br-lan` PCAP, so it does not validate client transit DNS capture.
- A blackhole route in an otherwise empty, unreferenced test table changed only the `routes_v4` snapshot diff. Removing it returned the state hash to the baseline; the main route and policy rules remained unchanged.
- Time-window lookup returns overlapping PCAPs, snapshots and Loki time bounds. A PCAP pin wrote a 30-day expiry; unpin restored ordinary retention.
- Three post-update snapshots passed structure/base64 checks and source/archive manifest integrity checks. Two consecutive snapshots linked by prior ID produced `unchanged` section-only diffs; time-window lookup returned those diff paths.
- A controlled blackhole route in an unused, unreferenced table changed only the `routes_v4` diff. Removing it restored the baseline state hash; the main route and existing policy rules stayed unchanged. After nftables handle normalization, consecutive live snapshots again reported `unchanged`. A manual snapshot took 0.10 seconds elapsed, 0.07 seconds user CPU and produced a 117,500-byte envelope.
- After independent Loki and collector restarts, the collector returned healthy with its archive marker valid; a Loki range query still returned all three route-test marker lines.
- After deploying the archive `ENOSPC` cleanup fix, only the collector image was rebuilt and recreated. Compose showed all four ANO services running; the collector health endpoint returned `ok` with a valid archive marker, and all three route-test markers remained queryable.
- The OpenWrt reboot scenario was exercised with one dedicated manual snapshot queued and transfer/snapshot loops stopped. The queued test snapshot disappeared on reboot, as expected for the current `/tmp` queues; it had no archive manifest. No closed production PCAP was pending. SSH returned in about 15 seconds; the main next hop and a public IP were reachable, and a router-originated DNS lookup succeeded. OpenClash and the ANO capture/transfer/snapshot/log loops resumed, with one core and exactly one tcpdump process. A post-boot PCAP and snapshot were verified in Avalon, and pre/post reboot test markers were both queryable in Loki. This checks router and collector recovery, not client transit DNS.
- Re-uploading an existing PCAP ID with identical content returned a verified duplicate response and left the single archive artifact intact.
- Archive failure-path unit coverage simulates a missing archive marker and `ENOSPC` during PCAP copy and atomic snapshot writes. The missing-marker status degrades, partial files are cleaned up, and no final archive artifact is promoted. These isolated simulations do not fill or unmount the physical Avalon volume.
- Synthetic secret-redaction and retention tests pass. Collector/host-relay unit tests: 14 passed. Shell syntax, Python compilation, JSON syntax and `git diff --check` pass.
- A 60-second normal-load sample measured tcpdump CPU at approximately 0.00%; MemAvailable changed by less than 1 MiB. This is a low-load sample, not a peak measurement.
- A bounded 32 MiB transfer over `br-lan` was received in 1.486 seconds (about 190 Mb/s). Its PCAP was verified and readable; TShark found 31,777 frames for the controlled flow. tcpdump used about 0.01 CPU seconds over 1.49 seconds (0.67%); MemAvailable fell by 4.6 MiB, and the closed segment reported zero kernel drops. This is a synthetic high-rate sample, not a natural household peak.
- Current UTM sizing remains 2 vCPU / 1 GiB RAM. Recent router observation showed about 740 MiB MemAvailable, about 455 MiB free in `/tmp`, and about 109 MiB free overlay.

## Gaps before full Phase 1 acceptance

- Natural household peak traffic has not been observed. The normal sample and bounded synthetic high-rate sample provide an initial overhead measurement, but the peak budget should be revisited after representative live traffic.
- No client roster or currently-online device is required. Scope is all traffic that passes through ImmortalWrt; traffic using the main router bypasses this capture path. Live topology inspection found one router interface (`eth0`) in `br-lan`, with the default route also using `br-lan`, which is the configured all-packets capture point.
- A physical Avalon unmount/ENOSPC event, interface flap and full household client-traffic recovery have not been exercised. The missing-marker and mocked `ENOSPC` paths are unit simulations only. Route snapshot change/restore was tested in an isolated table. The TCP test covered one controlled connection refusal, not arbitrary retransmission behavior. Do not induce additional disruptive household tests without a planned window.
- The router queue is volatile. The reboot test confirmed that a queued snapshot is lost across restart; the disposable test artifact was intentionally not promoted. UDP Syslog has no replay or durable receipt proof.
- Avalon backup/encryption status remains unknown.

Candidate status means the bounded collector is running and producing verifiable evidence. It does not close the open operational acceptance items above.
