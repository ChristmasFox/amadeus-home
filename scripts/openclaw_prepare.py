#!/usr/bin/env python3
"""Prepare OpenClaw Amadeus config and runtime-only secrets on CasaOS."""

from __future__ import annotations

import base64
import json
import os
import re
import secrets
import stat
import sys
import errno
from copy import deepcopy
from pathlib import Path


NON_OWNER_TOOL_ALLOWLIST = ["web_search", "web_fetch"]
# Luckin ordering: open to every sender in private chats and groups; each call runs with the sender's own authorization.
LUCKIN_TOOL_ALLOWLIST = [
    "luckin_auth_status",
    "luckin_search_shops",
    "luckin_search_products",
    "luckin_product_detail",
    "luckin_switch_product",
    "luckin_draft_order",
    "luckin_confirm_order",
    "luckin_order_status",
    "luckin_cancel_order",
]
SEARXNG_BASE_URL = "http://searxng:8080"
GROUP_PUBG_TOOL_ALLOWLIST = [
    "pubg_resolve_players",
    "pubg_search_matches",
    "pubg_query_stats",
    "pubg_compare_stats",
    "pubg_get_match",
    "pubg_get_review_facts",
    "pubg_get_period_review",
    "pubg_query_team_damage",
    "pubg_prefetch_telemetry",
    "pubg_telemetry_sync_report",
    "amadeus_pubg_weapon_mastery",
]
GROUP_MAC_HOST_TOOL_ALLOWLIST = [
    "amadeus_macos_host_status",
    "amadeus_macos_host_processes",
]
# Group-usable Steam tools (friends included: read through the Web API for the asker or a linked member).
GROUP_STEAM_TOOL_ALLOWLIST = [
    "steam_link_account",
    "steam_unlink",
    "steam_set_broadcast",
    "steam_get_profile",
    "steam_get_playtime",
    "steam_get_recent_games",
    "steam_get_achievements",
    "steam_get_owned_games",
    "steam_get_account_info",
    "steam_game_info",
    "steam_get_game_stats",
    "steam_library_overlap",
    "steam_friends_status",
    "steam_group_settings",
]
# The set non-owners had in groups before the group tool set became sender-independent (still accepted as a legacy value).
GROUP_BASE_TOOL_ALLOWLIST = [
    *NON_OWNER_TOOL_ALLOWLIST,
    "image_generate",
    *GROUP_PUBG_TOOL_ALLOWLIST,
    *GROUP_MAC_HOST_TOOL_ALLOWLIST,
    *GROUP_STEAM_TOOL_ALLOWLIST,
]
# Tools the owner alone used in groups on top of the base set. They are now open to every sender and part of the one
# group tool set, so the tool list, its order and its schemas never depend on who sent the message.
GROUP_EXTRA_TOOL_ALLOWLIST = [
    "identity_resolve",
    "identity_add_alias",
    "amadeus_remember",
    "view_image",
    "amadeus_image_upscale",
    "amadeus_web_image",
    "memory_search",
    "memory_get",
]
# The one group tool set: the same for every sender (group.tools.allow); group.toolsBySender is no longer used.
# The group tool set before the Luckin tools were added (still accepted as a legacy value).
LEGACY_GROUP_PRE_LUCKIN_TOOL_ALLOWLIST = [*GROUP_BASE_TOOL_ALLOWLIST, *GROUP_EXTRA_TOOL_ALLOWLIST]
LEGACY_GROUP_PRE_ANIMATION = [*LEGACY_GROUP_PRE_LUCKIN_TOOL_ALLOWLIST, *LUCKIN_TOOL_ALLOWLIST]
LEGACY_GROUP_PRE_STICKER = [*LEGACY_GROUP_PRE_ANIMATION, "amadeus_animation"]
LEGACY_GROUP_PRE_STATUS_PHOTO = [*LEGACY_GROUP_PRE_STICKER, "amadeus_sticker"]
LEGACY_GROUP_PRE_DELEGATE = [*LEGACY_GROUP_PRE_STATUS_PHOTO, "amadeus_status_photo"]
# Freeze the previous shape before extending the current policy. Older migrations
# must still match installations where the telemetry tool never existed.
LEGACY_GROUP_PRE_AGGREGATE = [*LEGACY_GROUP_PRE_DELEGATE, "amadeus_delegate"]
GROUP_IMAGE_TOOL_ALLOWLIST = list(LEGACY_GROUP_PRE_AGGREGATE)
GROUP_IMAGE_TOOL_ALLOWLIST.insert(GROUP_IMAGE_TOOL_ALLOWLIST.index("pubg_query_team_damage"), "pubg_aggregate_telemetry")
LEGACY_GROUP_PRE_UPDATES = list(GROUP_IMAGE_TOOL_ALLOWLIST)
GROUP_IMAGE_TOOL_ALLOWLIST.insert(GROUP_IMAGE_TOOL_ALLOWLIST.index("pubg_query_team_damage"), "pubg_check_updates")
LEGACY_GROUP_PRE_IBM5100 = list(GROUP_IMAGE_TOOL_ALLOWLIST)
_ibm_index = GROUP_IMAGE_TOOL_ALLOWLIST.index("steam_link_account")
GROUP_IMAGE_TOOL_ALLOWLIST[_ibm_index:_ibm_index] = [
    "amadeus_ibm5100_snapshot", "amadeus_ibm5100_catalog", "amadeus_ibm5100_history",
]
LEGACY_WHATSAPP_PRE_GAMES = [*GROUP_IMAGE_TOOL_ALLOWLIST, "amadeus_ibm5100_wake", "amadeus_ibm5100_shutdown"]
LEGACY_WHATSAPP_PRE_PREPARE = [*LEGACY_WHATSAPP_PRE_GAMES, "amadeus_ibm5100_games", "amadeus_ibm5100_launch"]
LEGACY_WHATSAPP_PRE_COLLECTOR = [
    *LEGACY_WHATSAPP_PRE_PREPARE,
    "amadeus_ibm5100_prepare", "amadeus_ibm5100_close", "amadeus_ibm5100_boost_status", "amadeus_ibm5100_boost",
]
LEGACY_WHATSAPP_SELF_COLLECTOR = [*LEGACY_WHATSAPP_PRE_COLLECTOR, "amadeus_collector_claim", "amadeus_collector_query", "amadeus_collector_revoke"]
PRE_CLOUD_PC = [*LEGACY_WHATSAPP_SELF_COLLECTOR, "amadeus_collector_devices", "amadeus_collector_history"]
WHATSAPP_GROUP_TOOLS = [*PRE_CLOUD_PC, "amadeus_cloud_pc"]
# What the per-sender owner rule used to hold; only recognised so prepare can remove it.
GROUP_OWNER_TOOL_ALLOWLIST = list(LEGACY_GROUP_PRE_LUCKIN_TOOL_ALLOWLIST)
LEGACY_GROUP_IMAGE_TOOL_ALLOWLIST = [*NON_OWNER_TOOL_ALLOWLIST, "image_generate"]
LEGACY_GROUP_PUBG_TOOL_ALLOWLIST = [
    *NON_OWNER_TOOL_ALLOWLIST,
    "image_generate",
    *GROUP_PUBG_TOOL_ALLOWLIST,
]
# Pre-Steam group allowlist (image+pubg+mac host) so prepare can migrate to include Steam.
LEGACY_GROUP_IMAGE_PUBG_MAC_TOOL_ALLOWLIST = [
    *NON_OWNER_TOOL_ALLOWLIST,
    "image_generate",
    *GROUP_PUBG_TOOL_ALLOWLIST,
    *GROUP_MAC_HOST_TOOL_ALLOWLIST,
]
# Previous Steam group lists (before steam_get_achievements) so prepare can migrate a live config that has them.
# Earlier live lists, each missing the Steam tools added after it, so prepare can upgrade them in place.
_STEAM_BATCH = ("steam_get_account_info", "steam_game_info", "steam_get_game_stats", "steam_library_overlap")


