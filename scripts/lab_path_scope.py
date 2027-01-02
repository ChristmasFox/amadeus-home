"""Shared Lab inputs. CI, candidate deployment and local checks have different thresholds."""
import os
import sys

PLUGINS = "plugins/"
PLUGIN_ROOTS = {name: f"{PLUGINS}{name}/" for name in ("amadeus", "pubg")}
PUBG_ONLY = "packages/pubg-intelligence/"
LAB_PACKAGES = ("packages/presentation/", "packages/pubg-domain/", "packages/pubg-reply/", PUBG_ONLY)
LAB_PACKAGE_TESTS = tuple(root + "tests/" for root in LAB_PACKAGES)
IDENTITY = "packages/identity/"
OPENCLAW = "integrations/openclaw/"
OPENCLAW_DOCKER = "infra/docker/casaos/openclaw/"
DEPLOY_SCRIPT = "scripts/deploy-openclaw.sh"
VOICE_PREFIX = "scripts/openclaw-voice-"
WORKSPACE_DEPENDENCIES = ("package.json", "pnpm-lock.yaml")
WORKSPACE_FILES = (*WORKSPACE_DEPENDENCIES, "pnpm-workspace.yaml")
RELEASE_FILES = ("VERSION", "RELEASE_NOTES.md")

# Candidate deployment includes patches and build inputs, even outside source roots.
LAB_PATH_PREFIXES = (
    *PLUGIN_ROOTS.values(), OPENCLAW, OPENCLAW_DOCKER,
    "scripts/patch-openclaw-", "scripts/test-patch-openclaw-", VOICE_PREFIX,
)
LAB_PATH_FILES = {
    *WORKSPACE_FILES, DEPLOY_SCRIPT, "scripts/openclaw_prepare.py",
    "scripts/openclaw_telemetry_mount.py", "scripts/lab_release_smoke.py",
}


def is_package_input(path):
    return path.startswith(LAB_PACKAGES) and is_runtime_source(path) and not path.startswith(LAB_PACKAGE_TESTS)


def is_lab_source(path):
    return path in LAB_PATH_FILES or path.startswith(LAB_PATH_PREFIXES) or is_package_input(path)


# devctl also checks unknown plugins and shared identity changes.
SOURCE_ROOTS = (PLUGINS, IDENTITY, OPENCLAW, *LAB_PACKAGES)
PROMPT_ROOTS = (OPENCLAW + "workspace/", *(root + "skills/" for root in PLUGIN_ROOTS.values()))


def is_runtime_source(path):
    if path.startswith(LAB_PACKAGES):
        return not path.endswith((".md", "/LICENSE"))
    return (path.startswith(SOURCE_ROOTS)
            and not path.endswith((".json.example", "README.md"))
            and (not path.endswith(".md") or path.startswith(PROMPT_ROOTS)))


def plugin_for(path):
    for name, root in PLUGIN_ROOTS.items():
        if path.startswith(root):
            return name
    return None


def workflow_group(path):
    """Shell handles frozen/env exclusions first and local rules last."""
    plugin = plugin_for(path)
    if plugin:
        return plugin
    if path.startswith(LAB_PACKAGES) and is_runtime_source(path):
        return "pubg" if path.startswith(PUBG_ONLY) else "lab-shared"
    if path.startswith(IDENTITY):
        return "identity"
    if path.startswith((OPENCLAW, OPENCLAW_DOCKER)) or path == DEPLOY_SCRIPT:
        return "openclaw"
    if path.startswith(VOICE_PREFIX) and path[len(VOICE_PREFIX):].endswith(".mjs"):
        return "voice"
    if path in WORKSPACE_FILES:
        return "workspace"
    if path in RELEASE_FILES:
        return "release"
    return "-"


if __name__ == "__main__":
    # One fixed token per NUL-delimited path. Never send filenames back to the shell.
    paths = sys.stdin.buffer.read().split(b"\0")
    print(" ".join(workflow_group(os.fsdecode(path)) for path in paths[:-1]))
