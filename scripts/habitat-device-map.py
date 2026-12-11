#!/usr/bin/env python3
"""Produce the current Habitat allowlist using local HA entity registries."""

import argparse
import json
from pathlib import Path
import sys


def load(storage, name):
    return json.loads((storage / name).read_text(encoding="utf-8"))["data"]


def render(storage):
    devices = {
        device["id"]: device for device in load(storage, "core.device_registry")["devices"]
    }
    entities = [
        item for item in load(storage, "core.entity_registry")["entities"]
        if not item.get("disabled_by")
    ]

    def pick(platform, domain, *, model=None, suffix="", label=None):
        matches = [
            entity["entity_id"] for entity in entities
            if entity["platform"] == platform
            and entity["entity_id"].startswith(f"{domain}.")
            and entity["entity_id"].endswith(suffix)
            and (label is None or (entity.get("original_name") or "").strip() == label)
            and (model is None or devices.get(entity.get("device_id"), {}).get("model") == model)
        ]
        if len(matches) != 1:
            raise ValueError(f"Expected one {platform} {domain} for {model or 'the enrolled device'}")
        return matches[0]

    power = {"turn_on": True, "turn_off": True}
    playback = {"play": True, "pause": True}
    bedroom_ac = pick("midea_auto_cloud", "climate")
    tv_remote = pick("apple_tv", "remote")
    return {
        "living_room_light": {
            "entity": pick("xiaomi_home", "switch", model="zimi.switch.dhkg02", suffix="_on_p_2_1"),
            "source": "xiaomi_cloud",
            "actions": power,
        },
        "wall_switch_right": {
            "entity": pick("xiaomi_home", "switch", model="zimi.switch.dhkg02", suffix="_on_p_3_1"),
            "source": "xiaomi_cloud",
            "actions": power,
        },
        "bedside_lamp": {
            "entity": pick("xiaomi_home", "light", model="yeelink.light.bslamp2"),
            "source": "xiaomi_cloud",
            "actions": {**power, "set_brightness": True},
        },
        "bedroom_ac": {
            "entity": bedroom_ac,
            "source": "midea_cloud",
            "humidityEntity": pick("midea_auto_cloud", "sensor", label="室内湿度"),
            "actions": {**power, "set_temperature": True, "set_mode": True},
            "minTemperature": 17,
            "maxTemperature": 30,
        },
        "living_room_ac": {
            "source": "infrared",
            "actions": {
                "turn_on": pick("xiaomi_home", "button", model="miir.aircondition.ir02", suffix="_turn_on_a_2_6"),
                "turn_off": pick("xiaomi_home", "button", model="miir.aircondition.ir02", suffix="_turn_off_a_2_5"),
                "set_temperature": pick("xiaomi_home", "number", model="miir.aircondition.ir02"),
                "set_mode": pick("xiaomi_home", "select", model="miir.aircondition.ir02"),
            },
            "modeOptions": {"auto": "Auto", "cool": "Cool", "dry": "Dry", "heat": "Heat", "fan_only": "Fan"},
            "minTemperature": 16,
            "maxTemperature": 30,
        },
        "apple_tv": {
            "entity": pick("apple_tv", "media_player"),
            "source": "lan",
            "actions": {**playback, "wake": tv_remote, "sleep": tv_remote},
        },
        "speaker_s12": {
            "entity": pick("dlna_dmr", "media_player", model="S12"),
            "source": "lan",
            "actions": {**playback, "set_volume": True, "set_muted": True},
        },
        "speaker_pro": {
            "entity": pick("xiaomi_home", "media_player", model="xiaomi.wifispeaker.lx06"),
            "source": "xiaomi_cloud",
            "actions": {
                "wake": pick("xiaomi_home", "button", model="xiaomi.wifispeaker.lx06", suffix="_wake_up_a_5_3"),
                "sleep": pick("xiaomi_home", "switch", model="xiaomi.wifispeaker.lx06", suffix="_sleep_mode_p_5_3"),
            },
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("storage", type=Path)
    args = parser.parse_args()
    try:
        mapping = render(args.storage)
    except (OSError, ValueError, KeyError) as error:
        raise SystemExit(f"Cannot build the Habitat device map: {error}") from error
    json.dump(mapping, sys.stdout, indent=2)
    sys.stdout.write("\n")
    print(f"Validated {len(mapping)} Habitat device mappings.", file=sys.stderr)


if __name__ == "__main__":
    main()
