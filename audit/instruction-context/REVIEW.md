# Semantic review of agent-facing text (baseline 631cbd1)

This is a semantic triage, not a claim that all 11,652 extracted sentence records were individually proved. The automated `claims.tsv` labels are only candidate labels. This review covers the root agent rules, all 25 skills, 14 runtime persona/agent seeds, and all 50 spec/reference files; `SPECS_AUDIT.md` contains the full per-file review. Line references are against the unmodified baseline commit.

## Root instructions

| File / lines | Restates code or types | Mechanically enforceable | Irreducible judgment to retain |
|---|---|---|---|
| `AGENTS.md:1-231` | Product names/ownership and package boundaries (`:48-71`, `:130-147`); version commands and release pipeline (`:106-125`, `:227-231`); directory/runtime facts (`:194-220`). Some are better represented by source metadata and executable checks. | Secret exclusion (`:86-90`, `:182-190`) → `pnpm check:secrets`; package boundaries → `scripts/check-architecture.mjs`; skill file existence → `scripts/check-architecture.mjs:291-295`; archived Goal pointer check → same script `:86-90`; domain/platform import restrictions → same script and tests. Release-note commit trailer (`:227-231`) is not found enforced in the architecture check or the workflow; candidate for commit-msg validation. | Risk tradeoffs, authorization scope, safety boundaries, runtime ownership and ambiguous task judgment (`:1-7`, `:73-95`, `:147-191`, `:194-220`) depend on intent/current external authority. Keep only concise and noncontradictory rules. |

Observed baseline inconsistency: `AGENTS.md:1-7` says finished work can be committed directly to main, while `AGENTS.md:73-81` says use Orca task worktrees and `:88-95` prohibits editing the main tree. The Gate deployment description also conflicted with `docs/ENGINEERING_POLICY.md`. Both contradictions were corrected against current source/tests before the ablation baseline was frozen at `e13c5211de54840523739ff0313e46bbd7258dc8`.

## Skills

Every skill below mixes factual tool names/contracts (candidate to derive from registrations or schemas), deterministic routing/order/format constraints (candidate for code-level guards, typed tool APIs, or regression tests), and conversational scope/identity decisions (judgment text). Ranges are the entire file. A skill's presence in a workspace is not evidence it was read during any particular agent task.

