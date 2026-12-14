# Architecture

## Durable product boundaries

- Lab is the self-hosted OpenClaw product. [Gate is frozen](GATE_FREEZE.md). Its archived AI SDK/KOOK implementation remains separate. Their runtimes, credentials, sessions, memories, users, and databases are isolated; shared persona style grants no cross-product data access.
- Shared PUBG domain and presentation behavior is consumed from `@rine-kit/pubg-domain` and `@rine-kit/presentation`; their source is maintained in the separate rine-kit repository. This repository owns product adapters and integrations.
- A feature belongs at its narrowest boundary: persona and general conversation in the runtime workspace; capability workflow in its skill; deterministic state and calculations in domain code; structured user output in presentation contracts; transport-specific work in adapters.
- Owner notifications use structured events and the outbox delivery boundary. Capability callers do not choose a channel or recipient.

## Source map

| Area | Current source |
|---|---|
| Lab runtime and OpenClaw workspace | `integrations/openclaw/`, `plugins/amadeus/`, `plugins/pubg/` |
| Gate application and tenant authorization (archived) | `apps/pubg-saas/` |
| Message flow, memory scopes and tool execution | [Lab reply path and archived Gate flow](LAB_GATE_REPLY_PATH.md) |
| Shared domain contracts | `@rine-kit/*` dependencies; source is in rine-kit |
| Version and release mechanics | `scripts/amadeus-version.sh`, `scripts/lab-auto-release.py`, [release policy](RELEASE_ENGINEERING.md) |
| Architecture checks | `scripts/check-architecture.mjs`, `scripts/test-check-architecture.mjs` |

Source, types, tests, and scripts are authoritative for implementation details. This document records only the durable ownership boundaries; use the relevant capability skill or operator runbook for task-specific guidance. Repository text does not authorize runtime changes.
