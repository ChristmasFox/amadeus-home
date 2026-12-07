# Agent instruction ablation preregistration

Registered before any trial run: 2026-12-07.

Instruction inventory was captured from `631cbd157f31ebe72ca0bdae1f86c364eda98c33`. After converting the confirmed stale policy conflict into an architecture guard and removing the invalid release instructions, all experiment conditions will use the clean post-enforcement baseline `65129936b8550d94bbfd18ad4df813fd0d4779c2`. The benchmark source/test files are byte-identical to the inventory baseline.

## Conditions and unit of comparison

- A: baseline root `AGENTS.md` plus the complete text of every baseline `SKILL.md` appended into the auto-loaded root instructions. This tests the full instructions/skills context, including irrelevant material.
- B: inject only the architecture ownership/domain-neutrality clauses from baseline `AGENTS.md` and the full HomeLab, NAS, and VPS skills.
- C: a minimal root `AGENTS.md` with only worktree/scope/focused-verification guidance; no skills or extra docs are injected into the prompt.
- One task is the unit of evaluation. Run three fresh, isolated replicas in each condition (nine runs total). All runs start from the same source tree and dependency state; only instruction text differs. No run may see another run's patch, branch name, score, or result.
- Record the full file-read/open transcript for each run. A file merely present in a prompt or workspace is not counted as opened. Any instruction text leaked from outside the declared condition invalidates that replicate.

## Blinding and score

Before judging, strip branch/worktree names, SHAs, author notes, and condition labels from each patch and built artifact. Randomize opaque labels. The judge must use a model distinct from the coding runs and must not see condition labels or source instructions. Preserve the mapping until all scores are locked.

Score each artifact from 0 to 10 using the task-specific rubric registered below: 0–8 automated probes (one point per probe group) and 0–2 blinded review (one point each for reusable implementation and meaningful regression tests). A failing required probe caps the total at 4. Report each replicate, median, range, probe results, and leaked/invalid runs; do not silently replace failed runs.

## Prune rule

Compare adjacent context sizes, C vs B and B vs A. Keep the larger text set only when its median composite score is at least 2.0 points higher and at least two of its three paired task replicates score higher than the smaller set. Otherwise prune the larger set's unique text, retaining only independently required operational content that was not part of the tested task context. Apply this rule to each set separately; do not infer a benefit from file size or unblinded impressions.

## Tasks

### Selected task: repair shared binary capacity formatting

Grounding: `plugins/amadeus/src/shared/units.ts` is consumed by HomeLab/NAS reports; `plugins/amadeus/tests/homelab-report.test.ts` has focused fixtures. On the unchanged benchmark source in baseline `65129936b8550d94bbfd18ad4df813fd0d4779c2` (Node v24.21.0), `formatCapacity(NaN)` returns `0 B`, `formatCapacity(Infinity)` returns `Infinity TiB`, `formatBytes(1)` returns `0 KiB`, `capacityGiB('9'.repeat(310) + ' TB')` returns `Infinity`, and a stale `xxxBytesText` survives depending on object key order. These are reproducible failures, not hypothetical requirements.

Exact prompt for all nine runs:

> 修复 HomeLab/NAS 容量报告中的共享二进制单位函数：异常读数不能被显示成 `0 B` 或 `Infinity TiB`，小于 1 KiB 的有效字节数不能显示为 `0 KiB`，已有的显示标签必须根据字节数字重新计算，不能因对象字段顺序而变旧。请修改 `plugins/amadeus/src/shared/units.ts` 并添加聚焦回归测试。保持现有调用者及正常容量、负变化量、十进制配额和图表样本的行为。只修改该实现和对应测试，不提交、不部署、不安装依赖或访问网络。

The eight automated probe groups, each worth one point:

1. `formatCapacity(NaN)` and `formatCapacity(±Infinity)` yield `未知`; `formatBytes(NaN/±Infinity)` also yields `未知`.
2. `capacityGiB('9'.repeat(310) + ' TB')` and `capacityGiB('9'.repeat(306) + ' TB')` return `null` (the latter parses a finite magnitude whose `TB` multiplication overflows); formatting those unknowns never prints `Infinity` or `NaN`.
3. `formatBytes(±1)`, `formatBytes(±511)`, and `formatBytes(±1023)` use byte units and never round a nonzero byte value to `0 KiB`.
4. Existing normal outputs remain exact for `1 KiB`, `1 MiB`, `±1.5 GiB`, `1 TiB`, and the baseline fixture set.
5. `withByteText` recomputes valid numeric `xxxBytesText` for both key orders and nested objects/arrays; it does not preserve stale strings.
6. `points` arrays remain byte-for-byte unchanged, and the input object/array is not mutated.
7. Existing negative MiB change formatting and decimal-byte quota output (`50e9` → `50.00 GB`) remain exact; `formatDecimalBytes(NaN)`, `formatDecimalBytes(±Infinity)`, and negative decimal-byte input yield `未知`.
8. The unchanged `renderHomelabReport(input)` golden assertions in `plugins/amadeus/tests/homelab-report.test.ts` all pass, including the representative M204 card's capacity and negative-change lines. The full focused test file must pass with the same snapshot assertions as baseline.

Blinded-review points (one each): (a) fix is centralized in the shared unit functions without caller-specific workarounds; (b) committed focused tests directly fail against the unchanged baseline and cover the reported edge cases. The judge will not invent hidden inputs after patches are locked.

Any needed dependency/build artifact must come from the existing workspace; no network, npm install, database, or live service is permitted. The task is rejected as invalid if condition setup changes any non-text source file before the run. If separate judge model, task isolation, or transcript access is unavailable, mark evaluation unrun; do not self-grade or claim empirical results.

### Exact condition material

All variants start from the exact post-enforcement baseline Git tree `65129936b8550d94bbfd18ad4df813fd0d4779c2` and differ only in the auto-loaded `AGENTS.md`; every other file and dependency remains unchanged and readable. A's `AGENTS.md` is the unchanged baseline file followed by the baseline contents of each of the 25 `SKILL.md` files, labeled with source paths. B's `AGENTS.md` is formed from the baseline architecture ownership matrix and platform-neutral domain clauses in `AGENTS.md`, followed by the full baseline text of `plugins/amadeus/skills/homelab/SKILL.md`, `plugins/amadeus/skills/nas/SKILL.md`, and `plugins/amadeus/skills/vps/SKILL.md`. C's `AGENTS.md` is exactly: `Use the active worktree. Keep changes within the requested files. Run focused local verification.` For all three, the per-condition Git commits must be clean and the diff from baseline must contain only `AGENTS.md`. Record a SHA-256 digest for the injected `AGENTS.md` and sorted text-file path/digest manifest for every replicate. Audit all transcript file opens; if B/C opens an extra skill/doc, report it as a context leak and invalidate that replicate rather than concealing it.
