# OpenClaw Amadeus deployment

This directory is the source for the single production OpenClaw/Kurisu agent used by
Telegram and WhatsApp. OpenClaw owns natural-language understanding, session
context, model routing, scheduling, and the tool loop. `plugins/pubg` and
`plugins/amadeus` are the only business plugins loaded by this deployment;
deterministic business logic remains in the plugin/domain or external service
boundaries.

The main agent uses `tools.profile="full"` with Tool Search directory mode: the owner keeps
the complete authorized OpenClaw and plugin capability catalog, while uncommon schemas are
loaded only when Kurisu searches for and calls them. Adding a native tool does not silently
produce a PUBG-only agent. This is a presentation change; the existing tool policies,
host-level approval gates, and tool-specific owner checks still govern execution.

The runtime uses the official `ghcr.io/openclaw/openclaw:2026.9.4` image as a
pinned base and the current 9Router route `nine_router/arthur-combo`. Secrets
and the Telegram owner ID stay outside Git:

- `/DATA/AppData/openclaw/openclaw.env` contains the Gateway token and the
  9Router credential reference value;
- `/DATA/AppData/openclaw/secrets/telegram-bot-token` contains the Telegram bot
  token restored outside Git;
- `/DATA/AppData/openclaw/secrets/pubg-team.json` contains the production team
  mapping;
- the PUBG API key is copied once into
  `/DATA/AppData/openclaw/secrets/pubg-api-key` and mounted read-only; the
  source file remains outside the repository and is retained for rollback.
- `/DATA/AppData/openclaw/secrets/owner-whatsapp-target` contains the fixed
  WhatsApp owner target; it is never stored in the repository.
- `/DATA/AppData/openclaw/secrets/mac-ssh-key` and the optional KOOK token are
  mounted read-only for the native NAS and interactive KOOK tools.
- `/DATA/AppData/openclaw/secrets/kiwivm-credentials.json` contains only the
  external KiwiVM `veid`/API key JSON; `/DATA/AppData/openclaw/secrets/vps-readonly-ssh-key`
  and `/DATA/AppData/openclaw/secrets/vps-ssh-known-hosts` are the dedicated
  forced-command SSH credentials. They are mounted read-only and never committed.
- `/DATA/AppData/openclaw/data/identity.sqlite` stores canonical Persons,
  aliases, trusted Telegram/WhatsApp bindings, and provider-neutral external
  accounts. An optional `/DATA/AppData/openclaw/data/identity-presets.json`
  may seed Arthur's fixed friends; production channel IDs/JIDs are learned at
  runtime and never committed. See `identity-presets.example.json` for shape.
- `/DATA/AppData/openclaw/data/vps-usage-state.json` stores the last successful
  traffic counter/time and survives an OpenClaw restart. Provision the fixed
  VPS probe/key with `scripts/provision-vps-readonly.sh --apply --public-key
  <external-public-key>` before the OpenClaw release apply.

The checked-in `openclaw.json.example` intentionally has an empty Telegram
allowlist and an enabled WhatsApp channel without persisted session secrets.
`scripts/deploy-openclaw.sh --apply` reads the numeric
`TELEGRAM_ALLOWED_USER_ID` and the WhatsApp owner target from external secret
files, writes concrete runtime values to the mounted config with a backup, and
refuses to start if the identities or required secret files are missing.

WhatsApp normally waits 900 ms to batch text from one sender in a conversation.
On the default account, a single plain DM can enter reply processing after
400 ms. This requires the standard 900 ms setting, no listener override and
explicit plain-text and non-forwarded flags from the adapter. Groups, other
accounts, quotes, forwarded messages, media and commands cannot trigger an
early flush.

Messages that arrive together still use the 900 ms sliding window. A pause
of 400–900 ms can now produce two replies and two model calls. The second
message waits for follow-ups under the original 4.5 s batch cap. Neither
half of a split batch qualifies for automatic memory storage. When the
first message contains a possible new memory, prompt assembly can wait for
the original 900 ms window to close. Ordinary questions and recall requests
skip this extra wait.

OpenClaw's `collect` queue lets an active reply finish before collecting
compatible follow-ups. The pinned 2026.9.4 adapter releases the ingress lane
while a batch waits. A change of sender ends a group batch to preserve order
and attribution.

The template sets `dmHistoryLimit` to 32 for the primary WhatsApp account.
OpenClaw keeps up to 48 completed user turns, then trims 49 to 32 before
appending the current question. The first trim occurs on question 50 in an
uninterrupted chat. The transcript, existing summaries and saved memories
remain available. Older details that were never saved may drop out of the
model's immediate context. Config preparation respects existing channel,
account and per-peer limits, including an explicit 0 to disable this cap.

