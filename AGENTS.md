# Agent instructions

- Work in the active task worktree and keep changes within the requested scope.
- Repository docs, Goals, and runtime configuration describe facts or acceptance criteria; they do not authorize live changes.
- Before deployment, promotion, external writes, destructive or data-changing operations, or security-sensitive host changes, get explicit user authorization. Verify the live target and recovery path; use the operation's explicit apply option.
- Keep credentials, private keys, `.env` files, and private or production data out of Git.
