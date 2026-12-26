# Storage, queues and retention

| Data | Location | Bound / retention | Restart or outage behavior |
|---|---|---|---|
| Loki logs | `/DATA/AppData/network-observatory/loki` | 14 days; container logs capped | Survives container restart; router Syslog is UDP best-effort |
| Router PCAP queue | `/tmp/ano/queue` on ImmortalWrt | 200 MiB total; 24 MiB hard cap per active file | RAM-backed and lost on router reboot; oldest closed files drop first under queue pressure |
| Router snapshot queue | `/tmp/ano/snapshot-queue` | 16 MiB total; each snapshot max 2 MiB | RAM-backed and lost on router reboot |
| Pending uploads | OrbStack SSD under `/DATA/AppData/network-observatory/state/pending` | 8 GiB combined, with 8 GiB free space reserved | Persistent across container restarts. Refuses new files at the limit. |
| PCAP archive | Avalon `Amadeus/network-observatory/pcap` | 20 GiB; ordinary 7 days, pinned 30 days | Archive batch stops if archive identity marker is missing or mismatched |
| Snapshot archive | Avalon `Amadeus/network-observatory/snapshots` | 2 GiB; 30 days | Same marker check; section diff indexes expire with their snapshots |
| Quarantine | OrbStack SSD under `state/quarantine` | 512 MiB; entries older than 3 days removed | Corrupt or partial uploads are never marked verified |

The router runs at 1 GiB RAM and `/tmp` is volatile. Recheck headroom before changing limits. Queue caps are safety limits, not a guaranteed outage duration. A full router reboot loses queued PCAPs and snapshots.

The collector checks the upload size and SHA-256, redacts snapshots, verifies the staged bytes and commits metadata to `state/catalog.sqlite` before acknowledging receipt. An acknowledged upload can reside solely on the SSD until the next batch. Keep the database with its queue. An identical retry is idempotent. A conflicting ID is rejected.

The first start imports Avalon manifests once. Subsequent starts reuse the SSD catalog. A persistent daily slot schedules one batch at 03:00 Asia/Shanghai, including one catch-up on a missed start. The collector verifies the volume identity, content and metadata before removing each staged copy. It calculates retention from the catalog and checks the on-disk manifest before deleting expired files. Files arriving during the batch can wait until tomorrow. Archived quotas apply during the daily sweep. The queue has its own bound.

Health checks reflect SSD readiness. Authenticated `/v1/status` and Loki include `pending_pcap_bytes`, `pending_snapshot_bytes`, `archive_result`, `last_archive_check` and `last_archive_success`. The archive marker reflects the most recent batch check. Time-window results use `storage` to distinguish paths relative to `/state/pending` and `/archive`. Manual pin changes on archived files access Avalon directly.

Avalon is not confirmed backed up or encrypted. No retention setting creates a second copy.
