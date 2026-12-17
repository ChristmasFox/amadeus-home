"""Select a smaller Lab suite only when the previous main push was green."""
import json
import os
import re
import subprocess

REPO = "ChristmasFox/amadeus-home"
STEAM_PLAYTIME_INPUTS = {
    "plugins/pubg/src/index.ts",
    "plugins/pubg/src/daily-review.ts",
    "plugins/pubg/src/daily-review-service.ts",
}


def scope_for(paths):
    if not paths:
        return "full"
    plugins = set()
    for path in paths:
        if path in ("README.md", "AGENTS.md") or (path.startswith("docs/") and path.endswith(".md")):
            continue
        if path in STEAM_PLAYTIME_INPUTS:
            return "full"
        match = re.fullmatch(r"plugins/(amadeus|pubg)/(?:src|tests|skills)/.+", path)
        if not match:
            return "full"
        plugins.add(match[1])
    if not plugins:
        return "docs"
    return plugins.pop() if len(plugins) == 1 else "full"


def select(event, before, head):
    if event != "push" or not all(re.fullmatch("[0-9a-f]{40}", sha) for sha in (before, head)):
        return "full"
    endpoint = (f"repos/{REPO}/actions/workflows/lab-source.yml/runs"
                f"?branch=main&event=push&head_sha={before}&per_page=1")
    try:
        subprocess.run(["git", "merge-base", "--is-ancestor", before, head],
                       check=True, stderr=subprocess.DEVNULL)
        result = subprocess.check_output(["gh", "api", endpoint], timeout=15)
        run = json.loads(result)["workflow_runs"][0]
        if not (run["head_sha"] == before and run["head_branch"] == "main"
                and run["head_repository"]["full_name"] == REPO and run["event"] == "push"
                and run["workflow_id"] == 385519791 and run["status"] == "completed"
                and run["conclusion"] == "success"):
            return "full"
        names = subprocess.check_output(["git", "diff", "--no-renames", "--name-only", "-z", before, head])
        return scope_for(names.decode().split("\0")[:-1])
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, IndexError):
        return "full"


if __name__ == "__main__":
    scope = select(os.environ["GITHUB_EVENT_NAME"], os.environ.get("BEFORE_SHA", ""), os.environ["GITHUB_SHA"])
    print(f"Lab CI scope: {scope}")
    with open(os.environ["GITHUB_ENV"], "a") as output:
        print(f"LAB_SCOPE={scope}", file=output)
