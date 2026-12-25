# Project state

This file points to the authoritative sources of current Lab state. Do not write mutable version numbers, commit SHAs, or runtime snapshots here.

- **Formal Lab version and release notes**: [VERSION](../VERSION), [RELEASE_NOTES.md](../RELEASE_NOTES.md), and `git tag --sort=-creatordate | head -n 5`.
- **Live candidate and formal release status**: run `python3 scripts/lab-auto-release.py status` and check `~/Library/Logs/Amadeus/lab-auto-release.log`.
- **Recent repository changes**: run `git log -n 10 --oneline`.
- **Gate product status**: frozen per [GATE_FREEZE.md](GATE_FREEZE.md).
