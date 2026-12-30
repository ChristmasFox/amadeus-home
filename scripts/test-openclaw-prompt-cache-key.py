#!/usr/bin/env python3
"""Both chat routes opt into SDK session keys unless an operator disables them."""
from copy import deepcopy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import openclaw_prepare as prepare

ROOT = Path(__file__).resolve().parents[1]
config = json.loads((ROOT / "integrations/openclaw/openclaw.json.example").read_text())
provider = config["models"]["providers"]["nine_router"]
assert provider["api"] == "openai-completions"
levels = {
    "arthur-combo": {"xhigh": "xhigh", "max": "max"},
    "kurisu-private-combo": {"medium": "low", "high": "low", "xhigh": "low", "max": "low"},
    "amadeus-workshop-combo": {"medium": "low", "high": "low", "xhigh": "low", "max": "low"},
}


def check_routes(models, enabled):
    for route, mapping in levels.items():
        model, = [item for item in models if item["id"] == route]
        if route == "kurisu-private-combo":
            assert model["api"] == "openai-responses"
        if route == "amadeus-workshop-combo":
            assert "api" not in model
            assert model["contextWindow"] == 1000000
        assert model["thinkingLevelMap"] == mapping
        compat = model["compat"]
        assert compat.get("supportsPromptCacheKey") is enabled, route
        assert compat["supportsReasoningEffort"] is True
        assert compat["supportedReasoningEfforts"] == ["low", "medium", "high", "xhigh", "max"]


def merge_twice(models):
    fixture = {"models": {"providers": {"nine_router": {"models": models}}}}
    prepare.ensure_arthur_combo_thinking_levels(fixture)
    once = deepcopy(fixture)
    prepare.ensure_arthur_combo_thinking_levels(fixture)
    assert fixture == once
    return fixture["models"]["providers"]["nine_router"]["models"]


previous = deepcopy(config)
previous_models = previous["models"]["providers"]["nine_router"]["models"]
for model in previous_models:
    if model["id"] in levels:
        model["compat"] = {"supportsPromptCacheKey": False, "supportsStore": False}
previous_models[-1]["compat"] = {"supportsStore": False}
for _ in range(2):
    rebuilt = deepcopy(config)
    prepare.merge_preserved(rebuilt, previous)
    routes = rebuilt["models"]["providers"]["nine_router"]["models"]
    check_routes(routes, False)
    assert all(model["compat"]["supportsStore"] is False for model in routes if model["id"] in levels)
    assert routes[-1] == provider["models"][-1]
    previous = rebuilt

mixed = deepcopy(config)
mixed["models"]["providers"]["nine_router"]["models"][1]["compat"]["supportsPromptCacheKey"] = False
for template, current in ((config, mixed), (mixed, config)):
    rebuilt = deepcopy(template)
    prepare.merge_preserved(rebuilt, current)
    owner, private, workshop, _ = rebuilt["models"]["providers"]["nine_router"]["models"]
    assert owner["compat"]["supportsPromptCacheKey"] is True
    assert private["compat"]["supportsPromptCacheKey"] is False
    assert workshop["compat"]["supportsPromptCacheKey"] is True

template, existing = deepcopy(config), deepcopy(config)
template["models"]["providers"]["nine_router"]["models"][0]["compat"]["supportsTools"] = True
existing["models"]["providers"]["nine_router"]["models"][0]["compat"].update(
    supportsTools=False, supportsStore=False, supportsPromptCacheKey=False,
)
prepare.merge_preserved(template, existing)
compat = template["models"]["providers"]["nine_router"]["models"][0]["compat"]
assert compat["supportsTools"] is True
assert compat["supportsStore"] is False
assert compat["supportsPromptCacheKey"] is False

check_routes(provider["models"], True)
assert merge_twice(deepcopy(provider["models"])) == provider["models"]
legacy = deepcopy(config)
legacy_models = prepare.nine_router_models(legacy)
legacy_models[:] = [m for m in legacy_models if m["id"] != "cx/gpt-6-luna"]
legacy_models.append({"id": "Qwen/qwen-plus"})
legacy["agents"]["defaults"]["compaction"].update(model="nine_router/Qwen/qwen-plus", timeoutSeconds=123)
before = deepcopy(legacy)
prepare.sync_compaction_route(legacy, config)
assert legacy["agents"]["defaults"]["compaction"]["model"] == "nine_router/cx/gpt-6-luna"
assert legacy["agents"]["defaults"]["compaction"]["timeoutSeconds"] == 123
assert legacy_models[:-1] == prepare.nine_router_models(before)
assert legacy_models[-1]["id"] == "cx/gpt-6-luna"
once = deepcopy(legacy)
prepare.sync_compaction_route(legacy, config)
assert legacy == once
assert "prepare.sync_compaction_route(config, template)" in (ROOT / "scripts/deploy-openclaw.sh").read_text()

