"""Read recent notification markers without printing private event identifiers."""

import hashlib
import json
import sqlite3
import subprocess
import sys
from pathlib import Path


def main(state, machine, outbox):
    uri = (state / "notifications.sqlite3").as_uri() + "?mode=ro"
    with sqlite3.connect(uri, uri=True) as db:
        rows = db.execute("SELECT key,args FROM events WHERE queued>=0 ORDER BY rowid DESC LIMIT 20")
        for key, payload in rows:
            args = json.loads(payload)
            digest = hashlib.sha256(key.encode()).hexdigest()[:40]
            result = "local"
            for stage in ("sent", "gateway-owned.pending", "pending"):
                path = outbox / f"{digest}.{stage}.json"
                if subprocess.run(["orb", "-m", machine, "-u", "root", "test", "-f", str(path)],
                                  timeout=10, check=False).returncode == 0:
                    result = stage
                    break
            print(args[args.index("--headline") + 1], result)


if __name__ == "__main__":
    main(Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]))