def _without(names: list[str], *removed: str) -> list[str]:
    return [name for name in names if name not in removed]


LEGACY_GROUP_NO_BATCH_TOOL_ALLOWLIST = _without(GROUP_BASE_TOOL_ALLOWLIST, *_STEAM_BATCH)
LEGACY_GROUP_PRE_WEAPON_MASTERY = _without(LEGACY_GROUP_PRE_AGGREGATE, "amadeus_pubg_weapon_mastery")
LEGACY_GROUP_OWNER_NO_BATCH_TOOL_ALLOWLIST = _without(GROUP_OWNER_TOOL_ALLOWLIST, *_STEAM_BATCH)
LEGACY_GROUP_NO_OWNED_TOOL_ALLOWLIST = _without(GROUP_BASE_TOOL_ALLOWLIST, "steam_get_owned_games", *_STEAM_BATCH)
LEGACY_GROUP_OWNER_NO_OWNED_TOOL_ALLOWLIST = _without(GROUP_OWNER_TOOL_ALLOWLIST, "steam_get_owned_games", *_STEAM_BATCH)
LEGACY_GROUP_NO_FRIENDS_TOOL_ALLOWLIST = _without(GROUP_BASE_TOOL_ALLOWLIST, "steam_get_owned_games", "steam_friends_status", *_STEAM_BATCH)
LEGACY_GROUP_OWNER_NO_FRIENDS_TOOL_ALLOWLIST = _without(GROUP_OWNER_TOOL_ALLOWLIST, "steam_get_owned_games", "steam_friends_status", *_STEAM_BATCH)
LEGACY_GROUP_NO_ACHIEVEMENTS_TOOL_ALLOWLIST = _without(GROUP_BASE_TOOL_ALLOWLIST, "steam_get_owned_games", "steam_friends_status", "steam_get_achievements", *_STEAM_BATCH)
LEGACY_GROUP_OWNER_NO_ACHIEVEMENTS_TOOL_ALLOWLIST = _without(GROUP_OWNER_TOOL_ALLOWLIST, "steam_get_owned_games", "steam_friends_status", "steam_get_achievements", *_STEAM_BATCH)


def ensure_owner(path: Path, mode: int = 0o600) -> None:
    os.chmod(path, mode)
    os.chown(path, 1000, 1000)


def ensure_regular(path: Path, label: str) -> None:
    if path.is_symlink() or not path.is_file() or not path.read_bytes().strip():
        raise SystemExit(f"{label} is not a non-empty regular file: {path}")


def require_existing(target: Path, label: str, mode: int = 0o600) -> None:
    ensure_regular(target, label)
    ensure_owner(target, mode)


def write_if_missing(target: Path, content: bytes, label: str, mode: int = 0o600) -> None:
    if target.exists():
        ensure_regular(target, label)
        ensure_owner(target, mode)
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(content)
    ensure_owner(target, mode)


def ensure_workspace_directory(workspace_dir: Path) -> bool:
    """Create a new runtime workspace without changing an existing one."""
    try:
        workspace_dir.mkdir(mode=0o700)
    except FileExistsError:
        if workspace_dir.is_symlink() or not workspace_dir.is_dir():
            raise SystemExit("runtime workspace path is not a real directory")
        return False
    ensure_owner(workspace_dir, 0o700)
    return True


def seed_workspace_missing_only(workspace_dir: Path, seeds: dict[str, bytes]) -> tuple[int, int]:
    """Install repository seeds only at absent paths; preserve every existing path."""
    ensure_workspace_directory(workspace_dir)
    created = 0
    preserved = 0
    for name, content in seeds.items():
        target = workspace_dir / name
        try:
            descriptor = os.open(
                target,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
                0o644,
            )
        except FileExistsError:
            preserved += 1
            continue
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                preserved += 1
                continue
            raise
        created_stat = os.fstat(descriptor)
        try:
            with os.fdopen(descriptor, "wb") as stream:
                stream.write(content)
                stream.flush()
                os.fsync(stream.fileno())
            ensure_owner(target, 0o644)
        except BaseException:
            # Remove only the inode this invocation created; never follow a link.
            try:
                current = target.lstat()
                if current.st_dev == created_stat.st_dev and current.st_ino == created_stat.st_ino:
                    target.unlink()
            except FileNotFoundError:
                pass
            raise
        created += 1
    return created, preserved


