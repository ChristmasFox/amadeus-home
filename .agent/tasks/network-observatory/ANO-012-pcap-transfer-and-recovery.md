# ANO-012 — PCAP transfer and recovery

**Phase:** P2
**Status:** Collector outage and queue recovery verified.

PCAPs and snapshots queue under volatile router `/tmp`, retry over TLS, and remain at source until a verified response. M204 validates source size/SHA-256, verifies the archived copy, then writes the manifest and returns `verified`. During a deliberate collector stop, a closed PCAP and snapshot remained queued; after recovery both were accepted and removed from the queue. A controlled capture-service stop produced a readable 43,964-byte segment marked `shutdown`, which was also verified and archived. Start restored one capture loop and one tcpdump process.

Router reboot loses the queue. UDP Syslog remains a separate best-effort path. See [storage and retention](../../../infra/network-observatory/docs/storage-retention.md).
