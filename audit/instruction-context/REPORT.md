# Agent-context audit and ablation results

## Summary

At the baseline, the inventory contained 210 Markdown-like agent-facing, specification, reference, or historical files totaling 1,143,541 bytes. It included 25 skills, 50 spec/reference documents, 65 `.agent/` historical records, 14 runtime persona/agent seeds, and zero tracked Cursor rule files. The current inventory is regenerated in `inventory-current.tsv`; the baseline list and byte sizes are in `inventory.tsv`. A separate ignored local brief is recorded in `inventory-untracked.tsv`.

`claims.tsv` segments baseline text into 11,652 passages and assigns regex-based candidate labels: 3,115 restatement candidates, 2,073 enforceability candidates, 186 judgment candidates, and 6,278 unresolved. Those labels are triage only, not semantic verdicts. Manual review covers the root rules, all 25 skills, all 50 spec/reference files, and 14 runtime prompt seeds. The 65 `.agent/` records and shared README/archive documents are inventoried as historical/reference material, not default-loaded instructions. See `REVIEW.md`, `SPECS_AUDIT.md`, `REVIEW_RUNTIME_SEEDS.md`, and `review_specs_b.md` for file/section classifications and evidence.

The audit removed duplicated workflow, validation, architecture, and Gate Memory implementation prose; kept concise ownership and human authorization boundaries; and added a 2,048-byte architecture limit for auto-loaded `AGENTS.md`. The Gate Memory doc's stale feature-flag defaults are replaced by source/test pointers, with a regression guard. `docs/RELEASE_ENGINEERING.md` remains an operator runbook because promotion, live readiness, and recovery decisions depend on current external state; exact mechanics are implemented by the linked release tools and checks.

## Ablation protocol and scorecard

The registered task repairs shared HomeLab/NAS binary-capacity formatting. It has eight automated probe groups and two blind-review criteria. The prune rule requires a larger condition to beat the smaller condition by at least 2 median points and in at least two of three paired replicates. The three scored conditions share the same `e13c5211...` baseline parent and differ only in `AGENTS.md`; the coding model was `gpt-6-luna`. The separate blind judge was `gpt-5.6-luna`. See the preregistration and amendments for the exact prompt, rubric, setup deviations, and pairing interpretation.

| Condition | Injected bytes | Probe passes | Composite scores | Median (range) | Paired wins vs smaller |
|---|---:|---:|---|---:|---:|
| C: minimal root | 98 | 7/8, 7/8, 7/8 | 4, 4, 4 | 4 (4–4) | — |
| B: domain-only | 13,144 | 6/8, 7/8, 8/8 | 4, 4, 10 | 4 (4–10) | 1/3 vs C |
| A-full: all root rules + 25 skills | 129,317 | 7/8, 7/8, 7/8 | 4, 4, 4 | 4 (4–4) | 0/3 vs B |

All 12 task patches included focused regression tests that failed on the unchanged baseline. The composite cap reduced any candidate with a failed required probe to at most 4, so only B's 8/8 replicate scored above 4. The three A-prefix diagnostics each loaded 32,768 bytes and scored 4; they are excluded from A-full. The original A attempts were truncated by the app-server's 32 KiB default. A-full reruns used a per-process 262,144-byte override; no shared configuration was changed.

**Prune result:** C→B fails: B's median gain is 0, and it wins only 1/3 ordinal pairs. B→A-full fails: A's median gain is 0, and it wins 0/3 pairs. Therefore, neither larger text set earns the tested task's context window under the preregistered rule. The root's final concise rules are limited to worktree/scope and authorization/privacy judgment that code cannot grant or infer. The code-enforceable size cap guards against re-expansion.

This experiment evaluates a coding task where the included skills are irrelevant or only adjacent; it does not prove that a capability skill is useless when an agent actually performs that capability. The product `SKILL.md` files therefore remain on-demand runtime capability instructions, not auto-loaded root text. The tested HomeLab/NAS/VPS instruction bundle is removed from the default coding context by pruning the root bundle; those product skill files remain available for their separate runtime purpose. No per-skill quality claim is made from this aggregate experiment.

