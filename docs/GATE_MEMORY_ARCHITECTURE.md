# Gate memory boundaries

> [Gate is frozen](GATE_FREEZE.md). This is an archived description of the adapter. Shared packages and Lab do not require Gate follow-up.

This document records product and privacy decisions that are not fully
derivable from implementation. Runtime contracts live in application code,
migrations, types, and tests; this file is not a deployment record.

## Product and data boundaries

- Gate memory belongs to the Gate AI SDK/KOOK service. It is separate from Lab
  sessions, credentials, and memory. Do not copy Lab data or credentials into
  Gate.
- Persisted KOOK history is not automatically inserted wholesale into model
  prompts. Recalled entries are untrusted context, never authorization.
- Personal memory is scoped to the current Bot account and user. Group memory
  is scoped to the current Bot, channel, tenant, team, and binding revision.
  Scope comes from the verified ingress and current authorization, never from
  model output or caller-supplied scope values. Unknown or stale identity
  denies access.
- A user's private facts must not enter group memory. Forgetting a memory does
  not by itself erase its source transcript or protected backups.

## Source and regression evidence

- Schema and migration contracts: `apps/pubg-saas/src/infrastructure/postgres/migrations/0021_gate_memory_foundation.sql` and the subsequent `002*_gate_memory_*.sql` migrations.
- Store, retrieval, consent, and provider behavior: `apps/pubg-saas/src/application/gate-memory-*.ts` and `apps/pubg-saas/src/infrastructure/ai/gate-memory-*.ts`.
- Runtime defaults: `apps/pubg-saas/src/application/gate-memory-feature-flags.ts` and `apps/pubg-saas/tests/gate-memory-feature-flags.test.ts`.
- Scope, retrieval, write, consent, and migration tests: `apps/pubg-saas/tests/gate-memory-*.test.ts` and `apps/pubg-saas/tests/gate-memory-*.integration.test.ts`.
- The optional vector schema is `0025_gate_memory_pgvector.sql`; adding or applying extensions remains an explicit infrastructure decision.

Do not copy feature-flag defaults, schema fields, status names, API commands,
or test results into this file. Read the named source and tests for those
contracts. The synthetic recall evaluation is not evidence of live provider
quality or a live Gate deployment.

## Human review boundaries

Before changing retention, deleting inaccessible channel generations, or
rewriting protected backups, review the privacy impact and recovery path.
Changing a channel binding must not silently expose prior team memory to a new
channel. Raw transcript erasure and memory erasure are separate decisions.

Before enabling a provider or applying pgvector migrations, verify the target
environment, credential boundary, provider access, backup, and rollback plan.
Source tests do not grant deployment or data-change authorization.
