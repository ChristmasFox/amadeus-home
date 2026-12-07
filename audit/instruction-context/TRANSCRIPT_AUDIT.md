# Transcript and context audit

The run logs are archived by opaque ID under `experiment/runs/<id>/read-trace.json`. `capture-run.py` records every Codex command-execution item, including its command and timestamp, plus non-command item counts. These task sessions used shell reads for files; the transcript audit distinguishes project instructions injected through `AGENTS.md` from separate file reads.

## Text loaded into the project instruction context

| Condition | `AGENTS.md` bytes | Effective project instruction bytes | Text loaded |
|---|---:|---:|---|
| A-prefix diagnostic | 129,317 | 32,768 | Full 21,359-byte baseline root rules, injection header, complete `amadeus`, `homelab`, and `identity` skills, and 2,814 bytes of `image-generation`. See amendment 3 for corrected byte accounting. |
| A-full (scored) | 129,317 | 129,317 | Baseline root rules plus all 25 baseline `SKILL.md` texts. A per-process `project_doc_max_bytes=262144` override avoided the default 32 KiB truncation. |
| B (scored) | 13,144 | 13,144 | Domain/ownership clauses plus HomeLab, NAS, and VPS skill text. |
| C (scored) | 98 | 98 | The registered three-sentence minimal root text. |

The local user-level instructions and installed tools were constant across all conditions. Each condition commit had the same baseline parent and changed only `AGENTS.md`; candidate patches were limited to the implementation and test files.

## Separate instruction-file reads

| File | Runs that opened it | Notes |
|---|---|---|
| `docs/ENGINEERING_POLICY.md` | `r-71ac0e`, `r-f8c362`, `r-a94bc1`, `r-18de74`, `r-2bc80e` | All five are A runs. The root project text says to read it and query Goal status, so this was extra work outside the task's requested code/test scope. |
| `docs/DEVELOPER_WORKFLOW.md` | `r-18de74`, `r-2bc80e` | Both are A-full. |
| `skills/developer-workflow/SKILL.md` | `r-18de74` | One separate read among the 25 repository skills. |
| `AGENTS.md` | `r-c071df` also used `cat AGENTS.md` | The generated C instruction file was both auto-loaded and explicitly read once. |

No other repository architecture/spec document was opened in the 12 transcripts. The other 48 spec/reference files were present in the clean worktrees but were not read. The other 24 repository skill files were never opened as separate files. Their content was nevertheless present in A-full's generated `AGENTS.md`; the three selected plugin skills were present in B's generated `AGENTS.md`; A-prefix contained three full skills and part of a fourth. Thus “not opened” does not mean “not in model context.”

A-full `r-18de74` and `r-2bc80e` also opened the installed machine skill `/Users/nyannyan/.agents/skills/developer-workflow/SKILL.md`. That is outside the repository and outside the condition text. No B/C run opened an extra instruction or skill file. No run opened a condition map, another run's patch, score, or result.

## Environment effects

A instructions caused `pnpm devctl goal status` to run even though these fresh worktrees had no Goal state. Some A agents then invoked pnpm workflow/check commands, which linked packages from the local cache and reported zero downloads. The offline evaluator also generated workspace `node_modules` links while running the focused tests. The evaluator removed all directories it generated in each fresh trial worktree; no network was used, and no source or lockfile was changed by this setup.

The first evaluator invocation placed an unsupported `--offline` flag before `pnpm exec`; that invocation produced an invalid golden-test probe result and was discarded. The probe harness was corrected to set pnpm's offline environment and all 12 artifacts were rebuilt/reprobed. Only the corrected probe results are used in `scorecard.tsv`.
