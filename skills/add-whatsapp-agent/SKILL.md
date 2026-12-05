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
2. `plugins/amadeus/src/voice-reply-prompt.ts`:
   - Load `skills/voice-reply-<id>/SKILL.md`.
   - Add `/^agent:<id>:/u.test(context.sessionKey)` branch in `before_prompt_build`.
   - Optionally add a group `@<Name>` cue in Kurisu's WhatsApp group prompt gated on `accounts.<id>.enabled === true`.
3. `plugins/amadeus/src/group-roster.ts`:
   - Include `<id>` in `isCompanionAgent` (`/^agent:(okabe|mayuri|...):/u`) so the agent receives the group roster without Kurisu's PUBG/identity hard rule.
4. `infra/docker/casaos/9router/tts-bridge.mjs`:
   - Add `<ID>_VOICE_ID` to `VOICE_IDS`, add acting prompt mapping, accept `<id>CloudVoiceId` in `createTtsServer`, and read `process.env.AMADEUS_TTS_<ID>_FISH_VOICE_ID`.

## Verification

Run in the worktree before committing:

```sh
pnpm --dir plugins/amadeus test
pnpm --dir plugins/amadeus exec tsc --noEmit
git diff --check
pnpm check:secrets
```
