#!/usr/bin/env python3
"""Idempotently reconcile Lab's Jev intent alias and workshop chat Combo.

Manages the `amadeus-intent` model alias for `/v1/systemone` and the chat
`amadeus-workshop-combo` Combo via 9Router management APIs. All writes require
`--apply`; a minimal, protected, external checkpoint precedes them. No database
editing, provider connection changes, credential copies, or 9Router restart are
performed.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import secrets
import stat
import sys

SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

from nine_router_management import Dashboard, local_cli_token

ROOT = Path(__file__).resolve().parents[1]
DESIRED_PATH = ROOT / "infra/9router/intent-workshop-capabilities.json"
INTENT_ALIAS = "amadeus-intent"
INTENT_ENDPOINT = "/v1/systemone"
INTENT_PROVIDER = "openrouter"
WORKSHOP_NAME = "amadeus-workshop-combo"
WORKSHOP_STRATEGY = "fallback"
REQUIRED_EXCLUDED_MODELS = ("cx/gpt-6.3-astra", "openai/gpt-6.3-astra")
COMBO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
CHECKPOINT_KEYS = frozenset({
    "schemaVersion",
    "intentAlias",
    "workshopCombo",
    "workshopStrategyEntryPresent",
    "workshopFallbackStrategyPresent",
    "workshopFallbackStrategy",
})


def _is_provider_model(value: object) -> bool:
    if not isinstance(value, str) or not value or any(ch.isspace() for ch in value):
        return False
    provider, sep, model = value.partition("/")
    return bool(sep and provider and model)


def parse_desired_state(data: object) -> dict:
    if not isinstance(data, dict) or set(data) != {"intent", "workshop"}:
        raise RuntimeError("intent_workshop_desired_state_shape_invalid")
    intent = data["intent"]
    workshop = data["workshop"]
    if not isinstance(intent, dict) or set(intent) != {"alias", "model", "endpoint"}:
        raise RuntimeError("intent_desired_state_shape_invalid")
    if intent["alias"] != INTENT_ALIAS or intent["endpoint"] != INTENT_ENDPOINT:
        raise RuntimeError("intent_desired_state_identity_invalid")
    if not _is_provider_model(intent["model"]) or intent["model"].split("/", 1)[0] != INTENT_PROVIDER:
        raise RuntimeError("intent_desired_state_model_invalid")

    if not isinstance(workshop, dict) or set(workshop) != {"name", "strategy", "models", "excludedModels"}:
        raise RuntimeError("workshop_desired_state_shape_invalid")
    if workshop["name"] != WORKSHOP_NAME or workshop["strategy"] != WORKSHOP_STRATEGY:
        raise RuntimeError("workshop_desired_state_identity_invalid")

    models = workshop["models"]
    excluded = workshop["excludedModels"]
    if not isinstance(models, list) or not models or any(not _is_provider_model(m) for m in models):
        raise RuntimeError("workshop_desired_state_models_invalid")
    if len(set(models)) != len(models):
        raise RuntimeError("workshop_desired_state_models_duplicate")
    if not isinstance(excluded, list) or not excluded or any(not _is_provider_model(m) for m in excluded):
        raise RuntimeError("workshop_desired_state_excluded_invalid")
    if len(set(excluded)) != len(excluded):
        raise RuntimeError("workshop_desired_state_excluded_duplicate")
    if not set(REQUIRED_EXCLUDED_MODELS).issubset(excluded):
        raise RuntimeError("workshop_desired_state_required_exclusions_missing")
    forbidden = set(excluded) | set(REQUIRED_EXCLUDED_MODELS)
    if any(model in forbidden for model in models):
        raise RuntimeError("workshop_desired_state_excluded_model_forbidden")

    return {
        "intent": {
            "alias": intent["alias"],
            "model": intent["model"],
            "endpoint": intent["endpoint"],
        },
        "workshop": {
            "name": workshop["name"],
            "strategy": workshop["strategy"],
            "models": list(models),
            "excludedModels": list(excluded),
        },
    }


def load_desired_state(path: Path = DESIRED_PATH) -> dict:
    return parse_desired_state(json.loads(path.read_text()))


def excluded_models_for(desired: dict) -> set[str]:
    return set(desired["workshop"]["excludedModels"]) | set(REQUIRED_EXCLUDED_MODELS)


def find_excluded_models(models: list[str], desired: dict) -> list[str]:
    forbidden = excluded_models_for(desired)
    return [model for model in models if model in forbidden]


def valid_workshop_models(combo: dict | None, desired: dict) -> bool:
    if combo is None or combo.get("kind") is not None:
        return False
    models = combo["models"]
    if find_excluded_models(models, desired):
        return False
    return sorted(models) == sorted(desired["workshop"]["models"])


def require_active_provider(api: Dashboard, provider: str = INTENT_PROVIDER) -> None:
    connections = api.request("GET", "/api/providers").get("connections")
    if not isinstance(connections, list):
        raise RuntimeError("providers_response_invalid")
    active = [
        conn for conn in connections
        if isinstance(conn, dict) and conn.get("provider") == provider and conn.get("isActive") is True
    ]
    if not active:
        raise RuntimeError(f"active_provider_missing:{provider}")


def workshop_combo_from(api: Dashboard) -> dict | None:
    combos = api.request("GET", "/api/combos").get("combos")
    if not isinstance(combos, list):
        raise RuntimeError("combos_response_invalid")
    if any(isinstance(c, dict) and c.get("name") == INTENT_ALIAS for c in combos):
        raise RuntimeError("amadeus_intent_combo_conflict; refusing to shadow an existing Combo")
    matches = [c for c in combos if isinstance(c, dict) and c.get("name") == WORKSHOP_NAME]
    if len(matches) > 1:
        raise RuntimeError("ambiguous_amadeus_workshop_combo")
    if not matches:
        return None
    current = matches[0]
    if current.get("kind") is not None:
        raise RuntimeError("amadeus_workshop_wrong_kind; refusing to repurpose non-chat Combo")
    combo_id = current.get("id")
    models = current.get("models")
    if not isinstance(combo_id, str) or not combo_id or not isinstance(models, list):
        raise RuntimeError("amadeus_workshop_combo_response_invalid")
    if any(not isinstance(item, str) for item in models):
        raise RuntimeError("amadeus_workshop_models_response_invalid")
    return {"id": combo_id, "name": WORKSHOP_NAME, "kind": None, "models": list(models)}


def intent_alias_from(api: Dashboard) -> str | None:
    aliases = api.request("GET", "/api/models/alias").get("aliases", {})
    if not isinstance(aliases, dict):
        raise RuntimeError("aliases_response_invalid")
    if WORKSHOP_NAME in aliases:
        raise RuntimeError("amadeus_workshop_alias_conflict; refusing to shadow an existing alias")
    current = aliases.get(INTENT_ALIAS)
    if current is None and INTENT_ALIAS not in aliases:
        return None
    if not isinstance(current, str) or not current:
        raise RuntimeError("amadeus_intent_alias_response_invalid")
    return current


def strategy_state_from(settings: dict) -> tuple[bool, bool, str | None]:
    strategies = settings.get("comboStrategies", {})
    if not isinstance(strategies, dict):
        raise RuntimeError("combo_strategies_response_invalid")
    entry = strategies.get(WORKSHOP_NAME)
    if entry is None and WORKSHOP_NAME not in strategies:
        return False, False, None
    if not isinstance(entry, dict):
        raise RuntimeError("amadeus_workshop_strategy_response_invalid")
    if "fallbackStrategy" not in entry:
        return True, False, None
    if not isinstance(entry["fallbackStrategy"], str):
        raise RuntimeError("amadeus_workshop_fallback_strategy_invalid")
    return True, True, entry["fallbackStrategy"]


def snapshot(api: Dashboard) -> dict:
    workshop_combo = workshop_combo_from(api)
    intent_alias = intent_alias_from(api)
    strategy_present, fallback_present, fallback_value = strategy_state_from(api.request("GET", "/api/settings"))
    return {
        "schemaVersion": 1,
        "intentAlias": intent_alias,
        "workshopCombo": workshop_combo,
        "workshopStrategyEntryPresent": strategy_present,
        "workshopFallbackStrategyPresent": fallback_present,
        "workshopFallbackStrategy": fallback_value,
    }


def write_checkpoint(directory: Path, state: dict) -> Path:
    if not directory.is_absolute() or directory.resolve().is_relative_to(ROOT):
        raise ValueError("checkpoint_directory_must_be_absolute_and_outside_git")
    old_umask = os.umask(0o077)
    try:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        if directory.is_symlink() or not directory.is_dir() or stat.S_IMODE(directory.stat().st_mode) & 0o077:
            raise ValueError("checkpoint_directory_not_private")
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        target = directory / f"amadeus-intent-workshop-preapply-{stamp}-{os.getpid()}-{secrets.token_hex(3)}.json"
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        descriptor = os.open(target, flags, 0o600)
        with os.fdopen(descriptor, "w") as out:
            json.dump(state, out, ensure_ascii=False, indent=2)
            out.write("\n")
            out.flush()
            os.fsync(out.fileno())
        return target
    finally:
        os.umask(old_umask)


def read_checkpoint(path: Path) -> dict:
    if not path.is_absolute() or path.resolve().is_relative_to(ROOT) or path.is_symlink():
        raise ValueError("checkpoint_must_be_external_regular_file")
    if not path.is_file() or stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError("checkpoint_not_private")
    state = json.loads(path.read_text())
    if not isinstance(state, dict) or set(state) != CHECKPOINT_KEYS or state["schemaVersion"] != 1:
        raise ValueError("checkpoint_schema_invalid")
    alias = state["intentAlias"]
    if alias is not None and (not isinstance(alias, str) or not alias):
        raise ValueError("checkpoint_intent_alias_invalid")
    combo = state["workshopCombo"]
    if combo is not None and (
        not isinstance(combo, dict)
        or set(combo) != {"id", "name", "kind", "models"}
        or combo["name"] != WORKSHOP_NAME
        or combo["kind"] is not None
        or not isinstance(combo["id"], str)
        or not COMBO_ID_RE.fullmatch(combo["id"])
        or not isinstance(combo["models"], list)
        or any(not isinstance(item, str) for item in combo["models"])
    ):
        raise ValueError("checkpoint_workshop_combo_invalid")
    entry_present = state["workshopStrategyEntryPresent"]
    fallback_present = state["workshopFallbackStrategyPresent"]
    fallback_value = state["workshopFallbackStrategy"]
    if not isinstance(entry_present, bool) or not isinstance(fallback_present, bool) or (fallback_present and not entry_present):
        raise ValueError("checkpoint_strategy_invalid")
    if fallback_present and not isinstance(fallback_value, str):
        raise ValueError("checkpoint_fallback_invalid")
    if not fallback_present and fallback_value is not None:
        raise ValueError("checkpoint_fallback_invalid")
    return state


def set_fallback_strategy(
    api: Dashboard,
    *,
    entry_present: bool,
    fallback_present: bool,
    value: str | None,
) -> str:
    settings = api.request("GET", "/api/settings")
    strategies = settings.get("comboStrategies", {})
    if not isinstance(strategies, dict):
        raise RuntimeError("combo_strategies_response_invalid")
    revised = dict(strategies)
    entry = revised.get(WORKSHOP_NAME, {})
    if not isinstance(entry, dict):
        raise RuntimeError("amadeus_workshop_strategy_response_invalid")
    entry = dict(entry)
    if fallback_present:
        entry["fallbackStrategy"] = value
        revised[WORKSHOP_NAME] = entry
    else:
        entry.pop("fallbackStrategy", None)
        if entry or entry_present:
            revised[WORKSHOP_NAME] = entry
        else:
            revised.pop(WORKSHOP_NAME, None)
    if revised == strategies:
        return "existing"
    api.request("PATCH", "/api/settings", {"comboStrategies": revised})
    return "reconciled"


def ensure_intent_workshop(
    api: Dashboard,
    desired: dict,
    before: dict,
    *,
    verify_provider: bool = True,
) -> tuple[str, str, str]:
    validated = parse_desired_state(desired)
    intent_model = validated["intent"]["model"]
    if verify_provider:
        require_active_provider(api, intent_model.split("/", 1)[0])

    current_alias = before["intentAlias"]
    if current_alias == intent_model:
        alias_action = "existing"
    else:
        api.request("PUT", "/api/models/alias", {"alias": INTENT_ALIAS, "model": intent_model})
        alias_action = "created" if current_alias is None else "reconciled"

    combo = before["workshopCombo"]
    desired_models = validated["workshop"]["models"]
    if combo is None:
        api.request("POST", "/api/combos", {"name": WORKSHOP_NAME, "models": list(desired_models)})
        combo_action = "created"
    elif valid_workshop_models(combo, validated):
        combo_action = "existing"
    else:
        api.request("PUT", "/api/combos/" + combo["id"], {"models": list(desired_models)})
        combo_action = "reconciled"

    strategy_action = set_fallback_strategy(
        api,
        entry_present=True,
        fallback_present=True,
        value=validated["workshop"]["strategy"],
    )

    after = snapshot(api)
    if (
        after["intentAlias"] != intent_model
        or not valid_workshop_models(after["workshopCombo"], validated)
        or not after["workshopFallbackStrategyPresent"]
        or after["workshopFallbackStrategy"] != validated["workshop"]["strategy"]
    ):
        raise RuntimeError("amadeus_intent_workshop_post_apply_verification_failed")
    return alias_action, combo_action, strategy_action


def verify_live(api: Dashboard, desired: dict) -> dict:
    validated = parse_desired_state(desired)
    intent_model = validated["intent"]["model"]
    require_active_provider(api, intent_model.split("/", 1)[0])
    state = snapshot(api)
    if state["intentAlias"] != intent_model:
        raise RuntimeError("amadeus_intent_live_alias_not_canonical; provision before OpenClaw switch")
    combo = state["workshopCombo"]
    if combo is None:
        raise RuntimeError("amadeus_workshop_live_combo_not_canonical; provision before OpenClaw switch")
    if find_excluded_models(combo["models"], validated):
        raise RuntimeError("amadeus_workshop_excluded_model_forbidden")
    if (
        not valid_workshop_models(combo, validated)
        or not state["workshopFallbackStrategyPresent"]
        or state["workshopFallbackStrategy"] != validated["workshop"]["strategy"]
    ):
        raise RuntimeError("amadeus_workshop_live_combo_not_canonical; provision before OpenClaw switch")
    return {
        "intentModel": state["intentAlias"],
        "workshopModels": list(combo["models"]),
    }


def restore_intent_workshop(api: Dashboard, before: dict) -> tuple[str, str, str]:
    current = snapshot(api)

    original_alias = before["intentAlias"]
    current_alias = current["intentAlias"]
    if original_alias is None:
        if current_alias is not None:
            api.request("DELETE", "/api/models/alias", params={"alias": INTENT_ALIAS})
            alias_action = "removed"
        else:
            alias_action = "already_absent"
    elif current_alias != original_alias:
        api.request("PUT", "/api/models/alias", {"alias": INTENT_ALIAS, "model": original_alias})
        alias_action = "restored"
    else:
        alias_action = "existing"

    original_combo = before["workshopCombo"]
    current_combo = current["workshopCombo"]
    if original_combo is None:
        if current_combo is not None:
            api.request("DELETE", "/api/combos/" + current_combo["id"])
            combo_action = "removed"
        else:
            combo_action = "already_absent"
    elif current_combo is None:
        api.request("POST", "/api/combos", {"name": WORKSHOP_NAME, "models": list(original_combo["models"])})
        combo_action = "restored"
    elif current_combo["models"] != original_combo["models"]:
        api.request("PUT", "/api/combos/" + current_combo["id"], {"models": list(original_combo["models"])})
        combo_action = "restored"
    else:
        combo_action = "existing"

    strategy_action = set_fallback_strategy(
        api,
        entry_present=before["workshopStrategyEntryPresent"],
        fallback_present=before["workshopFallbackStrategyPresent"],
        value=before["workshopFallbackStrategy"],
    )

    after = snapshot(api)
    if (
        after["intentAlias"] != original_alias
        or (after["workshopCombo"] is None) != (original_combo is None)
        or (original_combo is not None and after["workshopCombo"]["models"] != original_combo["models"])
        or after["workshopStrategyEntryPresent"] != before["workshopStrategyEntryPresent"]
        or after["workshopFallbackStrategyPresent"] != before["workshopFallbackStrategyPresent"]
        or after["workshopFallbackStrategy"] != before["workshopFallbackStrategy"]
    ):
        raise RuntimeError("amadeus_intent_workshop_post_restore_verification_failed")
    return alias_action, combo_action, strategy_action


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="explicitly write the alias and chat Combo; default is plan-only")
    parser.add_argument("--verify-live", action="store_true", help="authenticated read-only desired-state gate")
    parser.add_argument("--machine", default=os.environ.get("ORBSTACK_MACHINE", "example-node"))
    parser.add_argument("--checkpoint-dir", type=Path, help="protected external directory for the pre-apply snapshot")
    parser.add_argument("--restore-checkpoint", type=Path, help="restore amadeus-intent and amadeus-workshop-combo from this snapshot")
    args = parser.parse_args()
    desired = load_desired_state()

    if args.verify_live and (args.apply or args.restore_checkpoint or args.checkpoint_dir):
        parser.error("--verify-live is read-only and cannot be combined with apply or checkpoint options")
    if not args.apply and not args.verify_live:
        print("MODE=dry-run; no dashboard authentication or write")
        print("INTENT_ALIAS=" + json.dumps(desired["intent"], ensure_ascii=False, sort_keys=True))
        print("WORKSHOP_COMBO=" + json.dumps(desired["workshop"], ensure_ascii=False, sort_keys=True))
        if args.restore_checkpoint:
            print("RESTORE=plan-only; pass --apply to restore")
        return
    if args.restore_checkpoint and args.checkpoint_dir:
        parser.error("--restore-checkpoint and --checkpoint-dir are mutually exclusive")
    if args.apply and not args.restore_checkpoint and not args.checkpoint_dir:
        parser.error("--apply requires --checkpoint-dir outside Git")

    before = read_checkpoint(args.restore_checkpoint) if args.restore_checkpoint else None
    api = Dashboard("http://127.0.0.1:20128", cli_token=local_cli_token(args.machine))
    api.request("GET", "/api/health")

    if args.verify_live:
        live = verify_live(api, desired)
        print(f"INTENT_ALIAS_LIVE=ready alias={INTENT_ALIAS} model={live['intentModel']}")
        print(f"WORKSHOP_COMBO_LIVE=ready kind=chat strategy={WORKSHOP_STRATEGY} primary={live['workshopModels'][0]}")
        return

    if before is None:
        require_active_provider(api, desired["intent"]["model"].split("/", 1)[0])
        before = snapshot(api)
        checkpoint = write_checkpoint(args.checkpoint_dir, before)
        print("ROLLBACK_CHECKPOINT=" + str(checkpoint))
        alias_action, combo_action, strategy_action = ensure_intent_workshop(
            api, desired, before, verify_provider=False
        )
        print("INTENT_ALIAS=" + alias_action)
        print("WORKSHOP_COMBO=" + combo_action)
        print("WORKSHOP_STRATEGY=" + strategy_action)
    else:
        alias_action, combo_action, strategy_action = restore_intent_workshop(api, before)
        print("INTENT_ALIAS_ROLLBACK=" + alias_action)
        print("WORKSHOP_COMBO_ROLLBACK=" + combo_action)
        print("WORKSHOP_STRATEGY_ROLLBACK=" + strategy_action)


if __name__ == "__main__":
    main()