other = {"id": "Qwen/qwen-plus"}
created = merge_twice([{"id": "arthur-combo"}, deepcopy(other)])
check_routes(created, True)
assert created[1] == other
for override in ({}, {"supportsPromptCacheKey": False}, {"supportsPromptCacheKey": True}):
    existing = [{"id": route, "compat": {"supportsStore": False, **override}} for route in levels]
    merged = merge_twice(existing)
    check_routes(merged, override.get("supportsPromptCacheKey", True))
    assert all(model["compat"]["supportsStore"] is False for model in merged)

for route in levels:
    for malformed in (None, [], {"supportsPromptCacheKey": "false"}, {"supportsPromptCacheKey": 0}):
        try:
            merge_twice([{"id": route, "compat": malformed}])
        except SystemExit as exc:
            assert route in str(exc)
        else:
            raise AssertionError(f"{route} accepted malformed compat")
    try:
        merge_twice([{"id": route}, {"id": route}])
    except SystemExit as exc:
        assert f"duplicate {route}" in str(exc)
    else:
        raise AssertionError(f"{route} accepted duplicates")

prepare.ensure_arthur_combo_thinking_levels({})  # no provider configured: nothing to do

# Private chats: the non-owner sender policy gains the Luckin tools once, owner rules stay untouched, unrelated policies are refused.
senders_config = {"tools": {"toolsBySender": {"*": {"allow": list(prepare.NON_OWNER_TOOL_ALLOWLIST)}, "id:owner": {"allow": ["*"]}}}}
prepare.ensure_non_owner_tools(senders_config)
once = json.dumps(senders_config, sort_keys=True)
senders_config["tools"]["toolsBySender"]["*"]["allow"].remove("amadeus_cloud_pc")
prepare.ensure_non_owner_tools(senders_config)
assert json.dumps(senders_config, sort_keys=True) == once
senders_config["tools"]["toolsBySender"]["*"]["allow"].remove("amadeus_cloud_pc")
senders_config["tools"]["toolsBySender"]["*"]["allow"].remove("amadeus_sticker")
prepare.ensure_non_owner_tools(senders_config)
assert json.dumps(senders_config, sort_keys=True) == once
prepare.ensure_non_owner_tools(senders_config)
assert json.dumps(senders_config, sort_keys=True) == once
assert senders_config["tools"]["toolsBySender"]["*"]["allow"] == [*prepare.NON_OWNER_TOOL_ALLOWLIST, *prepare.LUCKIN_TOOL_ALLOWLIST, "amadeus_animation", "amadeus_sticker", "amadeus_cloud_pc"]
assert senders_config["tools"]["toolsBySender"]["id:owner"] == {"allow": ["*"]}
try:
    prepare.ensure_non_owner_tools({"tools": {"toolsBySender": {"*": {"allow": ["exec"]}}}})
    raise AssertionError("an unrelated non-owner policy must be refused")
except SystemExit:
    pass


whatsapp = config["channels"]["whatsapp"]
primary = whatsapp["defaultAccount"]
assert whatsapp["accounts"][primary]["dmHistoryLimit"] == 32
assert "dmHistoryLimit" not in whatsapp


def check_history(current, expected):
    previous = {"channels": {"whatsapp": current}}
    for _ in range(2):
        original = deepcopy(previous)
        rebuilt = deepcopy(config)
        prepare.merge_preserved(rebuilt, previous)
        assert previous == original
        assert rebuilt["channels"]["whatsapp"] == expected
        previous = rebuilt


check_history({}, whatsapp)
check_history(whatsapp, whatsapp)
switched = deepcopy(whatsapp)
switched["defaultAccount"] = "companion"
del switched["accounts"][primary]["dmHistoryLimit"]
check_history({"defaultAccount": "companion"}, switched)
legacy = {"allowFrom": ["owner"], "dms": {"peer": {"historyLimit": 7}}}
accounts = {primary: legacy, "companion": {"enabled": True}}
upgraded = {**accounts, primary: {**legacy, "dmHistoryLimit": 32}}
check_history({"accounts": accounts}, {**whatsapp, "accounts": upgraded})
for limit in (0, 64):
    for current in (
        {"accounts": {**accounts, primary: {"dmHistoryLimit": limit}}},
        {"accounts": accounts, "dmHistoryLimit": limit},
    ):
        check_history(current, {**whatsapp, **current})
    mixed = {"dmHistoryLimit": 77, "accounts": {primary: {**legacy, "dmHistoryLimit": limit}}}
    check_history(mixed, {**whatsapp, **mixed})
    inherited = deepcopy(whatsapp)
    del inherited["accounts"][primary]["dmHistoryLimit"]
    check_history({"dmHistoryLimit": limit}, {**inherited, "dmHistoryLimit": limit})

