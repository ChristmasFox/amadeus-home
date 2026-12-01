# ANO-002 — ImmortalWrt / OpenClash inventory

**Checked:** 2026-11-30 (read-only)
**Goal revision:** `ef61c3af762c`
**Status:** Discovery recorded; no package or router configuration was changed.

## Verified

- The router-side collector is the UTM VM named **ImmortalWrt**, bridged to the Mac's Ethernet interface. Its SSH identity and connection command are recorded in the local host guide `~/.config/amadeus/M204-HOST.md`; do not fall back to the default SSH identity.
- ImmortalWrt 25.12.2, target `armsr/armv8`, aarch64, Linux 6.12.103. UTM allocates 2 vCPU and 1 GiB RAM.
- One network device (`eth0`) is a member of `br-lan`; no separate WAN, VLAN or TUN device was present. The default route points upstream through the same LAN bridge. IPv4 and IPv6 forwarding are enabled. The fw4/nftables rules show OpenClash hooks from `dstnat`, `mangle_prerouting`, `mangle_output` and `nat_output`; action types include TProxy, redirect, DNAT and packet marks. No separate WAN/TUN device exists.
- OpenClash 0.48.002 is enabled. The running Mihomo Meta build is `alpha-87e0848`; UCI reports fake-IP mode and IPv6 disabled for OpenClash. Do not treat this alone as proof of TProxy/redirection details.
- Firewall backend is `firewall4` / nftables. `dnsmasq-full` and `logd` are installed. The OpenWrt DHCP server on LAN is disabled.
- Router memory had about 737 MiB available. Writable overlay had about 110 MiB free; `/tmp` is tmpfs with about 468 MiB free at inspection. `/tmp` buffering is volatile and consumes VM memory.
- `tcpdump`, `dumpcap` and `tshark` were absent. `sha256sum` and `scp` were present. Do not install packages during P0.
- The system log buffer is configured to 128 KiB. `logread` exposes remote forwarding (`-r`), UDP selection (`-u`) and TCP NUL framing (`-0`); this does not provide a durable queue or prove Loki persistence. A sample line uses a local timestamp plus facility/severity format; capture a sanitized fixture before writing a parser.
- OpenClash log is at `/tmp/openclash.log`; it is also volatile. `ntpd` is running, but synchronized status was not verified. A single router/M204 clock comparison was within about one second at the command's one-second resolution.
- Conntrack was 142 entries out of 62,464 at inspection; this is only a point-in-time sample.

## Open items

- During P2, validate bounded capture and rotation on `br-lan`; no client roster or online client is a prerequisite. Current nftables hook/action inventory is read-only evidence, not a live packet proof.
- Measure traffic volume, capture CPU cost and packet drops before choosing snaplen, filters, rotation or ring size.
- The scope is every packet that actually traverses this side router; no device roster or online client is required. A naturally available test flow can add evidence, but does not define the scope.
- Select a bounded queue policy that respects the small overlay and volatile `/tmp`; the proposed 60-minute ring is not yet justified.
- Confirm NTP synchronization and inspect sanitized system/OpenClash log fixtures.
