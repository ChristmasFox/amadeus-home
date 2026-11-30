# ANO-019 — Candidate live acceptance

**Phase:** P5
**Status:** Candidate deployed; critical acceptance gaps remain.

The isolated M204 stack and ImmortalWrt capture/transfer services are running. Collector health and router-to-archive evidence flow are verified. A graceful capture stop/restart produced and archived a shutdown segment, with exactly one capture process after restart. No routing, firewall, DHCP or DNS policy was changed. Existing Lab, Gate and 9Router services were not modified.

Loki and the collector were restarted independently after route-change evidence was ingested. The collector returned healthy with the archive marker valid, and all three route-test markers remained queryable. Traffic scope is all traffic passing through ImmortalWrt; no online client inventory is required, and traffic routed directly by the main router is outside this capture path.

The latest archive-write failure fix was deployed by rebuilding and recreating only the collector. Compose reports all four ANO services running; collector `/healthz` reports `ok` with the archive marker valid, and all three route-test markers remain queryable in Loki.

A controlled `.invalid` DNS lookup returned NXDOMAIN; a separate direct query to a reserved test resolver timed out. Their test markers appeared in Loki. The `.invalid` query is a negative answer rather than a resolver outage test; the timeout was router-originated and did not appear in the `br-lan` PCAP. Wireshark/TShark found one SYN and one RST for the selected controlled TCP test port in its matching archived segment.

Core lifecycle, DNS timeout, isolated route change, controlled TCP failure, M204 collector outage/recovery, Loki/collector restart and synthetic high-rate capture are now exercised. Router reboot with queued evidence, physical Avalon unavailability/ENOSPC, interface flap and full household recovery remain untested; archive failure paths have unit-level simulations only. Do not mark the overall Goal complete until critical controlled scenarios pass or their risk and remaining limits are explicitly accepted. See [acceptance evidence](../../../infra/network-observatory/docs/acceptance.md).
