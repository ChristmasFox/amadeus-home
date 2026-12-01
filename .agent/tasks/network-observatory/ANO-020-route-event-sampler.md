# ANO-020 — Bounded Mihomo route-event sampler

**Phase:** P5
**Status:** Sampler deployed and periodic telemetry verified; awaiting a live PUBG route chain.

## Why warning logs do not show the selected route

Mihomo is configured at `warning` level. Successful connection decisions are ordinary informational events, so the OpenClash warning log has no per-flow record saying whether a connection used `DIRECT` or a proxy chain. The authenticated `/connections` API is the live source for a connection's `chains` and `providerChains`; it only contains active connections and does not provide history. Raising global logging to `info` does not make that API data durable, and Debug logging is not required for route attribution.

## Implementation

- `openwrt/route-sampler.uc` polls the authenticated controller on `127.0.0.1` once per second. It reads the currently running core's `-f` config path and never prints the controller secret.
- A temporary API credential file is created under `/tmp` with mode `0600`; the daemon and one-shot probe use separate file paths. Shutdown removes the daemon file.
- `init.d/ano-route-sampler` runs one procd instance. The incremental installer only installs/restarts this service and stores its optional target IP-to-label filter in `/etc/ano/route-sampler.conf` with mode `0600`. It adds no listener, firewall rule or port and does not restart capture, transfer, snapshot, OpenClash or the router.
- At most 256 connections are retained, with the configured target selected first. At most 50 detailed route records are emitted per minute; overflow and target-specific sampling omissions are counted.
- `route_flow_observed` includes a pseudonymous client label, endpoint metadata, rule type/payload, protocol/type, start time, and `chains`/`providerChains`. It omits source IP and connection ID. It keeps up to four chain names (32 bytes each) and two provider-chain names (24 bytes each), with truncation flags. `DIRECT` is classified as direct, `REJECT`/`BLOCK` as reject, another non-empty chain as proxy, and an empty chain as unknown.
- Every 60 seconds, `route_sampler_summary` reports health, sampled outcomes/protocols, target active/sampled/unobserved counts, truncation, suppression and oversize drops. A separate `route_sampler_traffic_summary` reports upload/download byte deltas by outcome/protocol, including target-only deltas. Detailed route records carry the rule and chain. The two compact records are separately limited to 850 serialized bytes because OpenWrt Syslog truncates larger messages. Counters begin at first observation; short-lived flows between polls and bytes after a connection disappears are unknown.
- Events use the existing UDP Syslog → source relay → Alloy → Loki path. They are best-effort and not a durable per-flow archive. There is no new Prometheus endpoint.

## Validation and live status

- The router's Ucode compiler and fixture mode verify direct/proxy classification, target-client byte deltas, rule metadata, and omission of source IP and connection ID. The longest fixture events stayed within the 850-byte limit.
- A 300-flow fixture confirmed the 256-connection cap, 44 target flows reported as unobserved, the 50/minute detailed-event cap, and 206 suppressed detail records.
- The authenticated live controller probe succeeded. Its one-shot credential file was removed without deleting the daemon credential.
- The user reported no devices were in use during this acceptance pass. The live API still showed non-target connections, but the configured gaming target stayed at zero; no PUBG `chains` value or root cause has been observed. Start PUBG while the gaming PC is active to capture the final route.
- After correcting an Ucode forward-reference that caused the first daemon build to restart at the 60-second summary, the fixed service emitted three valid health and three traffic summary records to Loki after its latest start. The latest window had 60 successful polls, zero poll errors, a fresh snapshot, zero target connections and zero oversized events; the largest summary was 802 bytes. Procd reports one running sampler instance; its current RSS is about 1.4 MiB and the router has about 770 MiB available memory.
- Maximum-length ASCII and Unicode chain fixtures remained valid and under 850 bytes; truncation flags identify names/arrays that exceed the bounded event format.

## Remaining P5 acceptance

- Capture a real PUBG flow while the target PC is online and record the final chain, rule, protocol, byte counters and matching time window. No route conclusion can be inferred from an offline client or fake-IP interception alone.
- Physical Avalon unavailability/unmount and full household traffic recovery remain untested and require a planned maintenance window.

Rollback only this sampler with `scripts/uninstall-route-sampler.sh`; other ANO services and OpenClash remain untouched.