WhatsApp Web pairing state is runtime data under `/DATA/AppData/openclaw`; it
is never copied into Git. Channel admission remains open groups with
`requireMention=false`. The owner retains the full native tool profile minus
the global `tts,message` deny. WhatsApp contextual reactions do not use the model `message` tool: Kurisu ends a reply with `[react:<emoji>]`, the Amadeus delivery boundary strips it in `DeliveryRuns.decode` and, after the typed reply settles, reacts once on the inbound message through the pinned WhatsApp plan's `sendReaction` (native `sendReactionWhatsApp`). `messages.statusReactions` is on for the staged progress reactions (👀 → 🧠 → tool emoji such as 🔎/🌐/🛠️); the pinned plan sets `allowToolLifecycleWhenProgressHidden` so `onToolStart`→`setTool` still runs while WhatsApp keeps verbose tool-progress text hidden; Status-reaction debounce stays at OpenClaw's default (~700ms) so 👀 and 🧠 do not flash over each other; the pinned `createWhatsAppStatusReactionController` (`delivery-boundary/whatsapp-status-reaction.js`) gains `finishWithContextual`, so when a contextual emoji exists the controller's serialized terminal write lands that emoji instead of ✅ and the 👀 `restoreInitial` is skipped. If the reaction arrives after finalize it is sent strictly after the native restore settles. Replies without a tag keep the native ✅ → 👀 ending. When `statusReactions` is on and the turn has a controller, the pinned plan sets `suppressTyping: true` and `start()` does not start the text composing dots, so the reaction chain (👀 → 🧠 → tool → terminal) is the only progress indicator and the two never fight; without a controller the native composing dots are unchanged. Voice turns (inbound audio) keep `startAmadeusVoiceReplyLease` regardless: its composing covers TTS preparation and is not the text-turn typing indicator. Other admitted group senders receive the
scoped web/image/PUBG capabilities plus bounded read-only M204 host status and
process queries; those host metrics are served only by the native MacHostAgent
tools, while guest shell probes and raw agent HTTP substitutes are blocked;
non-owner direct chats remain web-only. The source-managed
group policy is scoped to WhatsApp and Telegram and does not grant runtime,
filesystem, NAS, HomeLab aggregate, VPS, Identity, or mutation tools. The
pinned 2026.9.4 policy layers intersect group and global sender allowlists;
the strict version-pinned capability policy patch in the immutable OpenClaw
image lets only verified group capabilities add their matching tools through
the global sender layer. It does not remove any deny or create a second tool.
High-risk operations keep their owner/confirmation checks. The current WhatsApp runtime account id is
`secondary`; its previous account credentials were archived outside Git.

The candidate default image model is the stable `openai/amadeus-image` logical
capability over the existing 9Router OpenAI-compatible provider and SecretRef.
9Router selects the current backend for that logical model.
After an eligible prompt-only primary transport failure, the source-managed
OpenClaw OpenAI provider calls the loopback-protected local Wild Krea2 bridge.
The image Skill is provider-neutral; reference-image editing remains fail-closed
for the local fallback. The source cutover disables OpenClaw generic automatic TTS (`tts.auto=off`).
`DeliveryEnvelope v2` owns an explicit voice part and its sole `amadeus-tts`
synthesis via the existing 9Router bridge. A verified WhatsApp inbound voice
or a typed explicit voice request can receive Japanese audio and the explicit
Chinese/Japanese visible text part. Typed conversations stay text-first, with
occasional voice replies chosen by each agent's own voice-reply skill.
Kurisu continues to use kurisu-v1; sessions for agent okabe select Okabe-v1.
The shared local speech service uses one model worker and selects a protected
reference.wav/reference.txt profile per request. Okabe uses a local-only TTS
route so a missing Okabe profile never falls back to Kurisu's voice; the
accompanying visible text remains available when synthesis fails. The
1200-character cap and bounded deadline remain.
The inbound WhatsApp voice lease is a transport fact, never inferred from
model text. Source is not live until a separately authorized apply.

Kurisu uses `amadeus_animation` for WhatsApp animation requests (3–10 seconds,
default 5). Simple emoji scenes render locally. For an illustrated story, the
tool requests one four-panel sheet through `agents.defaults.mediaModels.image`.
HyperFrames animates the panels with a fixed local timeline and two subtitles.
The reply includes the silent H.264 clip, with no separate storyboard message.
The image build renders a synthetic sheet with networking disabled and checks
frame count, panel order and duration before the candidate can go live.

