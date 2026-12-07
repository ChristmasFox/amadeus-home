# Validation entry point

The path-to-check matrix is implemented by `scripts/developer-workflow.sh` and tested by `scripts/test-developer-workflow.sh`. Use `pnpm workflow:plan` to inspect the current mapping and `pnpm workflow:verify` to run it; do not maintain a second hand-written matrix here.

Validation is not deployment permission. Runtime changes still follow [Engineering Policy](ENGINEERING_POLICY.md).
