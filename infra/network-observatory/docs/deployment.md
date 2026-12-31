# Candidate deployment and rollback

## M204 candidate

The runtime target is the `nyannyan` OrbStack machine. The source of truth is this directory; its runtime copy is `/var/lib/casaos/apps/network-observatory`. Runtime environment, certificates and tokens live under `/DATA/AppData/network-observatory` and are not tracked by Git.

1. Confirm the Avalon mount and identity marker before writing.
2. On a new installation copy the project source to the runtime directory and prepare the site overlay. For updates use the guarded steps below.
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

Update the checked-in source first. Stage changes outside the runtime directory and follow the Alloy checks below. Rebuild only the changed service and verify health and queue recovery. The deploy script removes macOS AppleDouble sidecars from Grafana provisioning because `._*.yaml` files are parsed as invalid Grafana configs. Router script updates stop the existing ANO procd services before replacing scripts so old loops cannot continue with stale code.

Do not use `docker compose down -v` when retaining candidate data. A collector restart does not stop router capture; PCAP and snapshot uploads remain queued on the router until a verified response.

## Alloy deployment guard

Run from the Observatory application directory on nyannyan. Keep site settings in the local `compose.live.yaml`. The deployment script loads both Compose files. The Alloy service needs a read-only file bind from `/DATA/AppData/9router/data/tts-metrics.jsonl` to `/var/log/9router/tts-metrics.jsonl` and persistent writable position storage. Keep only the single file exposed.

- Run `scripts/deploy-candidate.sh --check` before any update. It renders Compose, checks mounts, and compares the deployed files and running components with the last accepted state. The baseline lives beside runtime.env in `alloy-deployed.json`. It contains fingerprints and inventory only.
- For a fresh stack, review the rendered Alloy service and both source files. Supply the preview digest as `ANO_ALLOY_REVIEW` to `scripts/deploy-candidate.sh`. Use the same process for intentional Compose changes. A normal deployment with unchanged inputs needs no digest.
- When onboarding an existing stack without a baseline, first compare both mounted files with the intended Git revision, inspect the site overlay and verify telemetry. Preview `python3 scripts/alloy_guard.py --initialize`, then repeat with `--apply --review SHA256`. Initialization refuses to replace a baseline.
- For Alloy file updates, copy only config.alloy and blackbox.yml to a separate staging directory. Review both diffs locally, including label, pipeline, and probe edits. Run `python3 scripts/alloy_guard.py --source STAGING_DIR`. After reviewing the inventory and intended removals, repeat with `--apply --review SHA256`. A review covers the exact previous and next inputs. The helper saves both files under the data directory's backups, restarts only Alloy, verifies the loaded components, and restores the files on failure. To roll back later, use the checkpoint directory as the staged source and review the reverse change.
- The Habitat, IBM-5100 and business probe helpers use the installed guard module. Preview each operation before passing `--alloy-review SHA256` with `--apply` for a changed configuration. Install the guard module before using these helpers.
- If a mismatch is unexpected, preserve both versions and reconcile with Git. Restore the previously accepted inputs before previewing a new change. Check the container's single-file binds after replacement. Do not delete the baseline to force an update. Direct file writes, Docker commands and old script copies bypass these entry points.

After deployment check Alloy health, active TTS file count and position, latest Loki timestamps, both syslog streams, scrape freshness, blackbox results and remote write errors. The 9Router gateway event collector writes directly to Loki. Its timer and fresh gateway events are independent of the optional Alloy log glob. A powered-off IBM-5100 can report zero reachability while the scrape pipeline remains healthy.
