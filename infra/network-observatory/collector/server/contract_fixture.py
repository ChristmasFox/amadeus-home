"""Bridge Rust test requests to disposable HTTP listeners with simulated group identities."""
import json
import sys

from test_collector import TestCollector


def run():
    test = TestCollector()
    test.setUp()
    try:
        for line in sys.stdin.buffer:
            route, body = line.rstrip(b"\n").split(b" ", 1)
            path = route.decode("ascii")
            if path.startswith("/internal/"):
                body = dict(test.me, **json.loads(body))
            response = test.post(path, body)
            print(json.dumps(response), flush=True)
    finally:
        test.doCleanups()


if __name__ == "__main__":
    run()
