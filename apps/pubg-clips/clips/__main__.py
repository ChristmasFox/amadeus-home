"""Command-line entry points for the home host. No services are installed."""

import argparse
import json
import sys
from datetime import datetime, timedelta
from pathlib import Path

from . import daily, day, editions, ingest, jobs, mobile, source, watch
from .home import Home


def _date(raw: str) -> str:
    day.window(raw)
    return raw


def _yesterday() -> str:
    return (datetime.now(day.SHANGHAI).date() - timedelta(days=1)).isoformat()


def parser() -> argparse.ArgumentParser:
    cli = argparse.ArgumentParser(prog="python -m clips", description="Private OBS highlights on M204")
    cli.add_argument("--config", type=Path, help="Private host JSON. Required except for beats.")
    sub = cli.add_subparsers(dest="command", required=True)
    sub.add_parser("beats").add_argument("music", type=Path)
    sub.add_parser("receive", help="Process pending uploads once")
    sub.add_parser("catalog", help="List local SHA-256 references without file paths")
    for action in ("watch", "flush"):
        command = sub.add_parser(action)
        command.add_argument("--outbox", type=Path, required=action == "flush",
                             help="Enable explicit owner queue delivery")
        command.add_argument("--machine", help="OrbStack machine for the selected outbox")
    for action in ("run-day", "plan", "draft", "latest", "mobile", "cues", "narrate", "rollback", "resume"):
        command = sub.add_parser(action)
        command.add_argument("--day", type=_date, default=_yesterday())
        if action == "plan":
            command.add_argument("--manual", action="store_true", help="Export editable source intervals")
        if action == "draft":
            command.add_argument("--edl", type=Path, required=True)
        if action in ("cues", "narrate"):
            command.add_argument("--original", required=True, help="Approved original ID from latest")
        if action == "narrate":
            command.add_argument("--script", type=Path, help="Optional local bilingual cue edits")
        if action == "latest":
            command.add_argument("--kind", choices=["original", "voice", "draft"], default="original")
        if action == "mobile":
            command.add_argument("--id", required=True, help="Approved edition ID from latest")
            command.add_argument("--kind", choices=["original", "voice"], default="original")
            command.add_argument("--limit-mib", type=int, default=15)
        if action == "rollback":
            command.add_argument("--id", required=True, help="Previously published original to pin")
    return cli


def execute(args):
    if args.command == "beats":
        from .beats import detect
        return detect(args.music.resolve())
    if not args.config:
        raise ValueError("config_required")
    home = Home.load(args.config)
    match args.command:
        case "receive":
            return watch.receive(home)
        case "catalog":
            home.check_storage()
            fields = ("sha256", "requested_at", "tracks", "timing_trusted")
            return [{**{k: m[k] for k in fields}, **source.picture(Path(m["path"]))}
                    for m in ingest.catalog(home.state, home.library)]
        case "watch":
            if args.machine and not args.outbox:
                raise ValueError("outbox_required")
            watch.run(home, args.outbox, args.machine)
            return {"status": "stopped"}
        case "flush":
            return watch.flush(home, args.outbox, args.machine)
        case "run-day":
            return daily.reconcile(home, args.day)
        case "plan":
            return daily.preview(home, args.day, manual=args.manual)
        case "draft":
            return editions.draft(home, args.day, json.loads(args.edl.read_bytes()))
        case "latest":
            home.check_storage()
            edition = jobs.latest(home.exports, args.day, kind=args.kind)
            return {k: edition[k] for k in ("id", "path", "metrics")} if edition else None
        case "mobile":
            return mobile.prepare(home, args.day, args.id, kind=args.kind, limit_mib=args.limit_mib)
        case "cues":
            return editions.script(home, args.day, args.original)
        case "narrate":
            cues = json.loads(args.script.read_bytes()) if args.script else None
            return editions.voice(home, args.day, args.original, cues)
        case "rollback" | "resume":
            daily.select_version(home, args.day, getattr(args, "id", None))
            return {"status": "pinned" if args.command == "rollback" else "automatic"}


def main() -> int:
    args = parser().parse_args()
    try:
        result = execute(args)
    except watch.ERRORS as error:
        code = str(error)
        if not isinstance(error, (RuntimeError, ValueError)) or not code.replace("_", "").isalpha():
            code = type(error).__name__
        print(json.dumps({"status": "failed", "reason": code}), file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if isinstance(result, dict) and (result.get("status") == "failed" or result.get("failed")):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
