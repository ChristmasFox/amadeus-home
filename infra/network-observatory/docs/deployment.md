# Candidate deployment and rollback

## M204 candidate

The runtime target is the `nyannyan` OrbStack machine. The source of truth is this directory; its runtime copy is `/var/lib/casaos/apps/network-observatory`. Runtime environment, certificates and tokens live under `/DATA/AppData/network-observatory` and are not tracked by Git.

1. Confirm the Avalon mount and identity marker before writing.
2. Copy the project source to the runtime directory.
3. Validate Compose with the runtime environment file.
4. Build the local collector image and start the candidate.
5. Confirm Loki, Alloy, Grafana and collector are healthy. Grafana, Alloy and collector host ports remain loopback-bound; optional LAN access is provided by the host-side forwarder in `host/install-grafana-lan-forwarder.sh`.
6. Install the host source-filtering relay only after the Compose services are healthy.

Use the existing `scripts/prepare-candidate.sh`, `scripts/deploy-candidate.sh` and `host/install-relay.sh` workflows. Bind addresses are supplied through local environment variables; do not add them or generated secrets to Git.

## ImmortalWrt candidate

Run `scripts/install-router-candidate.sh` from the M204 worktree with `ANO_HOST_ADDRESS`, `ANO_ROUTER_IP` and `ANO_SSH_KEY` loaded from the local host instructions. The script explicitly selects the SSH key, stores backups outside Git and on the router, validates a short capture sample, then installs ANO services. It does not change the default route, forwarding policy, DNS policy, DHCP or firewall rules. It sets OpenClash core log level to warning for a future owner-initiated start only; it does not start or restart OpenClash.

Rollback with `scripts/rollback-router-candidate.sh` using the same local environment. It stops and disables ANO services, restores the saved system and OpenClash configuration, removes ANO runtime files and leaves the tcpdump package and backups in place.

## Updates

For an existing candidate, `scripts/install-route-sampler.sh` previews the read-only Mihomo sampler update. Add `--apply` to back up its files and restart just its procd service. Supply `ANO_ROUTER_IP` and `ANO_SSH_KEY` locally. Use `ANO_ROUTE_DETAIL_CLIENT_HOST=IBM-5100.local` with `ANO_ROUTE_DETAIL_CLIENT_ID=gaming-pc` to follow the gaming PC. A fixed `ANO_ROUTE_DETAIL_CLIENT_IP` is mutually exclusive with the hostname. The local filter stays in `/etc/ano/route-sampler.conf` on ImmortalWrt. See [router checks and rollback](../openwrt/README.md#follow-a-gaming-pc-across-dhcp-changes).

For the [IBM-5100 gaming dashboard](ibm5100.md), use the dedicated bridge, Alloy and Grafana update scripts. Review their previews and take the scoped backup before any live change.

Update the checked-in source first, synchronize it to the runtime directory, validate the rendered Compose configuration, rebuild only the changed ANO service, and verify health and queue recovery. The deploy script removes macOS AppleDouble sidecars from Grafana provisioning because `._*.yaml` files are parsed as invalid Grafana configs. Router script updates stop the existing ANO procd services before replacing scripts so old loops cannot continue with stale code.

Do not use `docker compose down -v` when retaining candidate data. A collector restart does not stop router capture; PCAP and snapshot uploads remain queued on the router until a verified response.
