# ANO-011 — Bounded PCAP capture

**Phase:** P2
**Status:** Candidate live; peak overhead remains unmeasured.

Capture runs on `br-lan` with snaplen 96, five-minute/6 MiB rotation targets, a per-file hard cap and oldest-first queue eviction. A real archived segment was parsed by Wireshark/TShark: 24,251 records with timestamps inside the manifest interval. A 60-second normal-load sample measured tcpdump at approximately 0.00% CPU; this is not a peak-period measurement.

Snaplen is a byte limit and can retain application bytes. PCAP is sensitive. See [architecture](../../../infra/network-observatory/docs/architecture.md) and [acceptance evidence](../../../infra/network-observatory/docs/acceptance.md).