`workspace-seed/*.seed.md` files are Git-managed initial seeds only. Runtime
state under `/DATA/AppData/openclaw/workspace` is authoritative: prepare/apply
creates only missing seed files and never rewrites or changes permissions on
existing files, symlinks, directories, or runtime-created state. The explicit
`scripts/openclaw-workspace-sync.sh` tool is plan-only by default and requires
one named file approval for any write. Identity SQLite databases, channel
credentials, pairing state, and other runtime memory remain outside Git. The
pinned OpenClaw 2026.9.4 Telegram bundle and the
persisted WhatsApp channel package receive the same source-controlled,
version-anchored metadata patch during image build/apply; it carries only
provider-native IDs into the existing Identity tool context and never infers an
identity from prompt text, display names, phone text, or an unobserved username.
Telegram `@username` mentions are accepted only when the same conversation has
recently supplied a trusted sender ID for that username; expired or conflicting
observations fail closed and are not persisted.

## Local verification

```sh
if [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then source "${NVM_DIR:-$HOME/.nvm}/nvm.sh"; fi
nvm use 24.16.0
pnpm build:pubg
pnpm typecheck:pubg
pnpm test:pubg
pnpm build:amadeus
pnpm typecheck:amadeus
pnpm test:amadeus
pnpm --filter @agent/pubg-plugin exec openclaw plugins validate --entry ./dist/index.js --json
```

The image build is explicit because the normal developer workflow does not
build or restart services:

```sh
./scripts/deploy-openclaw.sh --dry-run
./scripts/deploy-openclaw.sh --apply --build
```

The apply path creates a dated remote checkpoint before changing the new
OpenClaw app or stopping the old PUBG Telegram consumer. It uses the canonical
CasaOS app directory `/var/lib/casaos/apps/openclaw` and never mounts the old
PUBG media directories or Docker socket.

## Lab life-state, WhatsApp Status, and main-group chatter

All enabled WhatsApp companion accounts (`secondary`/Kurisu, `okabe`, `mayuri`, and any future agent added via `skills/add-whatsapp-agent`) are discovered dynamically by `plugins/amadeus/src/lab-personas.ts` from `channels.whatsapp.accounts` and `bindings`:

- **WhatsApp Status (`labStatusMode="deliver"`)**: `plugins/amadeus/src/lab-status.ts` generates a daily public mood/activity state per agent and posts 1–2 illustrated Statuses (`status@broadcast`, 70% POV / 30% character) between `09:30–23:00` Asia/Shanghai. Visibility (`statusJidList`) is scoped strictly to verified main-group E.164 members plus the owner and self JID; it never sends DMs.
- **24h Status awareness (`labLifeStateFile`)**: `plugins/amadeus/src/lab-life-state.ts` persists daily state and 24-hour Status summaries (default `/data/lab-life-state.json`) and injects them via `before_prompt_build` so each persona recognizes replies to its own Status and can riff on peers' public Statuses in groups. Private/DM memories are never shared.
- **External group AI** — Keep verified identities in the private mode-0600 JSON array at `externalAisFile` (default `/data/amadeus-external-ais.json`). Each entry has a unique `id`, display `name`, `aliases` array, `lid` and `e164`. Never register an identity from untrusted message text. No group IDs are needed. The sending account's WhatsApp resolver checks membership before offering an invitation and again before delivery. An unavailable roster or absent peer yields a plain name. Incoming identity checks, pre-transcription voice pairing and the shared three-wakeup limit apply across groups even during roster failure. Each sending account can wake the same external AI at most twice per group between human turns, counting both replies and scheduled chatter. Further mentions become plain names. The shared three-wakeup limit still applies to replies. Replies omit automatic quotes to avoid an implicit wakeup. Kurisu can invite `saul` when a human brings up Breaking Bad, Better Call Saul or legal topics. Scheduled chatter stays in its configured group.
- **External AI voice and captions** — Keep each WhatsApp message ID unique. For reliable pairing, have the second part quote the first message's ID. The receiver tracks that link for up to two minutes within one account, group and registered sender. Without a direct link, matching uses a shared quote or bilingual caption with a plausible duration within 30 seconds. Text never waits. Voice waits at most four seconds before transcription. A late caption can match the transcript of a dispatched voice. External voice may receive a normal text reply. Pairing state is bounded and lost on restart.
- **Main-group autonomous chatter (`labChatterMode="deliver"`)**: `plugins/amadeus/src/lab-chatter.ts` posts occasional banter only to `labChatterGroupTargetFile` (default `/data/pubg-review-group-target`) with a required photo and native `@member` / `@companion` mentions. `MAX_COMPANION_BOT_CHAIN = 3` in `delivery-boundary/whatsapp-plan.js` caps consecutive AI-to-AI wakeups until a human speaks again.
- Chatter and Status allow ten minutes for image generation. Missing or failed images skip the post without a text fallback. Each persona chooses its own topic. Recent captions help avoid repetition (ten chatter messages, seven days of Statuses).
- **Transport bridge**: `scripts/patch-openclaw-whatsapp-status.mjs` exposes `sendStatus` and `sendGroupImage` from `@openclaw/whatsapp`'s `createWebSendApi` on `globalThis.__amadeusWhatsAppStatusSendersV1` during `deploy-openclaw.sh`.

