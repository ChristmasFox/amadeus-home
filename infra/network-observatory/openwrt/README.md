# ImmortalWrt candidate collector

The current P0 capture decision is `br-lan`, the only bridge/interface observed on the UTM ImmortalWrt VM. The candidate records every packet visible there with snaplen 96, including router packets and forwarded traffic. Snaplen may include application bytes; the PCAP remains sensitive. It does not decrypt traffic. Traffic that does not traverse ImmortalWrt is outside scope.

## Delivery contract

- Syslog uses UDP to M204 port 5514. It is best-effort and has no acknowledgement or replay. OpenWrt retains only its existing volatile logd buffer (128 KiB at P0 inspection). If M204 is unavailable, some records can be lost when that buffer wraps or the router reboots.
- PCAPs and snapshots queue under `/tmp/ano`, a volatile tmpfs. Closed PCAPs are SHA-256 hashed on the router; M204 independently verifies source size/hash before archival. A segment remains queued until it receives a `verified` response. Temporary M204/Avalon failures are retried.
- The router-side PCAP queue is capped at 200 MiB; one active file is capped at 24 MiB by `ulimit` and stopped earlier at the configured 6 MiB threshold or after five minutes. The supervisor uses one-second polling because the installed BusyBox lacks fractional `sleep`; full-file validation rejects any capture truncated at the hard cap. Oldest closed PCAPs are dropped first under pressure and a local `logread` event records the drop. The VM remains at 1 GiB for the candidate.
- Router reboot loses any queued PCAPs and snapshots because `/tmp` is volatile. Syslog records still have the existing logd buffer behavior. This is a documented residual loss window, not durable router storage.

## Deployment and rollback

Use `scripts/install-router-candidate.sh` from the M204 worktree with local environment variables `ANO_HOST_ADDRESS`, `ANO_ROUTER_IP` and `ANO_SSH_KEY`. The script explicitly uses the selected key, backs up `/etc/config/system` outside Git, installs tcpdump only if absent, validates one short capture sample, and then adds ANO files and remote UDP Syslog. It does not change DHCP, routes, DNS policy, firewall rules, OpenClash rules or the default gateway.

Rollback with `scripts/rollback-router-candidate.sh` and the same local variables. It stops/disables only ANO services, restores the saved system config, removes ANO files and volatile queue data, and leaves tcpdump installed. The backup remains on the router and in the local ignored `work/router-backups/` directory.

## Snapshot contents

The script allowlists system/firmware metadata, interfaces, routes/rules, nftables rules, conntrack counters, resolver information and safe OpenClash process/version metadata. It never archives complete UCI configuration, OpenClash profiles, environment variables, Wi-Fi PSKs or subscription URLs. Command outputs are base64-encoded in the JSON envelope so they cannot break JSON quoting; decode a section with `base64 -d` after extracting `data_base64`.

Snapshots run every five minutes and on interface `ifup` events. A changed section hash marks a scheduled record as `service_event`; snapshots include current/previous state hashes. The source JSON is redacted again at M204 before durable storage.
