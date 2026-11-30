# ANO-005 — M204 Compose foundation

**Phase:** P1
**Status:** Complete for P1 candidate deployment.

## Design

- CasaOS runtime target: `nyannyan`; isolated project `amadeus-network-observatory`.
- `ano_internal` carries service-to-service traffic. Dedicated `ano_ingress` is attached to services that need OrbStack's host proxy; every published service port is bound to host loopback only.
- Loki, Alloy, Grafana and collector use pinned official image tags or a local image. Each container has bounded memory/CPU, bounded Docker logs, dropped capabilities and no Docker socket.
- PCAP/snapshot writes go to the Avalon path and require a volume identity marker. Loki/Grafana/Alloy data use the local ANO data directory. Runtime secrets and addresses remain outside Git.
- Grafana is TLS-authenticated and loopback-published. Alloy and collector loopback ports are backend targets for the native M204 source-filtering relay. Loki has no published host port.

## Checks

- On `nyannyan`, Compose validation, all four service health states, the collector marker check and Grafana `/api/health` passed. Loki/Alloy/collector/Grafana were restarted; a previously ingested synthetic router log remained queryable afterward.
- Published ports were checked: Grafana TCP 3000, Alloy UDP 15514/15515 and collector TCP 18444 are bound to `127.0.0.1`; Loki TCP 3100 is Compose-internal only.
- The existing Lab/Gate/9Router services and networks were not changed.

## Open deployment check

OrbStack rewrites the source address at the container boundary. The native M204 LaunchAgent therefore performs exact-router-source checks on UDP 5514 and TCP 8443 before proxying; TLS remains end-to-end to the collector, which requires the bearer token.
