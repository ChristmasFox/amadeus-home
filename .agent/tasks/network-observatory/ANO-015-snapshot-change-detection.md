# ANO-015 — Snapshot change detection

**Phase:** P3
**Status:** Stable-state signatures verified with consecutive live snapshots.

Snapshot records retain measurements and counters. Change-detection hashes normalize or exclude volatile counters, uptime, load, conntrack occupancy and process IDs. M204 writes a compact section-name-only diff and retains the full source snapshot.

The router update now adds the previous snapshot ID and prior state hash. One scheduled baseline and two manual snapshots were archived with linked IDs; both consecutive diffs reported `unchanged` and no changed sections. Changed-section classification is covered by unit tests; no live router configuration was altered solely to force a diff.
