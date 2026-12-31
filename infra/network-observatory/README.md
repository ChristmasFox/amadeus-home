# Amadeus Network Observatory candidate

This Compose project is an isolated candidate for observing ImmortalWrt traffic and router logs. Its only router capture point is the confirmed `br-lan` bridge. It covers traffic that actually traverses the side router; devices that use another gateway are outside the capture path. No client roster is needed.

The [IBM-5100 gaming dashboard](docs/ibm5100.md) adds Windows hardware, network and foreground frame measurements on an independent scrape job. The existing route dashboard follows the computer by its [mDNS hostname](openwrt/README.md#follow-a-gaming-pc-across-dhcp-changes).

## Data flow

- OpenWrt Syslog is sent to the M204 host's UDP 5514 listener. A native host relay accepts only the configured router source address and forwards to Alloy's loopback-only UDP port. UDP is best-effort; the router's 128 KiB logd buffer is volatile and there is no durable replay queue. This is not a zero-loss log pipeline.
- ImmortalWrt uses local-time RFC3164 headers without an offset. The M204 host relay converts them to RFC5424 with an explicit Asia/Shanghai offset before forwarding, so Loki stores the original event time correctly.
- Closed PCAP segments and JSON snapshots are uploaded over end-to-end TLS on host TCP 8443 with a bearer token. The native host relay checks the router source before passing TLS through to the loopback-only collector. The receiver compares the router-supplied source size and SHA-256 with its computed values before archive promotion.
- Loki stores logs on the `nyannyan` machine under the ANO data directory. Grafana requires authentication and stays bound to loopback in OrbStack. Optional LAN access uses a macOS host TCP forwarder bound only to the M204 LAN address; it passes TLS through to Grafana and does not expose Loki, Alloy or collector.
- The collector acknowledges PCAP and snapshots after verification on the persistent OrbStack SSD. It moves the queue to Avalon daily at 03:00 Asia/Shanghai. A missing or mismatched volume marker stops the batch. See [storage and recovery](docs/storage-retention.md).

The candidate capture profile is **all packets seen on `br-lan`, snaplen 96 bytes**. It includes packets to/from the router as well as forwarded traffic, to the extent visible on that bridge. Snaplen is a byte limit, not a header parser: some application bytes can be retained. Payload is truncated, never decrypted. Treat PCAP as sensitive household data.

## Local candidate setup

The scripts are run on the `nyannyan` OrbStack machine. Supply its LAN address and the ImmortalWrt address through local environment variables. Do not put these values or generated secrets in Git.

For existing installations follow the [Alloy update procedure](docs/deployment.md#alloy-deployment-guard). Never synchronize over the live Alloy inputs.

1. For a new installation copy this directory to `/var/lib/casaos/apps/network-observatory` on `nyannyan`.
2. Run `ANO_HOST_ADDRESS=... ANO_ROUTER_IP=... scripts/prepare-candidate.sh` from that directory. It verifies the Avalon mount, creates a mount identity marker, runtime secrets and TLS certificate, and writes `/DATA/AppData/network-observatory/runtime.env`.
3. Prepare the site overlay, run `scripts/deploy-candidate.sh --check` and follow the [initial review](docs/deployment.md#alloy-deployment-guard). The deployment will validate Compose, pull the pinned images, build the small collector, and start the candidate. If the registry is temporarily unavailable, `ANO_SKIP_IMAGE_PULL=1 scripts/deploy-candidate.sh` uses the same pinned images only when all are already cached.
4. Run `host/install-relay.sh` on the M204 host with the same host/router address variables. It installs a per-user LaunchAgent and source-restricts router-facing ports before traffic enters OrbStack.
5. Verify `docker compose --env-file /DATA/AppData/network-observatory/runtime.env -f compose.yaml ps`, `curl -k https://127.0.0.1:3000/api/health`, and the collector health endpoint from its container. If the optional LAN forwarder is installed, also request Grafana `/api/health` at the host LAN address on port 3000.

The initial candidate resource ceilings are 768 MiB Loki, 256 MiB Alloy, 256 MiB collector and 384 MiB Grafana; CPU limits total 2.25. PCAP and snapshot quotas are 20 GiB and 2 GiB. Loki retention is 14 days. These are ceilings, not a request to allocate that memory eagerly.

## VPS account chart

The daily account chart uses the signed Grafana Business Charts plugin
(`volkovlabs-echarts-panel` 7.3.0). On a new Grafana volume, extract the
[plugin archive](https://grafana.com/api/plugins/volkovlabs-echarts-panel/versions/7.3.0/download)
into `$ANO_DATA_DIR/grafana/plugins/` before starting Grafana. Verify SHA-256
`b3255abba531d1c9878354dc59e393edd337019b4305c123a5ed42b4b10ce921`.
Check the Grafana startup log for registration of version 7.3.0. The chart
uses Shanghai calendar dates as categories and leaves missing observations blank.

## Operator queries

To correlate an incident window, run this on the M204 OrbStack guest with UTC timestamps:

```sh
docker compose --env-file /DATA/AppData/network-observatory/runtime.env \
  -f /var/lib/casaos/apps/network-observatory/compose.yaml exec -T collector \
  python3 /app/ano_collector.py --time-window 2026-11-30T11:00:00Z 2026-11-30T11:30:00Z
```

The result lists overlapping PCAP manifests, snapshots and the Loki query with nanosecond bounds. Run that Loki query in Grafana Explore over the returned time range. Snapshot section changes are written under `indexes/snapshot-diffs/` without copying section contents into the diff.

Pin or unpin a PCAP by capture ID with `python3 /app/ano_collector.py --pin <capture-id>` or `--unpin <capture-id>` using the same `docker compose exec -T collector` prefix. Ordinary PCAP retention is seven days; pinning sets a thirty-day expiry. Run `--retention-once` to request an immediate sweep after reviewing the target archive state.

## Router deployment

Router changes are kept in `openwrt/` and are applied only after the M204 candidate is healthy. Back up `/etc/config/system`, install the collector certificate and token with mode 0600, then configure remote UDP Syslog and the bounded `br-lan` capture/transfer services. Rollback removes only ANO services and restores the saved system config. Do not change the default route, OpenClash rules, DNS policy, firewall policy or DHCP.

The router has 1 GiB RAM, about 110 MiB overlay free, and a volatile `/tmp` with about 468 MiB free at P0 inspection. The capture queue is capped at 200 MiB, with one active file capped near 24 MiB. It drops oldest queued PCAPs under pressure and reports the drop locally. This preserves room in `/tmp`; it is not a promise of a 60-minute outage window. Re-measure on deployment and keep the VM at 1 GiB unless measured capture load justifies a change.

## Operations

- Search logs in Grafana Explore with `{device="immortalwrt"}` and narrow by `component`, `severity`, or time.
- PCAP manifests are in `manifests/pcap`; each records the source digest, destination verification, capture profile and archive path.
- Snapshots and their manifests are under `snapshots/` and `manifests/snapshots/`.
- To stop collection, stop `ano-capture` and `ano-transfer` on OpenWrt. Router forwarding continues independently.
- To stop the M204 candidate, run `docker compose ... down`; do not add `-v` when retaining candidate state.
- To stop router ingress on the M204 host, run `host/remove-relay.sh`; this leaves candidate data and Avalon artifacts intact.
- Avalon is not confirmed backed up or encrypted. Do not treat this archive as a backup.

See `docs/` for privacy, delivery guarantees, retention, deployment, rollback and acceptance evidence.

## Operator documentation

- [Architecture and observation scope](docs/architecture.md)
- [Candidate deployment and rollback](docs/deployment.md)
- [Security and privacy](docs/security-privacy.md)
- [Storage, queues and retention](docs/storage-retention.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Acceptance evidence and open gaps](docs/acceptance.md)
- [Habitat monitoring and deployment](docs/habitat.md)
