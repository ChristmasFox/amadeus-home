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

For aggregate dashboards, use low-cardinality metrics such as active connections, route decisions and bytes by network, rule type and selected chain; proxy alive/delay; and poll success, observation age and dropped-event counters. Keep destination host, connection ID and client address out of metric labels. If per-client attribution is needed, store a protected structured event in Loki with a local pseudonymous client ID and the matched rule/chain; do not infer the final chain from a fake-IP address alone.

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
