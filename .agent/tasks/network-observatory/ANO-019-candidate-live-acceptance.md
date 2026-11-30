# ANO-019 — Candidate live acceptance

**Phase:** P5
**Status:** Candidate deployed; critical acceptance gaps remain.

The isolated M204 stack and ImmortalWrt capture/transfer services are running. Collector health and router-to-archive evidence flow are verified. A graceful capture stop/restart produced and archived a shutdown segment, with exactly one capture process after restart. No routing, firewall, DHCP or DNS policy was changed. Existing Lab, Gate and 9Router services were not modified.

A controlled `.invalid` DNS lookup returned NXDOMAIN; a separate direct query to a reserved test resolver timed out. Their test markers appeared in Loki. The `.invalid` query is a negative answer rather than a resolver outage test; the timeout was router-originated and did not appear in the `br-lan` PCAP. Wireshark/TShark found one SYN and one RST for the selected controlled TCP test port in its matching archived segment.

Core lifecycle, DNS timeout, isolated route change, controlled TCP failure, M204 collector outage/recovery and synthetic high-rate capture are now exercised. Router reboot with queued evidence, Avalon unavailability/disk-full, resolver restart, interface flap and full household recovery remain untested. Do not mark the overall Goal complete until critical controlled scenarios pass or their risk and remaining limits are explicitly accepted. See [acceptance evidence](../../../infra/network-observatory/docs/acceptance.md).
