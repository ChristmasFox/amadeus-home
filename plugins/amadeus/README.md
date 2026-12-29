# Amadeus native OpenClaw plugin

This is the only native plugin for the non-PUBG Amadeus capabilities. OpenClaw
owns natural-language planning and channel transport; this plugin exposes
bounded deterministic adapters and the single owner-notification capability.

The plugin never sends proactive messages to Telegram or KOOK. Producers write
owner events to the shared durable outbox, and the plugin delivers them through
the configured OpenClaw WhatsApp account and owner target.

The VPS capability is intentionally read-only: KiwiVM calls are limited to
service info, live service info, and raw usage statistics, while SSH runs only
fixed uptime/resource and four-service probes. VEID/API key material, the
read-only SSH key, known-hosts file, and traffic state are external runtime
files; the plugin never accepts a shell command or control operation.

The same plugin owns the OpenClaw-native Identity capability. Its SQLite store
contains only canonical Persons, trusted channel bindings, aliases, external
accounts, and short observed-evidence summaries. Optional initial presets are
loaded from the external `identityPresetsFile`; production channel IDs/JIDs and
the database stay outside Git. Observed aliases remain candidates until an
owner/Arthur confirmation.

The market capability reads public `.IXIC.US`, `.NDX.US`, `.SPX.US`, and
`.DJI.US` quote, session, intraday, mover, and market-temperature facts through
the official `longbridge` Node SDK in OAuth 2 mode. The SDK's native quote
transport and token cache are installed in the OpenClaw image; the persisted
cache is mounted at `/home/node/.longbridge` and never enters the LLM-visible
surface. It compares the current quote with the previous trading close, uses
Longbridge trading-day/session facts for validity, and sends only the structured
notification returned by the deterministic tool. The scheduled open/close jobs
use the same WhatsApp owner outbox as other Amadeus reports.

Group forms of address (how Kurisu calls each member in one group, and names
to avoid) are reviewed by the owner and written to the external identity presets
file as `addressing: [{scope: "group", scopeId: "<jid>@g.us", addressAs, avoid,
note}]` on a person. They are seeded into the identity store and injected into
every turn of that WhatsApp group's session as system context, so a session
reset or compaction never loses them and no other conversation sees them. The
agreed name also resolves as a group-scoped alias.

WhatsApp and Telegram replies settle through one typed delivery boundary. A
native tool can declare `replyLink: {kind: "share", url}` on a successful result;
when its origin is listed in `replyLinkOrigins` and the path is a share page
(`/s/<22-char token>`), the boundary makes that exact link the reply's last line
if the agent left it out, and drops any other share-shaped link the model wrote.
The tool decides which answers carry a link; there is no keyword routing.

All credentials, SSH keys, owner identity, and media paths are deployment
configuration. They are not part of this package or the repository.

## Memory writes and session digests

`plugins.entries.amadeus.config.ownerMemoryMode` controls [owner associations](src/owner-association.ts).
The Lab template selects `auto`. A plugin with no setting leaves these hooks
off. When preparing a new configuration, an existing `off` or `recall` setting
can restrict the template.

| Mode | Relevant context on a verified owner turn | Automatic private notes |
| --- | --- | --- |
| `off` | No | No |
| `recall` | Yes | No |
| `auto` | Yes | Yes, after a successful turn without tool use |

The setting leaves the existing memory tool, search, transcripts and session
digests in place. Turning it off keeps existing records. The private file is
shared by the owner role in this workspace. Review it before transferring
that role to another person.

Only the configured WhatsApp owner account in a direct chat with `main`
qualifies. The [channel patch](../../scripts/patch-openclaw-habitat-context.mjs)
checks original text, message identity and sender authority. Quotes, forwards,
media, batches and opt-outs are skipped. An inbound message has five minutes
to complete. The prompt and completion hooks must agree on the same run,
session and workspace. The current attempt must finish with a normal
`stop`. Failed, aborted, truncated or timed-out attempts leave no automatic
notes. Automatic writes require the provenance recorder. Before recall
and again when reserving a write, the plugin checks the private file
against the SDK's source and content hash. An untrusted or mismatched
record prevents both operations. Legacy notes can lack a record. Once a
file contains automatic rows, restore its provenance with the file or
the automatic paths will skip it. An explicit memory request can still
save its own change. When the prior automatic rows cannot be verified,
the tool reports `provenance: "unavailable"` and leaves the prior source
state alone.

