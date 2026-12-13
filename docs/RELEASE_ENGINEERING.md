# Lab / Gate release engineering

A change to Lab on `main` triggers an automatic candidate deployment.
Formal Lab releases need separate approval. Gate M2 remains paused, and this
runbook does not authorize Gate-Staging/Prod promotion.

## Product identities

| Product | Version | Release notes | Formal tag | Local state |
| --- | --- | --- | --- | --- |
| Lab | Root `VERSION` | Root `RELEASE_NOTES.md` | `lab/vX.Y.Z` | External Lab maintenance profile |
| Gate | `apps/pubg-saas/package.json.version` | `apps/pubg-saas/RELEASE_NOTES.md` | `gate/vX.Y.Z` | Separate environment; M2 remains paused |

Root `package.json.version` is monorepo metadata. A Lab candidate retains
the current `VERSION` and identifies its source by commit SHA. Gate versions
remain independent. The recorded image digest is the artifact identity; the
Docker tag is a locator.

New image builds carry OCI labels for source revision, product version, and
build timestamp, plus
`com.amadeus.release.provenance=amadeus-product-release-v1`. The marker
distinguishes product values from labels inherited from an upstream base
image. The Lab runtime reader trusts standard labels only when this marker is
present; legacy images fall back to an immutable tag and reachable Git source,
otherwise provenance remains unknown. Gate CI verifies labels and the marker
in both amd64 and arm64 OCI images and verifies descriptor/config hashes. CI
builds and tests on PRs and main pushes; it does not create release tags, push
a registry image, or deploy. Changes under `packages/pubg-domain` trigger Lab
and Gate checks; `packages/presentation` triggers Lab, Product Radar, and Gate
checks.

## Lab command flow

The M204 launchd timer checks `origin/main` every two minutes. Lab changes
become eligible after a 60-second debounce. The runner checks out the source
revision in its managed worktree. GitHub CI runs independently.

Before pushing, run the same fast checks locally with dependencies installed.

```sh
python3 scripts/lab-auto-release.py preflight
python3 scripts/lab-auto-release.py status
```

`preflight` runs offline in the current checkout. It checks the deployment
script syntax, pinned runtime patches, memory policy and a temporary upgrade
of the WhatsApp configuration. It stops at the first failure and prints the
script name and elapsed time. It leaves the release state and services alone.

For an automatic candidate, the runner syncs the managed checkout's
dependencies first. A failed preflight leaves the current image running and
preserves the deployment retry budget. The owner gets one alert per failed
check and revision. Look for `PENDING_PREFLIGHT_FAILURE` in `status`.
The timer rechecks the pending candidate on the next cycle. A newer main
revision can supersede it.

After preflight the automatic candidate still runs the full Lab checks.
The runner creates a protected checkpoint, builds and verifies the immutable
image, then switches the OpenClaw service. It checks container health and
WhatsApp connectivity and runs a real chat smoke without delivery. Affected
changes also trigger the PUBG and voice checks. A post-switch failure
restores the prior image and configuration while preserving user data.

The runner records successful candidates in `LAST_CANDIDATE_SHA`. A change
outside the Lab runtime can advance `LAST_PROCESSED_MAIN_SHA` on its own.
Only an approved formal release bumps `VERSION`, updates release notes and
publishes a tag and GitHub release.

Control state and logs are under `~/.local/state/amadeus/lab-auto-release`.
The directory is private to the owner. Deployment logs and manifests stay
outside Git with mode `0600`. The read-only `scripts/release-lab.sh` commands
`plan`, `verify`, `status --live` and `rollback-plan` provide more detail.
To remove the timer, use `python3 scripts/lab-auto-release.py uninstall`.
Protected backups and release records remain available for recovery.

## Gate candidate and promotion flow

```sh
scripts/release-gate.sh --help
scripts/release-gate.sh plan --environment gate-staging
scripts/release-gate.sh verify
scripts/release-gate.sh candidate --environment gate-staging
scripts/release-gate.sh status --environment gate-staging --manifest <external-file> --runtime-snapshot <sanitized-snapshot>
scripts/release-gate.sh rollback-plan --environment gate-staging
```

