# Ablation preregistration amendment 2

Registered: 2026-12-07 04:08 UTC, before the full-text A reruns.

The task prompt, probe rubric, blinded-judge criteria, 2.0-point prune threshold, and B/C injected text are unchanged.

The local Codex configuration has no `project_doc_max_bytes` override. The bundled app-server uses a default 32 KiB project-instruction budget and truncates oversized `AGENTS.md` content. Condition A's generated `AGENTS.md` is 129,317 bytes; its first three runs therefore measured only the first 32,768 bytes, not the preregistered full instruction-and-skill text. Those three runs are retained as `A-prefix` diagnostics and excluded from the full-A median. The observed prefix contains the complete 13,144-byte root rules and only the earliest appended skill text.

To measure the registered full-A condition without changing shared `~/.codex/config.toml`, three additional fresh A worktrees will use a per-process app-server override `project_doc_max_bytes=262144`. This is large enough for the 129,317-byte injected file plus user-level project instructions. B's 13,144-byte and C's 98-byte instruction files fit under the default 32 KiB limit, so their effective injected text is unchanged by the override. The override is passed only to the experiment app-server process; it does not persist in user configuration. The condition commits still differ from the common baseline only in `AGENTS.md`.

No scores from the A-prefix runs will be substituted for full A. Their diffs, probes, opened files, and token events remain archived and will be reported separately as a loader-cap finding.
