# ANO-001 — M204 / OrbStack inventory

**Checked:** 2026-11-30 (read-only)
**Goal revision:** `ef61c3af762c`
**Status:** Discovery recorded; sizing remains provisional until peak-period measurements.

## Verified

- Host: Mac mini `Mac18,5`, arm64, macOS 27.2.1, 24 GiB RAM. Host is connected by Ethernet on `en0`; its default route is the primary home router.
- Host memory pressure showed 45% system-wide free and about 1.5 GiB swap in use during inspection. Avoid starting heavyweight observability containers on macOS itself.
- OrbStack machine `nyannyan` is running Ubuntu 24.04 arm64. Its Docker engine reports 8 GiB memory and 11 CPUs; at inspection it had about 4.2 GiB available and 93 GiB free on its root filesystem.
- Long-lived HomeLab containers are already running on that machine. The larger observed container consumers were OpenClaw and Immich server; do not infer ANO capacity from idle host capacity alone.
- Docker context `orbstack` is selected. Use `orb -m nyannyan -u root ...` when inspecting the CasaOS runtime; the host's default Docker CLI could not access its socket directly. `nyannyan` is the running CasaOS machine; `orb info example-node` reports no such machine. The repository host-profile loader defaults to `community` because no local `infra/host-profile.env` is present. Deploy this Goal with an explicit `nyannyan` target and do not alter the shared host profile.
- Candidate host ports 3000, 3100, 5514 and 8443 had no listener at inspection. Recheck during deployment. Existing published Docker ports on `nyannyan` are reachable on the Mac LAN address; macOS Application Firewall is disabled, so ANO must use authenticated ingress and keep Grafana on loopback.
- Host clock check against `time.apple.com` differed by about 5 ms in one sample. This is not a continuing synchronization guarantee.

## Open items

- Measure normal and peak CPU/memory use before selecting Loki retention and container limits.
- Confirm whether the OrbStack VM has a backup policy and how the observability data volumes will be included.
- Recheck ports immediately before deployment and confirm host/VM firewall behavior for a private listener.
