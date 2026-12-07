"""Inspect the pre-experiment Git tree. Run with 'files' or 'claims' from this checkout."""
import argparse
import csv
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys

BASE = "631cbd157f31ebe72ca0bdae1f86c364eda98c33"


def git(*args):
    return subprocess.check_output(["git", *args])


def audience(path):
    p = PurePosixPath(path)
    if p.suffix.lower() not in {".md", ".mdx", ".markdown", ".mdc", ".rst", ".adoc"}:
        if p.name in {"LICENSE", "COPYING", "NOTICE"}:
            return "license"
        if "skills" in p.parts:
            return "skill-support"
        if p.name == ".cursorrules" or ".cursor" in p.parts:
            return "coding-agent"
        return None
    if path.startswith(".agent/"):
        return "historical-agent-record"
    if path == "AGENTS.md" or path.startswith("skills/"):
        return "coding-agent"
    if "/skills/" in path:
        return "product-agent" if p.name == "SKILL.md" else "skill-support"
    if p.name.endswith(".seed.md") or p.name.endswith("agent-soul.md"):
        return "product-agent"
    if "reports" in p.parts or "EVALUATION" in p.name or "_REPORT." in p.name or p.name in {"RELEASE_NOTES.md", "CHANGELOG.md"}:
        return "record"
    if p.name == "README.md":
        return "shared-reference"
    return "spec-or-reference"


def records():
    tree = git("ls-tree", "-rlz", BASE)
    for record in tree.rstrip(b"\0").split(b"\0"):
        meta, raw_path = record.split(b"\t", 1)
        mode, kind, oid, size = meta.split()
        path = raw_path.decode()
        role = audience(path)
        if role and kind == b"blob":
            yield path, int(size), role, oid.decode()


def current_records():
    tracked = {path.decode() for path in git("ls-files", "-z").split(b"\0") if path}
    candidates = tracked | {
        path.decode() for path in git("ls-files", "--others", "--exclude-standard", "-z").split(b"\0") if path
    }
    for path in sorted(candidates):
        file_path = Path(path)
        if not file_path.is_file():
            continue
        role = audience(path)
        if role:
            yield path, file_path.stat().st_size, role, "tracked" if path in tracked else "untracked"


def passages(raw):
    """Yield source line intervals and individual sentences; skip markup-only lines."""
    buf = []
    fenced = None
    metadata = raw.startswith("---\n")

    def flush():
        for clause in re.split(r"(?<=[。！？；;])\s*|(?<=[.!?])\s+(?=[A-Z\d\x60])", " ".join(v for _, v in buf)):
            if clause.strip():
                yield buf[0][0], buf[-1][0], clause.strip()
        buf.clear()

    for i, line in enumerate(raw.splitlines(), 1):
        s = line.strip()
        if metadata:
            if i > 1 and s == "---":
                metadata = False
            continue
        delimiter = re.match(r"^(`{3,}|~{3,})", s)
        if delimiter:
            yield from flush()
            mark = delimiter.group(1)
            if fenced is None:
                fenced = mark
            elif mark.startswith(fenced):
                fenced = None
            continue
        if fenced:
            continue
        if not s or s.startswith("#") or not re.search(r"\w", s):
            yield from flush()
            continue
        if re.match(r"^(?:[-*+] |\d+[.)] |\||>)", s) or (buf and buf[-1][1].startswith("|")):
            yield from flush()
        buf.append((i, s))
    yield from flush()


def initial_class(sentence):
    # Candidate queue for semantic review. These matches cannot authorize deletion.
    if re.search(r"persona|tone|judg|meaning|intent|contextual|nuance|when appropriate|sensible|口吻|语气|风格|判断|意图|适当|酌情", sentence, re.I):
        return "judgment?"
    if re.search(r"must|never|do not|ensure|refuse|required|only|不得|只允许|禁止|必须|确认|校验|拒绝|验证|不能", sentence, re.I):
        return "enforceable?"
    if re.search(r"`[^\x60]+`|\.ts\b|\.py\b|\.sh\b|returns?\b|enum|类型|字段|参数|命令", sentence, re.I):
        return "restatement?"
    return "unresolved"


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("mode", choices=["files", "claims", "current-files"])
    args = ap.parse_args()
    out = csv.writer(sys.stdout, delimiter="\t", lineterminator="\n")
    if args.mode == "files":
        out.writerow(["path", "bytes", "audience", "git_blob"])
        out.writerows(records())
        return
    if args.mode == "current-files":
        out.writerow(["path", "bytes", "audience", "git_status"])
        out.writerows(current_records())
        return
    out.writerow(["path", "from", "to", "candidate", "source_passage"])
    for path, _, role, oid in records():
        if role in {"license", "skill-support"} and not path.endswith(".md"):
            continue
        raw = git("cat-file", "blob", oid).decode()
        for start, end, sentence in passages(raw):
            out.writerow([path, start, end, initial_class(sentence), sentence])


if __name__ == "__main__":
    main()