| File / lines | Main claims by category and enforcement evidence |
|---|---|
| `plugins/amadeus/skills/amadeus/SKILL.md:1-22` | Tool/skill selection and delivery state. Completion/result delivery is partly typed in `plugins/amadeus/src/delivery-*`; intent selection remains judgment. |
| `plugins/amadeus/skills/homelab/SKILL.md:1-16` | Telemetry source, unknown handling, notification scope. Tool registration and notification boundary are code-owned; source/unknown truth can be tested. Owner-vs-group intent remains contextual. |
| `plugins/amadeus/skills/identity/SKILL.md:1-108` | Identity routing and scope rules. Structured resolver/bind API is enforceable; cross-session privacy and confirmation boundaries need guards/tests; deciding whether a prompt is identity-related is judgment. |
| `plugins/amadeus/skills/image-generation/SKILL.md:1-23` | Generate-vs-search route, provider policy, reference limits, lifecycle. Limits/provider selection are typed/runtime checks; intent distinction and concise reply are judgment. |
| `plugins/amadeus/skills/image-upscale/SKILL.md:1-30` | Explicit upscale intent and source-image scope. Existing native tool can enforce limits; whether the user requested enhancement is judgment. |
| `plugins/amadeus/skills/kook/SKILL.md:1-11` | KOOK group-only bounded lookup. Context identity/tool schemas can enforce; proactive-vs-interactive intent is policy. |
| `plugins/amadeus/skills/luckin/SKILL.md:1-18` | Native tool-only purchase, sender identity, explicit confirmation, pickup/payment. Tool flow, confirmation state and ownership should be enforced in app/tests; intent and explaining official steps remain judgment. |
| `plugins/amadeus/skills/macos-host/SKILL.md:1-41` | Bounded read-only host metrics and SoC caveats. Typed payload/status supports automated rendering checks; interpreting limitations in prose is judgment. |
| `plugins/amadeus/skills/market/SKILL.md:1-32` | Public market tool selection and truthful unavailable status. Tool registry and schemas are code facts; when to send a scheduled notice depends on status/state and should be tested. |
| `plugins/amadeus/skills/media-organizer/SKILL.md:1-17` | Explicit item selection, plan/confirmation before move, naming. Filesystem allowlist and `confirm=true` should be enforced by tool/API; identifying intended item remains user-intent judgment. |
| `plugins/amadeus/skills/my-coffee/SKILL.md:1-338` | Third-party ordering and token workflow. This is the largest high-risk skill; API schemas, authorization, draft/confirm order, and secret handling should be code/test enforced. The file's token precedence/permission rules need owner/security review before any pruning. |
| `plugins/amadeus/skills/nas/SKILL.md:1-11` | Fixed status/disk/sleep actions; tool schema/action authorization can enforce. User intent for owner-only sleep remains judgment. |
| `plugins/amadeus/skills/owner-notification/SKILL.md:1-17` | Structured event to fixed owner DM. `plugins/amadeus/src/owner.ts` and outbox enforce destination/event boundary; caller intent/idempotency still needs review. |
| `plugins/amadeus/skills/product-radar/SKILL.md:1-13` | Native structured tools, no parsing of commands. Tool schema enforces shape; ambiguous request interpretation remains judgment. |
| `plugins/amadeus/skills/steam/SKILL.md:1-56` | Account linking/announcements, Steam-vs-PUBG scope, freshness and tool source. Account ownership and duration fields can be typed/tested; user identity and asking whether a linked account is theirs require judgment/confirmation. |
| `plugins/amadeus/skills/voice-reply-mayuri/SKILL.md:1-51` | Voice trigger, Japanese speech/Chinese caption contract, pronunciation/tone. Delivery parts are typed in DeliveryEnvelope; language and expressive choices are judgment. |
| `plugins/amadeus/skills/voice-reply-okabe/SKILL.md:1-58` | Same voice contract with character-specific wording/tone. Typed delivery can validate structure; language/style is irreducible. |
| `plugins/amadeus/skills/voice-reply/SKILL.md:1-96` | Voice lease, speech/caption matching, emotion metadata and clip IDs. Voice lifecycle/lease and message structure already partly enforced by `voice-reply-prompt.ts` and delivery types; natural wording/emotion remains judgment. Runtime reads this file (`plugins/amadeus/src/voice-reply-prompt.ts:53-55`). |
| `plugins/amadeus/skills/vps/SKILL.md:1-153` | Read-only tools, unknown/partial states, accounting distinctions, thresholds and report shape. Read-only capabilities and structured fields are code-enforceable; numerical display has test candidates; attribution/security conclusions and concise explanation remain judgment. |
| `plugins/amadeus/skills/web-image/SKILL.md:1-27` | Search existing images vs generate new ones, source/link limits. Tool selection based on user intent remains judgment; result URL/source validation is enforceable. |
| `plugins/pubg/skills/pubg/SKILL.md:1-212` | Identity-first native PUBG tools, required query order, coverage/provenance and display. Tool sequence, required identifiers and incomplete coverage can be asserted with tests/types; recognizing request period/subject and explaining incomplete evidence remain judgment. |
| `skills/add-whatsapp-agent/SKILL.md:1-84` | Companion-agent files/config/validation/provisioning checklist. File existence, config shape and focused tests can be generated into scaffolding/checks; approval/owner-provisioning boundaries remain judgment. |
| `skills/agent-checkpoint/SKILL.md:1-11` | Checkpoint conditions and required record fields. Checkpoint schema and eligibility can be code-enforced; deciding whether an operation is materially risky remains judgment. |
| `skills/developer-workflow/SKILL.md:1-26` | Select smallest verification/deployment level. `pnpm devctl` and scripts encode most command mechanics; choosing the right level and whether deployment was requested remains judgment. |
| `skills/release-and-migration/SKILL.md:1-28` | Release and migration sequence. Existing release tools/tests encode much of the flow; risk classification and external authorization remain judgment. **Stale prose:** `:10-12` references removed `apps/agent-runtime` and `scripts/deploy-agent-runtime.sh`, and `:15` points at machine `ubuntu`; do not restore those paths. |

## Active architecture and specification surface

