---
name: release-and-migration
description: Use the repository's current source-controlled release and migration paths.
---

# Release and Migration

- Start with `pnpm devctl goal status` and the affected product's current source; historical runbooks are evidence, not live commands.
- Lab main changes use the reversible candidate path. Run `python3 scripts/lab-auto-release.py formal` only after Arthur explicitly requests 「正式部署」.
- Keep Gate-Local work independent from Lab. Never promote Gate-Staging or Gate-Prod without explicit authorization. M2 clearance is reserved for formal release.
- Keep credentials, databases, and runtime state outside Git. Declare service configuration in the repository and resolve the target machine through `scripts/host-profile.sh`.
- For destructive migrations or changes that can interrupt access, establish a verified recovery path before applying them.