The [local recognizer](src/association-language.ts) accepts up to three complete
statements about preferences, relationships, recent conditions or dated
activities. For example, “小林是我的同事，明天和小林开会” links the meeting
to a colleague. The date follows Shanghai time when the message was sent.
A later question about today's meetings can retrieve both facts. A past plan stays unconfirmed
until the owner reports completion or cancellation. Unqualified weekdays mean
the next matching day, including today. Use “上午九点” or “09:00” for an
exact time. A bare “九点” leaves the time of day unclear. For a calendar
date, include the year, for example “2027年1月2日”. The plugin skips the
whole write if any clause is unclear, conflicts with a known fact or would
exceed the storage limit. Unrecognized wording may produce no cue.

[Follow-up statements](src/association-updates.ts) can revise automatic
notes. After “小林是我的同事”, “明天下午三点和她开会” can identify her as
小林. “刚才那个会改到四点了” keeps the same afternoon. The reference
stores a hash of one verified fact from the immediately preceding successful
turn in the same session. It expires after five minutes. An intervening
message, reset, failed attempt or missing source breaks the link. Named
changes such as “和小林的会议取消了” need a single matching plan.
Multiple possible targets call for clarification. “小林离职了，现在是前同事”
can update the role while keeping the appointments.

“我也喜欢喝摩卡” adds another choice. “我现在不喝咖啡了，改喝乌龙茶了”
suppresses coffee variants in suggestions. “我现在又喝咖啡了” lifts that
restriction. “我现在只喝美式” limits suggestions to that drink.
The [association index](src/association-facts.ts) uses one cue per subject.
It sorts the upcoming agenda by time and prefers reported completion when
asked about the last meeting. The recognizer uses a limited vocabulary.

Automatic rows use `- (YYYY-MM-DD 自动) text` in the managed section of
`MEMORY.md`. They share 4,000 UTF-16 units within the private file limit.
Plugin instances in the same process serialize edits to the same note.
The normal bootstrap skips these rows. The current prompt can receive up to
three relevant facts within 320 UTF-16 units. A related reply can wait up to
200 ms for pending writes. The next accepted automatic write merges
equivalent automatic rows and removes an old plan when an exact outcome
already contains its details. The writer checks the targets again inside
the serialized write. Explicit notes require the memory tool for edits. A full
file keeps its unique history and refuses additions that would exceed the
limit. Sleep, overtime, and preferences or projects qualified with “我最近”
age out of current suggestions after seven Shanghai calendar days.
“这周” ends at the next Monday. The original observations remain searchable
until corrected or forgotten. The recognizer makes no model requests and
creates no reminders or messages.

`amadeus_remember` (`src/remember.ts`, `src/memory-store.ts`) is the only path that
lets the model persist "remember this". It appends dated bullets to a managed
section (`## 近期记住（由 remember 写入）`, delimited by HTML comment markers) and
leaves the rest of the file untouched. The prompt describes the parameters
on trusted chat turns. The model can choose whether to write and may only
confirm a change after the tool returns `ok:true`. Explicitly adding the same
sentence as an automatic note promotes it to the normal bootstrap.

Use `action=replace` to correct one fact in the same scope. Pass the complete
old sentence in `previousText` and its replacement in `text`. A missing or
ambiguous match leaves the file unchanged. A single atomic write keeps the
old fact in place if validation fails. Only `action=forget` falls back to a
keyword when it cannot find a complete match.

| Session | `scope=private` (default) | `scope=public` | Digest |
| --- | --- | --- | --- |
| Owner direct chat | `MEMORY.md` | `USER.md` when explicitly shared | Owner DM |
| Group, any participant | Refused | Current group's file in `memory/sessions/` | Current group |
| Other direct chat | Refused | Refused | Current session |
| Cron, subagent or heartbeat | Refused | Refused | None |

