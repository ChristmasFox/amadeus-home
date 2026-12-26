# Troubleshooting

## Candidate health

On the OrbStack `nyannyan` machine:

```sh
docker compose --env-file /DATA/AppData/network-observatory/runtime.env \
  -f /var/lib/casaos/apps/network-observatory/compose.yaml ps
```

Check collector `/healthz` from its container and Grafana `/api/health` at `https://127.0.0.1:3000`. If LAN access is enabled, also check the `com.amadeus.network-observatory-grafana-lan` LaunchAgent and request the same endpoint at the M204 LAN address. Check the existing host relay LaunchAgent status and its bounded logs if router traffic is not reaching Alloy or the collector.

## Log search

In Grafana Explore, start with `{device="immortalwrt"}` and restrict the time range. Add `component` and `severity` filters as needed. Syslog is UDP; absence of a message during a receiver outage does not prove that the router emitted no event.

## OpenClash route decisions

Mihomo is configured at `warning` level. Its ordinary per-connection decisions are informational messages, so this level records warnings/errors without showing whether a successful flow used `DIRECT` or a proxy node. The ANO forwarder also drops Debug and caps OpenClash log forwarding at 120 messages per minute. Raising global logging to `info` would add noise and still would not make a historical route archive; global Debug is not the route audit.

The authenticated Mihomo `GET /connections` API returns active connection metadata, `rule`, `rulePayload`, `chains`, `providerChains`, `start`, and byte counters. It is a live view, not history. The candidate has no Prometheus `/metrics` endpoint; the authenticated local probe returned 404. ANO therefore runs a bounded sampler on ImmortalWrt itself. It polls `127.0.0.1` once per second using a credential file in `/tmp` with mode `0600`; no controller firewall rule or new listening port is added. It selects at most 256 connections, prioritizes the configured target client, emits at most 50 detailed route records per minute, and sends a summary every 60 seconds through the existing Syslog-to-Loki path.

`route_flow_observed` contains a pseudonymous client label, protocol/type, destination metadata, matched rule and payload, the `chains` and `providerChains`, and flow start time. It omits the source IP and Mihomo connection ID. `chains` is the field that exposes the actual selected path: a `DIRECT` chain is direct; another non-empty chain is proxy; `REJECT`/`BLOCK` is rejected; an empty chain is unknown. Check `chains_truncated` and `provider_chains_truncated` before relying on the full names: the bounded record keeps up to four chain names (32 bytes each) and two provider-chain names (24 bytes each). Keep the detailed Loki event access restricted because destination and rule data may identify a service. The address-to-label filter exists only in `/etc/ano/route-sampler.conf` on the router.

Every 60 seconds the sampler emits a bounded `route_sampler_summary` health/count record and a `route_sampler_traffic_summary` byte-delta record. The health record exposes freshness and omissions (`polls_ok`, `polls_error`, `last_success_age_seconds`, `snapshot_fresh`, truncation, suppressed detail and oversized-event counts), sampled outcomes/protocols, and target active/sampled/unobserved connections plus target outcomes/protocols. The traffic record exposes upload/download byte deltas by outcome/protocol, including target-only deltas. Each serialized record is capped at 850 bytes to stay below the router Syslog message limit; an oversized event is replaced with a small drop marker and counted in the next health record. Byte counters start at the first poll; traffic before that observation and after a flow disappears is unknown. Short-lived flows between polls may be missed. The health record explicitly reports target connections that exceed the 256-connection cap and detail records suppressed by the rate cap.

Example Loki queries:

```logql
{device="immortalwrt"} |= "route_sampler_summary"
  | regexp "(?P<payload>\\{.*)$"
  | line_format "{{.payload}}"
  | json
  | event="route_sampler_summary"

{device="immortalwrt"} |= "route_flow_observed"
  | regexp "(?P<payload>\\{.*)$"
  | line_format "{{.payload}}"
  | json
  | client_id="gaming-pc"
```

The Syslog source leaves its RFC5424 prefix before the JSON payload, so applying `| json` to the whole stored line returns no parsed route fields. Extract the JSON suffix first as shown above. These queries were checked against live Loki data.

Use structured events in Loki and derive dashboard counts there; there is no Prometheus service. Suggested signals are:

