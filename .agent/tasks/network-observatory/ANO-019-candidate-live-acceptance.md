# ANO-019 — Candidate live acceptance

**Phase:** P5
**Status:** Candidate deployed; controlled reboot recovery verified; operational residuals remain.

The isolated M204 stack and ImmortalWrt capture/transfer services are running. Collector health and router-to-archive evidence flow are verified. A graceful capture stop/restart produced and archived a shutdown segment, with exactly one capture process after restart. No routing, firewall, DHCP or DNS policy was changed. Existing Lab, Gate and 9Router services were not modified.

Loki and the collector were restarted independently after route-change evidence was ingested. The collector returned healthy with the archive marker valid, and all three route-test markers remained queryable. Traffic scope is all traffic passing through ImmortalWrt; no online client inventory is required, and traffic routed directly by the main router is outside this capture path.

The latest archive-write failure fix was deployed by rebuilding and recreating only the collector. Compose reports all four ANO services running; collector `/healthz` reports `ok` with the archive marker valid, and all three route-test markers remain queryable in Loki.

The OpenWrt reboot scenario was exercised with one dedicated manual snapshot queued while transfer and scheduled snapshot loops were stopped. The queued test snapshot disappeared on reboot and was not archived, confirming the documented `/tmp` queue-loss behavior; no closed production PCAP was pending. SSH returned in about 15 seconds. The main next hop and a public IP were reachable, and a router-originated DNS lookup succeeded. OpenClash, its core, one tcpdump process and all ANO loops resumed. A post-boot PCAP and snapshot were verified in Avalon, and Loki retained both the pre- and post-reboot test markers. This verifies router/collector recovery, not client transit DNS or full household client traffic.

A controlled `.invalid` DNS lookup returned NXDOMAIN; a separate direct query to a reserved test resolver timed out. Their test markers appeared in Loki. The `.invalid` query is a negative answer rather than a resolver outage test; the timeout was router-originated and did not appear in the `br-lan` PCAP. Wireshark/TShark found one SYN and one RST for the selected controlled TCP test port in its matching archived segment.

Core lifecycle, DNS failure/recovery, isolated route change, controlled TCP failure, M204 collector outage/recovery, Loki/collector restart, synthetic high-rate capture and router reboot recovery are now exercised. Router queue loss across reboot is confirmed. Physical Avalon unavailability/ENOSPC, interface flap and full household client-traffic recovery remain untested; archive failure paths have unit-level simulations only. Do not claim full Phase 1 acceptance while critical operational limits remain. See [acceptance evidence](../../../infra/network-observatory/docs/acceptance.md).
