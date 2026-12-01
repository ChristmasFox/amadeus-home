# Storage, queues and retention

| Data | Location | Bound / retention | Restart or outage behavior |
|---|---|---|---|
| Loki logs | `/DATA/AppData/network-observatory/loki` | 14 days; container logs capped | Survives container restart; router Syslog is UDP best-effort |
| Router PCAP queue | `/tmp/ano/queue` on ImmortalWrt | 200 MiB total; 24 MiB hard cap per active file | RAM-backed and lost on router reboot; oldest closed files drop first under queue pressure |
| Router snapshot queue | `/tmp/ano/snapshot-queue` | 16 MiB total; each snapshot max 2 MiB | RAM-backed and lost on router reboot |
| PCAP archive | Avalon `Amadeus/network-observatory/pcap` | 20 GiB; ordinary 7 days, pinned 30 days | Collector fails closed if archive identity marker is missing or mismatched |
| Snapshot archive | Avalon `Amadeus/network-observatory/snapshots` | 2 GiB; 30 days | Same marker check; section diff indexes expire with their snapshots |
| Quarantine | Avalon `Amadeus/network-observatory/quarantine` | 512 MiB; entries older than 3 days removed | Corrupt or partial uploads are never marked verified |

The router runs at 1 GiB RAM and `/tmp` is volatile. Recheck headroom before changing limits. Queue caps are safety limits, not a guaranteed outage duration. A full router reboot loses queued PCAPs and snapshots.

The collector computes SHA-256 and size on the source upload, checks them against the router-supplied values, independently verifies the archived copy, and writes a verified manifest only after archive promotion. Re-upload of an identical capture ID/content is idempotent. A conflicting artifact is rejected/quarantined.

Avalon is not confirmed backed up or encrypted. No retention setting creates a second copy.
