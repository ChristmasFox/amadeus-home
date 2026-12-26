"""Private host settings. The Windows uploader never sees this file."""

import json
import os
from datetime import date
from dataclasses import dataclass
from pathlib import Path

from . import ingest, score


@dataclass(frozen=True)
class Home:
    state: Path
    inbox: Path
    library: Path
    exports: Path
    archive: Path
    volume_id: str | None
    player_id: str
    music: Path | str | None = "rejoin"
    music_db: float = -7
    bpm: float = score.BPM
    beat_offset: float = 0
    encoder: str = "auto"
    notifications: str = "all"
    hype_from: str | None = None
    vision_from: str | None = None
    vision_machine: str | None = None
    staging: Path | None = None
    compose_from: str | None = None

    @classmethod
    def load(cls, path: Path) -> "Home":
        data = json.loads(path.read_bytes())
        keys = ("state", "inbox", "library", "exports", "archive")
        if not isinstance(data, dict) or data.keys() - {
                *keys, "volume_id", "music", "music_db", "bpm", "beat_offset", "encoder", "notifications", "hype_from", "vision_from", "vision_machine", "staging", "compose_from"}:
            raise ValueError("invalid_settings")
        if "staging" in data:
            data["staging"] = Path(data["staging"])
        for key in keys:
            data[key] = Path(data[key])
        if not isinstance(data.get("volume_id"), str) or not data["volume_id"].strip():
            raise ValueError("volume_required")
        music = data.get("music", "rejoin")
        if music not in ("rejoin", "rotate", None):
            if not Path(music).is_absolute() or "bpm" not in data:
                raise ValueError("custom_score_needs_absolute_path_and_bpm")
            data["music"] = Path(music)
        player = os.environ.get("PUBG_CLIPS_PLAYER_ID", "").strip()
        home = cls(**data, player_id=player)
        if home.compose_from is not None and (
                not isinstance(home.compose_from, str) or not home.vision_from or music != "rotate"
                or date.fromisoformat(home.compose_from).isoformat() != home.compose_from
                or home.compose_from < home.vision_from):
            raise ValueError("invalid_composer_settings")
        if home.vision_from is not None:
            import re
            if (not home.hype_from or date.fromisoformat(home.vision_from).isoformat() != home.vision_from
                    or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,62}", home.vision_machine or "")):
                raise ValueError("invalid_vision_settings")
        if home.hype_from is not None and (
                not isinstance(home.hype_from, str) or date.fromisoformat(home.hype_from).isoformat() != home.hype_from
                or music not in ("rotate", "rejoin")):
            raise ValueError("invalid_hype_settings")
        if home.notifications not in ("all", "failures"):
            raise ValueError("invalid_notifications")
        if home.encoder not in ("auto", "h264_videotoolbox", "libx264"):
            raise ValueError("invalid_encoder")
        if not (-24 <= home.music_db <= 6 and 40 <= home.bpm <= 300 and abs(home.beat_offset) <= 240):
            raise ValueError("invalid_mix")
        if music in ("rejoin", "rotate") and (home.bpm != score.BPM or home.beat_offset != 0):
            raise ValueError("rejoin_fixed_grid")
        roots = [home.state, home.inbox, home.library, home.exports, home.archive]
        if home.staging:
            roots.append(home.staging)
        if any(not p.is_absolute() or p.is_symlink() or ".." in p.parts for p in roots):
            raise ValueError("absolute_private_roots_required")
        for i, p in enumerate(roots):
            if any(p.resolve().is_relative_to(q.resolve()) for j, q in enumerate(roots) if i != j):
                raise ValueError("overlapping_roots")
        if not home.state.is_dir() or home.state.stat().st_mode & 0o077:
            raise ValueError("private_state_required")
        return home

    def check_storage(self) -> None:
        ingest.roots(self.state, self.inbox, self.library, self.volume_id)
        if (not self.exports.is_dir() or self.exports.is_symlink()
                or self.exports.stat().st_dev != self.library.stat().st_dev):
            raise ValueError("bad_exports")