Gate M2 remains paused. The protected Gate-Local candidate path may switch a
safe application candidate while preserving that pause; it neither resumes
M2 nor creates M2 clearance. Without a real snapshot from a protected
environment adapter, `status` returns `UNKNOWN`; synthetic snapshots are test
evidence only. No Gate-Staging or Gate-Prod adapter currently exists, so those
Gate `--apply` operations fail closed. Adding an adapter requires a separate
reviewed source change and environment authorization.

`release-gate.sh verify` now refuses to run the SaaS suite without
`PUBG_SAAS_TEST_DATABASE_URL` targeting loopback and a database named `test`,
`testing`, or with a `_test`/`_testing` suffix. This prevents the release check
from silently passing while PostgreSQL-backed tests are skipped and keeps the
test runner away from a remote/shared database. URI query parameters and
fragments are rejected so they cannot override connection fields. GitHub
Actions validates its isolated `pubg_test` service with the same check.

The eventual promotion path builds one Gate image for a committed source,
records its multi-platform digest, and promotes that exact digest from
Gate-Local to Gate-Staging and then Gate-Prod without rebuilding. Each
environment must use its own credentials, database, session data, and Bot
identity. The public registry, cloud host, and Gate-Prod remain separate
approval decisions.

Before a Gate migration, verify the exact image and schema contract, validate
the current database, create and verify a protected encrypted backup, and
confirm the migration is idempotent and compatible with both the old and new
application versions. Run the one-shot Migrator first with the same image
digest as Gateway and Worker. Verify the resulting schema and constraints,
then replace Gateway and Worker in a controlled order and check health and
KOOK connection state. Keep the PostgreSQL volume throughout. Application
rollback is allowed only when the new schema remains backward compatible;
otherwise use a reviewed forward repair or a specific recovery plan. The
whole PostgreSQL volume is not an automatic rollback target.

## Manifests and drift doctor

`infra/release/release-manifest.template.json` is a template only. Runtime
records are written outside Git under the protected state directory. The
manifest records product/environment/status, product version, full release
source SHA, every controlled image reference and digest, per-image provenance,
build/deploy times, schema version, checkpoint, actor, approval, and validation
references. The Lab runtime record also stores SHA-256 fingerprints of the
actual Compose files and the final OpenClaw config, never those file contents.

The runtime doctor compares the manifest with a fresh runtime snapshot and the
product tag. It reports `IN_SYNC`, `UNRELEASED_CANDIDATE`, `SOURCE_DRIFT`,
`IMAGE_DRIFT`, `RUNTIME_DRIFT`, or `UNKNOWN`. At 48 hours it prints a review
reminder and records `AUTOMATIC_ACTION=none`. It does not restart, overwrite,
roll back, or push images.

```sh
scripts/release-lab.sh status --live
scripts/release-gate.sh status --environment gate-staging \
  --manifest /secure/state/gate-gate-staging-<timestamp>-candidate.json \
  --runtime-snapshot /secure/status/gate-staging-runtime.json
```

`release-state.py write` and `compose` require `--apply`, an existing external
mode-0700 state directory, a new output path, and a valid manifest. They never
overwrite an existing record. `release-state.py doctor` is read-only.

## Build impact and lineage

`scripts/image-impact.py` reads the active Dockerfile's local `COPY` and
BuildKit bind-mount inputs and computes the workspace dependency closure for
each image. `pnpm-lock.yaml`, workspace metadata, root package metadata, and
`.dockerignore` conservatively affect every image. A Dockerfile construct the
analyzer cannot prove returns `UNKNOWN`, which triggers a rebuild. Git moves
and deletions are considered; untracked non-ignored build inputs are included
in dry-run analysis. Image builds themselves remain opt-in through the release
workflow.

Lab accepts legacy 12-digit image build timestamps and current 14-digit
timestamps when resolving source lineage. An unavailable source commit still
requires the existing explicit full two-image `--lineage-bridge`; the release
CLI does not force or synthesize lineage.

## Rollback

`rollback-plan` is read-only. Lab recovery uses the protected deploy checkpoint
and saved Compose files; it preserves live SQLite/WAL, Workspace, and memory
files, and does not restore an old whole-data snapshot over newer writes. Gate
recovery keeps PostgreSQL in place and follows schema compatibility. Any
actual recovery needs a separate explicit approval and a reviewed checkpoint.
