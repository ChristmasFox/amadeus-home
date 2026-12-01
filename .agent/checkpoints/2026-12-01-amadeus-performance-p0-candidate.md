# Amadeus performance P0 candidate — 2026-12-01

## Result

- Source: `45671b68bc9bf58bac19ac16c270bd8461f2256f`
- Lab candidate: Amadeus `1.17.4` (version unchanged)
- Image: `local/openclaw-amadeus:git-45671b68bc9b-20261201124656`
- Protected checkpoint: `/DATA/AppData/openclaw/data/deploy-recovery/amadeus-openclaw-20261201124656`
- Previous image: `local/openclaw-amadeus:git-fa9713d69fb6-20261201075622`
- Post-switch checks: container healthy; plugin registered; WhatsApp linked,
  running, and connected; candidate chat smoke passed.
- Trace mode is off. Lab model/persona configuration is unchanged.
- The candidate smoke used the existing `nine_router/arthur-combo` route and
  is not fixed-model performance evidence. No WhatsApp test message was
  delivered. Gate was not inspected, started, or changed.

## Runtime side effects

The normal candidate pipeline sent its owner notification. On Gateway
startup, the previously scheduled PUBG daily review for 2026-11-30 ran and
was marked `sent`.

## Recovery

The protected checkpoint contains the pre-candidate OpenClaw Compose file and
Compose environment used by the Lab candidate rollback path. To restore the
previous image if needed, restore those files from the checkpoint and run
`docker compose up -d --no-build --no-deps openclaw` from the Lab OpenClaw
Compose directory, then verify `/healthz` and WhatsApp status. The prior image
remains available locally.
