# ANO-018 — Archive, integrity, retention and recovery

**Phase:** P4
**Status:** Candidate integrity and pin/unpin verified; remaining outage simulations documented.

At least one PCAP source size/hash matched the independently verified archived file; the manifest records `VERIFIED`. Re-uploading an identical capture ID and file returned a verified duplicate response without creating another archive artifact. Pin set a 30-day expiry and unpin restored ordinary retention. Unit tests confirm expired ordinary evidence is removed while an unexpired pinned artifact survives. Archive marker mismatch fails closed in unit coverage.

Unit simulations cover a missing archive marker and `ENOSPC` during a PCAP copy or atomic snapshot write. They assert that no final artifact is promoted and incomplete files are removed. The physical Avalon mount was not unmounted or filled; live quota pressure was not induced. Avalon backup/encryption status is unknown. See [storage and retention](../../../infra/network-observatory/docs/storage-retention.md) and [acceptance evidence](../../../infra/network-observatory/docs/acceptance.md).
