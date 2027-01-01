"""Monitor long 9Router requests. Only --apply can enqueue owner events."""
import argparse
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sqlite3
import subprocess

MODELS = {"gemini-4-helium": "gemini", "gpt-6.3-astra": "codex"}
WINDOW = timedelta(hours=1)
MIN_REQUESTS = 10
LOW = 70
RECOVERED = 75


def iso(t):
    return t.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def samples(db, now):
    return db.execute("""
        SELECT model, provider, count(*), sum(promptTokens), sum(cached), max(timestamp)
        FROM (
            SELECT model, provider, timestamp, promptTokens,
                json_extract(tokens, '$.cached_tokens') AS cached
            FROM usageHistory
            WHERE timestamp >= ? AND timestamp < ? AND status IN ('ok','success')
              AND promptTokens >= 30000 AND json_valid(tokens)
        )
        WHERE typeof(cached)='integer' AND cached BETWEEN 0 AND promptTokens
        GROUP BY model, provider
    """, (iso(now - WINDOW), iso(now)))


def check(db, now, state, enqueue):
    for model, provider, count, total, cached, latest in samples(db, now):
        if MODELS.get(model) != provider or count < MIN_REQUESTS:
            continue
        previous = state.get(model, {})
        if latest <= previous.get("latest", ""):
            continue
        incident = previous.get("incident")
        crossed = cached * 100 >= total * RECOVERED if incident else cached * 100 < total * LOW
        current = {"latest": latest, "incident": incident}
        if crossed:
            since = previous.get("since")
            if not since or iso(now - timedelta(minutes=12)) > since:
                current["since"] = iso(now)
            elif since > iso(now - timedelta(minutes=4)):
                current["since"] = since
            else:
                phase = "recovered" if incident else "low"
                key = f"cache:{model}:{incident or since}:{phase}"
                label = "恢复" if incident else "偏低"
                title = f"{model} 长请求缓存命中率{label}"
                summary = (f"近一小时，单次输入至少 3 万 Token 的成功请求共 {count} 次，"
                           f"输入 {total:,}，缓存命中 {cached:,}（{cached / total:.1%}），"
                           f"未命中 {total-cached:,} Token。")
                enqueue(key, title, summary, bool(incident))
                current["incident"] = None if incident else since
        state[model] = current


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("--state-dir", type=Path, required=True)
    parser.add_argument("--outbox", type=Path, required=True)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    path = args.state_dir / "cache-alert.json"
    state = json.loads(path.read_text()) if path.exists() else {}

    def notify(key, title, summary, recovery):
        if not args.apply:
            print(title, summary)
            return
        if not args.outbox.is_dir():
            raise RuntimeError("owner outbox unavailable")
        subprocess.run(["bash", str(Path(__file__).with_name("notify-owner.sh")), "--strict", "--worldline-closing",
                        "--outbox-dir", str(args.outbox), "--event-key", key,
                        "--source", "9router-cache", "--headline", title, "--summary", summary,
                        "--severity", "success" if recovery else "warning",
                        "--theme", "worldline_convergence" if recovery else "worldline_divergence"],
                       check=True, timeout=10)

    with sqlite3.connect(args.database.resolve().as_uri() + "?mode=ro", uri=True) as db:
        check(db, datetime.now(timezone.utc), state, notify)
    if args.apply:
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(state))
        tmp.replace(path)
    else:
        print(json.dumps(state))


if __name__ == "__main__":
    main()
