# Ablation preregistration amendment 1

Registered: 2026-12-07 03:27 UTC, before the scored replicate series.

The scoring rubric, exact task prompt, eight automated probe groups, two blinded-review criteria, and 2.0-point prune threshold in `PREREGISTRATION.md` are unchanged.

The scored series will use baseline `e13c5211de54840523739ff0313e46bbd7258dc8`. A source audit found active instructions and architecture docs pointing at local `packages/pubg-domain` / `packages/presentation` directories that do not exist in this checkout, plus a retired `smoke-agent-runtime.sh` reference. These were corrected to the actual `@rine-kit/*` dependencies and guarded by `pnpm check:architecture`. This text cleanup occurred before any scored replicate.

One A-condition run was started on the earlier baseline `65129936b8550d94bbfd18ad4df813fd0d4779c2`. It completed without running tests. It is retained as a protocol pilot only, is excluded from all scores and medians, and is archived at `audit/instruction-context/experiment/pilot/`. The final data set still requires nine fresh runs, three per condition, starting from the new common baseline. The `units.ts` implementation and HomeLab report test are byte-identical between the old and new baselines.

The repository-wide `~/.codex/AGENTS.md` and system instructions remain constant across all trials; this experiment varies only the repository's auto-loaded `AGENTS.md` text. Any global host text that cannot be inspected in the task transcript is recorded as an uncontrolled but fixed context limitation, not attributed to a tested condition.

The nine coding runs use the configured `gpt-6-luna` model at the same reasoning setting. Blinded review uses a separate low-cost Luna model (`gpt-6.2-luna`) in a scratch context that contains only randomized diffs, built artifacts, automated probe results, and the registered two-point review criteria; it receives no condition mapping, transcripts, repository instructions, branches, or SHAs.

Run order is fixed before launch: B, A, C, C, B, A, A, C, B. Each run receives an opaque random worktree/thread name unrelated to its condition.
