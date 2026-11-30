# ANO-014 — Route, firewall and DNS snapshots

**Phase:** P3
**Status:** Candidate archive validation passed.

The allowlist records IPv4/IPv6 routes and policy rules, nftables rules, conntrack summaries, resolver configuration/process state, and safe OpenClash metadata. It does not archive full UCI configuration or proxy profiles. Missing commands are represented as unavailable.

Three post-update archived snapshots contain all eight expected sections; JSON structure, base64 payloads, source/destination sizes and SHA-256 manifests passed validation. Sensitive values are not printed during inspection.
