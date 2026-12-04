# Okabe: opt-in second WhatsApp agent

Okabe is a second OpenClaw agent and WhatsApp account in the existing Lab Gateway.
His workspace, sessions, memory index and WhatsApp Web credentials are separate
from Kurisu's. The seed files here are installed only at missing paths; runtime
memory and private user details remain outside Git. The initial USER seed contains
only explicitly shared basic preferences, not Kurisu's private USER or memories.

Activation is opt-in for each installation. `scripts/enable-openclaw-okabe.sh`
plans by default; `--apply` writes a protected enable marker for the next Lab
candidate and does not restart the service. A controlled Lab candidate creates
`config/workspace-okabe`, applies the account routing and the native mention
patch, and retains the normal rollback path. Pair the new account with
`openclaw channels login --channel whatsapp --account okabe` through the existing
container using an interactive terminal; the owner scans its QR in WhatsApp's
Linked devices. Never put the QR, phone number, account credentials or pairing
state in Git. Pairing a DM sender, if needed, uses OpenClaw's normal account-scoped
pairing flow.

In groups, Kurisu keeps the existing activation policy. Okabe only responds to
native WhatsApp mentions, not name text or quoted replies. When Kurisu writes
`@Okabe`, the pinned transport resolves the linked account to a real mention;
unknown sender or target identity fails closed. A response to Okabe cannot
produce another Okabe mention. Group metadata must resolve the target participant;
live same-group acceptance is required to verify that transport behavior.

Session tools are restricted to the requesting agent (or the existing stricter
`self` setting), and cross-agent session calls are disabled. Okabe's tool policy
permits its own memory tools but denies shell, filesystem and session tools.
The existing shared Gateway process and Kurisu's owner-authorized host tools are
not an operating-system security boundary: a privileged operator or an
unrestricted host tool could still access both workspaces. Shared-process
isolation must not be represented as filesystem or adversarial isolation.
