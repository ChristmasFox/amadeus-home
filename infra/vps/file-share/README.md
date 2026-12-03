# Temporary file shares

This small service creates read-only, high-entropy bearer links through the existing
`sub.nyannyan.top` Caddy HTTPS site. It adds no listener, public port, database,
container or web UI. Caddy's default access log remains off so bearer tokens do
not land in request logs.

## Install on M204's gateway

From the repository root:

```sh
infra/vps/file-share/install.sh --dry-run
infra/vps/file-share/install.sh --apply
```

The apply path installs `/usr/local/libexec/amadeus-file-share.py`, enables the
15-minute cleanup timer and adds only `handle_path /share/*` to the existing
`sub.nyannyan.top` Caddy site after validating the full config. It also removes
the one-off Kurisu reference route created for the previous download. Files live
in `/var/lib/caddy/file-share/<token>/<filename>`; expiration metadata and upload
staging live under `/var/lib/amadeus-file-share/`. Caddy can read published files;
only root can create, revoke or remove them.

## Create, revoke

The local CLI streams a selected file to the fixed SSH alias and prints its URL:

```sh
python3 infra/vps/file-share/amadeus-file-share.py create /path/to/file --ttl 24h
python3 infra/vps/file-share/amadeus-file-share.py create /path/to/file --ttl 3d --apply
python3 infra/vps/file-share/amadeus-file-share.py revoke <64-character-token> --apply
```

`--ttl` accepts 1 hour through 7 days, defaulting to 24 hours. Files are limited
to 100 MiB. Names are reduced to URL-safe ASCII. A preview omits `--apply`; the
link is a public bearer capability: anyone who gets the URL can download the
file until it expires or is revoked. The timer removes expired shares within at
most 15 minutes. Responses use `Cache-Control: no-store` and download attachment
headers. Directory browsing is disabled.

The link should be sent only to its intended recipient. Avoid sharing secrets,
credentials or files that require identity-based access control.
