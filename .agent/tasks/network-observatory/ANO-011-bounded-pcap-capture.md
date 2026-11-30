# ANO-011 — Bounded PCAP capture

**Phase:** P2
**Status:** Candidate live; normal and bounded synthetic high-rate overhead measured.

Capture runs on `br-lan` with snaplen 96, five-minute/6 MiB rotation targets, a per-file hard cap and oldest-first queue eviction. A real archived segment was parsed by Wireshark/TShark: 24,251 records with timestamps inside the manifest interval. A 60-second normal-load sample measured tcpdump at approximately 0.00% CPU. A bounded 32 MiB transfer completed in 1.486 seconds (about 190 Mb/s); its verified PCAP contained 31,777 controlled-flow frames, tcpdump used about 0.01 CPU seconds (0.67%), MemAvailable fell by 4.6 MiB and the closed segment reported zero kernel drops. Natural household peak traffic remains unmeasured.

Snaplen is a byte limit and can retain application bytes. PCAP is sensitive. See [architecture](../../../infra/network-observatory/docs/architecture.md) and [acceptance evidence](../../../infra/network-observatory/docs/acceptance.md).
