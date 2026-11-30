# Split-Architecture Deployment & Operations Runbook

This runbook covers deploying, rehearsing, backing up, restoring, rolling back, and mirroring CLI releases for the 3-repository Soytec split architecture:

- **`soytec/napplet-services`** (this repository): Stateful backend services (`catalog-api`, Hosted Studio, `indexer`, `blossom`, `relay`, `grasp`, `cvm`, optional `builder-cvm`) and edge routing templates.
- **`soytec/napplet-soy`**: Stateless TanStack Start web shell (`napplet-web`), reading catalog data exclusively over loopback HTTP (`SPACE_CATALOG_URL`, default `http://127.0.0.1:19350`).
- **`soytec/soyli`**: Published `@soytec/{protocol,runtime,creator}` packages and signed/checksummed CLI release archives served through `SPACE_CLI_DOWNLOAD_DIR`.

All operational scripts are compatible with **Bun 1.3.8 (`legacy-x64`)** and **Bun 1.3.11 (`standard`)** as pinned in [deploy/manifest.json](../deploy/manifest.json).

---

## 1. Host Directory Layout

```text
/opt/napplet-space/
  releases/
    services/
      <release-id>/          # Versioned soytec/napplet-services release
      current -> <id>        # Atomic active services symlink
      previous -> <prev-id>  # Previous services symlink for rollback
    web/
      <release-id>/          # Versioned soytec/napplet-soy release
      current -> <id>        # Atomic active web symlink
      previous -> <prev-id>  # Previous web symlink for rollback
  current -> releases/services/current   # Compatibility symlink for napplet-studio.service
  shared/
    runtime.env              # Auto-generated non-secret topology (origins, ports, relay hints) used by rollback.sh
    server.env               # Operator-only runtime secrets (never committed or backed up in plaintext)
    deploy-profile           # <proxy_mode>:<web_port>:<catalog_port>
    Caddyfile.next
    Caddyfile.previous
    Caddyfile.host.previous  # Shared Caddy mode only
  downloads/cli/<version>/   # Verified soyLI release tarballs & .sha256 files
  tools/                     # Pinned Bun, Go, Rust, and PM2 toolchains

/var/lib/napplet-space/      # Persistent service state (index, community, blossom, relay, grasp, moderation, cvm, builder-cvm, pm2)
/var/lib/napplet-studio/data # Bounded Hosted Studio storage (requests.sqlite, owners/*/studio.sqlite)
/var/backups/napplet-space/  # Verified hot SQLite backups
```

---

## 2. Edge Routing (`scripts/deploy-caddy.ts`)

`scripts/deploy-caddy.ts` deterministically renders the split-architecture Caddyfile for both `dedicated` and `shared` Caddy modes:

| Order | Matcher / Origin | Target | Notes |
| --- | --- | --- | --- |
| 1 | `@internal` (`/internal`, `/internal/*`) | `respond 404` | Fail-closed; blocks loopback SSR endpoints from public traffic |
| 2 | `@studio` (`/api/studio`, `/api/studio/*`) | `127.0.0.1:$STUDIO_PORT` (`19352`) | `flush_interval -1` for unbuffered SSE streaming |
| 3 | `@catalog` (`/api/*`, `/cli/download/*`, `/.well-known/napplet.json`, `/sitemap.xml`, `/robots.txt`) | `127.0.0.1:$CATALOG_PORT` (`19350`) | Direct to `catalog-api` |
| 4 | `@relay` (`/relay`, `/relay/*`) | `127.0.0.1:$RELAY_PORT` (`19347`) | Nostr relay WebSocket/NIP-11 |
| 5 | Fallback (`handle`) | `127.0.0.1:$WEB_PORT` (`3000`) | Stateless `napplet-soy` pages, SSR, static assets, `/install.sh` |
| — | Blossom origin (`blossom.<domain>`) | `127.0.0.1:$BLOSSOM_PORT` (`19348`) | Strips `-Server` |
| — | GRASP origin (`git.<domain>`) | `127.0.0.1:$GRASP_PORT` (`19349`) | Blocks `/metrics*` (`404`), 50 MiB body limit, smart-HTTP CORS incl. `Git-Protocol` (`OPTIONS` `204`, deferred response headers, never `Access-Control-Allow-Credentials`) |

Public configs omit `bind 127.0.0.1 ::1`. Pass `--bind-loopback` **only** for local staging rehearsals.

