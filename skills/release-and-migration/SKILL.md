---
name: release-and-migration
description: Prepare a safe repository release or Mac mini/HomeLab migration from Git source and external state.
---

# Release and Migration

- Start by classifying the diff with `pnpm workflow:plan`. FAST and RUNTIME work must not be promoted to a
  Docker build or deployment by default; HomeHub/runtime TypeScript changes remain RUNTIME.
- RELEASE is explicit. For `apps/agent-runtime`, use `scripts/deploy-agent-runtime.sh`: its default is
  dry-run, normal apply uses `docker compose up -d --no-build`, and only `--apply --build` may create a new
  commit-tagged runtime image.
- Release system definitions from Git; keep secrets, databases, retired-service data, and volumes
  in an external backup/password workflow. The canonical long-lived services run in OrbStack Linux machine
  `ubuntu` under CasaOS; do not deploy persistent services to macOS host Docker.
- The runtime RELEASE sequence is: clean committed tree -> tests -> `pnpm check:secrets` -> host BuildKit
  image build -> immutable image transfer to Ubuntu -> compose image update -> `docker compose up -d --no-build`
  -> health + endpoint smoke -> record rollback compose backup and repository checkpoint.
- Amadeus/OpenClaw releases use `scripts/deploy-openclaw.sh --dry-run`; only an explicit
  `--apply --build` may create the immutable image and switch CasaOS.
- Update `README.md`, state docs, and a checkpoint; list manual credential rebinding, DNS/Cloudflare,
  architecture, volume steps, exact commit/image/workflow versions, and rollback instructions explicitly.

## Troubleshooting & Gotchas

- **Owner notification outbox path**: Inside `openclaw`, `OwnerNotifier` drains `plugins.entries.amadeus.config.notificationOutboxDir` (`/var/lib/openclaw/notifications`), not `/DATA/AppData/openclaw/data/notifications` (`/data/notifications`). If manually queuing or resending via `scripts/notify-owner.sh`, verify `openclaw config get plugins.entries.amadeus.config.notificationOutboxDir` and ensure `.pending.json` files in `/var/lib/openclaw/notifications` are owned by `node:node` (`0600`).
- **Lab candidate debounce & stale `pending` supersede**: `scripts/lab-auto-release.py` debounces rapid `main` merges (`60s` default, `AMADEUS_LAB_DEBOUNCE_SECONDS`) and auto-supersedes an undeployed `candidate` `pending` when `main` advances. `formal` releases bypass debounce.
- **9Router env & `tts-bridge.mjs` updates**: `docker compose restart` does not reload `9router.env`; use `docker compose up -d --no-build` to apply new `env_file` values, and keep `/DATA/AppData/9router/overrides/tts-bridge.mjs` plus `/DATA/AppData/9router/data/db/data.sqlite` (`kv` `modelAliases`) in sync.