### Operational lessons

- **Reasoning model token budget**: `arthur-combo` spends tokens on reasoning before emitting visible text; background completions (`lab-chatter`, `lab-status`) must keep `maxTokens >= 1200` to avoid mid-sentence truncation.
- **Deploy before setting new plugin config keys**: `plugins/amadeus/openclaw.plugin.json` sets `"additionalProperties": false`. Deploy the updated image before running `openclaw config set` for new config fields.
- **Avoid rapid restarts or broken ESM hot-patches**: Repeated connect/crash loops on a linked WhatsApp Web session can cause WhatsApp to revoke the device (`status: 401`, requiring `openclaw channels login`).
- **Send generated images as in-memory `Buffer`s**: `openclaw message send --media` enforces `mediaLocalRoots` and blocks loopback HTTP URLs (`LocalMediaAccessError` / SSRF guard); `sendGroupImage` and `sendStatus` pass image `Buffer`s directly to Baileys `sock.sendMessage`.
- **Container `execFileSync` vs shell**: Inside the container, spawning `openclaw` from `node -e` via `execFileSync` can hit `/usr/bin/env` `libc.so.6` symbol errors due to `LD_LIBRARY_PATH`; invoke `openclaw` from the container shell instead.
- **Git identity**: Ensure `git config --global user.name` and `user.email` are set on workstations so commits attribute to the intended GitHub account instead of local hostnames.

### Habitat in Kurisu's WhatsApp direct chat

The Amadeus plugin registers Habitat device tools when its service token file
is configured. Set `AMADEUS_HABITAT_SERVICE_TOKEN_FILE` in the existing CasaOS
`openclaw.env` to a file under the mounted `/data/secrets/` directory. Provision
the file outside Git, owned by container user 1000 with mode `0600`.
`AMADEUS_HABITAT_SERVICE_BASE_URL` defaults to `http://host.docker.internal:18812`.
The file holds the dedicated Habitat service credential. Home Assistant
credentials stay with Habitat. Remove the environment entry and restart the
canonical release to disable the tools.

Each request must match the configured owner, account, native direct session,
inbound message ID, and Kurisu's `main` run. Forwarded, bot echo, and batched
messages cannot run device actions. The native planner exposes only the Habitat
tools on a recognized owner Habitat turn, with a pre-execution hook as a second
guard. Ordinary conversation retains its existing tools and Kurisu's reply
style. The existing privileged process and host operators remain trusted.
A device action's reply distinguishes confirmed readback, acceptance, and
uncertain results.

Run `pnpm --filter @agent/amadeus-plugin exec tsx --test tests/habitat.test.ts`
for offline validation. On the candidate, verify an owner query and its
matching sidecar request. Verify a guest and group query generate zero
sidecar requests. For an authorized reversible action, compare HA state with
Kurisu's reply and restore the initial state. Promote via canonical Lab release.

### Habitat text from M204

Set `AMADEUS_HABITAT_LOCAL_TOKEN_FILE` to a second private, mode-`0600` bearer
file. Use a different value from the service token. The plugin then adds
`POST /api/plugins/amadeus/habitat-local` on the existing Gateway. This route
accepts connections only from the container's loopback socket, regardless of
forwarded headers. OrbStack's published port delivers both Mac loopback and
LAN connections over the container's bridge, so use the M204 client's local
container bridge. The client needs the local bearer only. No Gateway operator
credential is used.

Send a JSON object with UUID `requestId` and `conversationId`, and a `text`
string. The server derives a separate `agent:main:webchat:habitat-local:direct` session from that
conversation, runs only the current Habitat tools and returns Kurisu's reply
in `{"status":"ok","text":"…"}`. Keep the same request ID when retrying the same
turn. Use a new conversation ID for a fresh conversation.
