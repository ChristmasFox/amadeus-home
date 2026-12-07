---
name: add-whatsapp-agent
description: Scaffold and wire a new OpenClaw WhatsApp companion agent (persona, voice skill, speech profile, group roster, and TTS bridge) following the Okabe/Mayuri pattern.
---

# Add a WhatsApp Companion Agent

Use this skill when adding a new WhatsApp persona/account (e.g. `okabe`, `mayuri`) to Lab (`OpenClaw` + `plugins/amadeus` + `9router/tts-bridge`).

## Inputs to Confirm First

1. **Agent / account ID**: lowercase identifier (e.g. `mayuri`), matching OpenClaw `agent:<id>:*` and `channels.whatsapp.accounts.<id>`.
2. **Persona & boundaries**: character name, tone, catchphrases, and what tools/topics it should avoid.
3. **Voice ID**: e.g. `Mayuri-v1` (plus optional cloud Fish voice ID env var `AMADEUS_TTS_<ID>_FISH_VOICE_ID`).

## Files to Create

1. **Workspace seed** under `integrations/openclaw/<id>-workspace-seed/`:
   - `IDENTITY.seed.md`
   - `SOUL.seed.md`
   - `AGENTS.seed.md`
   - `README.md`
2. **Voice reply skill** at `plugins/amadeus/skills/voice-reply-<id>/SKILL.md`:
   - Define `DeliveryEnvelope v2` text-only and `voice` + `text` (`中文：\n\n日本語：`) formats.
   - Specify Japanese pronunciation rules for names/terms and character acting direction.

## Files to Update

1. `plugins/amadeus/src/speech-profile.ts`:
   - Add `<id>: '<VoiceId>'` to `SPEAKER_VOICE_IDS`.
   - Map `agentId === '<id>'` in `speakerVoiceForSessionKey`.
2. `plugins/amadeus/src/delivery-speech.ts`:
   - Map `voice === SPEAKER_VOICE_IDS.<id>` to `'amadeus-tts-<id>'` so 9Router routes to the character's voice alias instead of `amadeus-tts` (`kurisu-v1`).
3. `plugins/amadeus/src/voice-reply-prompt.ts`:
   - Load `skills/voice-reply-<id>/SKILL.md`.
   - Add `/^agent:<id>:/u.test(context.sessionKey)` branch in `before_prompt_build`.
   - Optionally add a group `@<Name>` cue in Kurisu's WhatsApp group prompt gated on `accounts.<id>.enabled === true`.
4. `plugins/amadeus/src/group-roster.ts`:
   - Include `<id>` in `isCompanionAgent` (`/^agent:(okabe|mayuri|...):/u`) so the agent receives the group roster without Kurisu's PUBG/identity hard rule.
5. `integrations/openclaw/delivery-boundary/whatsapp-plan.js`:
   - Add `{ marker: /@<id>\b/giu, accountId: '<id>', fallback: '<Name>' }` to `COMPANION_MENTIONS` and add `'<id>'` to `isCompanionGroupVoice` so `@<Name>` resolves to native WhatsApp JID mentions across agents.
5. `infra/docker/casaos/9router/tts-bridge.mjs`:
   - Add `<ID>_VOICE_ID` to `VOICE_IDS`, add acting prompt mapping, accept `<id>CloudVoiceId` in `createTtsServer`, and read `process.env.AMADEUS_TTS_<ID>_FISH_VOICE_ID`.
6. `scripts/openclaw_prepare.py` & `scripts/deploy-openclaw.sh`:
   - Add `<id>` to the companion account allowlists (`('okabe', 'mayuri', ...)`) in both `scripts/openclaw_prepare.py` and `scripts/deploy-openclaw.sh` so `lab-auto-release` preserves the companion account's narrower `groups["*"].tools` instead of failing with `unexpected group tool policy` or `group capability policy must be the single sender-independent group tool set`.
7. **Automatic Lab Status & Main-Group Chatter**:
   - No extra registration is needed: `plugins/amadeus/src/lab-personas.ts` dynamically discovers every enabled WhatsApp account from `channels.whatsapp.accounts` + `bindings`, reads its `SOUL.md`, and automatically includes it in daily WhatsApp Status posting (`lab-status.ts`), 24h Status prompt awareness (`lab-life-state.ts`), and main-group Lab chatter (`lab-chatter.ts`).

## Verification

Run in the worktree before committing:

```sh
pnpm --dir plugins/amadeus test
pnpm --dir plugins/amadeus exec tsc --noEmit
git diff --check
pnpm check:secrets
```

## Runtime Provisioning (after deploying to `nyannyan`)

1. **Add agent & WhatsApp binding**:
   ```sh
   orb -m nyannyan -u root docker exec openclaw openclaw agents add <id> --workspace /home/node/.openclaw/workspace-<id> --model nine_router/arthur-combo --bind whatsapp:<id> --non-interactive
   ```
2. **Enable WhatsApp account**:
   ```sh
   orb -m nyannyan -u root docker exec openclaw openclaw config set channels.whatsapp.accounts.<id> '{"enabled":true,"dmPolicy":"open","allowFrom":["*"],"groupPolicy":"open","groups":{"*":{"requireMention":true,"tools":{"allow":["memory_search","memory_get","amadeus_remember"]}}},"pluginHooks":{"messageReceived":true},"configWrites":false}'
   ```
3. **Seed workspace**: copy `IDENTITY.seed.md`, `SOUL.seed.md`, and `AGENTS.seed.md` into `/home/node/.openclaw/workspace-<id>/` as `IDENTITY.md`, `SOUL.md`, and `AGENTS.md`.
4. **Voice references & 9Router**:
   - Place `<VoiceId>-clean.wav` and `<VoiceId>.txt` under `/Users/nyannyan/Library/Application Support/Amadeus/voices/<VoiceId>/`.
   - Set `AMADEUS_TTS_<ID>_FISH_VOICE_ID=<fish_voice_id>` in `/DATA/AppData/9router/9router.env` on `nyannyan`.
   - **Important**: `docker compose restart` does NOT reload `env_file` (`9router.env`). Recreate `9router` with `docker compose up -d --no-build` so `AMADEUS_TTS_<ID>_FISH_VOICE_ID` takes effect.
   - Update `tts-bridge.mjs` (`/DATA/AppData/9router/overrides/tts-bridge.mjs` and `9router:/opt/amadeus/tts-bridge.mjs` until `9router` image is rebuilt), add the `modelAliases` entry in `/DATA/AppData/9router/data/db/data.sqlite`, and restart `9router`:
     ```sh
     orb -m nyannyan -u root sqlite3 /DATA/AppData/9router/data/db/data.sqlite "INSERT OR REPLACE INTO kv (scope, key, value) VALUES ('modelAliases', 'amadeus-tts-<id>', '\"selfhosted-tts/amadeus-tts/<VoiceId>\"');"
     orb -m nyannyan -u root bash -lc 'cd /var/lib/casaos/apps/9router && docker compose restart'
     ```
5. **Restart & login**:
   ```sh
   orb -m nyannyan -u root bash -lc 'cd /var/lib/casaos/apps/openclaw && docker compose restart'
   orb -m nyannyan -u root docker exec -it openclaw openclaw channels login --channel whatsapp --account <id>
   orb -m nyannyan -u root docker exec openclaw openclaw channels status --probe
   ```
   - Verify all accounts (`secondary`, `okabe`, `<id>`) show `connected / healthy`. If any existing account shows `logged-out` (`401 conflict` or `Connection Failure`), re-run `openclaw channels login --channel whatsapp --account <account>`.
