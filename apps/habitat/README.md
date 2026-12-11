# Habitat device service

Habitat is the narrow device interface for approved Lab and M204 callers. It keeps the Home Assistant credential separate from channel and model runtime credentials. Install the runtime using the [OrbStack Compose definition](../../infra/docker/casaos/habitat/README.md).

| Method and path | Input | Output |
| --- | --- | --- |
| `GET /healthz` | None | HTTP 200 when authenticated HA connectivity works, otherwise 503 |
| `GET /metrics` | None | Prometheus counters, latency and HA readiness |
| `GET /v1/devices` | Habitat service bearer | Enabled device aliases and actions |
| `POST /v1/status` | Habitat service bearer and JSON `{device}` | `available`, `unavailable`, `unknown` or `rejected` |
| `POST /v1/command` | Habitat service bearer and JSON `{device, action, value?, requestId}` | `confirmed`, `accepted`, `unknown` or `rejected` |

All routes belong on a private listener. Clients must derive the command request ID from trusted ingress metadata and the normalized command. Do not expose the service bearer or HA entity IDs to the model. A client must grant request IDs only after it authorizes the caller and the current turn.

A command is `confirmed` when HA state matches the requested target. `accepted` means HA accepted the call. IR, Apple TV wake/sleep, named scenes and 小爱音箱 Pro actions can return `accepted` without power readback. If the result is `unknown`, recheck state before acting again. Do not assign a new request ID to an automatic retry.

Run one process per journal. Command IDs are retained for seven days. On restart an interrupted command is reconciled with HA state without being sent again. Separate devices can progress independently; writes on one device are ordered.

```sh
node --test apps/habitat/habitat.test.mjs
docker compose -f infra/docker/casaos/habitat/compose.yaml config -q
```