def read_env(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.is_file():
        return values
    for raw in path.read_text().splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        key, separator, value = line.partition("=")
        if separator:
            values[key.strip()] = value.strip().strip('"').strip("'")
    return values


def set_env(lines: list[str], key: str, value: str) -> None:
    prefix = key + "="
    for index, line in enumerate(lines):
        normalized = line.strip()
        if normalized.startswith("export "):
            normalized = normalized[7:].lstrip()
        if normalized.startswith(prefix):
            lines[index] = prefix + value
            return
    lines.append(prefix + value)


def amadeus_config(config: dict) -> dict:
    for key in ("plugins", "entries", "amadeus", "config"):
        config = config.get(key, {})
        if not isinstance(config, dict):
            raise SystemExit("OpenClaw plugins.entries.amadeus.config must be an object")
    if config.get("ownerMemoryMode", "off") not in ("off", "recall", "auto"):
        raise SystemExit("OpenClaw ownerMemoryMode must be off, recall or auto")
    return config


def merge_preserved(config: dict, existing: dict) -> None:
    target = amadeus_config(config)
    previous = amadeus_config(existing).get("ownerMemoryMode")
    if target.get("ownerMemoryMode") in ("recall", "auto") and previous in ("off", "recall"):
        target["ownerMemoryMode"] = previous
    ensure_arthur_combo_thinking_levels(config, existing)
    for key in ("commands", "meta", "security"):
        if key in existing:
            config[key] = existing[key]
    current_whatsapp = existing.get("channels", {}).get("whatsapp")
    if isinstance(current_whatsapp, dict):
        whatsapp = config.setdefault("channels", {}).setdefault("whatsapp", {})
        primary = whatsapp.get("defaultAccount")
        limit = whatsapp.get("accounts", {}).get(primary, {}).pop("dmHistoryLimit", None)
        whatsapp.update(deepcopy(current_whatsapp))
        if limit is None or whatsapp.get("defaultAccount") != primary or "dmHistoryLimit" in whatsapp:
            return
        accounts = whatsapp.get("accounts")
        account = accounts.get(primary) if isinstance(accounts, dict) else None
        if isinstance(account, dict):
            account.setdefault("dmHistoryLimit", limit)


def ensure_whatsapp_chat_defaults(config: dict, template: dict) -> None:
    """Backfill only missing chat settings on the template's existing primary account."""
    current = amadeus_config(config)
    defaults = amadeus_config(template)
    whatsapp = config.get("channels", {}).get("whatsapp", {})
    source = template.get("channels", {}).get("whatsapp", {})
    primary = source.get("defaultAccount")
    if not isinstance(primary, str) or not primary.strip() or whatsapp.get("defaultAccount") != primary:
        return
    account = whatsapp.get("accounts", {}).get(primary)
    source_account = source.get("accounts", {}).get(primary)
    if not isinstance(account, dict) or not isinstance(source_account, dict):
        return
    target = defaults.get("ownerTargetFile")
    if (
        defaults.get("ownerMemoryMode") == "auto"
        and defaults.get("ownerWhatsappAccountId") == current.get("ownerWhatsappAccountId") == primary
        and isinstance(target, str) and target.strip() and current.get("ownerTargetFile") == target
    ):
        current.setdefault("ownerMemoryMode", defaults["ownerMemoryMode"])
    limit = source_account.get("dmHistoryLimit")
    if limit is not None and "dmHistoryLimit" not in whatsapp:
        account.setdefault("dmHistoryLimit", limit)


def valid_owner_targets(existing: dict) -> list[str]:
    values = existing.get("commands", {}).get("ownerAllowFrom", [])
    if not isinstance(values, list):
        return []
    return [str(value).strip() for value in values if isinstance(value, (str, int)) and str(value).strip().startswith("whatsapp:")]


def telegram_peer_allowlist_content(values: object) -> bytes:
    """Build a private, numeric-only allowlist from the operator's Telegram allowFrom."""
    if not isinstance(values, list) or not values:
        raise SystemExit("OpenClaw Telegram allowFrom must contain trusted numeric user IDs")
    peers: list[str] = []
    for raw in values:
        if type(raw) is int:
            value = str(raw)
        elif isinstance(raw, str):
            value = raw.strip()
        else:
            raise SystemExit("OpenClaw Telegram allowFrom contains an unsupported peer")
        value = re.sub(r"^(?:telegram|tg|user|id):", "", value, flags=re.IGNORECASE)
        if not re.fullmatch(r"[1-9][0-9]{0,19}", value):
            raise SystemExit("OpenClaw Telegram allowFrom must contain trusted numeric user IDs only")
        peer = f"telegram:{value}"
        if peer not in peers:
            peers.append(peer)
    return ("\n".join(peers) + "\n").encode()


def ensure_telegram_peer_allowlist(target: Path, content: bytes) -> None:
    """Create a private derived allowlist, preserving and validating existing state."""
    try:
        current = target.lstat()
    except FileNotFoundError:
        try:
            descriptor = os.open(
                target,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
                0o600,
            )
        except FileExistsError:
            return ensure_telegram_peer_allowlist(target, content)
        created_stat = os.fstat(descriptor)
        try:
            with os.fdopen(descriptor, "wb") as stream:
                stream.write(content)
                stream.flush()
                os.fsync(stream.fileno())
            ensure_owner(target, 0o600)
        except BaseException:
            try:
                current = target.lstat()
                if current.st_dev == created_stat.st_dev and current.st_ino == created_stat.st_ino:
                    target.unlink()
            except FileNotFoundError:
                pass
            raise
        return
    if not stat.S_ISREG(current.st_mode) or current.st_nlink != 1:
        raise SystemExit("Telegram memory allowlist is not a regular file")
    if target.read_bytes() != content:
        raise SystemExit("Telegram memory allowlist differs from OpenClaw Telegram allowFrom")
    ensure_owner(target, 0o600)


def owner_phone(owner_target: str) -> str:
    value = owner_target.strip()
    if not value.startswith("whatsapp:"):
        raise SystemExit("WhatsApp owner target must use the whatsapp:+e164 form")
    phone = value.split(":", 1)[1].strip()
    if not re.fullmatch(r"\+[1-9][0-9]{6,14}", phone):
        raise SystemExit("WhatsApp owner target is not a valid E.164 number")
    return phone


def owner_tool_policy_keys(phone: str) -> list[str]:
    digits = phone.removeprefix("+")
    return [
        f"e164:{phone}",
        f"e164:{digits}",
        f"id:{phone}",
        f"id:{digits}",
        f"id:{digits}@s.whatsapp.net",
        f"channel:whatsapp:{phone}",
        f"channel:whatsapp:{digits}",
        f"channel:whatsapp:{digits}@s.whatsapp.net",
    ]


ARTHUR_COMBO_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"]
ARTHUR_COMBO_THINKING_LEVEL_MAP = {"xhigh": "xhigh", "max": "max"}
TOOL_SEARCH_DIRECTORY_CONFIG = {"enabled": True, "mode": "directory"}


def ensure_tool_search_directory_mode(config: dict) -> None:
    """Keep uncommon OpenClaw tool schemas discoverable on demand for the owner agent."""
    tools = config.setdefault("tools", {})
    if not isinstance(tools, dict):
        raise SystemExit("OpenClaw tools config must be an object")
    tools["toolSearch"] = dict(TOOL_SEARCH_DIRECTORY_CONFIG)


def nine_router_models(config: dict) -> list | None:
    providers = config.get("models", {}).get("providers", {})
    provider = providers.get("nine_router") if isinstance(providers, dict) else None
    models = provider.get("models") if isinstance(provider, dict) else None
    if models is not None and not isinstance(models, list):
        raise SystemExit("nine_router models must be a list")
    return models


def sync_compaction_route(config: dict, template: dict) -> None:
    """Migrate the summary route without replacing chat models or maintenance settings."""
    route = template["agents"]["defaults"]["compaction"]["model"]
    provider, _, model_id = route.partition("/")
    matches = [m for m in nine_router_models(template) or [] if m.get("id") == model_id]
    models = nine_router_models(config)
    if provider != "nine_router" or not model_id or len(matches) != 1 or models is None:
        raise SystemExit("invalid nine_router compaction route")
    existing = [m for m in models if m.get("id") == model_id]
    if len(existing) > 1:
        raise SystemExit("duplicate compaction model")
    if existing:
        existing[0].update(deepcopy(matches[0]))
    else:
        models.append(deepcopy(matches[0]))
    config["agents"]["defaults"].setdefault("compaction", {})["model"] = route


def chat_combo_models(models: list) -> dict:
    routes = {}
    for model in models:
        if not isinstance(model, dict) or model.get("id") not in (
            "arthur-combo",
            "kurisu-private-combo",
            "amadeus-workshop-combo",
        ):
            continue
        route = model["id"]
        if route in routes:
            raise SystemExit(f"duplicate {route} model")
        compat = model.get("compat", {})
        if not isinstance(compat, dict):
            raise SystemExit(f"{route} compat must be an object")
        if not isinstance(compat.get("supportsPromptCacheKey", True), bool):
            raise SystemExit(f"{route} compat.supportsPromptCacheKey must be a boolean")
        routes[route] = model
    return routes


def ensure_arthur_combo_thinking_levels(config: dict, existing: dict | None = None) -> None:
    """Keep session-key preferences across template rebuilds and in-place migrations."""
    models = nine_router_models(config)
    if models is None:
        return
    routes = chat_combo_models(models)
    previous = chat_combo_models(nine_router_models(existing or {}) or [])
    private_id = "kurisu-private-combo"
    if private_id not in routes:
        routes[private_id] = {"id": private_id}
        models.append(routes[private_id])
    routes[private_id].update({
        "name": private_id, "api": "openai-responses", "reasoning": True, "input": ["text", "image"],
        "contextWindow": 200000, "contextTokens": 100000, "maxTokens": 32768,
        "thinkingLevelMap": {"medium": "low", "high": "low", "xhigh": "low", "max": "low"},
    })
    workshop_id = "amadeus-workshop-combo"
    if workshop_id not in routes:
        routes[workshop_id] = {"id": workshop_id}
        models.append(routes[workshop_id])
    routes[workshop_id].update({
        "name": workshop_id, "reasoning": True, "input": ["text", "image"],
        "contextWindow": 1000000, "contextTokens": 100000, "maxTokens": 32768,
        "thinkingLevelMap": {"medium": "low", "high": "low", "xhigh": "low", "max": "low"},
    })
    for route, model in routes.items():
        compat = model.setdefault("compat", {})
        prior = previous.get(route, {}).get("compat", {})
        # The SDK derives the key from sessionId. Either config can explicitly opt out.
        enabled = compat.get("supportsPromptCacheKey", True) and prior.get("supportsPromptCacheKey", True)
        for key, value in prior.items():
            compat.setdefault(key, deepcopy(value))
        compat["supportsPromptCacheKey"] = enabled
        compat["supportsReasoningEffort"] = True
        compat["supportedReasoningEfforts"] = list(ARTHUR_COMBO_REASONING_EFFORTS)
        if route == "arthur-combo":
            level_map = model.setdefault("thinkingLevelMap", {})
            if not isinstance(level_map, dict):
                raise SystemExit("arthur-combo thinkingLevelMap must be an object")
            level_map.update(ARTHUR_COMBO_THINKING_LEVEL_MAP)


def ensure_non_owner_tools(config: dict) -> None:
    """Private chats: every non-owner sender gets web access plus animation, sticker and Luckin tools (each call runs with that sender's own authorization)."""
    senders = config.setdefault("tools", {}).setdefault("toolsBySender", {})
    legacy = [*NON_OWNER_TOOL_ALLOWLIST, *LUCKIN_TOOL_ALLOWLIST]
    previous = [*legacy, "amadeus_animation"]
    prior = {"allow": [*previous, "amadeus_sticker"]}
    wanted = {"allow": [*prior["allow"], "amadeus_cloud_pc"]}
    current = senders.get("*")
    if current not in (None, {"allow": NON_OWNER_TOOL_ALLOWLIST}, {"allow": legacy}, {"allow": previous}, prior, wanted):
        raise SystemExit("unexpected non-owner sender tool policy; refuse to replace unrelated restrictions")
    senders["*"] = wanted


def ensure_habitat_local_tools(config: dict) -> None:
    senders = config.setdefault("tools", {}).setdefault("toolsBySender", {})
    target = "channel:webchat:amadeus-habitat-local"
    wanted = {"allow": ["amadeus_habitat_status", "amadeus_habitat_command"]}
    if senders.get(target) not in (None, wanted):
        raise SystemExit("unexpected Habitat sender policy; refuse to replace unrelated restrictions")
    senders[target] = wanted


def ensure_heartbeat_disabled(config: dict) -> None:
    """Lab runs no heartbeat: it polled the shared main session every 30 minutes with nothing to check (no HEARTBEAT.md),
    about 14% of all input tokens at a ~1% cache hit. A zero interval is the documented way to turn it off; the
    independent cron jobs (PUBG, Steam, Dreaming, VPS/mac/market reports, skill review) are separate schedules."""
    defaults = config.setdefault("agents", {}).setdefault("defaults", {})
    heartbeat = defaults.setdefault("heartbeat", {})
    if not isinstance(heartbeat, dict):
        raise SystemExit("agents.defaults.heartbeat must be an object")
    heartbeat["every"] = "0m"


def ensure_group_image_policies(channel: dict, owner_keys: list[str] | None = None) -> None:
    """Only the admitted groups get the scoped capability set; preserve their admission rules.

    WhatsApp supplies owner keys. Power tools stay outside the non-owner sender bridge.

    The pinned OpenClaw sender allowlist remains read-only web for non-owner
    direct messages. A version-pinned core patch grants only the capabilities
    in this explicit group allowlist across that sender layer when verified
    group context applies. Unexpected pre-existing group tool rules fail closed
    instead of being silently replaced.
    """
    groups = channel.get("groups", {})
    if not isinstance(groups, dict):
        raise SystemExit("channel groups must be an object")
    scopes = [groups]
    accounts = channel.get("accounts", {})
    if isinstance(accounts, dict):
        for account_id, account in accounts.items():
            # Companion accounts (Okabe, Mayuri) have a distinct, deliberately narrower account-level policy.
            if account_id in ("okabe", "mayuri"):
                continue
            if isinstance(account, dict) and "groups" in account:
                if not isinstance(account["groups"], dict):
                    raise SystemExit("account groups must be an object")
                scopes.append(account["groups"])
    allowed = WHATSAPP_GROUP_TOOLS if owner_keys else GROUP_IMAGE_TOOL_ALLOWLIST
    wanted_tools = {"allow": allowed}
    wanted_owner = {key: {"allow": list(GROUP_OWNER_TOOL_ALLOWLIST)} for key in owner_keys or []}
    legacy_owner = {key: {"allow": ["*"]} for key in owner_keys or []}
    legacy_owner_no_achievements = {key: {"allow": list(LEGACY_GROUP_OWNER_NO_ACHIEVEMENTS_TOOL_ALLOWLIST)} for key in owner_keys or []}
    legacy_owner_no_friends = {key: {"allow": list(LEGACY_GROUP_OWNER_NO_FRIENDS_TOOL_ALLOWLIST)} for key in owner_keys or []}
    legacy_owner_no_owned = {key: {"allow": list(LEGACY_GROUP_OWNER_NO_OWNED_TOOL_ALLOWLIST)} for key in owner_keys or []}
    legacy_owner_no_batch = {key: {"allow": list(LEGACY_GROUP_OWNER_NO_BATCH_TOOL_ALLOWLIST)} for key in owner_keys or []}
    for group_map in scopes:
        for group in group_map.values():
            if not isinstance(group, dict):
                raise SystemExit("group config must be an object")
            old_tools = group.get("tools")
            legacy_tools = ({"allow": GROUP_IMAGE_TOOL_ALLOWLIST},
                            {"allow": LEGACY_GROUP_PRE_IBM5100},
                            {"allow": LEGACY_GROUP_PRE_UPDATES},
                            {"allow": LEGACY_GROUP_PRE_AGGREGATE},
                            {"allow": LEGACY_GROUP_PRE_WEAPON_MASTERY},
                            {"allow": LEGACY_GROUP_PRE_DELEGATE},
                            {"allow": LEGACY_GROUP_PRE_STATUS_PHOTO},
                            {"allow": LEGACY_GROUP_PRE_STICKER},
                            {"allow": LEGACY_GROUP_PRE_ANIMATION},
                            {"allow": GROUP_BASE_TOOL_ALLOWLIST},
                            {"allow": LEGACY_GROUP_PRE_LUCKIN_TOOL_ALLOWLIST},
                            {"allow": LEGACY_GROUP_IMAGE_TOOL_ALLOWLIST},
                            {"allow": LEGACY_GROUP_PUBG_TOOL_ALLOWLIST},
                            {"allow": LEGACY_GROUP_IMAGE_PUBG_MAC_TOOL_ALLOWLIST},
                            {"allow": LEGACY_GROUP_NO_ACHIEVEMENTS_TOOL_ALLOWLIST},
                            {"allow": LEGACY_GROUP_NO_FRIENDS_TOOL_ALLOWLIST},
                            {"allow": LEGACY_GROUP_NO_OWNED_TOOL_ALLOWLIST},
                            {"allow": LEGACY_GROUP_NO_BATCH_TOOL_ALLOWLIST})
            if owner_keys:
                legacy_tools += ({"allow": PRE_CLOUD_PC}, {"allow": LEGACY_WHATSAPP_PRE_GAMES}, {"allow": LEGACY_WHATSAPP_PRE_PREPARE}, {"allow": LEGACY_WHATSAPP_PRE_COLLECTOR}, {"allow": LEGACY_WHATSAPP_SELF_COLLECTOR})
            if old_tools is not None and old_tools != wanted_tools and old_tools not in legacy_tools:
                raise SystemExit("unexpected group tool policy; refuse to replace unrelated restrictions")
            old_senders = group.get("toolsBySender")
            if old_senders is not None and old_senders not in (wanted_owner, legacy_owner, legacy_owner_no_achievements, legacy_owner_no_friends, legacy_owner_no_owned, legacy_owner_no_batch):
                raise SystemExit("unexpected group sender policy; refuse to replace unrelated restrictions")
            group["tools"] = {"allow": list(allowed)}
            # One tool set for every sender: the recognised per-sender owner rule is removed, not rewritten.
            group.pop("toolsBySender", None)


OKABE_WORKSPACE = '/home/node/.openclaw/workspace-okabe'
OKABE_AGENT_DIR = '/home/node/.openclaw/agents/okabe/agent'
LEGACY_COMPANION_TOOLS = ['memory_search', 'memory_get', 'amadeus_remember', 'image_generate']
COMPANION_PRE_STICKER = [*LEGACY_COMPANION_TOOLS, 'amadeus_animation']
COMPANION_PRE_STATUS_PHOTO = [*COMPANION_PRE_STICKER, 'amadeus_sticker']
COMPANION_PRE_DELEGATE = [*COMPANION_PRE_STATUS_PHOTO, 'amadeus_status_photo']
COMPANION_PRE_UPSCALE = [*COMPANION_PRE_DELEGATE, 'amadeus_delegate']
COMPANION_TOOLS = [*COMPANION_PRE_UPSCALE, 'amadeus_image_upscale']


def ensure_companion_animation(whatsapp: dict) -> None:
    for name in ('okabe', 'mayuri'):
        account = whatsapp.get('accounts', {}).get(name)
        if account is None:
            continue
        groups = account.get('groups')
        if any(groups == {'*': {'requireMention': True, 'tools': {'allow': tools}}}
               for tools in (LEGACY_COMPANION_TOOLS, COMPANION_PRE_STICKER, COMPANION_PRE_STATUS_PHOTO, COMPANION_PRE_DELEGATE, COMPANION_PRE_UPSCALE)):
            groups['*']['tools']['allow'] = list(COMPANION_TOOLS)
        elif groups != {'*': {'requireMention': True, 'tools': {'allow': COMPANION_TOOLS}}}:
            raise ValueError(f'unexpected {name} group policy; refusing to overwrite')


def okabe_requested(data_dir: Path, config: dict) -> bool:
    marker = data_dir / 'config' / 'enable-okabe'
    if marker.is_symlink():
        raise ValueError('Okabe enable marker must not be a symlink')
    if marker.exists():
        if not marker.is_file() or marker.read_text().strip() != 'enable-okabe-v1':
            raise ValueError('invalid Okabe enable marker')
        return True
    return 'okabe' in config.get('channels', {}).get('whatsapp', {}).get('accounts', {})


def ensure_whatsapp_owner_allow_from(whatsapp: dict, phone: str) -> None:
    whatsapp_allow_from = [phone, "*"]
    whatsapp["dmPolicy"] = "open"
    whatsapp["allowFrom"] = list(whatsapp_allow_from)
    whatsapp["configWrites"] = False
    accounts = whatsapp.get("accounts")
    if isinstance(accounts, dict):
        for account_id, account in accounts.items():
            if account_id == "okabe":
                continue
            if isinstance(account, dict):
                account["dmPolicy"] = "open"
                account["allowFrom"] = list(whatsapp_allow_from)
                account["configWrites"] = False


def configure_okabe(original: dict) -> dict:
    config = deepcopy(original)
    agents = config.setdefault('agents', {})
    entries = agents.setdefault('entries', {})
    if not isinstance(entries, dict):
        raise ValueError('agents.entries must be an object')
    if any(name != 'main' and isinstance(entry, dict) and entry.get('default') for name, entry in entries.items()):
        raise ValueError('another default agent exists')
    main = entries.setdefault('main', {})
    if not isinstance(main, dict):
        raise ValueError('main agent must be an object')
    main.pop('default', None)
    if agents.get('ownership') not in (None, 'explicit'):
        raise ValueError('unexpected agent ownership')
    agents['ownership'] = 'explicit'
    defaults = agents.setdefault('defaults', {})
    for owner_key in ('systemAgent', 'authInheritance'):
        owner = defaults.get(owner_key)
        if owner not in (None, {'agentId': 'main'}):
            raise ValueError(f'unexpected {owner_key} owner')
        defaults[owner_key] = {'agentId': 'main'}
    desired = {
        'name': 'Okabe',
        'workspace': OKABE_WORKSPACE,
        'agentDir': OKABE_AGENT_DIR,
        'identity': {'name': 'Okabe'},
        'groupChat': {'mentionPatterns': []},
        'skills': [],
        'memory': {'search': {'sources': ['memory'], 'extraPaths': [], 'rememberAcrossConversations': False}},
    }
    if 'okabe' in entries and entries['okabe'] != desired:
        raise ValueError('existing Okabe agent differs; refusing to overwrite')
    entries['okabe'] = desired
    tools = config.setdefault('tools', {})
    if not isinstance(tools, dict):
        raise ValueError('tools must be an object')
    # Session tools cannot browse the other agent's history.
    sessions = tools.setdefault('sessions', {})
    if sessions.get('visibility') != 'self':
        sessions['visibility'] = 'agent'
    tools.setdefault('agentToAgent', {})['enabled'] = False
    bindings = config.setdefault('bindings', [])
    if not isinstance(bindings, list):
        raise ValueError('bindings must be a list')
    target = {'agentId': 'okabe', 'match': {'channel': 'whatsapp', 'accountId': 'okabe'}}
    main_whatsapp = {'agentId': 'main', 'match': {'channel': 'whatsapp', 'accountId': '*'}}
    main_telegram = {'agentId': 'main', 'match': {'channel': 'telegram', 'accountId': '*'}}
    for binding in bindings:
        if not isinstance(binding, dict):
            raise ValueError('invalid agent binding')
        match = binding.get('match', {})
        if not isinstance(match, dict):
            raise ValueError('invalid agent binding match')
        if match.get('channel') == 'whatsapp' and match.get('accountId') in (None, '*', 'okabe') and binding not in (target, main_whatsapp):
            raise ValueError('existing WhatsApp binding could conflict with Okabe')
    for binding in (target, main_whatsapp, main_telegram):
        if binding not in bindings:
            bindings.append(binding)
    whatsapp = config.setdefault('channels', {}).setdefault('whatsapp', {})
    accounts = whatsapp.setdefault('accounts', {})
    if not isinstance(accounts, dict):
        raise ValueError('WhatsApp accounts must be an object')
    owners = config.get('commands', {}).get('ownerAllowFrom', [])
    owner_whatsapp = [str(v).split(':', 1)[1] for v in owners if isinstance(v, str) and v.startswith('whatsapp:+')]
    allow_from = [owner_whatsapp[0], '*'] if len(owner_whatsapp) == 1 else ['*']
    account = {'enabled': True, 'dmPolicy': 'open', 'allowFrom': allow_from, 'groupPolicy': 'open',
               'groups': {'*': {'requireMention': True, 'tools': {'allow': list(COMPANION_TOOLS)}}}, 'pluginHooks': {'messageReceived': True}, 'configWrites': False}
    ensure_companion_animation(whatsapp)
    legacy_account = {**account, 'allowFrom': ['*']}
    if 'okabe' in accounts and accounts['okabe'] not in (account, legacy_account):
        raise ValueError('existing Okabe account differs; refusing to overwrite')
    accounts['okabe'] = account
    return config


def main() -> None:
    if len(sys.argv) != 9:
        raise SystemExit("usage: openclaw_prepare.py DATA_DIR CONFIG_B64 TEAM_B64 AGENTS_SEED_B64 SOUL_SEED_B64 USER_SEED_B64 MEMORY_SEED_B64 IDENTITY_SEED_B64")
    data_dir = Path(sys.argv[1])
    config_template = json.loads(base64.b64decode(sys.argv[2]).decode())
    team_bytes = base64.b64decode(sys.argv[3])
    workspace = {
        "AGENTS.md": base64.b64decode(sys.argv[4]),
        "SOUL.md": base64.b64decode(sys.argv[5]),
        "USER.md": base64.b64decode(sys.argv[6]),
        "MEMORY.md": base64.b64decode(sys.argv[7]),
        "IDENTITY.md": base64.b64decode(sys.argv[8]),
    }
    config_dir = data_dir / "config"
    workspace_dir = data_dir / "workspace"
    pubg_data_dir = data_dir / "data"
    longbridge_sdk_tokens = pubg_data_dir / "longbridge-sdk-home" / ".longbridge" / "openapi" / "tokens"
    secrets_dir = data_dir / "secrets"
    outbox_dir = data_dir / "notifications"
    for directory in (data_dir, config_dir, pubg_data_dir, secrets_dir, outbox_dir):
        directory.mkdir(parents=True, exist_ok=True)
        os.chown(directory, 1000, 1000)
        os.chmod(directory, 0o700)
    longbridge_sdk_tokens.mkdir(parents=True, exist_ok=True)
    for directory in (pubg_data_dir / "longbridge-sdk-home", pubg_data_dir / "longbridge-sdk-home" / ".longbridge", pubg_data_dir / "longbridge-sdk-home" / ".longbridge" / "openapi", longbridge_sdk_tokens):
        os.chown(directory, 1000, 1000)
        os.chmod(directory, 0o700)
    for token_file in longbridge_sdk_tokens.iterdir():
        if token_file.is_file() and not token_file.is_symlink():
            ensure_owner(token_file, 0o600)
    ensure_workspace_directory(workspace_dir)

    existing_config_path = config_dir / "openclaw.json"
    existing_config: dict = {}
    if existing_config_path.is_file():
        existing_config = json.loads(existing_config_path.read_text())

    api_target = secrets_dir / "pubg-api-key"
    require_existing(api_target, "PUBG API key")

    team_target = secrets_dir / "pubg-team.json"
    if team_target.exists():
        ensure_regular(team_target, "PUBG team config")
        json.loads(team_target.read_text())
        ensure_owner(team_target)
    else:
        json.loads(team_bytes.decode())
        write_if_missing(team_target, team_bytes, "PUBG team config")

    require_existing(secrets_dir / "telegram-bot-token", "Telegram token")
    require_existing(secrets_dir / "kook-bot-token", "KOOK token")
    require_existing(secrets_dir / "mac-ssh-key", "Mac SSH key")
    require_existing(secrets_dir / "mac-host-agent-token", "MacHostAgent token")
    require_existing(secrets_dir / "longbridge-client-id", "Longbridge OAuth client id")
    kiwivm_credentials = secrets_dir / "kiwivm-credentials.json"
    require_existing(kiwivm_credentials, "KiwiVM credentials")
    try:
        credentials = json.loads(kiwivm_credentials.read_text())
    except json.JSONDecodeError as exc:
        raise SystemExit("KiwiVM credentials are not valid JSON") from exc
    if not isinstance(credentials, dict) or not str(credentials.get("veid", "")).strip() or not str(credentials.get("apiKey", credentials.get("api_key", ""))).strip():
        raise SystemExit("KiwiVM credentials require veid and apiKey")
    require_existing(secrets_dir / "vps-readonly-ssh-key", "VPS read-only SSH key")
    require_existing(secrets_dir / "vps-ssh-known-hosts", "VPS SSH known-hosts file")

    owner_candidates = valid_owner_targets(existing_config)
    owner_target = secrets_dir / "owner-whatsapp-target"
    if owner_target.exists():
        ensure_regular(owner_target, "WhatsApp owner target")
        current_owner = owner_target.read_text().strip()
        if owner_candidates and current_owner != owner_candidates[0]:
            raise SystemExit("existing WhatsApp owner target differs from OpenClaw ownerAllowFrom")
        ensure_owner(owner_target)
    elif len(owner_candidates) != 1:
        raise SystemExit("exactly one whatsapp:* OpenClaw ownerAllowFrom entry is required")
    else:
        write_if_missing(owner_target, (owner_candidates[0] + "\n").encode(), "WhatsApp owner target")

    env_path = data_dir / "openclaw.env"
    env_values = read_env(env_path)
    env_lines = env_path.read_text().splitlines() if env_path.is_file() else []
    set_env(env_lines, "OPENCLAW_GATEWAY_TOKEN", env_values.get("OPENCLAW_GATEWAY_TOKEN", "").strip() or secrets.token_urlsafe(32))
    if not env_values.get("OPENCLAW_9ROUTER_API_KEY", "").strip():
        set_env(env_lines, "OPENCLAW_9ROUTER_API_KEY", "local")
    env_path.parent.mkdir(parents=True, exist_ok=True)
    env_path.write_text("\n".join(env_lines) + "\n")
    ensure_owner(env_path)

    config = dict(config_template)
    if config.get("tools", {}).get("profile") != "full":
        raise SystemExit('OpenClaw Amadeus deployment requires tools.profile="full" for the owner agent')
    ensure_tool_search_directory_mode(config)
    tool_search = config.get("tools", {}).get("toolSearch", {})
    if not isinstance(tool_search, dict) or tool_search.get("enabled") is not True or tool_search.get("mode") != "directory":
        raise SystemExit('OpenClaw Amadeus deployment requires tools.toolSearch={enabled:true,mode:"directory"}')
    merge_preserved(config, existing_config)
    current_allow = existing_config.get("channels", {}).get("telegram", {}).get("allowFrom", [])
    if not isinstance(current_allow, list) or not current_allow:
        raise SystemExit("OpenClaw Telegram allowFrom is empty; refuse to widen identity scope")
    telegram_memory_allowlist = telegram_peer_allowlist_content(current_allow)
    ensure_telegram_peer_allowlist(config_dir / "dreaming-telegram-peer", telegram_memory_allowlist)
    config.setdefault("channels", {}).setdefault("telegram", {})["allowFrom"] = current_allow
    owner_target_value = owner_candidates[0] if owner_candidates else owner_target.read_text().strip()
    config.setdefault("commands", {})["ownerAllowFrom"] = [owner_target_value]

    session_cfg = config.setdefault("session", {})
    reset_by_type = session_cfg.setdefault("resetByType", {})
    reset_by_type["direct"] = {"mode": "daily", "atHour": 4}
    memory_cfg = config.setdefault("memory", {}).setdefault("search", {}).setdefault("query", {})
    memory_cfg["minScore"] = 0.16

    tools = config.setdefault("tools", {})
    # web_search is model-chosen (soft hint in plugins/amadeus realtime-facts); it needs a working provider.
    # DuckDuckGo HTML scraping is bot-challenged in production, so the default is the
    # self-hosted SearXNG container (amadeus_network); install is ensured by deploy.
    web = tools.setdefault("web", {})
    search = web.setdefault("search", {})
    search["provider"] = "searxng"
    search.setdefault("maxResults", 5)
    search.setdefault("timeoutSeconds", 30)
    plugins = config.setdefault("plugins", {})
    allow = plugins.setdefault("allow", [])
    if "duckduckgo" in allow:
        allow.remove("duckduckgo")
    for name in ("openai", "browser", "searxng"):
        if name not in allow:
            allow.append(name)
    entries = plugins.setdefault("entries", {})
    searx = entries.setdefault("searxng", {})
    searx["enabled"] = True
    searx.setdefault("config", {}).setdefault("webSearch", {})["baseUrl"] = SEARXNG_BASE_URL
    entries.setdefault("openai", {}).setdefault("enabled", True)
    entries.setdefault("browser", {}).setdefault("enabled", True)
    tools["toolsBySender"] = {"*": {"allow": [*NON_OWNER_TOOL_ALLOWLIST, *LUCKIN_TOOL_ALLOWLIST]}}
    for key in owner_tool_policy_keys(owner_phone(owner_target_value)):
        tools["toolsBySender"][key] = {"allow": ["*"]}
    ensure_habitat_local_tools(config)

    whatsapp = config.setdefault("channels", {}).setdefault("whatsapp", {})
    phone = owner_phone(owner_target_value)
    ensure_whatsapp_owner_allow_from(whatsapp, phone)
    ensure_group_image_policies(whatsapp, owner_tool_policy_keys(phone))
    ensure_companion_animation(whatsapp)
    ensure_heartbeat_disabled(config)
    ensure_group_image_policies(config.setdefault("channels", {}).setdefault("telegram", {}))
    if okabe_requested(data_dir, config):
        config = configure_okabe(config)

    temporary = config_dir / "openclaw.json.codex-tmp"
    temporary.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n")
    ensure_owner(temporary)
    os.replace(temporary, config_dir / "openclaw.json")

    seeded, preserved = seed_workspace_missing_only(workspace_dir, workspace)

    print("EXTERNAL_CONFIG=prepared")
    print("OWNER_TARGET=validated")
    print("TELEGRAM_ALLOWLIST=preserved")
    print("TELEGRAM_MEMORY_ALLOWLIST=validated")
    print("SECRET_FILES=prepared")
    print("SEED_MISSING_ONLY=yes")
    print("RUNTIME_WORKSPACE_PRESERVED=yes")
    print(f"WORKSPACE_SEEDS_CREATED={seeded}")
    print(f"WORKSPACE_PATHS_PRESERVED={preserved}")


if __name__ == "__main__":
    main()
