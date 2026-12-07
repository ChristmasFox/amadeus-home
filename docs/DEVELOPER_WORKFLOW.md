# Developer workflow

Use `pnpm workflow:plan` to see the checks selected for the current diff, or pass explicit paths to `scripts/developer-workflow.sh --files`. `pnpm workflow:verify` runs the selected local checks. The implementation and regression contract are `scripts/developer-workflow.sh` and `scripts/test-developer-workflow.sh`; this document does not duplicate their path matrix.

A plan or passing source check does not authorize a deployment or external write. Follow the explicit approval boundaries in [Engineering Policy](ENGINEERING_POLICY.md) and the requested release or migration procedure.