for current in (
    {"accounts": {"companion": {}}},
    {"accounts": accounts, "defaultAccount": "companion"},
):
    check_history(current, {**whatsapp, **current})


deploy = (ROOT / "scripts/deploy-openclaw.sh").read_text()
marker = '"$ROOT_DIR/scripts/openclaw_prepare.py" "$OPENCLAW_DATA_DIR/config/openclaw.json" <<\'PY\'\n'
migration = deploy.split(marker, 1)[1].split("\nPY\n", 1)[0]
old = deepcopy(config)
old["models"]["providers"]["nine_router"]["models"] = [
    m for m in old["models"]["providers"]["nine_router"]["models"] if m["id"] != "amadeus-workshop-combo"
]
del prepare.amadeus_config(old)["ownerMemoryMode"]
wa = old["channels"]["whatsapp"]
del wa["accounts"][primary]["dmHistoryLimit"]
wa["accounts"][primary].update(legacy)
wa["accounts"]["companion"] = {"dmHistoryLimit": 12}
old.setdefault("commands", {})["ownerAllowFrom"] = ["whatsapp:+15555550123"]
with TemporaryDirectory() as temp:
    path = Path(temp) / "config/openclaw.json"
    path.parent.mkdir()
    path.write_text(json.dumps(old))
    with patch("sys.argv", ["-", prepare.__file__, str(path)]), patch("os.chown"):
        exec(migration, {})
        once = path.read_bytes()
        migrated = json.loads(once)
        assert prepare.amadeus_config(migrated).get("ownerMemoryMode") == "auto", "candidate skipped owner memory defaults"
        assert migrated["channels"]["whatsapp"]["accounts"][primary].get("dmHistoryLimit") == 32, "candidate skipped DM history defaults"
        workshop_models = [m for m in migrated["models"]["providers"]["nine_router"]["models"] if m["id"] == "amadeus-workshop-combo"]
        assert len(workshop_models) == 1 and workshop_models[0]["thinkingLevelMap"]["high"] == "low", "candidate skipped amadeus-workshop-combo"
        exec(migration, {})
        assert path.read_bytes() == once


def check_scoped(current, template=config, *, memory=False, history=False):
    expected = deepcopy(current)
    if memory:
        prepare.amadeus_config(expected)["ownerMemoryMode"] = "auto"
    if history:
        expected["channels"]["whatsapp"]["accounts"][primary]["dmHistoryLimit"] = 32
    for _ in range(2):
        prepare.ensure_whatsapp_chat_defaults(current, template)
        assert current == expected


check_scoped(deepcopy(old), memory=True, history=True)
for mode, limit in (("off", 0), ("recall", 64)):
    fixture = deepcopy(old)
    prepare.amadeus_config(fixture)["ownerMemoryMode"] = mode
    check_scoped(fixture, history=True)
    for scope in ("account", "channel"):
        fixture = deepcopy(old)
        channel = fixture["channels"]["whatsapp"]
        (channel if scope == "channel" else channel["accounts"][primary])["dmHistoryLimit"] = limit
        check_scoped(fixture, memory=True)
for key in ("ownerTargetFile", "ownerWhatsappAccountId"):
    for value in (None, "custom"):
        fixture = deepcopy(old)
        del prepare.amadeus_config(fixture)[key]
        if value:
            prepare.amadeus_config(fixture)[key] = value
        check_scoped(fixture, history=True)
for default in (None, "companion"):
    fixture = deepcopy(old)
    fixture["channels"]["whatsapp"]["defaultAccount"] = default
    check_scoped(fixture)
fixture = deepcopy(old)
del fixture["channels"]["whatsapp"]["accounts"][primary]
check_scoped(fixture)
check_scoped(deepcopy(old), old)
for mode in ("off", "recall"):
    template = deepcopy(config)
    prepare.amadeus_config(template)["ownerMemoryMode"] = mode
    check_scoped(deepcopy(old), template, history=True)
for invalid_template in (False, True):
    current, template = deepcopy(old), deepcopy(config)
    prepare.amadeus_config(template if invalid_template else current)["ownerMemoryMode"] = "invalid"
    try:
        prepare.ensure_whatsapp_chat_defaults(current, template)
    except SystemExit as exc:
        assert "ownerMemoryMode" in str(exc)
    else:
        raise AssertionError("invalid memory mode must abort migration")

print("OPENCLAW_PROMPT_CACHE_KEY=passed")
