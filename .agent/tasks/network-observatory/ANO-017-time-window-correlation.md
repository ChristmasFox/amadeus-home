# ANO-017 — Time-window correlation

**Phase:** P4
**Status:** Candidate query verified after snapshot update.

The collector accepts timezone-aware UTC windows and returns overlapping PCAP manifests, snapshots, diff paths where present, and a Loki selector with nanosecond time bounds. A query over a real archived window found two verified PCAP segments and three snapshots.

The post-update window returned one verified shutdown PCAP, three verified snapshots and their diff paths, plus Loki query/time bounds. A Loki query over that same range returned 102 log lines in two streams without printing log contents.

A route-change window returned one overlapping PCAP, three snapshots/diffs and three route-test Loki markers. All three markers remained queryable after independent Loki and collector restarts; the collector health endpoint reported `ok` with the archive marker valid.
