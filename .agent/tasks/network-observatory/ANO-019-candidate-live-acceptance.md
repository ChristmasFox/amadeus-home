# ANO-019 — Candidate live acceptance

**Phase:** P5
**Status:** Candidate deployed; critical acceptance gaps remain.

The isolated M204 stack and ImmortalWrt capture/transfer services are running. Collector health and router-to-archive evidence flow are verified. A graceful capture stop/restart produced and archived a shutdown segment, with exactly one capture process after restart. No routing, firewall, DHCP or DNS policy was changed. Existing Lab, Gate and 9Router services were not modified.

A controlled `.invalid` DNS lookup returned NXDOMAIN and an unused local TCP port returned a connection failure. Both test markers appeared in Loki; Wireshark/TShark found one SYN and one RST for the selected TCP test port in the matching archived segment. NXDOMAIN is a negative answer, not a resolver outage test.

P5 scenarios for core stop/restart, DNS failure, route/interface change, controlled TCP failure, router reboot with queued evidence, Avalon unavailability and peak load are not all validated. Do not mark the overall Goal complete until the required controlled scenarios pass or the operator explicitly narrows the acceptance requirement. See [acceptance evidence](../../../infra/network-observatory/docs/acceptance.md).
