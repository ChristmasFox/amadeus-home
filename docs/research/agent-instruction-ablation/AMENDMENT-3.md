# Ablation preregistration amendment 3 — A-prefix byte correction

Registered: 2026-12-07, after the first A-prefix runs and before final reporting.

Amendment 2 correctly identified the 32 KiB app-server project-instruction cap, but misstated the size of A's root instructions. The exact baseline `AGENTS.md` is 21,359 bytes (not 13,144); 13,144 bytes is B's generated instruction file. The 32,768-byte A-prefix therefore contains the complete root file, the 49-byte injection header, the complete first three sorted skills (`amadeus`, `homelab`, `identity`), and 2,814 bytes of the next skill (`image-generation`).

This corrects only the byte accounting. The three A-prefix runs remain diagnostic and are excluded from the registered full-A median. Full A used the recorded per-process 262,144-byte override and loaded all 129,317 bytes. B (13,144 bytes) and C (98 bytes) were below the default limit.