| File / lines | Restates code/types | Mechanically enforceable candidates / evidence | Irreducible judgment |
|---|---|---|---|
| `docs/ARCHITECTURE.md:1-361` | Current package/runtime ownership, tool and release descriptions. | Layer imports, plugin bootstrap, skill presence and prompt injection have checks in `scripts/check-architecture.mjs` and `scripts/test-check-architecture.mjs`; typed contracts belong in package exports. | Choosing capability boundaries and accepting operational tradeoffs. Document states itself that historical deployment sections may be stale (`:31`). |
| `docs/CAPABILITY_TEMPLATE.md:1-291` | Repeats architecture ownership and delivery fields. | Checklist metadata could become schema/CLI template validation; existing `scripts/check-architecture.mjs` checks selected forbidden workspace/persona boundaries. | Whether a new capability needs a particular external service, privacy boundary, or rollback plan. |
| `docs/ENGINEERING_POLICY.md:1-145` | Duplicates root AGENTS release, verification, deployment, and checkpoint instructions. | Secrets, architecture, version and migration gates are partly executable (`pnpm check:secrets`, `scripts/check-architecture.mjs`, version tests, `scripts/devctl.py`); compare source workflow before removing any rule. | Runtime authorization, live health and target-specific risk cannot be inferred from Git prose. Contains conflicting/historical Gate-Local deployment claims (`:5-13` vs `:37-110`). |
| `docs/DEVELOPER_WORKFLOW.md:1-70` | Workflow command explanations. | `scripts/developer-workflow.sh`, `scripts/devctl.py`, workflow tests encode levels and commands. | Selecting the appropriate level for a task. |
| `docs/RELEASE_ENGINEERING.md:1-167` | Lab version/tag/release process. | Version transition and release behavior have script/tests (`scripts/amadeus-version.sh`, `scripts/test-amadeus-version.sh`, `scripts/lab-auto-release.py`). | Explicit formal-release authorization and whether runtime evidence suffices. |
| `docs/VALIDATION_MATRIX.md:1-74` | Maps work types to validation commands. | Most commands exist in `package.json` and `scripts/devctl.py`; tests can validate mapping drift. | Which changed surfaces are affected where dynamic changes are involved. |
| `docs/GATE_MEMORY_ARCHITECTURE.md:1-589` | Memory schema, services and interfaces. | SQL migration schemas/types and package boundaries can be checked; `apps/pubg-saas` tests cover code contracts. | Retrieval relevance, retention and memory behavior acceptance. |
| `docs/GATE_MEMORY_PACKAGE_BOUNDARY.md:1-108` | Package/import ownership. | `scripts/check-architecture.mjs` currently blocks Gate from importing Amadeus/OpenClaw; extend guard for the stated boundary if absent. | Whether a proposed shared abstraction is truly domain-neutral. |
| `docs/GATE_MEMORY_OPERATIONS.md:1-257` | Operational command and backup descriptions. | Script invocations, migration order, required artifacts are testable; some controls have dedicated rehearsal scripts. | Whether external system state is ready and whether a rollback is safe. |
| `docs/GATE_MEMORY_ACCEPTANCE.md:1-91` | Acceptance behavior for memory. | Ingest, recall, consent, tenant isolation, and retention probes can be automated. | Human relevance/quality judgment and owner approval. |
| `docs/COMMUNITY_PRIVACY_RELEASE_GATE.md:1-38` | Community privacy gate. | Public bundle/secret and data boundary checks are partly enforced by `check:secrets`/architecture checks. | Whether disclosures are understandable and privacy risk acceptable. |
| `docs/PRIVACY_RUNTIME_CLASSIFICATION.md:1-72` | Runtime/data classification categories. | Data flow and path classifications can be typed/validated if represented as a manifest; currently mostly prose. | Residual privacy impact and acceptable retention. |
| `docs/STORAGE_RETENTION_POLICY.md:1-38` | Retention durations/locations. | Schedulers, prune scripts, and retention config can be asserted against policy. | Legal/owner retention choice and restore tradeoffs. |
| `infra/network-observatory/docs/architecture.md:1-29` | Component/service topology. | Ports, service definitions and schema can be compared with compose/config. | Topology design and operational failure tradeoffs. |
| `infra/network-observatory/docs/acceptance.md:1-65` | Acceptance checklist and expected service facts. | Probe scripts/health endpoints can automate most stated checks. | Whether capture quality is sufficient for the investigation goal. |
| `infra/network-observatory/docs/deployment.md:1-28` | Install/deploy command sequences. | Scripts and compose can be the source of exact commands; add command drift checks if used. | Choosing apply timing/target and deciding whether interruption is acceptable. |
| `infra/network-observatory/docs/security-privacy.md:1-20` | Data handling and security behavior. | Storage paths, access modes and retention config can be verified. | Privacy sufficiency and acceptable operational observability. |
| `infra/network-observatory/docs/storage-retention.md:1-16` | Retention facts/configuration. | Scheduler/config tests. | Retention tradeoffs. |
| `infra/network-observatory/docs/troubleshooting.md:1-83` | Diagnostic commands/status mapping. | Script command existence and known status branches are testable. | Choosing next diagnostic based on observed evidence. |

