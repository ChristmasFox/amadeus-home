---
name: agent-checkpoint
description: Record a recoverable Codex engineering checkpoint after a meaningful repository phase.
---

# Agent Checkpoint

- Inspect live state from `VERSION`, `docs/PROJECT_STATE.md`, `python3 scripts/lab-auto-release.py status`, `git status --short --branch`, and `git log -5 --oneline --decorate`. Do not treat historical `docs/CONTEXT.md` snapshots as live state.
- Record what changed, what was verified, the current Git commit and branch, runtime assumptions, unresolved risks, and the next concrete task.
- Use checkpoints only for deploy, release, migration, storage or database mutation, security-sensitive runtime changes, or other explicit rollback risks. Write a dated checkpoint under `.agent/checkpoints/` and track unfinished follow-ups in `.agent/tasks/`. Do not copy mutable release versions or commit SHAs into `docs/PROJECT_STATE.md`, `docs/CURRENT_TASK.md`, or `.agent/state.md`.
- Run the smallest relevant tests plus `pnpm check:secrets` and `git diff --check`; do not claim completion when a required check is skipped.
