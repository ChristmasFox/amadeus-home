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
