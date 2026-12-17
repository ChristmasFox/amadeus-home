---
name: owner-notification
description: Deliver validated structured owner notifications through the fixed WhatsApp owner outbox.
user-invocable: false
---

# Owner notification

Use `amadeus_notify_owner` only for a structured notification returned by a
capability or an explicit owner request. The contract owns the event key,
severity, headline, facts, summary, and timestamps; the renderer owns final
text and the `El Psy Kongroo.` world-line closing when requested by the
presentation. The target is always the configured WhatsApp owner DM: never
choose Telegram, KOOK, a group, or a recipient in tool input.

Preserve stable event keys, queued/sent status, retry semantics, and the
meaning of unavailable facts. A queued event is not proof of delivery.

Pass a returned intent or presentation through unchanged. When creating a
new intent, write a single-line headline naming the subject and change.
Put the outcome in the headline for lock-screen previews. The renderer
adds Amadeus, the status symbol and numbering, then opens the body with
a bold theme and a space on the same line as the summary or first fact.
D-Mail uses one ✉ in place of the status symbol. Leave these elements out of the input.
Use info for updates, success for verified completion or recovery, warning
for degraded service and error for failure. Critical is a significance.
Put the consequence and any required action in the summary. Keep measurements
in facts and omit secrets. Reuse the event key on retry and give recovery
its own key.