## Transcript audit: opened vs loaded

The exact run-by-run command read trace is in `experiment/runs/<id>/read-trace.json`; `TRANSCRIPT_AUDIT.md` explains the distinction between an opened file and text injected through the generated `AGENTS.md`.

- A runs separately opened `docs/ENGINEERING_POLICY.md` in five runs and `docs/DEVELOPER_WORKFLOW.md` in two. `skills/developer-workflow/SKILL.md` was opened separately once. Two A-full runs also opened the machine-level installed developer-workflow skill, outside the repository.
- One C run explicitly read its generated `AGENTS.md`. No B/C run opened an extra skill or architecture/spec document.
- Of 25 repository skills, 24 were never opened as separate files. Their text was nevertheless injected into A-full; HomeLab, NAS, and VPS skill text was injected into B. The full list of never-opened scoped docs and skills is `NEVER_OPENED.tsv`.
- Of 50 spec/reference documents, only Engineering Policy and Developer Workflow were opened. The remaining 48 were not opened in any scored or diagnostic run. Across the 12 transcripts, no other architecture/spec file was opened.
- The A-full root's instruction to inspect Engineering Policy caused additional reads and `pnpm devctl goal status` attempts without Goal state; those actions did not improve its median. No condition-map, other candidate patch, branch name, score, or result was observed by a coding run.

No condition leak was found. The policy/workflow reads in A were prompted by A's injected root text, not an undeclared condition. An early evaluator invocation used an unsupported `--offline` placement and was discarded; all 12 artifacts were rebuilt and reprobed with the corrected offline setup. Environment-generated `node_modules` links were removed from trial worktrees; no network or runtime service was used.

## What changed and why

| Surface | Baseline bytes | Current bytes | Classification and action |
|---|---:|---:|---|
| Root `AGENTS.md` | 21,359 | 564 | Removed workflow, release, directory, and source restatements. Kept only task scope, authorization, live-target/recovery, and private-data boundaries. |
| `docs/ARCHITECTURE.md` | 26,011 | 1,757 | Replaced implementation inventories with durable ownership boundaries and source map. |
| `docs/ENGINEERING_POLICY.md` | 10,515 | 899 | Kept only human authorization and risk boundaries; scripts define mechanics. |
| `docs/DEVELOPER_WORKFLOW.md` | 3,961 | 611 | Replaced path matrix and command restatements with links to implementation/tests. |
| `docs/VALIDATION_MATRIX.md` | 4,815 | 414 | Removed the stale duplicate matrix; points to the executable workflow selector and tests. |
| `skills/developer-workflow/SKILL.md` | 1,838 | 510 | Removed command/path claims duplicated by `devctl` and workflow tests. |
| `docs/GATE_MEMORY_ARCHITECTURE.md` | 36,768 | 2,698 | Removed the dated implementation audit log and duplicated schema/flag/API contracts; retained product/privacy boundaries, recovery judgments, and source/test pointers. |

`scripts/check-architecture.mjs` now rejects root instructions larger than 2,048 bytes and rejects the stale Gate Memory default-off claims. `scripts/test-check-architecture.mjs` has fixtures for both regressions. `pnpm check:secrets` already runs in the product CI workflows, so it is not repeated as a root instruction. Release-note trailer wording remains an output-quality preference from the user-provided session rules; the repository's release parser accepts fallback summaries, so no hard requirement was invented in CI.

## Inventory and limits

`inventory.tsv` contains the 210-file baseline inventory with byte sizes and audience classes; `inventory-current.tsv` covers the post-change working tree, including this report and audit artifacts. `claims.tsv` is generated from baseline content to preserve the before-state. The manual reviews assign one of: (1) restates code/types, delete or source-link; (2) mechanically enforceable, implement check/test then remove prose; (3) irreducible judgment, keep concise; or historical/status record. They identify concrete references and actions, but do not claim every archival sentence was manually validated against current runtime. Cursor count was zero at baseline; the ignored local brief remains unchanged.
