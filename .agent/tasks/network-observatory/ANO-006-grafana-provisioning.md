# ANO-006 — Grafana provisioning and private access

**Phase:** P1
**Status:** Complete for P1 candidate deployment.

Grafana provisions the internal Loki data source and the `ANO — Home Network` dashboard with router logs, warning/error-like records, PCAP/snapshot archive bytes, Loki data bytes and accepted Syslog counts. Admin password and TLS private key are runtime secrets mounted from outside Git. Anonymous access and sign-up are disabled. Runtime checks returned `/api/health` OK and dashboard UID `ano-home-network`; the host listener is loopback-only.

The dashboard is intentionally small. PCAP and snapshots are still found through the selected Grafana time window plus archive manifests; there is no PCAP download endpoint.
