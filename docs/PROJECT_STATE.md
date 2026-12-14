# Project State — Amadeus Home (v1.17.5)

- **Current Release**: `lab/v1.17.5` (`VERSION=1.17.5`, `RELEASE_NOTES.md` updated at `b7fb7c91`).
- **Runtime**:
  - Lab OpenClaw (`openclaw` container in OrbStack VM `nyannyan`): healthy, WhatsApp (`secondary`) & Telegram connected, 8 plugins enabled (`amadeus`, `pubg`, `whatsapp`, `telegram`, `openai`, `memory-core`, `browser`, `searxng`).
  - SearXNG (`searxng` container): `google cse` active, suspended/broken public engines disabled, OpenClaw `web_search` rewrites `domain_filter`, `freshness`/`date_after`/`date_before`, and `language` aliases automatically.
  - Per-session memory isolation: `.amadeus-private/sessions/` stores isolated per-session digests with 04:00 daily reset for both `group` and `direct` sessions; `amadeus_remember` in group chats writes to per-group `memory/sessions/` files.
  - Gate — [Frozen since 2026-12-14](GATE_FREEZE.md). Retain archived source and isolated data. No maintenance, provisioning, M2 acceptance, or release work is scheduled.
