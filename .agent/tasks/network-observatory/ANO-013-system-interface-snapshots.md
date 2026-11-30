# ANO-013 — System and interface snapshots

**Phase:** P3
**Status:** Candidate snapshot schema and archive integrity validated.

Snapshots allowlist system, firmware, resource, interface, address, link and bridge data. Commands that are missing produce an unavailable section. Data is retained in the source snapshot; change signatures omit volatile counters, uptime and load.

The current candidate adds state hashes and prior snapshot IDs. Three post-update snapshots passed structural checks, base64 decoding and manifest size/SHA-256 verification. Two consecutive manual snapshots produced `unchanged` diffs. A live manual snapshot took 0.10 seconds elapsed time, used 0.07 seconds of user CPU and produced a 117,500-byte JSON envelope.
