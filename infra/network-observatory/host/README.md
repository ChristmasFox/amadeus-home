# M204 host ingress relay

The host relay binds the side router's source-facing endpoints on the Mac before OrbStack translates the peer address:

- UDP `ANO_HOST_ADDRESS:5514` accepts RFC3164 Syslog only from `ANO_ROUTER_IP`, then forwards it to Alloy at `127.0.0.1:15514`.
- TCP `ANO_HOST_ADDRESS:8443` accepts only `ANO_ROUTER_IP` and passes the TLS byte stream to the collector at `127.0.0.1:18444`. TLS terminates in the collector, so the bearer token stays end-to-end protected.
- Optional Grafana LAN access uses `install-grafana-lan-forwarder.sh` on M204 with `ANO_HOST_ADDRESS` set. It adds a user LaunchAgent bound only to that address on TCP 3000 and passes TLS through to Grafana at `127.0.0.1:3000`. It adds no OpenWrt listener or firewall rule. Remove it with `uninstall-grafana-lan-forwarder.sh`.

```sh
ANO_HOST_ADDRESS=<M204-LAN-address> ./install-grafana-lan-forwarder.sh
```
- A 60-second relay counter heartbeat goes to Alloy at `127.0.0.1:15515`.

The listener caps Syslog datagrams at 8 KiB and concurrent TLS connections at 16. It does not persist log messages. Router Syslog is therefore best-effort UDP; PCAP and snapshots use HTTPS retries and source-to-destination integrity checks.

Install after the Compose services are healthy, in a macOS user session:

```sh
ANO_HOST_ADDRESS=<M204-LAN-address> ANO_ROUTER_IP=<ImmortalWrt-address> ./install-relay.sh
```

This installs a per-user `LaunchAgent` that starts at login and restarts on failure. Runtime configuration and logs live under `~/Library/Application Support/Amadeus/Network Observatory/` and `~/Library/Logs/Amadeus/Network Observatory/`; no credentials are stored there. Check status with `launchctl list com.amadeus.network-observatory-relay`, and inspect the two relay log files for bind or backend errors.

Remove the LaunchAgent with `./remove-relay.sh`. This stops only the host relay and preserves Compose state and Avalon artifacts. Router rollback is a separate operation documented under `openwrt/`.
