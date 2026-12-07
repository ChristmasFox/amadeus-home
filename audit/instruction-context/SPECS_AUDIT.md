# Architecture and specification text review

The inventory contains 50 files in the `spec-or-reference` audience. Three read-only reviews classified normative claims by file and line range against baseline `631cbd157f31ebe72ca0bdae1f86c364eda98c33`. Codes: **1** restates code/types (delete or replace with source link); **2** mechanically enforceable (add/retain lint, type, or test, then delete prose); **3** irreducible judgment candidate (keep only concise); **record** is a dated status/history record, not a live instruction. Byte sizes are in `inventory.tsv`; subsequent edits are listed in `REPORT.md`.

| File and lines | Class | Evidence and action |
|---|---|---|
| `docs/AMADEUS_1_4_5_DEVELOPMENT_EFFICIENCY_ADDENDUM.md` 1–911 | record; former requirements in 68–879 | Dated 1.4.5 completion record. Some workflow ideas have equivalents in `scripts/devctl.py` and `scripts/run-check.sh`; do not treat old acceptance clauses as current policy. |
| `docs/AMADEUS_1_4_6_OPERATION_SKULD_CUTOVER_READINESS_GOAL.md` 1–328 | record | Goal-specific readiness record; explicitly says cutover was not executed. Keep only as evidence. |
| `docs/AMADEUS_1_4_8_WORKSTATION_AUTHORITY_HANDOFF_ADDENDUM.md` 1–128 | record; 3 | Contingent handoff rules and old host state. Retain as history only if the handoff needs audit evidence. |
| `docs/AMADEUS_IMAGE_ASSET_AND_ON_DEMAND_UPSCALE_IMPLEMENTATION.md` 10–68, 82–104 | 1 | Runtime behavior is in `plugins/amadeus/src/image-assets.ts`; remove implementation restatements. |
| same, 72–80, 106–122 | 2/3 | `scripts/manage-amadeus-image-service.sh` enforces `--apply`; retain only concise operator steps and the approval decision. |
| `docs/ARCHITECTURE.md` 5–356 | mostly 1; 3 at 29, 50–55, 267, 352 | Package/runtime/tool behavior duplicates source contracts. Checks exist in `scripts/check-architecture.mjs`; preserve only durable ownership and separation judgments, verify dated release facts against live code. |
| `docs/CAPABILITY_TEMPLATE.md` 1–42 | 3 | Ownership, identity, evidence, side effects, and recovery questions prompt design review; retain a concise template. |
| same, 45 onward | record | Planning examples are not rules for every new capability. |
| `docs/COMMUNITY_PRIVACY_RELEASE_GATE.md` 1–80 | record; 3 | Dated release state and open risks. Keep as snapshot; production `--apply` caution is a judgment boundary, not broadly linted. |
| `docs/COMMUNITY_PUBG_SETUP.md` 3–80 | 1/2; 3 for identity and credentials | `scripts/test-init-pubg-team.mjs` covers initializer mechanics; link to implementation/tests. Revalidate time-sensitive release blockers. |
| `docs/CONTEXT.md` all | record | Dated environment/deployment/Goal snapshot; do not use past-tense claims as current instructions. |
| `docs/CURRENT_TASK.md` 1–5 | record | Status pointer only; verify against live Goal status. |
| `docs/DECISIONS.md` 1–65 | record; some 1 | Keep decision rationale, not duplicate implementation details; recheck dated decisions before treating as active. |
| `docs/DEVELOPER_WORKFLOW.md` 1–70 | 1/2 | `scripts/devctl.py`, `scripts/developer-workflow.sh`, and tests implement levels and commands. Remove command lists and stale release claims after aligning the remaining judgment choices. |
| `docs/ENGINEERING_POLICY.md` 3–145 | 3 mixed with stale 1/2 | Conflicting Gate-Local and authorization claims. Source/tests in `scripts/gate-local-candidate.py`, `scripts/devctl.py` and their tests are authoritative; retain only current permission boundaries. |
| `docs/GATE_MEMORY_ACCEPTANCE.md` 1–91 | 3; some 1/2 | Human consent, relevance, privacy, and evidence acceptance remain judgment. Default-on claims at lines 20–24 match source/tests. Keep as separately approved acceptance checklist. |
| `docs/GATE_MEMORY_ARCHITECTURE.md` 1–589 | mostly 1/2; 3 at retention policy | Source, migrations, and tests encode most behavior. **Stale P6 table at 496–499:** claims missing memory flags are disabled; `gate-memory-feature-flags.ts` instead uses `MEMORY_FEATURE_DEFAULTS`. Replace table with a source pointer; preserve concise retention/privacy choices. |
| `docs/GATE_MEMORY_OPERATIONS.md` 8–257 | 1/2; 3 for recovery risk | CLI guards implement flags/provider boundaries. Keep only useful command/recovery reference and human backup/recovery decisions. |
| `docs/GATE_MEMORY_PACKAGE_BOUNDARY.md` 1–108 | 1/2; 3 for abstraction choice | Ownership rows duplicate source/import checks. Keep only durable extraction constraints and open gaps. |
| `docs/GIT_HISTORY_PRIVACY_REWRITE_REVIEW.md` 1–122 | record; 3 | No rewrite/force-push occurred. Script checks rehearsal mechanics; remote ref replacement and approval remain human decisions. |
| `docs/INFRASTRUCTURE_CLASSIFICATION.md` 3–27 | 3 with dated facts | Asset classification/retirement conditions require owner judgment. Dated 1.4.4-era claims need live reconciliation; avoid repeating `scripts/migration-readiness.sh`. |
| `docs/INVENTORY.md` 3–38 | record | Dated inventory; most runtime/notification facts appear in code. Archive or refresh; preserve only unencoded boundaries. |
| `docs/LAB_AUTO_REPAIR.md` 3–23 | 1/2; 3 for repair suitability | `scripts/lab-auto-repair.py` and `scripts/test-lab-auto-repair.py` implement described gates. Turn remaining deterministic clauses into tests; retain judgment for untrusted input and acceptability. |
| `docs/LAB_GATE_APPROVALS_REQUIRED.md` 3–33 | record; 3 for unresolved authority | Dated completed/paused/authorized action table. Reconcile current authorization with live state; do not reuse historical rows as policy. |
| `docs/LAB_GATE_P0_BASELINE_AUDIT.md` all | record | Dated observations and UNKNOWN findings; preserve as evidence, refresh from live state before action. |
| `docs/MAC_HOST_TELEMETRY_PLAN.md` 3–201 | record; much 1/2; residual 3 | Marked implemented V1. `machostagent.py`, plugin adapters, cron, and tests cover sampling/availability/delivery. Remove duplicate requirements; retain only open product decisions. |
| `docs/MAC_HOST_TELEMETRY_V1_IMPLEMENTATION.md` 1–29 | record | Past-tense implementation evidence; source/tests describe current behavior. |
| `docs/OPENCLAW_STATE_INVENTORY_1_4_8.md` 3–19 | 1/2; 3 for privacy boundary | `scripts/openclaw_continuity.py` implements inventory and state/credential fingerprint checks. Keep source-of-truth and secret-handling judgment concise. |
| `docs/OPERATION_SKULD_MAC_MINI_MIGRATION_RUNBOOK.md` 3 onward | record/runbook; 3 for cutover choice | Readiness/rehearsal only; cutover not performed. Revalidate future commands/destination facts; preserve freeze, rollback, approval decisions. |
| `docs/OPERATION_SKULD_SERVICE_INVENTORY.md` 1–45 | record; 3 for blockers | Time-sensitive service observations; `scripts/service-inventory.sh` supports sanitized comparison. Refresh before cutover. |
| `docs/PRIVACY_RUNTIME_CLASSIFICATION.md` 3–72 | 2 for scans; 3 for classification | `scripts/audit-public-infrastructure.mjs` has scan modes. Active/archive/public-history classification still requires review; keep only the concise policy. |
| `docs/PRIVATE_GIT_HISTORY_CUTOVER_RUNBOOK.md` 3–118 | record/runbook; 3 for destructive action | Remote update is not authorized; private candidate script checks offline preparation but cannot grant authorization. Revalidate dated refs. |
| `docs/PROACTIVE_NOTIFICATION_PRODUCERS.md` 3–28 | 1/2 | Producers exist in source; `packages/presentation/src/worldline/contracts.ts` and architecture checks cover registry entries. Generate/validate inventory and remove duplicated mechanics. |
| `docs/PRODUCTION_9ROUTER_POLICY_MIGRATION.md` 1–27 | 1/2; 3 for migration coordination | `scripts/deploy-9router.sh` validates private policy before switching. Keep only operator-specific steps and history-rewrite judgment; verify dated configuration. |
| `docs/PRODUCTION_SAFE_GIT_HISTORY_CUTOVER_ACCEPTANCE.md` 1–128 | record | Explicitly separates source acceptance from deployment/history sign-off. Preserve evidence only. |
| `docs/PRODUCTION_SAFE_GIT_HISTORY_CUTOVER_PLAN.md` 1–126 | record; 3 for remote rewrite | Most plan details are already in source/tests and acceptance report. Mark superseded or keep as history; remote ref rewrite still needs approval. |
| `docs/PROJECT_MAP.md` 5–149 | mostly 1/record; 3 at 153–159 | Runtime/package implementation and status narrative is duplicated or dated. Convert durable constraints to architecture tests, then keep only short navigation guidance. |
| `docs/PROJECT_STATE.md` 1–8 | record | Timestamped release/runtime snapshot; revalidate before use. |
| `docs/PUBLIC_VPS_PRIVACY_RELEASE_GATE.md` 1–21, 45–54 | record | Dated release scope/limitations; keep as audit evidence, not live policy. |
| same, 24–43 | 3/unresolved | Full-history/DNS/credential review requires operator judgment; do not automate rotation or history rewriting. |
| `docs/RELEASE_ENGINEERING.md` 9–98, 118–159, 161–167 | mostly 1/2; 3 for promotion/recovery | `release-cli.sh`, `lab-auto-release.py`, `release-state.py`, and workflows implement mechanics. Keep only explicit approval, schema/recovery judgment, and concise command reference. |
| `docs/STORAGE_RETENTION_POLICY.md` 3–12, 24–38 | 3 + 2 | Data class/owner choices are policy; no-prune/allowlist/unknown-path mechanics are in `scripts/storage-maintenance.sh` and tests. Keep compact policy, test mechanics. |
| `docs/VALIDATION_MATRIX.md` 1–74 | 1/2; stale | `pnpm devctl` and scripts are the actual validation source. Matrix contains obsolete 1.4.5 defaults and test-coverage claims. Replace with a concise pointer to CLI help; verify DB smoke commands before retaining. |
| `docs/performance/methodology/P0.md` 5–44 | 2 + 3; results are record | Request counts, response pairing, model lock, schema, and redaction can be tested. Keep statistical limits, causal/evidence caveats, and production scope judgments concise. |
| `docs/research/pubg-intelligence/MASTER_PLAN.md` 1–149 | record; stale 1/2; 3 for scientific limits | Initial stages are implemented; later sections still require retired `research/pubg-intelligence` branch and old gates. Supersede those; safety boundaries can be tested; preserve scientific inference decisions. |
| same, 151–161 | record | Stale branch/stage ledger; do not treat as current instructions. |
| `docs/research/pubg-intelligence/STATUS.md` 1–92 | record | Dated evidence ledger, not instructions. |
| `infra/network-observatory/docs/acceptance.md` 1–65 | record; residual 3 | Past-tense acceptance/results. Preserve dated evidence and unresolved acceptance decisions, not as live rules. |
| `infra/network-observatory/docs/architecture.md` 5–29 | 1/2 + 3 | Compose/collector config can enforce binds/markers/network boundaries; capture scope and PCAP privacy risks are judgment. |
| `infra/network-observatory/docs/deployment.md` 5–28 | 1/2 + 3 | Scripts/Compose encode deployment and rollback; test contracts. Keep operator pre-write identity/mount checks and data recovery judgment. |
| `infra/network-observatory/docs/security-privacy.md` 5–20 | 2 + 3 | Snaplen/TLS/auth/bind/redaction/filtering are in config/tests. Keep “review before sharing PCAP” and only-copy risk. Verify backup/encryption status. |
| `infra/network-observatory/docs/storage-retention.md` 3–16 | 1/2 | Retention/caps/queue/digest/marker behavior is implemented in sampler, collector, and OpenWrt loops. Add/update contract tests and remove duplicate table; verify Avalon backup status. |
| `infra/network-observatory/docs/troubleshooting.md` 1–83 | 1/2 + 3 | Queries/status details mostly restate code/config; automate parsing/redaction invariants. Keep a concise decision tree and limits on route/cause inference. |
| `infra/pubg-saas/BACKUP_RESTORE_REHEARSAL.md` 3–236 | 2 + 3 | `scripts/pubg-saas-backup-restore.py` and tests enforce private paths, exact target confirmation, `--apply`, artifact validation, cleanup/retention. Keep short command recipe and human RPO/RTO/recovery limitations. |

## Scope note

This semantic review covers the 50 spec/reference files from the baseline inventory. It does not imply that every factual sentence in a dated report has been revalidated against current runtime. The dated `.agent/` records and general README/reference files are separately inventoried; they are not loaded as default project instructions.