```bash
# Render a production dedicated Caddyfile
bun scripts/deploy-caddy.ts \
  --mode dedicated \
  --site napplet.soy \
  --blossom blossom.napplet.soy \
  --grasp git.napplet.soy \
  --relay relay.napplet.soy \
  --output /tmp/Caddyfile.preview

# Render a shared-host fragment (no top-level global options block)
bun scripts/deploy-caddy.ts \
  --mode shared \
  --site napplet.soy \
  --blossom blossom.napplet.soy \
  --grasp git.napplet.soy \
  --web-port 3040 \
  --output /tmp/napplet-fragment.Caddyfile

# Validate with Caddy before touching any live config
caddy validate --config /tmp/Caddyfile.preview --adapter caddyfile
```

---

## 3. Local Staging Rehearsal

Before a production cutover, rehearse the split stack completely on loopback:

1. Generate a loopback-only rehearsal Caddyfile:
   ```bash
   bun scripts/deploy-caddy.ts \
     --mode dedicated \
     --site http://127.0.0.1:8080 \
     --no-www \
     --blossom http://127.0.0.1:8081 \
     --grasp http://127.0.0.1:8082 \
     --bind-loopback \
     --auto-https-off \
     --output /tmp/rehearsal.Caddyfile
   caddy validate --config /tmp/rehearsal.Caddyfile --adapter caddyfile
   ```
2. Start `catalog-api` (`bun run catalog:start` on `127.0.0.1:19350`), stateless `napplet-web` (on `127.0.0.1:3000` with `SPACE_CATALOG_URL=http://127.0.0.1:19350`), and Caddy (`caddy run --config /tmp/rehearsal.Caddyfile --adapter caddyfile`).
3. Run the full loopback + edge smoke verifier:
   ```bash
   bun scripts/deploy-smoke.ts \
     --catalog-url http://127.0.0.1:19350 \
     --web-url http://127.0.0.1:3000 \
     --edge-url http://127.0.0.1:8080 \
     --allow-unconfigured-cvm
   ```
4. Verify all checks pass, including:
   - `catalog-api` `GET /api/health` (`service: "catalog-api"`, `contractVersion: 1`)
   - `napplet-web` `GET /api/health` (`service: "napplet-web"`, `stateless: true`, `catalog.status: "ok"`)
   - Direct loopback defense-in-depth (`GET /internal/ssr/contract` with spoofed `X-Forwarded-For` -> `403`)
   - Edge fail-closed `/internal/ssr/contract` -> `404`, `/api/admin` -> `401`, removed proxies (`/api/media`, `/api/resources`, `/api/relay-read`) -> `404`, and malformed `/%00` -> `400` with zero Bun debug HTML leak.

---

## 4. Production Cutover (`scripts/deploy-remote.sh`)

Run read-only preflight first on the target VPS:

```bash
bash scripts/deploy-preflight.sh
```

Ensure operator-only runtime secrets live in `/opt/napplet-space/shared/server.env` (chmod `600`, root/service readable, never placed in release archives).

### Combined or Independent Component Deploys

```bash
# Full split deploy (both soytec/napplet-services and soytec/napplet-soy)
sudo bash scripts/deploy-remote.sh \
  --component all \
  --release-id 20261130T150000Z \
  --services-archive /tmp/napplet-services.tar.gz \
  --web-archive /tmp/napplet-soy.tar.gz \
  --domain napplet.soy \
  --blossom-domain blossom.napplet.soy \
  --grasp-domain git.napplet.soy \
  --relay-domain relay.napplet.soy \
  --proxy-mode shared \
  --runtime-profile legacy-x64 \
  --web-port 3040 \
  --admin-pubkey <64-hex-admin-pubkey>

# Services-only deploy (leaves web release untouched)
sudo bash scripts/deploy-remote.sh \
  --component services \
  --services-archive /tmp/napplet-services.tar.gz \
  --domain napplet.soy \
  --proxy-mode shared \
  --runtime-profile legacy-x64 \
  --web-port 3040

# Web-only deploy (reuses active services release)
sudo bash scripts/deploy-remote.sh \
  --component web \
  --web-archive /tmp/napplet-soy.tar.gz \
  --domain napplet.soy \
  --proxy-mode shared \
  --runtime-profile legacy-x64 \
  --web-port 3040
```

