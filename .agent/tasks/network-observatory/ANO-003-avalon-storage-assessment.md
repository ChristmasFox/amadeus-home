# ANO-003 — Avalon storage assessment

**Checked:** 2026-11-30 (read-only)
**Goal revision:** `ef61c3af762c`
**Status:** Capacity known; backup protection is not confirmed.

## Verified

- Avalon is directly attached to M204 over USB and mounted locally as APFS. It was not encrypted at inspection.
- About 966 GiB was free. Inode availability was ample.
- The OrbStack `nyannyan` machine can see the mounted volume at `/Volumes/Avalon`; the mount appeared as `fuseblk` inside the VM. Its own root filesystem had about 93 GiB free.
- `tmutil destinationinfo` reported no Time Machine destinations. Other backup tools or off-device copies were not assessed.
- No archive directory was created and no write test was performed.

## Planning constraints

- Treat PCAP and snapshots as sensitive. Before archive deployment, choose a backup/encryption plan and verify it independently; current Avalon encryption and Time Machine backup are absent.
- Check the mounted volume identity before archive writes and fail closed when absent. Recheck mount state from the actual runtime that will write files.
- The Goal's proposed `<Avalon mount>/Amadeus/network-observatory/` layout remains a proposal; do not create it until the archive implementation is ready.
- Keep ingest staging on the OrbStack filesystem where practical, then verify and promote on the archive filesystem. Do not assume cross-filesystem rename is atomic.
