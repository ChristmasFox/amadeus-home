# Troubleshooting

## Candidate health

On the OrbStack `nyannyan` machine:

```sh
docker compose --env-file /DATA/AppData/network-observatory/runtime.env \
  -f /var/lib/casaos/apps/network-observatory/compose.yaml ps
```

Check collector `/healthz` from its container and Grafana `/api/health` on the M204 loopback endpoint. Check the host relay LaunchAgent status and its bounded logs if router traffic is not reaching Alloy or the collector.

## Log search

In Grafana Explore, start with `{device="immortalwrt"}` and restrict the time range. Add `component` and `severity` filters as needed. Syslog is UDP; absence of a message during a receiver outage does not prove that the router emitted no event.

## OpenClash route decisions

The candidate runs Mihomo at `warning` level. That level omits ordinary informational output. The ANO forwarder tails only new lines from `/tmp/openclash.log`, accepts Info/Warning/Error, drops Debug, and caps forwarding at 120 messages per minute. Raising the level to `info` may add operational messages, but does not provide a durable per-flow route record; do not use global Debug logging as the route audit.

For a live route decision, use the authenticated Mihomo `GET /connections` API. Each active connection can include `metadata`, `rule`, `rulePayload`, `chains`, `providerChains`, `start`, and byte counters. The list is ephemeral: poll or stream it while the target flow is active, and detect new/closed connection IDs to write bounded route events. `/rules` may expose aggregate rule hit counts; `/traffic` is core-wide; `/proxies` exposes proxy health and delay history. The controller has no Prometheus `/metrics` endpoint in this candidate; the local authenticated probe returned 404. Keep its secret out of logs and repositories. The listener is wildcard-bound and was reachable from M204 with authentication required, so check firewall scope before adding a poller.

For route visibility, the controller's authenticated `/connections` endpoint (or WebSocket) is the source of truth: each active record exposes connection metadata, byte counters, `start`, `rule`, `rulePayload`, `chains` and `providerChains`. These records are transient. Sample while the flow is alive, emit one structured event when a connection is first observed, then emit byte-counter deltas from subsequent samples. On disappearance, record the last observed totals and mark the unsampled final interval as unknown. A one-second WebSocket interval is a reasonable starting point for a bounded sampler; measure router CPU/memory and missed short-lived connections before making it permanent. Keep the controller credential on ImmortalWrt and review firewall scope before any remote poller is introduced.

The candidate has no Prometheus `/metrics` endpoint or Prometheus service. Start with structured route events in the existing Loki path and derive dashboard counts there. Suggested signals are:

| Signal | Meaning | Safe dimensions |
| --- | --- | --- |
| `route_connections_active` | Current active connection count | protocol, outcome (`direct`, `proxy`, `reject`, `other`) |
| `route_connections_started_total` | Newly observed flows by matched rule and final route | protocol, rule type, outcome |
| `route_bytes_total` | Per-flow upload/download byte deltas | direction, protocol, outcome |
| `route_sampler_polls_total`, `route_sampler_last_success_age_seconds`, `route_events_dropped_total` | Sampler health, staleness and bounded-queue loss | result or drop reason |
| `proxy_alive`, `proxy_delay_ms` | Selected proxy health and reported delay from `/proxies` | configured proxy name |
| `client_gateway_rtt_ms`, `client_gateway_jitter_ms`, `client_gateway_packet_loss_ratio` | Client-to-gateway quality during a stutter | probe target only |
| `capture_dropped_packets_total`, `router_queue_bytes` | Capture drops and transfer backlog | capture interface or queue type |

Keep destination host, connection ID, rule payload and client IP out of metric labels. If a specific flow must be correlated, put those values only in a restricted structured Loki event, with a pseudonymous client ID where possible. The exact final chain can be retained in that event; aggregate metrics should classify `DIRECT` versus proxy/reject/other without using destination or flow identifiers as labels. Do not infer the final route from a fake-IP address alone.

For game stutter, router-side PCAP drop counters do not measure client-to-gateway loss. A client-side probe is needed for gateway RTT, jitter and packet loss; correlate it with the live route event and the router interface/capture counters.

## Router queues

Use the local SSH procedure recorded in the host instructions and inspect only queue file names/sizes and ANO service status. Do not dump router configuration, tokens or PCAP packet contents into chat. A `.pcap` remaining in `/tmp/ano/queue` means transfer has not yet received a verified response; `.pcap.open` is the active capture.

## Time-window correlation

Run on the OrbStack guest with UTC RFC3339 timestamps:

```sh
docker compose --env-file /DATA/AppData/network-observatory/runtime.env \
  -f /var/lib/casaos/apps/network-observatory/compose.yaml exec -T collector \
  python3 /app/ano_collector.py --time-window START_UTC END_UTC
```

The result identifies overlapping PCAP manifests, snapshots, and the Loki selector/time bounds. It does not print packet contents.

## Recovery

- Collector restart: leave router queues intact; the transfer loop retries until the receiver responds `verified`.
- Avalon unavailable: collector must fail closed; restore the volume and verify the identity marker before retrying.
- Bad PCAP or digest mismatch: inspect quarantine metadata only, retain the router source until a verified response, and do not mark the artifact verified manually.
- Router candidate rollback: use `scripts/rollback-router-candidate.sh` with the local host environment; verify routing independently afterward.