What `deploy-remote.sh` guarantees on every run:
1. **CPU & Bun preflight**: enforces `scripts/deploy-cpu-check.sh` (`legacy-x64` pins Bun `1.3.8`) and executes a real JavaScriptCore sanity check.
2. **Pre-cutover verified backup**: calls `scripts/backup.sh` and verifies `SHA256SUMS` + `PRAGMA integrity_check` before modifying live symlinks.
3. **Candidate build & smoke**: builds in isolated versioned directories (`releases/{services,web}/<release-id>`) and runs `scripts/deploy-smoke.ts` against ephemeral candidate ports before cutting over.
4. **Validated Caddy swap**: renders the split Caddyfile via `scripts/deploy-caddy.ts`, validates with `caddy validate`, and preserves `shared/Caddyfile.previous` before reload.
5. **Post-cutover smoke & automatic rollback**: verifies live loopback + public edge via `scripts/deploy-smoke.ts`; any post-activation error triggers `scripts/rollback.sh` automatically.

---

## 5. Hot SQLite Backup & Verified Restore (`scripts/backup.sh`)

`scripts/backup.sh` safely snapshots all active SQLite databases (`catalog-index`, `catalog-discovery`, `community`, `blossom`, `studio-requests`, `studio-state` including per-owner DBs, `builder-cvm`, and `cvm`), plus `moderation/policy.json` and release/manifest metadata. It uses `sqlite3 .backup` when available and automatically falls back to `bun:sqlite` `VACUUM INTO` when system `sqlite3` is absent.

```bash
# Create a verified hot backup
sudo bash scripts/backup.sh \
  --state-dir /var/lib/napplet-space \
  --studio-dir /var/lib/napplet-studio/data \
  --deploy-root /opt/napplet-space \
  --out-dir /var/backups/napplet-space/manual-$(date -u +%Y%m%dT%H%M%SZ)

# Independently verify an existing backup (SHA256SUMS + backup-manifest.json + PRAGMA integrity_check)
sudo bash scripts/backup.sh --verify /var/backups/napplet-space/<backup-dir>

# Preview a restore without writing to disk
sudo bash scripts/backup.sh \
  --restore /var/backups/napplet-space/<backup-dir> \
  --target /var/lib/napplet-space \
  --studio-target /var/lib/napplet-studio/data \
  --dry-run

# Execute restore into a non-empty state directory (quiesce services first; --force required)
sudo bash scripts/backup.sh \
  --restore /var/backups/napplet-space/<backup-dir> \
  --target /var/lib/napplet-space \
  --studio-target /var/lib/napplet-studio/data \
  --force
```

`--restore` refuses to overwrite a non-empty `--target` without `--force`, always re-verifies the backup first, clears stale `-wal`/`-shm` sidecars before replacing each SQLite file, and runs `PRAGMA integrity_check` on every restored database.

---

## 6. Atomic Rollback (`scripts/rollback.sh`)

```bash
# Preview rolling back both components to their `previous` symlinks
sudo bash scripts/rollback.sh --root /opt/napplet-space --component all --dry-run

# Execute atomic rollback to `previous`
sudo bash scripts/rollback.sh \
  --root /opt/napplet-space \
  --state-dir /var/lib/napplet-space \
  --component all \
  --edge-url https://napplet.soy

# Roll back only `web` to a specific retained release ID
sudo bash scripts/rollback.sh \
  --root /opt/napplet-space \
  --component web \
  --to 20261130T120000Z \
  --edge-url https://napplet.soy
```

`rollback.sh` validates every target directory before mutating any symlink, switches `current`/`previous` symlinks atomically, validates `shared/Caddyfile.previous` with `caddy validate` before restoring/reloading Caddy, restarts the affected PM2/systemd services, and runs `scripts/deploy-smoke.ts`.

---

## 7. Syncing `soyLI` CLI Downloads

Mirror and verify an official `soytec/soyli` GitHub Release into `SPACE_CLI_DOWNLOAD_DIR/<version>/` (served by `catalog-api` at `/cli/download/<version>/<file>`):

```bash
sudo bash scripts/deploy-remote.sh \
  --sync-cli-downloads 0.36.0 \
  --cli-download-dir /opt/napplet-space/downloads/cli
```

This downloads `SHA256SUMS`, all four platform archives (`darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`), and their `.sha256` files into a staging directory, verifies every file against `SHA256SUMS` and each `.sha256` file, and swaps `<version>/` into place atomically.
