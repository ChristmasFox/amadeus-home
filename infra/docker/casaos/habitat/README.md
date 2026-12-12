# Habitat on OrbStack

The independent Compose project publishes TCP 18812 on the guest loopback. Lab and Alloy reach it through the guest's private host bridge. Verify the live bridge path, HA target, and rollback before applying a deployment.

Stage `apps/habitat/*.mjs` under the deployment directory's `app/` or set `HABITAT_APP_DIR`. Keep runtime configuration under `/DATA/AppData/habitat`.

| Runtime path under `/DATA/AppData/habitat` | Contents |
| --- | --- |
| `devices.json` | Exact runtime HA entity map |
| `secrets/ha_token` | Dedicated Home Assistant bearer |
| `secrets/service_token` | Separate Habitat service bearer |
| `state/` | Writable directory for the SQLite command journal |

Keep the runtime directory private. Mount the app, secrets and device map read-only. Set `HA_API_ORIGIN` if HA lives somewhere other than the existing private host bridge. Use HTTPS for other addresses. A process-level root user reads the private host-bound token files. The container drops capabilities and has a read-only root filesystem.

The device map keys are stable aliases. The primary HA entity belongs to the configured device domain. Action map values are `true` for the primary entity and an explicit HA entity ID for auxiliary remote, button, number or select actions. See [devices.example.json](devices.example.json).

Inspect `docker compose config` locally and verify the private target before starting it. Stop only this Compose project to roll back. Retain `state/` so a retry after re-enabling cannot replay a recorded command. The compose file contains no credentials or private entity names.

### Bedroom Midea preset

Apply [the bedroom profile](midea-bedroom-strong-wind.json) to the KFR-35G/N8HE1ⅡPro through the Midea Auto Cloud device mapping options in Home Assistant. Select the bedroom unit and leave the device-to-profile binding in Home Assistant storage. The profile extends the built-in mapping with the fan speed and preset flags the appliance expects when enabling strong wind.

Verify the thermostat reports the strong-wind preset and full fan speed together. Clearing the preset leaves the fan speed at its current setting. Restore the intended fan speed separately.

The optional speaker Pro `playbackEntity` points to a Home Assistant media player that reads current playback from the speaker and forwards play and pause to Xiaomi Home. Habitat uses it for playback status and confirmation. The primary Xiaomi Home entity remains the target for volume and mute commands.