| Signal | Meaning | Safe dimensions |
| --- | --- | --- |
| `route_sampler_summary.sampled_by_outcome` / `sampled_by_network` | Sampled current active counts | protocol, outcome (`direct`, `proxy`, `reject`, `unknown`) |
| `route_flow_observed` | First sampled route decision, including matched rule and exact chain | protocol, rule type, outcome; count records in Loki |
| `route_sampler_traffic_summary.*_bytes_delta_by_outcome` / `*_by_network` | Upload/download byte-counter deltas, including target-only counters | direction, protocol, outcome |
| `polls_ok`, `polls_error`, `last_success_age_seconds`, `snapshot_fresh`, truncation/suppression fields | Sampler health, staleness and bounded-sampling loss | result or omission reason |
| `proxy_alive`, `proxy_delay_ms` | Selected proxy health and reported delay from `/proxies` | configured proxy name |
| `client_gateway_rtt_ms`, `client_gateway_jitter_ms`, `client_gateway_packet_loss_ratio` | Client-to-gateway quality during a stutter | probe target only |
| `capture_dropped_packets_total`, interface RX/TX errors, queue drops/length, conntrack occupancy | Capture and router forwarding pressure | capture interface or queue type |

Keep destination host, connection ID, rule payload and client IP out of metric labels. If a specific flow must be correlated, put those values only in a restricted structured Loki event, with a pseudonymous client ID where possible. The exact final chain can be retained in that event; aggregate metrics should classify `DIRECT` versus proxy/reject/other without using destination or flow identifiers as labels. Do not infer the final route from a fake-IP address alone.

For game stutter, the route record answers which chain was selected; it does not prove that the chain was healthy or explain packet loss. Correlate the route event with proxy alive/delay, client-side gateway RTT/jitter/loss, router interface and qdisc drops, conntrack pressure, and capture counters. Router-side PCAP drop counters do not measure client-to-gateway loss.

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
- An unavailable Avalon stops the daily batch. A running collector can still accept uploads until the SSD queue fills. A full queue returns HTTP 503 and prolonged outages can exhaust the router queues. Restore the original volume before recreating the container because Docker needs the bind mount.
- The next scheduled batch retries outstanding items. After confirming the volume identity, use the same Compose command with `--archive-once` for an immediate retry, or `--index-only` to refresh archived metadata after manual changes. These commands access Avalon. Inspect `archive_result` and pending byte counts afterwards. Preserve the database and pending directory during rollback and drain the queue with the new version before reverting when possible.
- Bad PCAP or digest mismatch: inspect quarantine metadata only, retain the router source until a verified response, and do not mark the artifact verified manually.
- Router candidate rollback: use `scripts/rollback-router-candidate.sh` with the local host environment; verify routing independently afterward.

## Unified incident timeline

Open the **Amadeus Unified Incident Timeline** dashboard (`uid: unified-incident-timeline`) in Grafana to align anomalies across subsystems on one time axis. The dashboard enables shared crosshair and tooltip synchronization (`graphTooltip: 2`) and overlays Grafana alert state annotations across all nine stacked panels: M204 CPU and SoC power, ImmortalWrt syslog warning and error rate, Blackbox probe availability, VPS daily usage and fuse thresholds, 9Router upstream errors and fallbacks, TTS P95 latency and RTF, image service in-flight depth and P95 duration, scheduled job failures, and correlated Loki error logs.

1. Drag across a spike in any panel to narrow the shared time window across all panels.
2. Hover along the anomaly to compare timestamps across metrics, alert annotations, and the **Correlated Error Logs** panel.
3. Select a subsystem link at the top of the dashboard to open its detailed dashboard with the same time window preserved.
4. Copy the UTC start and end timestamps from the Grafana time picker and run `ano_collector.py --time-window <UTC_START> <UTC_END>` on the OrbStack guest to list matching PCAP manifests, router snapshots, and Loki bounds:

```sh
docker compose --env-file /DATA/AppData/network-observatory/runtime.env \
  -f /var/lib/casaos/apps/network-observatory/compose.yaml exec -T collector \
  python3 /app/ano_collector.py --time-window <UTC_START> <UTC_END>
```
