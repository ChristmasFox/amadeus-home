# ImmortalWrt candidate collector

The current P0 capture decision is `br-lan`, the only bridge/interface observed on the UTM ImmortalWrt VM. The candidate records every packet visible there with snaplen 96, including router packets and forwarded traffic. Snaplen may include application bytes; the PCAP remains sensitive. It does not decrypt traffic. Traffic that does not traverse ImmortalWrt is outside scope.

## Delivery contract

- Syslog uses UDP to M204 port 5514. It is best-effort and has no acknowledgement or replay. OpenWrt retains only its existing volatile logd buffer (128 KiB at P0 inspection). If M204 is unavailable, some records can be lost when that buffer wraps or the router reboots.
- PCAPs and snapshots queue under `/tmp/ano`, a volatile tmpfs. Closed PCAPs are SHA-256 hashed on the router; M204 independently verifies source size/hash before archival. A segment remains queued until it receives a `verified` response. Temporary M204/Avalon failures are retried.
- The router-side PCAP queue is capped at 200 MiB; one active file is capped at 24 MiB by `ulimit` and stopped earlier at the configured 6 MiB threshold or after five minutes. The supervisor uses one-second polling because the installed BusyBox lacks fractional `sleep`; full-file validation rejects any capture truncated at the hard cap. A service stop interrupts tcpdump cleanly, validates and queues the closed segment with `stop_reason=shutdown`, then exits. Oldest closed PCAPs are dropped first under pressure and a local `logread` event records the drop. The VM remains at 1 GiB for the candidate.
- Router reboot loses any queued PCAPs and snapshots because `/tmp` is volatile. Syslog records still have the existing logd buffer behavior. This is a documented residual loss window, not durable router storage.

## Deployment and rollback

Use `scripts/install-router-candidate.sh` from the M204 worktree with local environment variables `ANO_HOST_ADDRESS`, `ANO_ROUTER_IP` and `ANO_SSH_KEY`. The script explicitly uses the selected key, backs up `/etc/config/system` and `/etc/config/openclash` outside Git, installs tcpdump only if absent, validates one short capture sample, and then adds ANO files and remote UDP Syslog. It does not change DHCP, routes, DNS policy, firewall rules, OpenClash rules or the default gateway. If OpenClash core logging is disabled, debug or silent, installation changes only the saved core log level to `warning`; it does not start or restart OpenClash. Rollback restores the saved OpenClash config.

Rollback with `scripts/rollback-router-candidate.sh` and the same local variables. It stops/disables only ANO services, restores the saved system and OpenClash configs, removes ANO files and volatile queue data, and leaves tcpdump installed. The backups remain on the router and in the local ignored `work/router-backups/` directory.

## Snapshot contents

The script allowlists system/firmware metadata, interfaces, routes/rules, nftables rules, conntrack counters, resolver information and safe OpenClash process/version metadata. It never archives complete UCI configuration, OpenClash profiles, environment variables, Wi-Fi PSKs or subscription URLs. Command outputs are base64-encoded in the JSON envelope so they cannot break JSON quoting; decode a section with `base64 -d` after extracting `data_base64`.

Snapshots run every five minutes and on interface `ifup` events. Snapshot sections retain operational counters and measurements, while change-detection hashes normalize or exclude volatile counters, uptime, load, conntrack occupancy and process IDs. A changed stable-state hash marks a scheduled record as `service_event`; snapshots include current/previous state hashes and the previous snapshot ID. M204 writes a section-name-only diff index. The source JSON is redacted again at M204 before durable storage.

OpenClash's `/tmp/openclash.log` is tailed from the current end only. The forwarder accepts Info/Warning/Error lines, drops lines containing credential-bearing field names, redacts URL user-info, limits each line to 700 characters and caps forwarding at 120 messages per minute. It does not export Debug lines or replay the old volatile log after installation.

## Bounded OpenClash route sampling

`ano-route-sampler` reads the running core's config path from its process arguments, loads the API secret locally, and queries only `127.0.0.1` once per second. It uses at most 1 MiB per response, retains state for at most 256 active connections, prioritizes the configured detail client, and caps detailed route events at 50 per minute. Every 60 seconds it emits a health/count record and a separate upload/download byte-delta record to stay below OpenWrt's Syslog message limit. The health record includes sampled outcomes/protocols, poll success/errors, last-success age, target active/sampled/unobserved counts, truncation, suppressed details and oversized-event drops. Byte records include total and target-client deltas by route/protocol. Each serialized event is limited to 850 bytes; an oversized record is replaced with a compact drop marker and counted in the next health record. Counters begin at the first observation; traffic bytes before the initial sample are not attributed to the sampler.

Detailed `route_flow_observed` records contain the configured pseudonymous client label, matched rule and payload, endpoint metadata, and Mihomo `chains`/`providerChains`; they omit raw client IP and connection ID. `DIRECT` in `chains` is direct, `REJECT`/`BLOCK` is rejected, another non-empty chain is proxy, and an empty chain is unknown. Check `chains_truncated` and `provider_chains_truncated`: the bounded record keeps at most four chain names (32 bytes each) and two provider-chain names (24 bytes each). The client filter lives in `/etc/ano/route-sampler.conf`, outside Git. Use one mDNS hostname or one fixed address. With both fields empty the sampler emits aggregate summaries only. These Syslog records remain best-effort like the rest of the router logs; they are not a durable per-flow archive, and short-lived flows between polls may be missed. The sampler does not change OpenClash, routes, DNS, firewall or packet forwarding.

### Follow a gaming PC across DHCP changes

The route sampler asks for a unicast mDNS reply on the LAN every 10 seconds via Lua and nixio. It matches a single private IPv4 A record for the configured name to the responding peer. A conflict clears the match. The cached answer expires at the earlier of its DNS TTL or 22 seconds. While unresolved, the router keeps the network-wide counts and suppresses per-client attribution. The mDNS answer is a convenience for assigning a label. It provides no access control.

Supply `ANO_ROUTER_IP` and `ANO_SSH_KEY` in the local environment. Preview name resolution before installing. The apply step backs up the existing files and restarts only the route sampler.

```sh
export ANO_ROUTE_DETAIL_CLIENT_HOST=IBM-5100.local ANO_ROUTE_DETAIL_CLIENT_ID=gaming-pc
unset ANO_ROUTE_DETAIL_CLIENT_IP
scripts/install-route-sampler.sh
scripts/install-route-sampler.sh --apply
```

To undo an update, pass the returned backup name to `scripts/install-route-sampler.sh --rollback "$BACKUP"`. Review the preview, then repeat with `--apply`. Only a backup whose recorded post-install hashes match the live files can be applied. `scripts/uninstall-route-sampler.sh` removes this service and its configuration. The separate [IBM-5100 gaming dashboard](../docs/ibm5100.md) uses host telemetry.