Writes are also refused when the turn's input provenance is not a direct user
message, or when the turn already used a web/exec/session-reading tool (prompt
injection guard). Text is one line, ≤300 chars, without secrets or markup. Public text
additionally excludes numbers, emails, links and chat identifiers. Files are
replaced atomically in the same directory with mode and owner preserved.
The bootstrap hook keeps the newest whole facts within 3,000 UTF-16 code
units for private notes and 1,200 for shared notes. It leaves manual text
and the stored file intact. Older facts remain searchable and editable,
including entries in legacy compacted rows. An addition or correction that
would exceed 16,000 units for a private file or 6,000 for a shared or group
file fails with `file_too_large`. A full legacy note can also refuse a
deletion if the space freed cannot fit its first revision marker. In
that case the original file remains intact. Provenance is recorded through the
`markMemoryArtifactAgentWrite` export added by `scripts/patch-openclaw-memory-provenance.mjs`
so the files stay `agent` (auto-injected). On an unpatched runtime the tool still
writes and reports `provenance: "unavailable"`.

The private reading path verifies the whole WhatsApp direct-session key
against the current owner number on each access. The pinned
[Memory Core patch](../../scripts/patch-openclaw-memory-core.mjs) checks
the shared note and at most one private or group note visible to this
session. While SQLite catches up, the manager uses the current file's
chunks for keyword matches and discards superseded chunks. Within one
manager the preview reuses the raw chunks of unchanged `MEMORY.md` and
`USER.md` content with the same chunk settings. Each request still
checks access, reads current content and applies fresh provenance.
The preview drops an entry once it is indexed or no longer visible.
Hybrid search
can reserve one slot for a verified literal that meets the keyword
threshold even when its vector is missing or weak. At the default
threshold, it rechecks word boundaries for low-scoring terms in
unspaced Chinese and mixed-script text. It checks names such as `C++`
against the original text before trimming keyword results. Queries with combining marks
also match canonically equivalent spellings in visible notes.
Searches using the original words can succeed immediately. Semantic
matches depend on the normal embedding update. The memory prompt requires
`memory_search` for recall. Use `memory_get` for missing details or exact
wording, reading only the relevant lines.

After OpenClaw checks session access, the [Lab guard](src/private-memory.ts)
takes the first visible results in rank order from up to 200 candidates.
It rechecks partial results before returning them on timeout. It
checks file hits against current source lines, using OpenClaw's chunker
for truncated or overlapping passages. For a matching group fact beyond
the snippet cutoff, the guard can return the verified line with its line
number. It skips linked files, obsolete snippets and duplicate matches
for the same group fact across overlapping chunks.

Kurisu can draw on one verified group note during a trusted main-group
text turn. The selector reads the current file directly, so it can use new
notes before the search index catches up. Personal preferences require a
reviewed speaker. Casual replies suppress recently selected notes for 30
minutes. Explicit recall can reuse them. Group posts may draw only on
shared experiences or jokes and skip notes from the last ten posts.
Selection never schedules a post or authorizes an action. A changed note
or destination cancels a pending memory-based post.

After a successful main-group WhatsApp turn, Kurisu checks for a daily
reset in the active transcript. The day starts at 04:00 Shanghai time.
An idle reset alone cannot trigger consolidation. A manual reset cuts off
older evidence. The model reads the available group digest and existing
group notes for context and selects up to three prior-day statements by
index. Only eligible messages from reviewed senders in this group qualify.
The scan covers up to 600 recent inputs and 18,000 characters. The plugin
checks the sources again and appends the selected messages with their
reviewed speaker names in one write. Corrections and deletions stay manual.
A per-session checkpoint in `.amadeus-private` prevents repeated work across
restarts. Failures leave the day eligible for retry on a later turn after
30 minutes. Logs report the outcome without names or message text.

