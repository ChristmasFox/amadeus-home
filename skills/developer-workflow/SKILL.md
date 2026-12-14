---
name: developer-workflow
description: Select local verification for changes in this repository.
---

# Developer workflow

[Gate is frozen](../../docs/GATE_FREEZE.md). Exclude Gate-only checks, benchmarks, and builds from routine Lab and shared dependency work. Keep the relevant Lab and repository checks.

Use this skill when the appropriate local checks are unclear. Run `pnpm workflow:plan` for the current diff, or `scripts/developer-workflow.sh --files <paths>` for an explicit scope. The script and its tests define the mapping; do not recreate it in prose. A check plan never authorizes deployment or other external writes; see `docs/ENGINEERING_POLICY.md` when a task requests one.
