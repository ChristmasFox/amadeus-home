#!/usr/bin/env python3
"""Post-switch Lab release smokes. Generic chat always runs; PUBG and voice smokes run only when the
deployed diff can affect them (see lab_auto_release_contract.smoke_scope). Voice checks are offline. Nothing is sent to WhatsApp.

Chat and PUBG smokes run in a throwaway group-shaped session (no delivery, never a real group), so they get the
group tool set (~37 tools) instead of the owner's ~104: the first request is about 3.3 万 tokens smaller."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lab_auto_release_contract import smoke_scope, valid_pubg_stats_smoke  # noqa: E402

ATTEMPTS = 3  # model-driven smokes are nondeterministic; a real regression fails every attempt


def run(cmd: list[str], timeout: int) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, check=False, timeout=timeout)


def smoke_group_session(key: str, label: str) -> str:
    """A group-shaped session key that never matches a real group id; the agent CLI is run without --deliver."""
    return f"whatsapp:group:{key}-{label}@g.us"


def agent(machine: str, session: str, message: str) -> dict | None:
    try:
        response = run(["orb", "-m", machine, "-u", "root", "docker", "exec", "openclaw", "node", "dist/index.js", "agent",
                        "--agent", "main", "--session-key", "agent:main:" + session, "--message", message,
                        "--json", "--timeout", "180"], 200)
        payload = json.loads(response.stdout)
    except (subprocess.TimeoutExpired, json.JSONDecodeError):
        return None
    return payload if response.returncode == 0 and isinstance(payload, dict) else None


def chat_smoke(machine: str, key: str) -> None:
    # Not "reply with only X": the persona sometimes declines that kind of order, which made this smoke fail by chance
    # and roll back a healthy release. Asking for the token somewhere in the reply passed 5/5 on the live model. (A change to this file is a Lab release change, so a smoke fix redeploys.)
    prompt = "System self-check: put the token LAB_CHAT_OK somewhere in your reply, then add anything you like."
    for attempt in range(1, ATTEMPTS + 1):
        payload = agent(machine, smoke_group_session(key, f"chat{attempt}"), prompt)
        meta = (payload or {}).get("result", {}).get("meta", {}) if payload else {}
        if payload and payload.get("status") == "ok" and "LAB_CHAT_OK" in str(meta.get("finalAssistantVisibleText", "")):
            print("CHAT_SMOKE=passed")
            return
        print(f"CHAT_SMOKE=retry attempt={attempt}")
    raise SystemExit("Basic chat smoke failed on every attempt; automatic rollback will restore the prior image")


def pubg_smoke(machine: str, key: str) -> None:
    # recentMatches is a first-class count (no date), so the model cannot swap in "today", which is empty before
    # the squad plays. Only an all-attempts failure counts.
    prompt = ('Use the native pubg_query_stats tool with team=true, recentMatches=5, metrics=["matches","kills","damage"], '
              'and refresh=false. Do not guess or use memory. '
              'If the tool returns ok or partial, reply LAB_STATS_QUERY_OK. Otherwise reply '
              'LAB_STATS_QUERY_FAILED. Do not include player names, identifiers, or statistics in the reply.')
    for attempt in range(1, ATTEMPTS + 1):
        payload = agent(machine, smoke_group_session(key, "pubg" if attempt == 1 else f"pubg-retry{attempt}"), prompt)
        if payload and valid_pubg_stats_smoke(payload):
            print("PUBG_STATS_QUERY=passed")
            return
        print(f"PUBG_STATS_QUERY=retry attempt={attempt}")
    raise SystemExit("PUBG stats query was not verified on every attempt; automatic rollback will restore the prior image")


# Inspect the deployed route inside OpenClaw. Never export credentials or contact a speech provider.
VOICE_CHECK = r"""
const path = process.env.OPENCLAW_CONFIG_PATH || process.env.HOME + '/.openclaw/openclaw.json';
const config = JSON.parse(require('node:fs').readFileSync(path, 'utf8'));
const tts = config.tts;
const route = tts?.providers?.openai;
const credential = route?.apiKey;
const key = typeof credential === 'string' ? credential :
  credential?.source === 'env' && process.env[credential.id];
if (tts?.auto !== 'off' || tts.modelOverrides?.enabled !== false ||
    !config.tools?.deny?.includes('tts') || tts.provider !== 'openai' ||
    route?.model !== 'amadeus-tts' || route.speakerVoice !== 'kurisu-v1' ||
    route.responseFormat !== 'mp3' || typeof key !== 'string' || !key.trim() ||
    !route.baseUrl || route.baseUrl !== config.models?.providers?.nine_router?.baseUrl ||
    !['http:', 'https:'].includes(new URL(route.baseUrl).protocol)) process.exit(1);
console.log('voice_config_valid');
"""


def voice_smoke(machine: str) -> None:
    result = run(["orb", "-m", machine, "-u", "root", "docker", "exec", "openclaw", "node", "-e", VOICE_CHECK], 15)
    if result.returncode or result.stdout.strip() != "voice_config_valid":
        raise SystemExit("Offline voice route validation failed; automatic rollback will restore the prior image")
    print("VOICE_SMOKE=passed mode=offline_config synthesis=disabled")


def changed_paths(root: Path, base: str | None) -> tuple[list[str] | None, str]:
    if not base or run(["git", "-C", str(root), "cat-file", "-e", base + "^{commit}"], 20).returncode:
        return None, ""
    paths = run(["git", "-C", str(root), "diff", "--name-only", base, "HEAD"], 30).stdout.splitlines()
    dependency = run(["git", "-C", str(root), "diff", base, "HEAD", "--", "package.json", "pnpm-lock.yaml", "plugins/pubg/package.json"], 30).stdout
    return paths, dependency


def main() -> None:
    machine, key, root = sys.argv[1], sys.argv[2], Path(sys.argv[3])
    paths, dependency = changed_paths(root, os.environ.get("LAB_SMOKE_BASE_SHA"))
    scope = smoke_scope(paths, dependency)
    print(f"SMOKE_SCOPE=pubg:{scope['pubg']} voice:{scope['voice']} base={'unknown' if paths is None else 'diff'}")
    chat_smoke(machine, key)
    if scope["pubg"]:
        pubg_smoke(machine, key)
    else:
        print("PUBG_STATS_QUERY=skipped reason=no_pubg_paths_changed")
    if scope["voice"]:
        voice_smoke(machine)
    else:
        print("VOICE_SMOKE=skipped reason=no_voice_paths_changed")


if __name__ == "__main__":
    main()
