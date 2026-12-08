# Agent instructions

- Work in the active task worktree and keep changes within the requested scope.
- Repository docs, Goals, and runtime configuration describe facts or acceptance criteria; they do not authorize live changes.
- Before deployment, promotion, external writes, destructive or data-changing operations, or security-sensitive host changes, get explicit user authorization. Verify the live target and recovery path; use the operation's explicit apply option.
- Never manually build, tag, or deploy OpenClaw images (no ad-hoc `docker build`, custom image tags, or manual `scripts/deploy-openclaw.sh --apply`). All OpenClaw changes must be merged/pushed to `main` so `scripts/lab-auto-release.py` builds and deploys the canonical candidate image (`local/openclaw-amadeus:git-<sha>-<stamp>`).
- Keep credentials, private keys, `.env` files, and private or production data out of Git.