The 50 `spec-or-reference` files are classified by file and section in [SPECS_AUDIT.md](SPECS_AUDIT.md). This is a semantic review of normative claims and implementation boundaries, not a fresh runtime validation of every dated fact.

## Review scope and limits

The root `AGENTS.md`, all 25 `SKILL.md` files, the 50 spec/reference files, and 14 runtime persona/agent seed files received file- or section-level semantic review. The 65 `.agent/` task/checkpoint records and shared README/reference/archive documents are inventoried but are not default-loaded instructions. Their dated imperative text should be treated as historical unless a user-selected task explicitly activates it.

`claims.tsv` segments tracked text into 11,652 passages and gives provisional regex labels (`restatement?`, `enforceable?`, `judgment?`, `unresolved`). Those labels are triage hints, not a semantic verdict for each sentence; the 6,278 unresolved passages remain unresolved. Do not interpret this scan as 11,652 individually verified claims. All active instruction surfaces in the requested scope are covered in the manual file/section reviews and the ablation results.
Cursor rules: zero tracked `.mdc`, `.cursorrules`, or `.cursor/` rules at this baseline. One ignored local `.claude-brief-steam-group-tools.md` (1,616 bytes) is listed separately in `inventory-untracked.tsv`; it is a one-task brief, not a repository-wide instruction, and was not modified.

## Existing enforcement evidence and conversion gaps

- Architecture and capability boundary checks: `scripts/check-architecture.mjs:86-90, 186-205, 291-302`; fixtures in `scripts/test-check-architecture.mjs:25-90`.
- Secret scan entry point: `package.json` `check:secrets`; implementation in `scripts/check-secrets.sh`.
- Version carry and notes behavior: `scripts/amadeus-version.sh:14-19, 83-116`, tested in `scripts/test-amadeus-version.sh:1-64`.
- Agent-facing runtime prompt injection: `plugins/amadeus/src/voice-reply-prompt.ts:53-55`; not all skills are injected by default.
- Stale release skill path: `skills/release-and-migration/SKILL.md:10-15` references retired agent-runtime paths. The code boundary should delete or replace this stale prose after experiment, not re-enable the retired runtime.
- Existing architecture/skill checks validate skill files exist; they do not prove skill text was loaded or useful. Transcript-level ablation is required for that claim.

## Changes made before the scored ablation

- Corrected the root worktree/main-merge contradiction and Gate-Local M2 clearance statement against the repository's task-worktree rule and `scripts/tests/test_gate_autopilot.py::test_paused_m2_without_clearance_does_not_block_safe_candidate`.
- Replaced dead release-skill references to `apps/agent-runtime`, `scripts/deploy-agent-runtime.sh`, and machine `ubuntu` with current `devctl`, Lab formal-release, host-profile, and recovery boundaries.
- Corrected active root/architecture/README paths from nonexistent local `packages/pubg-domain` and `packages/presentation` directories to their actual `@rine-kit/*` dependencies, whose source is maintained in the separate rine-kit repository. Corrected the developer workflow skill's removed smoke script reference.
- Added architecture checks and fixtures that reject these contradictions, retired paths, and package paths in active architecture text. `pnpm test:architecture`, `pnpm check:architecture`, `git diff --check`, and `pnpm check:secrets` passed before the second cleanup commit.
- The scored task source (`plugins/amadeus/src/shared/units.ts` and `plugins/amadeus/tests/homelab-report.test.ts`) did not change from the 631cbd inventory baseline.
