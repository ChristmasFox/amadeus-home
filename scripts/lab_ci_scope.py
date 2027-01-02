"""Select a smaller Lab suite only when the previous main push was green."""
import json
import os
import re
import subprocess

from lab_path_scope import LAB_PACKAGES, PLUGIN_ROOTS, PUBG_ONLY, RELEASE_FILES, is_runtime_source, plugin_for

REPO = "ChristmasFox/amadeus-lab"
STEAM_PLAYTIME_INPUTS = {
    PLUGIN_ROOTS["pubg"] + "src/index.ts",
    PLUGIN_ROOTS["pubg"] + "src/daily-review.ts",
    PLUGIN_ROOTS["pubg"] + "src/daily-review-service.ts",
}


def scope_for(paths):
    if not paths:
        return "full"
    if set(paths) == set(RELEASE_FILES):
        return "release"
    plugins = set()
    for path in paths:
        if path in ("README.md", "AGENTS.md") or (path.startswith("docs/") and path.endswith(".md")):
            continue
        if path in STEAM_PLAYTIME_INPUTS:
            return "full"
        if path.startswith("infra/macos/ibm5100-power/"):
            if not path.endswith(".md"):
                plugins.add("amadeus")
            continue
        if path.startswith(LAB_PACKAGES):
            if is_runtime_source(path):
                if not path.startswith(PUBG_ONLY):
                    return "full"
                plugins.add("pubg")
            continue
        name = plugin_for(path)
        if not name or not re.fullmatch(r"(?:src|tests|skills)/.+", path[len(PLUGIN_ROOTS[name]):]):
            return "full"
        plugins.add(name)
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
        scope = scope_for(names.decode().split("\0")[:-1])
        if scope == "release":
            # Only a version-only child of this exact, successful main push may reuse it.
            parent, subject = subprocess.check_output(
                ["git", "show", "-s", "--format=%P%x00%s", head], text=True
            ).rstrip("\n").split("\0")
            version = subprocess.check_output(["git", "show", f"{head}:VERSION"], text=True).strip()
            if parent != before or subject != f"chore(lab): release v{version}":
                return "full"
        return scope
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, IndexError):
        return "full"


if __name__ == "__main__":
    scope = select(os.environ["GITHUB_EVENT_NAME"], os.environ.get("BEFORE_SHA", ""), os.environ["GITHUB_SHA"])
    print(f"Lab CI scope: {scope}")
    with open(os.environ["GITHUB_ENV"], "a") as output:
        print(f"LAB_SCOPE={scope}", file=output)
