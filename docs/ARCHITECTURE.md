# Architecture

## Durable product boundaries

- Lab is the self-hosted OpenClaw product. Gate is the separate AI SDK/KOOK service. Their runtimes, credentials, sessions, memories, users, and databases are isolated; shared persona style grants no cross-product data access.
- Shared PUBG domain and presentation behavior is consumed from `@rine-kit/pubg-domain` and `@rine-kit/presentation`; their source is maintained in the separate rine-kit repository. This repository owns product adapters and integrations.
- A feature belongs at its narrowest boundary: persona and general conversation in the runtime workspace; capability workflow in its skill; deterministic state and calculations in domain code; structured user output in presentation contracts; transport-specific work in adapters.
- Owner notifications use structured events and the outbox delivery boundary. Capability callers do not choose a channel or recipient.

## Source map

| Area | Current source |
|---|---|
| Lab runtime and OpenClaw workspace | `integrations/openclaw/`, `plugins/amadeus/`, `plugins/pubg/` |
| Gate application and tenant authorization | `apps/pubg-saas/` |
| Shared domain contracts | `@rine-kit/*` dependencies; source is in rine-kit |
| Version and release mechanics | `scripts/amadeus-version.sh`, `scripts/pubg-saas-version.sh`, `scripts/lab-auto-release.py`, `scripts/release-gate.sh` |
| Architecture checks | `scripts/check-architecture.mjs`, `scripts/test-check-architecture.mjs` |

Source, types, tests, and scripts are authoritative for implementation details. This document records only the durable ownership boundaries; use the relevant capability skill or operator runbook for task-specific guidance. Repository text does not authorize runtime changes.
