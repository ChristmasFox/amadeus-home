#!/usr/bin/env python3
"""Check a Habitat Home Assistant token and install it from a private terminal."""

import argparse
import getpass
import re
import subprocess
import sys
from urllib.error import URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


class RejectRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", required=True)
    parser.parse_args()
    if not sys.stdin.isatty():
        raise SystemExit("Run this command in an M204 terminal. It reads a hidden token.")
    token = getpass.getpass("Home Assistant token (input hidden): ").strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", token):
        raise SystemExit("The input is not a Home Assistant access token.")
    request = Request(
        "http://127.0.0.1:8123/api/", headers={"Authorization": f"Bearer {token}"}
    )
    try:
        with build_opener(ProxyHandler({}), RejectRedirect()).open(request, timeout=5) as response:
            if response.status != 200:
                raise SystemExit("Home Assistant did not accept the token.")
    except URLError as exc:
        raise SystemExit("Could not validate the token with local Home Assistant.") from exc

    subprocess.run(
        [
            "orb", "-m", "nyannyan", "-u", "root", "sh", "-c",
            """
set -eu
umask 077
directory=/DATA/AppData/habitat/secrets
install -d -m 0700 "$directory"
stage=$(mktemp "$directory/.ha-token.XXXXXXXX")
trap 'rm -- "$stage"' EXIT
cat > "$stage"
test -s "$stage"
if ! ln "$stage" "$directory/ha_token"; then
    echo 'A Habitat HA token already exists. Kept the existing token.' >&2
    exit 1
fi
""",
        ],
        input=token + "\n",
        text=True,
        check=True,
    )
    print("Home Assistant accepted the token. Installed the Habitat token file.")


if __name__ == "__main__":
    main()
