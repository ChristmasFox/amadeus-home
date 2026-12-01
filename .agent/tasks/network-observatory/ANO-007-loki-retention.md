# ANO-007 — Loki storage and retention

**Phase:** P1
**Status:** Complete for P1 candidate deployment.

Loki uses single-node TSDB v13 with filesystem storage, local persistent data, 14-day retention, compactor deletion, bounded ingestion rate and no public listener. The collector reads the Loki data directory read-only using a supplementary group and emits bounded self-health records, allowing Grafana to display actual Loki data bytes alongside archive quota use. The observed Loki directory was 144 KiB during P1 verification; the value remained queryable after service restart.

The 14-day compactor policy is configured and the storage/persistence panel is live. A 14-day age-expiry simulation was not performed in P1; retention cleanup and disk-pressure scenarios remain for P5 operational acceptance.
