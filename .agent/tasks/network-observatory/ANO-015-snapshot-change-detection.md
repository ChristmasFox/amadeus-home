# ANO-015 — Snapshot change detection

**Phase:** P3
**Status:** Stable-state signatures and live route change/restore verified.

Snapshot records retain measurements and counters. Change-detection hashes normalize or exclude volatile counters, uptime, load, conntrack occupancy, process IDs and nftables rule handles. M204 writes a compact section-name-only diff and retains the full source snapshot.

The router update adds the previous snapshot ID and prior state hash and identifies the active OpenClash core process by supported process names. A live route added to an unused table changed only `routes_v4`; removal restored the baseline state hash. After nftables handle normalization, consecutive live snapshots reported `unchanged`. Changed-section classification is covered by unit tests.
