---
name: release-and-migration
description: Use the repository's current source-controlled release and migration paths.
---

# Release and Migration

- Start with `pnpm devctl goal status` and the affected product's current source; historical runbooks are evidence, not live commands.
- Lab main changes use the reversible candidate path. Only after Arthur explicitly requests 「正式部署」, follow `lab-tag` and [Lab CD](../../docs/LAB_CICD.md) to authorize the exact commit for the amadeus-ops Runner.
- [Gate is frozen](../../docs/GATE_FREEZE.md). Do not resume M2, run candidate builds, deploy, migrate, or promote Gate. Prior local approvals no longer apply.
- Keep credentials, databases, and runtime state outside Git. Declare service configuration in the repository and resolve the target machine through `scripts/host-profile.sh`.
- For destructive migrations or changes that can interrupt access, establish a verified recovery path before applying them.