The plugin updates digests in the background through the configured chat
model. The owner's direct chats use `.amadeus-private/dm-digest.md`. Other
chats use per-session files in `.amadeus-private/sessions/`. Both locations
sit outside the indexed corpus. Short transcripts leave the refresh window
open. If a reset arrives during generation, the latest bounded transcript
waits for the current write. An identical reset can reuse a completed
summary during its six-hour refresh window on the same Shanghai day.
The session, owner scope, transcript, note stamp and saved output must
still match. A failed summary leaves the previous file intact.
Duplicate bullets take one slot. Earlier dated owner messages carry
their Shanghai dates into the summary. Expired temporary reports that
the recognizer understands are omitted from the owner prompt and summary
inputs. These filters leave the original chat and saved digest intact.
Digests track a hash of the visible note prefixes and their revisions.
Appending a fact preserves prior context, including a digest being generated
on the same turn. Reporting the same recent condition on a later day refreshes
the date in place. Version 2 of the private digest omits only the valid dates
of those renewable rows from its hash. It cannot distinguish a manual edit
to such a date from an automatic refresh. Other dates and the text still
participate in the hash. Earlier digests keep their original checks.
The correcting prompt skips the old digest. Other owner turns skip it
while the write is pending. Corrections and deletions update the revision in the same atomic
write as the facts. Even if the original
text returns, the old digest cannot supply context or seed a new summary.
Each revision records a millisecond timestamp, incrementing on ties.
Promoting an automatic note to an explicit note invalidates the digest.
After a successful refresh, the next eligible owner turn can rebuild an
invalidated digest before the usual interval. If the change interrupted
a pending refresh, the normal 20-minute retry interval applies.
After an edit, digest generation uses only messages with a valid timestamp
later than every visible revision. This also covers public edits made in a
different session. Before saving a digest, the plugin rechecks access,
the note revisions and the previous summary. Chat history stays intact.
When automatic compaction supplies only a session key, the hook needs an
unambiguous workspace for that agent in configuration. For structured
assistant replies the digest uses the text parts, skipping silent replies,
reaction tags and speech metadata. The transcript drops whole old messages
when it reaches the overall text limit.
See [the reply paths](../../docs/LAB_GATE_REPLY_PATH.md) for the retrieval
hooks and [the digest tests](tests/dm-digest.test.ts) for refresh behavior.

Keep runtime `MEMORY.md`, `USER.md`, `DREAMS.md`, `memory/**`, `.amadeus-private/`,
session `*.jsonl`, SQLite sidecars and backups out of Git. Track only
`workspace-seed/*.seed.md`. See `.gitignore` and `scripts/check-secrets.sh`.

## Steam (online announcements and lookups)

`src/steam/` is a polling-only Steam integration (Web API; no Steam login, no CM). `domain.ts` (presence state machine,
debounce, cooldown, merge, quiet hours) is pure and channel-free so it can move to a shared package unchanged; `client.ts`
is the Web API client (batched `GetPlayerSummaries`, rate spacing, retries, private data reported as `known:false`);
`store.ts` is SQLite (links, group switches, presence ledger, announcement log); `poller.ts` runs one cycle and the
announcement queue; `compose.ts` has the model word the announcement from code-decided facts (a failed compose sends
nothing); `tools.ts` / `register.ts` register the `steam_*` tools and the `amadeus-steam-presence` service.

- Linking is by the sender themselves (two steps: show the nickname, then confirm). A linked account is announced by
  default in groups where the owner enabled announcements; `steam_set_broadcast` switches it off or on. Others can read a
  person's Steam data only while their announcements are on.
- Friends (`steam_friends_status`): the owner, in their own direct chat only, can ask who among their own Steam friends is playing or what one friend is doing. It reads `GetFriendList` (private list -> `known:false`) and batched `GetPlayerSummaries` on demand with a 60 s cache; friends are never stored, never announced and never available in groups.
- Polling: 60 s by day, 5 min during the quiet window 00:00-09:00 Asia/Shanghai. Quiet-hour arrivals are dropped, never
  replayed; the first observation after start only sets a baseline; per group at most 6 per hour; 60 min cooldown per
  person; arrivals within 3 min share one message.
- Config (placeholders only, never commit values): `steamApiKeyFile` (path of a protected key file), `steamApiBaseUrl`,
  `steamDatabasePath`, `steamBroadcastMode` (`off` default, or `deliver`), `steamWhatsappAccountId`. Env equivalents:
  `STEAM_API_KEY_FILE`, `STEAM_API_BASE_URL`, `STEAM_DATABASE_PATH`, `STEAM_BROADCAST_MODE`, `STEAM_WHATSAPP_ACCOUNT_ID`.
  Node honours `NODE_USE_ENV_PROXY`/`HTTP(S)_PROXY`/`NO_PROXY` for the built-in fetch; `api.steampowered.com` is reachable
  directly from the Lab container, so a proxy is not required.
