# Lab release engineering and archived Gate records

A change to Lab on `main` triggers an automatic candidate deployment.
Formal Lab releases need separate approval. [Gate is frozen](GATE_FREEZE.md) in all environments. No Gate release or migration is scheduled.

## Product identities

| Product | Version | Release notes | Formal tag | Local state |
| --- | --- | --- | --- | --- |
| Lab | Root `VERSION` | Root `RELEASE_NOTES.md` | `lab/vX.Y.Z` | External Lab maintenance profile |
| Gate | `apps/pubg-saas/package.json.version` | `apps/pubg-saas/RELEASE_NOTES.md` | `gate/vX.Y.Z` | Frozen, historical identifiers only |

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
otherwise provenance remains unknown. The archived Gate workflows are manual. Do not dispatch them or schedule Gate checks for Lab or shared package updates.

## Lab command flow

A main push starts [Lab CI](LAB_CICD.md). The private CD workflow on M204
checks the run, owner and current main SHA before deploying that exact commit.
No timer or debounce is needed.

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
preserves the deployment retry budget. Check `PENDING_PREFLIGHT_FAILURE`
in `status`. The originating developer follows [each release through acceptance](LAB_CICD.md#上线核验), including retries and superseding commits.
Candidates reuse checks verified for the same SHA.

The runner creates a protected checkpoint, builds and verifies the immutable
image, then switches the OpenClaw service. It checks container health and
WhatsApp connectivity and runs a real chat smoke without delivery. Affected
changes also trigger the PUBG and voice checks. A post-switch failure
restores the prior image and configuration while preserving user data.

The runner records successful candidates in `LAST_CANDIDATE_SHA`. A change
outside the Lab runtime can advance `LAST_PROCESSED_MAIN_SHA` on its own.
For a formal release, lab-tag prepares the version and notes and registers
a one-use approval for the exact commit before pushing. The same private
[Lab CD runner](LAB_CICD.md#正式发布) deploys it and publishes the tag and
GitHub release. The local release CLI only supports status and preflight
outside the runner.

Control state and logs are under `~/.local/state/amadeus/lab-auto-release`.
The directory is private to the owner. Deployment logs and manifests stay
outside Git with mode `0600`. The read-only `scripts/release-lab.sh` commands
`plan`, `verify`, `status --live` and `rollback-plan` provide more detail.
Protected backups and release records remain available for recovery.

## Gate release freeze

The [2026-12-14 freeze](GATE_FREEZE.md) cancels M2 resumption and the former Gate-Local candidate authorization, including automatic migrations. Do not use old approval files or audit references to apply candidates. Gate-Staging and Gate-Prod have no active promotion path. Preserve the [deployment records](../infra/pubg-saas/README.md) and existing data in place.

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
files, and does not restore an old whole-data snapshot over newer writes. Any
actual recovery needs a separate explicit approval and a reviewed checkpoint.
