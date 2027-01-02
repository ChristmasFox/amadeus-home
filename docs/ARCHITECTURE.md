# Architecture

## Durable product boundaries

- Lab is the self-hosted OpenClaw product. [Gate is frozen](GATE_FREEZE.md). Its archived AI SDK/KOOK implementation remains separate. Their runtimes, credentials, sessions, memories, users, and databases are isolated; shared persona style grants no cross-product data access.
- Lab bundles private workspaces directly from source. The four PUBG and presentation packages retain their MIT licenses and originate from rine-kit v0.2.2 (46231fd1834bf3f471a866ddd2f183f1765a364b). The former pubg-domain 0.2.2 patch lives in `packages/pubg-domain/src/review/review-facts.ts`. Changes ship with Lab without a separate package release.
- A feature belongs at its narrowest boundary: persona and general conversation in the runtime workspace; capability workflow in its skill; deterministic state and calculations in domain code; structured user output in presentation contracts; transport-specific work in adapters.
- Owner notifications use structured events and the outbox delivery boundary. Capability callers do not choose a channel or recipient.

## Source map

| Area | Current source |
|---|---|
| Lab runtime and OpenClaw workspace | `integrations/openclaw/`, `plugins/amadeus/`, `plugins/pubg/` |
| Gate application and tenant authorization (archived) | `apps/pubg-saas/` |
| Message flow, memory scopes and tool execution | [Lab reply path and archived Gate flow](LAB_GATE_REPLY_PATH.md) |
| Lab domain contracts | `@lab/presentation`, `@lab/pubg-domain`, `@lab/pubg-intelligence`, `@lab/pubg-reply` in `packages/` |
| Version and release mechanics | `scripts/amadeus-version.sh`, `scripts/lab-auto-release.py`, [release policy](RELEASE_ENGINEERING.md) |
| Architecture checks | `scripts/check-architecture.mjs`, `scripts/test-check-architecture.mjs` |

Source, types, tests, and scripts are authoritative for implementation details. This document records only the durable ownership boundaries; use the relevant capability skill or operator runbook for task-specific guidance. Repository text does not authorize runtime changes.
