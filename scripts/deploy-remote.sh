#!/usr/bin/env bash
set -Eeuo pipefail

# Split-architecture VPS deployment orchestrator for:
#   - soytec/napplet-services (Catalog API, Hosted Studio, Indexer, Blossom, Relay, GRASP, CVM, Builder CVM)
#   - soytec/napplet-soy      (stateless TanStack Start web shell)
#   - soytec/soyli            (verified CLI download mirror via --sync-cli-downloads)
#
# Supports independent or combined deploys (--component all|services|web),
# atomic versioned release directories with current/previous symlinks,
# legacy-x64 CPU & Bun 1.3.8 preflight, pre-cutover hot SQLite backup,
# pre-cutover & post-cutover smoke checks, Caddyfile generation + validation
# before reload, and automatic rollback on failure.

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

COMPONENT="all"
RELEASE_ID=""
DEPLOY_ROOT="/opt/napplet-space"
STATE_DIR="/var/lib/napplet-space"
STUDIO_DIR=""
BACKUP_ROOT="/var/backups/napplet-space"
SERVICES_ARCHIVE=""
WEB_ARCHIVE=""
DOMAIN="napplet.soy"
BLOSSOM_DOMAIN=""
GRASP_DOMAIN=""
RELAY_DOMAIN=""
PROXY_MODE="dedicated"
RUNTIME_PROFILE="legacy-x64"
ADMIN_PUBKEY=""
WEB_PORT="3000"
CATALOG_PORT="19350"
STUDIO_PORT="19352"
RELAY_PORT="19347"
BLOSSOM_PORT="19348"
GRASP_PORT="19349"
SYNC_CLI_VERSION=""
CLI_DOWNLOAD_DIR=""
SOYLI_RELEASE_BASE_URL="https://github.com/soytec/soyli/releases/download"
EDGE_URL=""
ALLOW_UNCONFIGURED_CVM=0
SKIP_BACKUP=0
PRINT_RESOLVED_CONFIG=0
STUDIO_SOYLI_SOURCE=""
STUDIO_SOYLI_VERSION=""
SERVICE_USER="${NAPPLET_SERVICE_USER:-napplet}"
STUDIO_CONFIG="${NAPPLET_STUDIO_CONFIG:-/etc/napplet-space/studio.json}"
CADDY_FRAGMENT="${NAPPLET_CADDY_FRAGMENT:-/etc/napplet-space/Caddyfile}"
CVM_SERVICE_FILE="${NAPPLET_CVM_SERVICE_FILE:-/etc/systemd/system/napplet-cvm.service}"

usage() {
  cat <<'EOF'
Usage:
  scripts/deploy-remote.sh --component all|services|web [options]
  scripts/deploy-remote.sh --sync-cli-downloads <version> [--cli-download-dir <dir>]

Options:
  --component all|services|web    Component(s) to deploy (default: all)
  --release-id <id>               Release ID (default: UTC timestamp + pid)
  --root <deploy-root>            Deployment root (default: /opt/napplet-space)
  --state-dir <state-dir>         Persistent service state root (default: /var/lib/napplet-space)
  --studio-dir <dir>              Hosted Studio data dir for pre-cutover backup (default: /var/lib/napplet-studio/data if present)
  --backup-root <dir>             Backup output root (default: /var/backups/napplet-space)
  --services-archive <path>       Tarball of soytec/napplet-services release
  --web-archive <path>            Tarball of soytec/napplet-soy release
  --domain <domain>               Primary site domain (default: napplet.soy)
  --blossom-domain <domain>       Blossom domain (default: blossom.<domain>)
  --grasp-domain <domain>         GRASP domain (default: git.<domain>)
  --relay-domain <domain>         Optional dedicated relay domain
  --proxy-mode dedicated|shared   Caddy ownership mode (default: dedicated)
  --runtime-profile legacy-x64|standard  CPU/Bun runtime profile (default: legacy-x64)
  --admin-pubkey <64-hex>         Administrator Nostr pubkey (64 lowercase hex)
  --web-port <port>               Stateless web loopback port (default: 3000)
  --catalog-port <port>           Catalog API loopback port (default: 19350)
  --studio-port <port>            Hosted Studio loopback port (default: 19352)
  --relay-port <port>             Relay loopback port (default: 19347)
  --blossom-port <port>           Blossom loopback port (default: 19348)
  --grasp-port <port>             GRASP loopback port (default: 19349)
  --edge-url <url>                Override post-cutover edge smoke URL (default: https://<domain>)
  --allow-unconfigured-cvm        Accept 503 for /.well-known/napplet.json during smoke
  --skip-backup                   Skip pre-cutover backup (first-time virgin install only)
  --sync-cli-downloads <version>  Sync & verify soytec/soyli release tarballs via SHA256SUMS
  --cli-download-dir <dir>        CLI download mirror dir (default: <root>/downloads/cli)
  --soyli-release-base-url <url>  Base URL for soytec/soyli releases (default: GitHub Releases)
  --studio-soyli-source <dir>     Optional local soytec/soyli checkout for Hosted Studio bundle
  --studio-soyli-version <ver>    Pin Hosted Studio soyLI bundle version (default: deploy/manifest.json)
  --print-resolved-config         Print non-secret resolved config/guards as JSON and exit (read-only)
  -h, --help                      Show this help
EOF
}

DEPLOY_ERROR_TRAP_ARMED=0
IN_ERROR_HANDLER=0

die() {
  printf 'deploy-remote.sh error: %s\n' "$*" >&2
  if [[ "$IN_ERROR_HANDLER" -eq 0 && "$DEPLOY_ERROR_TRAP_ARMED" -eq 1 ]]; then
    on_deploy_error 1
  fi
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --component) COMPONENT="${2:?--component requires a value}"; shift 2 ;;
    --release-id) RELEASE_ID="${2:?--release-id requires a value}"; shift 2 ;;
    --root) DEPLOY_ROOT="${2:?--root requires a path}"; shift 2 ;;
    --state-dir) STATE_DIR="${2:?--state-dir requires a path}"; shift 2 ;;
    --studio-dir) STUDIO_DIR="${2:?--studio-dir requires a path}"; shift 2 ;;
    --backup-root) BACKUP_ROOT="${2:?--backup-root requires a path}"; shift 2 ;;
    --services-archive) SERVICES_ARCHIVE="${2:?--services-archive requires a path}"; shift 2 ;;
    --web-archive) WEB_ARCHIVE="${2:?--web-archive requires a path}"; shift 2 ;;
    --domain) DOMAIN="${2:?--domain requires a hostname}"; shift 2 ;;
    --blossom-domain) BLOSSOM_DOMAIN="${2:?--blossom-domain requires a hostname}"; shift 2 ;;
    --grasp-domain|--git-domain) GRASP_DOMAIN="${2:?--grasp-domain requires a hostname}"; shift 2 ;;
    --relay-domain) RELAY_DOMAIN="${2:?--relay-domain requires a hostname}"; shift 2 ;;
    --proxy-mode) PROXY_MODE="${2:?--proxy-mode requires dedicated|shared}"; shift 2 ;;
    --runtime-profile) RUNTIME_PROFILE="${2:?--runtime-profile requires legacy-x64|standard}"; shift 2 ;;
    --admin-pubkey) ADMIN_PUBKEY="${2:?--admin-pubkey requires 64 hex chars}"; shift 2 ;;
    --web-port) WEB_PORT="${2:?--web-port requires a port}"; shift 2 ;;
    --catalog-port) CATALOG_PORT="${2:?--catalog-port requires a port}"; shift 2 ;;
    --studio-port) STUDIO_PORT="${2:?--studio-port requires a port}"; shift 2 ;;
    --relay-port) RELAY_PORT="${2:?--relay-port requires a port}"; shift 2 ;;
    --blossom-port) BLOSSOM_PORT="${2:?--blossom-port requires a port}"; shift 2 ;;
    --grasp-port) GRASP_PORT="${2:?--grasp-port requires a port}"; shift 2 ;;
    --edge-url) EDGE_URL="${2:?--edge-url requires a URL}"; shift 2 ;;
    --allow-unconfigured-cvm) ALLOW_UNCONFIGURED_CVM=1; shift ;;
    --skip-backup) SKIP_BACKUP=1; shift ;;
    --sync-cli-downloads) SYNC_CLI_VERSION="${2:?--sync-cli-downloads requires a semver version}"; shift 2 ;;
    --cli-download-dir) CLI_DOWNLOAD_DIR="${2:?--cli-download-dir requires a path}"; shift 2 ;;
    --soyli-release-base-url) SOYLI_RELEASE_BASE_URL="${2:?--soyli-release-base-url requires a URL}"; shift 2 ;;
    --studio-soyli-source) STUDIO_SOYLI_SOURCE="${2:?--studio-soyli-source requires a directory}"; shift 2 ;;
    --studio-soyli-version) STUDIO_SOYLI_VERSION="${2:?--studio-soyli-version requires a version}"; shift 2 ;;
    --print-resolved-config) PRINT_RESOLVED_CONFIG=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown argument: $1" ;;
  esac
done

verify_sha256_file() {
  local dir=$1
  local checksum_file=$2
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$dir" && sha256sum -c "$checksum_file")
  elif command -v shasum >/dev/null 2>&1; then
    (cd "$dir" && shasum -a 256 -c "$checksum_file")
  else
    die "Neither sha256sum nor shasum is available to verify $checksum_file."
  fi
}

sync_cli_downloads() {
  local version=$1
  local dest_root=$2
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "Invalid CLI version \"$version\" (expected X.Y.Z)."
  local base_url="${SOYLI_RELEASE_BASE_URL%/}/soyli-v$version"
  local dest_dir="$dest_root/$version"
  mkdir -p "$dest_root"

  local staging
  staging=$(mktemp -d "$dest_root/.cli-sync-${version}-XXXXXX")
  cleanup_cli_sync() {
    if [[ -n "${staging:-}" && -d "$staging" ]]; then
      rm -rf "$staging"
    fi
  }
  trap cleanup_cli_sync EXIT

  local proto_opt="=https"
  case "$base_url" in
    http://127.0.0.1:*|http://localhost:*) proto_opt="=https,http" ;;
  esac

  curl -fsSL --proto "$proto_opt" --proto-redir "$proto_opt" --max-time 60 "$base_url/SHA256SUMS" -o "$staging/SHA256SUMS"

  local assets=(
    "soyli-darwin-arm64.tar.gz"
    "soyli-darwin-x64.tar.gz"
    "soyli-linux-arm64.tar.gz"
    "soyli-linux-x64.tar.gz"
  )
  : > "$staging/SHA256SUMS.selected"
  local asset matched_lines matched_count expected_line sha_file_line
  for asset in "${assets[@]}"; do
    curl -fsSL --proto "$proto_opt" --proto-redir "$proto_opt" --max-time 300 "$base_url/$asset" -o "$staging/$asset"
    curl -fsSL --proto "$proto_opt" --proto-redir "$proto_opt" --max-time 60 "$base_url/$asset.sha256" -o "$staging/$asset.sha256"

    # Require exactly one strict `<64-hex>  <asset>` entry in SHA256SUMS (mawk/gawk/BSD-awk portable).
    matched_lines=$(awk -v target="$asset" '
      length($0) == 66 + length(target) &&
      substr($0, 65, 2) == "  " &&
      substr($0, 67) == target &&
      substr($0, 1, 64) ~ /^[a-f0-9]+$/ { print }
    ' "$staging/SHA256SUMS")
    matched_count=$(printf '%s\n' "$matched_lines" | sed '/^$/d' | wc -l | tr -d '[:space:]')
    [[ "$matched_count" -eq 1 ]] || die "SHA256SUMS must contain exactly one strict entry for $asset (found $matched_count)."
    expected_line="$matched_lines"
    printf '%s\n' "$expected_line" >> "$staging/SHA256SUMS.selected"

    # Require per-archive .sha256 to match that exact `<64-hex>  <asset>` line (prevents filename swaps).
    sha_file_line=$(tr -d '\r' < "$staging/$asset.sha256" | sed '/^$/d')
    [[ "$sha_file_line" == "$expected_line" ]] || die "$asset.sha256 does not match SHA256SUMS entry for $asset."
  done

  # Verify tarballs against release SHA256SUMS AND verify per-archive .sha256 files match.
  verify_sha256_file "$staging" "SHA256SUMS.selected"
  for asset in "${assets[@]}"; do
    verify_sha256_file "$staging" "$asset.sha256"
  done
  rm -f "$staging/SHA256SUMS.selected"
  chmod 644 "$staging"/*
  chmod 755 "$staging"

  if [[ -d "$dest_dir" ]]; then
    local old_dir="${dest_dir}.old.$$"
    mv "$dest_dir" "$old_dir"
    mv "$staging" "$dest_dir"
    rm -rf "$old_dir"
  else
    mv "$staging" "$dest_dir"
  fi
  staging=""
  trap - EXIT
  printf 'Synced and verified soyLI %s CLI downloads into %s\n' "$version" "$dest_dir"
}

if [[ -z "$CLI_DOWNLOAD_DIR" ]]; then
  CLI_DOWNLOAD_DIR="${SPACE_CLI_DOWNLOAD_DIR:-$DEPLOY_ROOT/downloads/cli}"
fi

# Standalone CLI mirror sync mode when --sync-cli-downloads is passed without deploy archives
if [[ -n "$SYNC_CLI_VERSION" && -z "$SERVICES_ARCHIVE" && -z "$WEB_ARCHIVE" && -z "$ADMIN_PUBKEY" ]]; then
  sync_cli_downloads "$SYNC_CLI_VERSION" "$CLI_DOWNLOAD_DIR"
  exit 0
fi

# Validate deployment arguments
case "$COMPONENT" in
  all|services|web) ;;
  *) die "Invalid --component \"$COMPONENT\" (expected all, services, or web)." ;;
esac
case "$PROXY_MODE" in
  dedicated|shared) ;;
  *) die "Invalid --proxy-mode \"$PROXY_MODE\" (expected dedicated or shared)." ;;
esac
case "$RUNTIME_PROFILE" in
  legacy-x64|standard) ;;
  *) die "Invalid --runtime-profile \"$RUNTIME_PROFILE\" (expected legacy-x64 or standard)." ;;
esac

if [[ -z "$RELEASE_ID" ]]; then
  RELEASE_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
fi
[[ "$RELEASE_ID" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]] || die "Invalid --release-id \"$RELEASE_ID\"."

validate_port() {
  local label=$1 val=$2 max_port=${3:-65534}
  [[ "$val" =~ ^[0-9]{4,5}$ && "$val" -ge 1024 && "$val" -le "$max_port" ]] || die "Invalid $label port: $val (expected 1024..$max_port)"
}
validate_port "web" "$WEB_PORT" 65534
validate_port "catalog" "$CATALOG_PORT" 65435
validate_port "studio" "$STUDIO_PORT" 65535
validate_port "relay" "$RELAY_PORT" 65535
validate_port "blossom" "$BLOSSOM_PORT" 65535
validate_port "grasp" "$GRASP_PORT" 65535

[[ "$DOMAIN" =~ ^[a-z0-9][a-z0-9.-]+\.[a-z]{2,63}$ ]] || die "Invalid --domain: $DOMAIN"
if [[ -z "$BLOSSOM_DOMAIN" ]]; then BLOSSOM_DOMAIN="blossom.$DOMAIN"; fi
if [[ -z "$GRASP_DOMAIN" ]]; then GRASP_DOMAIN="git.$DOMAIN"; fi
[[ "$BLOSSOM_DOMAIN" =~ ^[a-z0-9][a-z0-9.-]+\.[a-z]{2,63}$ && "$BLOSSOM_DOMAIN" != "$DOMAIN" ]] || die "Invalid --blossom-domain: $BLOSSOM_DOMAIN"
[[ "$GRASP_DOMAIN" =~ ^[a-z0-9][a-z0-9.-]+\.[a-z]{2,63}$ && "$GRASP_DOMAIN" != "$DOMAIN" && "$GRASP_DOMAIN" != "$BLOSSOM_DOMAIN" ]] || die "Invalid --grasp-domain: $GRASP_DOMAIN"
if [[ -n "$ADMIN_PUBKEY" ]]; then
  [[ "$ADMIN_PUBKEY" =~ ^[a-f0-9]{64}$ ]] || die "Invalid --admin-pubkey (expected 64 lowercase hex chars)."
fi

# Load operator runtime configuration from shared/server.env (outside uploaded archives).
if [[ -f "$DEPLOY_ROOT/shared/server.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$DEPLOY_ROOT/shared/server.env"
  set +a
fi

# Preserve persisted CVM/TURN/dynamic settings from shared/cvm.env when not already set in server.env.
if [[ -f "$DEPLOY_ROOT/shared/cvm.env" && ! -L "$DEPLOY_ROOT/shared/cvm.env" ]]; then
  cvm_env_exports=$(python3 - "$DEPLOY_ROOT/shared/cvm.env" <<'PY'
import os, shlex, sys
allowed = {
    'SPACE_CVM_KEY_PATH',
    'SPACE_CVM_DATA_PATH',
    'SPACE_CVM_RELAYS',
    'SPACE_CVM_PUBLIC_RELAYS',
    'SPACE_CVM_ANNOUNCE',
    'SPACE_CVM_MAX_PEERS',
    'SPACE_TURN_URLS',
    'SPACE_TURN_SECRET_PATH',
    'SPACE_TURN_RELAY_ONLY',
    'SPACE_DYNAMIC_ENABLED',
    'SPACE_DYNAMIC_CREATORS',
    'SPACE_DYNAMIC_SOURCE_ORIGINS',
    'SPACE_MODERATION_FILE',
}
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    for raw in f:
        line = raw.strip()
        if not line or line.startswith('#') or '=' not in line:
            continue
        key, val = line.split('=', 1)
        key = key.strip()
        if key not in allowed:
            continue
        if os.environ.get(key):
            continue
        val = val.strip()
        try:
            parts = shlex.split(val)
            parsed = parts[0] if len(parts) == 1 else val.strip(chr(34) + chr(39))
        except ValueError:
            parsed = val.strip(chr(34) + chr(39))
        if parsed != '':
            print(f'export {key}={shlex.quote(parsed)}')
PY
  )
  if [[ -n "$cvm_env_exports" ]]; then
    eval "$cvm_env_exports"
  fi
fi

# Blocker #4: Automatically fall back to persisted shared/admin-pubkeys when --admin-pubkey is omitted.
if [[ -n "$ADMIN_PUBKEY" ]]; then
  export SPACE_ADMIN_PUBKEYS="${SPACE_ADMIN_PUBKEYS:-$ADMIN_PUBKEY}"
elif [[ -z "${SPACE_ADMIN_PUBKEYS:-}" && -f "$DEPLOY_ROOT/shared/admin-pubkeys" && ! -L "$DEPLOY_ROOT/shared/admin-pubkeys" ]]; then
  SPACE_ADMIN_PUBKEYS=$(tr -d '\r\n' < "$DEPLOY_ROOT/shared/admin-pubkeys")
  export SPACE_ADMIN_PUBKEYS
fi

# HIGH #5: Never silently drop an existing dedicated relay.<domain> vhost (e.g. wss://relay.napplet.soy).
# Auto-inherit SPACE_RELAY_DOMAIN from shared/runtime.env or existing Caddyfile when --relay-domain is omitted.
RELAY_DOMAIN_SOURCE="cli"
if [[ -z "$RELAY_DOMAIN" ]]; then
  RELAY_DOMAIN_SOURCE="none"
  if [[ -f "$DEPLOY_ROOT/shared/runtime.env" && ! -L "$DEPLOY_ROOT/shared/runtime.env" ]]; then
    persisted_relay=$(python3 - "$DEPLOY_ROOT/shared/runtime.env" <<'PY'
import shlex, sys
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    for raw in f:
        line = raw.strip()
        if not line or line.startswith('#') or '=' not in line:
            continue
        key, val = line.split('=', 1)
        if key.strip() != 'SPACE_RELAY_DOMAIN':
            continue
        val = val.strip()
        try:
            parts = shlex.split(val)
            parsed = parts[0] if len(parts) == 1 else val.strip(chr(34) + chr(39))
        except ValueError:
            parsed = val.strip(chr(34) + chr(39))
        if parsed:
            print(parsed)
        break
PY
    )
    if [[ -n "$persisted_relay" ]]; then
      RELAY_DOMAIN="$persisted_relay"
      RELAY_DOMAIN_SOURCE="runtime.env"
      printf 'Inherited --relay-domain %s from %s/shared/runtime.env.\n' "$RELAY_DOMAIN" "$DEPLOY_ROOT" >&2
    fi
  fi
  if [[ -z "$RELAY_DOMAIN" && -f "$CADDY_FRAGMENT" && ! -L "$CADDY_FRAGMENT" ]]; then
    detected_relay=$(python3 - "$CADDY_FRAGMENT" "$DOMAIN" "$BLOSSOM_DOMAIN" "$GRASP_DOMAIN" "$RELAY_PORT" <<'PY'
import re, sys

caddy_path, domain, blossom, grasp, relay_port = sys.argv[1:6]
known = {domain, domain if domain.startswith('www.') else 'www.' + domain, blossom, grasp}
expected_relay = 'relay.' + domain
host_re = re.compile(r'^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$')
proxy_re = re.compile(r'reverse_proxy\s+127\.0\.0\.1:' + re.escape(relay_port) + r'\b')

with open(caddy_path, 'r', encoding='utf-8') as f:
    lines = f.read().splitlines()

depth = 0
current_host = None
current_body = []
blocks = []
for raw in lines:
    line = re.sub(r'#.*$', '', raw).strip()
    if not line:
        continue
    if depth == 0:
        m = re.match(r'^([a-z0-9.-]+)\s*\{$', line)
        if m:
            current_host = m.group(1)
            current_body = []
            depth = 1
            continue
        if '{' in line:
            depth += line.count('{') - line.count('}')
        continue
    depth += line.count('{') - line.count('}')
    if depth <= 0:
        if current_host:
            blocks.append((current_host, '\n'.join(current_body)))
        current_host = None
        current_body = []
        depth = 0
    elif current_host:
        current_body.append(line)

candidates = []
for host, body in blocks:
    if host in known or not host_re.match(host):
        continue
    if host == expected_relay or proxy_re.search(body):
        candidates.append(host)

if len(candidates) > 1:
    sys.stderr.write(
        'Multiple dedicated relay domains detected in existing Caddyfile ('
        + ', '.join(candidates)
        + '). Pass --relay-domain explicitly.\n'
    )
    sys.exit(2)
if len(candidates) == 1:
    print(candidates[0])
PY
    ) || die "Failed inspecting existing Caddyfile ($CADDY_FRAGMENT) for dedicated relay domain."
    if [[ -n "$detected_relay" ]]; then
      RELAY_DOMAIN="$detected_relay"
      RELAY_DOMAIN_SOURCE="caddyfile"
      printf 'Auto-inherited --relay-domain %s from existing %s so wss://%s is not dropped.\n' "$RELAY_DOMAIN" "$CADDY_FRAGMENT" "$RELAY_DOMAIN" >&2
    fi
  fi
fi

if [[ -n "$RELAY_DOMAIN" ]]; then
  [[ "$RELAY_DOMAIN" =~ ^[a-z0-9][a-z0-9.-]+\.[a-z]{2,63}$ && "$RELAY_DOMAIN" != "$DOMAIN" && "$RELAY_DOMAIN" != "www.$DOMAIN" && "$RELAY_DOMAIN" != "$BLOSSOM_DOMAIN" && "$RELAY_DOMAIN" != "$GRASP_DOMAIN" ]] || die "Invalid --relay-domain: $RELAY_DOMAIN"
fi

# Determine whether CVM runs under systemd (napplet-cvm.service + dynamic backends/cvm.env) vs PM2.
CVM_USE_SYSTEMD=0
if [[ "${SPACE_DYNAMIC_ENABLED:-0}" == "1" ]]; then
  CVM_USE_SYSTEMD=1
elif [[ -f "$CVM_SERVICE_FILE" ]]; then
  CVM_USE_SYSTEMD=1
elif command -v systemctl >/dev/null 2>&1 && { systemctl is-enabled --quiet napplet-cvm.service 2>/dev/null || systemctl is-active --quiet napplet-cvm.service 2>/dev/null; }; then
  CVM_USE_SYSTEMD=1
elif [[ -f "$DEPLOY_ROOT/shared/cvm.env" ]]; then
  CVM_USE_SYSTEMD=1
fi

export SPACE_SITE_ORIGIN="https://$DOMAIN"
export SPACE_BLOSSOM_ORIGIN="https://$BLOSSOM_DOMAIN"
export SPACE_CLI_DOWNLOAD_DIR="$CLI_DOWNLOAD_DIR"
export SPACE_MODERATION_FILE="${SPACE_MODERATION_FILE:-$STATE_DIR/moderation/policy.json}"
export SPACE_INDEX_DIR="${SPACE_INDEX_DIR:-$STATE_DIR/index}"
export SPACE_COMMUNITY_DIR="${SPACE_COMMUNITY_DIR:-$STATE_DIR/community}"
export SPACE_CATALOG_HOST="127.0.0.1"
export SPACE_CATALOG_PORT="$CATALOG_PORT"
export SPACE_CATALOG_URL="http://127.0.0.1:$CATALOG_PORT"
export SPACE_PUBLICDEV=0
export SPACE_PUBLICDEV_DIR=""
export SPACE_INDEX_LOCAL_BLOSSOM="${SPACE_INDEX_LOCAL_BLOSSOM:-}"
export SPACE_DYNAMIC_ENABLED="${SPACE_DYNAMIC_ENABLED:-0}"
export SPACE_DYNAMIC_CREATORS="${SPACE_DYNAMIC_CREATORS:-}"
export SPACE_DYNAMIC_SOURCE_ORIGINS="${SPACE_DYNAMIC_SOURCE_ORIGINS:-}"
export SPACE_ARTIFACT_DIR="${SPACE_ARTIFACT_DIR:-}"
export SPACE_CVM_MAX_PEERS="${SPACE_CVM_MAX_PEERS:-8}"
export SPACE_TURN_URLS="${SPACE_TURN_URLS:-}"
export SPACE_TURN_SECRET_PATH="${SPACE_TURN_SECRET_PATH:-}"
export SPACE_TURN_RELAY_ONLY="${SPACE_TURN_RELAY_ONLY:-0}"

if [[ "$PRINT_RESOLVED_CONFIG" -eq 1 ]]; then
  DEPLOY_PRINT_DOMAIN="$DOMAIN" \
  DEPLOY_PRINT_BLOSSOM="$BLOSSOM_DOMAIN" \
  DEPLOY_PRINT_GRASP="$GRASP_DOMAIN" \
  DEPLOY_PRINT_RELAY="$RELAY_DOMAIN" \
  DEPLOY_PRINT_RELAY_SOURCE="$RELAY_DOMAIN_SOURCE" \
  DEPLOY_PRINT_PROFILE="$RUNTIME_PROFILE" \
  DEPLOY_PRINT_CVM_SYSTEMD="$CVM_USE_SYSTEMD" \
  python3 - <<'PY'
import json, os
print(json.dumps({
    'domain': os.environ.get('DEPLOY_PRINT_DOMAIN', ''),
    'blossomDomain': os.environ.get('DEPLOY_PRINT_BLOSSOM', ''),
    'graspDomain': os.environ.get('DEPLOY_PRINT_GRASP', ''),
    'relayDomain': os.environ.get('DEPLOY_PRINT_RELAY', ''),
    'relayDomainSource': os.environ.get('DEPLOY_PRINT_RELAY_SOURCE', ''),
    'runtimeProfile': os.environ.get('DEPLOY_PRINT_PROFILE', ''),
    'cvmUseSystemd': os.environ.get('DEPLOY_PRINT_CVM_SYSTEMD', '0') == '1',
    'adminPubkeys': os.environ.get('SPACE_ADMIN_PUBKEYS', ''),
    'dynamicEnabled': os.environ.get('SPACE_DYNAMIC_ENABLED', '0'),
    'dynamicCreators': os.environ.get('SPACE_DYNAMIC_CREATORS', ''),
    'dynamicSourceOrigins': os.environ.get('SPACE_DYNAMIC_SOURCE_ORIGINS', ''),
    'indexLocalBlossom': os.environ.get('SPACE_INDEX_LOCAL_BLOSSOM', ''),
    'artifactDir': os.environ.get('SPACE_ARTIFACT_DIR', ''),
    'moderationFile': os.environ.get('SPACE_MODERATION_FILE', ''),
    'turnUrls': os.environ.get('SPACE_TURN_URLS', ''),
    'turnSecretPath': os.environ.get('SPACE_TURN_SECRET_PATH', ''),
    'turnRelayOnly': os.environ.get('SPACE_TURN_RELAY_ONLY', '0'),
}, indent=2))
PY
  exit 0
fi

DEPLOY_SERVICES=0
DEPLOY_WEB=0
if [[ "$COMPONENT" == "all" || "$COMPONENT" == "services" ]]; then
  DEPLOY_SERVICES=1
  [[ -n "$SERVICES_ARCHIVE" && -f "$SERVICES_ARCHIVE" ]] || die "--services-archive is required for component=$COMPONENT"
fi
if [[ "$COMPONENT" == "all" || "$COMPONENT" == "web" ]]; then
  DEPLOY_WEB=1
  [[ -n "$WEB_ARCHIVE" && -f "$WEB_ARCHIVE" ]] || die "--web-archive is required for component=$COMPONENT"
fi

# Host and CPU/Bun preflight (strictly fail-closed before any host mutation)
[[ $EUID -eq 0 ]] || die "Root or passwordless sudo is required."
if ! declare -F napplet_check_cpu >/dev/null 2>&1; then
  # shellcheck disable=SC1091
  source "$SCRIPT_DIR/deploy-cpu-check.sh"
fi
napplet_check_cpu "$(uname -s)" "$(uname -m)" /proc/cpuinfo "$RUNTIME_PROFILE"
command -v apt-get >/dev/null 2>&1 || die "This script supports Debian/Ubuntu VPS hosts."
[[ -d /run/systemd/system ]] || die "A running systemd host is required."
command -v ss >/dev/null 2>&1 || die "Preflight needs ss (iproute2); no changes made."

exec 9>/var/lock/napplet-space-deploy.lock
flock -n 9 || die "Another napplet deployment is already running."

# Preserve existing listeners and shared Caddy ownership before installing anything.
if [[ "$PROXY_MODE" == "shared" ]]; then
  [[ -x /usr/bin/caddy && -f /etc/caddy/Caddyfile && ! -L /etc/caddy/Caddyfile ]] || die "Shared mode requires stock /usr/bin/caddy and /etc/caddy/Caddyfile."
  systemctl is-active --quiet caddy || die "Shared host caddy.service is not active."
  systemctl show caddy -p ExecStart --value | grep -Fq '/usr/bin/caddy run --environ --config /etc/caddy/Caddyfile' || die "Unexpected shared Caddy ExecStart."
  [[ -z "$(systemctl show caddy -p DropInPaths --value)" ]] || die "Inspect custom Caddy unit overrides before using shared mode."
  # Confirm none of our requested hostnames already belong to another site on the shared host.
  host_check="/etc/caddy/.napplet-host-preflight-$$"
  sed '\|^import /etc/napplet-space/Caddyfile$|d' /etc/caddy/Caddyfile > "$host_check"
  chmod 644 "$host_check"
  check_hosts=("$DOMAIN" "www.$DOMAIN" "$BLOSSOM_DOMAIN" "$GRASP_DOMAIN")
  [[ -z "$RELAY_DOMAIN" ]] || check_hosts+=("$RELAY_DOMAIN")
  if ! /usr/bin/caddy adapt --config "$host_check" --adapter caddyfile 2>/dev/null | python3 -c '
import json, sys
names = set(sys.argv[1:])
found = set()
def walk(x):
  if isinstance(x, dict):
    for k, v in x.items():
      if k == "host" and isinstance(v, list):
        found.update(names.intersection(v))
      walk(v)
  elif isinstance(x, list):
    for v in x:
      walk(v)
walk(json.load(sys.stdin))
if found:
  sys.exit("Requested hostname(s) already belong to existing Caddy config: " + ", ".join(sorted(found)))
' "${check_hosts[@]}"; then
    rm -f "$host_check"
    exit 1
  fi
  rm -f "$host_check"
elif [[ -n "$(ss -H -ltn '( sport = :80 or sport = :443 )')" ]]; then
  if ! systemctl is-active --quiet napplet-space-caddy || [[ ! -f /etc/napplet-space/Caddyfile ]]; then
    die "An existing service owns ports 80/443. Use --proxy-mode shared after inspecting Caddy."
  fi
fi

if [[ -f "$DEPLOY_ROOT/shared/deploy-profile" ]]; then
  existing_profile=$(cat "$DEPLOY_ROOT/shared/deploy-profile")
  if [[ "$existing_profile" != "$PROXY_MODE:$WEB_PORT:$CATALOG_PORT" && "$existing_profile" != "$PROXY_MODE:$WEB_PORT" ]]; then
    die "Existing deploy profile ($existing_profile) differs from requested ($PROXY_MODE:$WEB_PORT:$CATALOG_PORT)."
  fi
fi

# Pinned toolchains (legacy-x64 pins Bun 1.3.8 per deploy/manifest.json)
BUN_VERSION="1.3.11"
if [[ "$RUNTIME_PROFILE" == "legacy-x64" ]]; then
  BUN_VERSION="1.3.8"
fi
CADDY_VERSION="2.10.2"
PM2_VERSION="7.0.4"
GO_VERSION="1.25.0"
RUST_VERSION="1.97.1"

BUN_BIN="$DEPLOY_ROOT/tools/bun$BUN_VERSION/bin/bun"
GO_ROOT="$DEPLOY_ROOT/tools/go$GO_VERSION"
RUST_ROOT="$DEPLOY_ROOT/tools/rust$RUST_VERSION"
PM2_BIN="$DEPLOY_ROOT/tools/node_modules/pm2/bin/pm2"

export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
packages=(ca-certificates curl unzip tar xz-utils build-essential git pkg-config libssl-dev)
if [[ "$RUNTIME_PROFILE" == "legacy-x64" ]]; then
  packages+=(meson ninja-build libglib2.0-dev libexpat1-dev libjpeg-dev libpng-dev libwebp-dev libexif-dev liblcms2-dev)
fi
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  packages+=(nodejs npm)
fi
missing=()
for pkg in "${packages[@]}"; do
  [[ "$(dpkg-query -W -f '${Status}' "$pkg" 2>/dev/null || true)" == 'install ok installed' ]] || missing+=("$pkg")
done
if [[ ${#missing[@]} -gt 0 ]]; then
  apt-get update -qq
  apt-get install -y -qq --no-upgrade "${missing[@]}"
fi

id "$SERVICE_USER" >/dev/null 2>&1 || useradd --system --create-home --home-dir "$STATE_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
install -d -m 755 \
  "$DEPLOY_ROOT/bin" \
  "$DEPLOY_ROOT/tools" \
  "$DEPLOY_ROOT/releases/services" \
  "$DEPLOY_ROOT/releases/web" \
  "$DEPLOY_ROOT/shared" \
  "$CLI_DOWNLOAD_DIR" \
  /etc/napplet-space
if [[ "$RUNTIME_PROFILE" == "legacy-x64" ]]; then
  install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 755 "$DEPLOY_ROOT/tools/legacy-images"
fi
install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 750 \
  "$STATE_DIR/pm2" \
  "$STATE_DIR/caddy" \
  "$STATE_DIR/relay" \
  "$STATE_DIR/blossom" \
  "$STATE_DIR/grasp" \
  "$STATE_DIR/index" \
  "$STATE_DIR/moderation" \
  "$STATE_DIR/community" \
  "$STATE_DIR/cvm" \
  "$STATE_DIR/builder-cvm"

case "$(uname -m)" in
  x86_64)
    RUST_TARGET=x86_64-unknown-linux-gnu
    RUST_SHA=88f28fa9af20594179f85d6df67078dfd6fa93e2f6da5e1e9b0ac4997988ca4f
    BUN_ASSET=bun-linux-x64-baseline.zip
    CADDY_ARCH=amd64
    GO_SHA=2852af0cb20a13139b3448992e69b868e50ed0f8a1e5940ee1de9e19a123b613
    ;;
  aarch64|arm64)
    RUST_TARGET=aarch64-unknown-linux-gnu
    RUST_SHA=9a7a2c336b4787f1b72f6bab7c35d5b7af2fd03cbd39b4fc721466a70d402a7d
    BUN_ASSET=bun-linux-aarch64.zip
    CADDY_ARCH=arm64
    GO_SHA=05de75d6994a2783699815ee553bd5a9327d8b79991de36e38b66862782f54ae
    ;;
  *)
    die "Supported VPS architectures: x86_64 and arm64."
    ;;
esac

TOOL_STAGING=$(mktemp -d)
cleanup_tools() {
  [[ -z "${TOOL_STAGING:-}" || ! -d "$TOOL_STAGING" ]] || rm -rf "$TOOL_STAGING"
}
trap cleanup_tools EXIT

if [[ ! -x "$BUN_BIN" ]] || [[ "$("$BUN_BIN" --version)" != "$BUN_VERSION" ]]; then
  curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/$BUN_ASSET" -o "$TOOL_STAGING/$BUN_ASSET"
  curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/SHASUMS256.txt" -o "$TOOL_STAGING/bun-checksums"
  (
    cd "$TOOL_STAGING"
    awk -v asset="$BUN_ASSET" '$2 == asset {print}' bun-checksums > bun-selected
    test -s bun-selected
    sha256sum -c bun-selected
    unzip -q "$BUN_ASSET"
  )
  install -d -m 755 "$(dirname "$BUN_BIN")"
  install -m 755 "$TOOL_STAGING/${BUN_ASSET%.zip}/bun" "$BUN_BIN"
fi

# Verify JavaScriptCore actually initializes on this CPU (not just --version).
systemd-run --quiet --wait --pipe --collect \
  --unit="napplet-runtime-$RELEASE_ID" \
  -p MemoryMax=768M -p MemorySwapMax=0 -p CPUQuota=100% -p RuntimeMaxSec=15s -p TimeoutStopSec=2s -p LimitCORE=0 \
  -p User="$SERVICE_USER" -p WorkingDirectory="$STATE_DIR" -- \
  "$BUN_BIN" -e 'console.log("Bun runtime ready:", Bun.version)'

if [[ "$PROXY_MODE" == "dedicated" ]]; then
  CADDY_BIN="$DEPLOY_ROOT/bin/caddy"
  CADDY_ASSET="caddy_${CADDY_VERSION}_linux_${CADDY_ARCH}.tar.gz"
  if [[ ! -x "$CADDY_BIN" ]] || [[ "$("$CADDY_BIN" version)" != "v$CADDY_VERSION "* ]]; then
    curl -fsSL "https://github.com/caddyserver/caddy/releases/download/v$CADDY_VERSION/$CADDY_ASSET" -o "$TOOL_STAGING/$CADDY_ASSET"
    curl -fsSL "https://github.com/caddyserver/caddy/releases/download/v$CADDY_VERSION/caddy_${CADDY_VERSION}_checksums.txt" -o "$TOOL_STAGING/caddy-checksums"
    (
      cd "$TOOL_STAGING"
      awk -v asset="$CADDY_ASSET" '$2 == asset {print}' caddy-checksums > caddy-selected
      test -s caddy-selected
      sha512sum -c caddy-selected
      tar -xzf "$CADDY_ASSET" caddy
    )
    install -m 755 "$TOOL_STAGING/caddy" "$CADDY_BIN"
  fi
else
  CADDY_BIN=/usr/bin/caddy
fi

if [[ "$DEPLOY_SERVICES" -eq 1 ]]; then
  if [[ ! -x "$GO_ROOT/go/bin/go" ]] || [[ "$("$GO_ROOT/go/bin/go" version)" != "go version go$GO_VERSION "* ]]; then
    GO_ASSET="go$GO_VERSION.linux-$CADDY_ARCH.tar.gz"
    curl -fsSL "https://go.dev/dl/$GO_ASSET" -o "$TOOL_STAGING/$GO_ASSET"
    (cd "$TOOL_STAGING"; printf '%s  %s\n' "$GO_SHA" "$GO_ASSET" | sha256sum -c -)
    install -d "$GO_ROOT"
    tar -xzf "$TOOL_STAGING/$GO_ASSET" -C "$GO_ROOT"
  fi
  if [[ ! -x "$RUST_ROOT/bin/rustc" ]] || [[ "$("$RUST_ROOT/bin/rustc" --version)" != "rustc $RUST_VERSION "* ]]; then
    RUST_ASSET="rust-$RUST_VERSION-$RUST_TARGET.tar.xz"
    curl -fsSL "https://static.rust-lang.org/dist/$RUST_ASSET" -o "$TOOL_STAGING/$RUST_ASSET"
    (cd "$TOOL_STAGING"; printf '%s  %s\n' "$RUST_SHA" "$RUST_ASSET" | sha256sum -c -; tar -xJf "$RUST_ASSET")
    "$TOOL_STAGING/${RUST_ASSET%.tar.xz}/install.sh" --prefix="$RUST_ROOT" --components="rustc,cargo,rust-std-$RUST_TARGET" --disable-ldconfig
  fi
fi

if [[ ! -f "$DEPLOY_ROOT/tools/node_modules/pm2/package.json" ]] || [[ "$(node -p "require('$DEPLOY_ROOT/tools/node_modules/pm2/package.json').version")" != "$PM2_VERSION" ]]; then
  npm install --prefix "$DEPLOY_ROOT/tools" --no-audit --no-fund "pm2@$PM2_VERSION"
fi

cleanup_tools
TOOL_STAGING=""
trap - EXIT

pm2_run() {
  runuser -u "$SERVICE_USER" -- env PM2_HOME="$STATE_DIR/pm2" PATH="$DEPLOY_ROOT/bin:/usr/sbin:/usr/bin:/sbin:/bin" node "$PM2_BIN" "$@"
}

atomic_symlink() {
  local target=$1
  local link_path=$2
  local tmp_link
  tmp_link="$(dirname "$link_path")/.$(basename "$link_path").next.$$"
  rm -f "$tmp_link"
  ln -s "$target" "$tmp_link"
  mv -Tf "$tmp_link" "$link_path"
}

# Persist public deployment admin pubkeys when configured (operator secrets stay in server.env).
if [[ -n "${SPACE_ADMIN_PUBKEYS:-}" ]]; then
  printf '%s\n' "$SPACE_ADMIN_PUBKEYS" > "$DEPLOY_ROOT/shared/admin-pubkeys"
  chmod 600 "$DEPLOY_ROOT/shared/admin-pubkeys"
fi

# Optional CLI mirror sync if --sync-cli-downloads was also requested.
if [[ -n "$SYNC_CLI_VERSION" ]]; then
  sync_cli_downloads "$SYNC_CLI_VERSION" "$CLI_DOWNLOAD_DIR"
fi

# Extract candidate versioned release directories.
SERVICES_RELEASE=""
WEB_RELEASE=""
ACTIVE_SERVICES_DIR=""
ACTIVE_WEB_DIR=""

if [[ "$DEPLOY_SERVICES" -eq 1 ]]; then
  SERVICES_RELEASE="$DEPLOY_ROOT/releases/services/$RELEASE_ID"
  [[ ! -e "$SERVICES_RELEASE" ]] || die "Services release directory already exists: $SERVICES_RELEASE"
  install -d -o "$SERVICE_USER" -g "$SERVICE_USER" "$SERVICES_RELEASE"
  tar -xzf "$SERVICES_ARCHIVE" -C "$SERVICES_RELEASE" --no-same-owner
  chown -R "$SERVICE_USER:$SERVICE_USER" "$SERVICES_RELEASE"
  install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 755 "$SERVICES_RELEASE/bin"
  ln -s "$BUN_BIN" "$SERVICES_RELEASE/bin/bun"
  printf '%s\n' "$RUNTIME_PROFILE" > "$SERVICES_RELEASE/runtime-profile"
  ACTIVE_SERVICES_DIR="$SERVICES_RELEASE"
else
  ACTIVE_SERVICES_DIR=$(readlink -f "$DEPLOY_ROOT/releases/services/current" 2>/dev/null || true)
  [[ -n "$ACTIVE_SERVICES_DIR" && -d "$ACTIVE_SERVICES_DIR" ]] || die "No active services release found; deploy services first or use --component all."
fi

if [[ "$DEPLOY_WEB" -eq 1 ]]; then
  WEB_RELEASE="$DEPLOY_ROOT/releases/web/$RELEASE_ID"
  [[ ! -e "$WEB_RELEASE" ]] || die "Web release directory already exists: $WEB_RELEASE"
  install -d -o "$SERVICE_USER" -g "$SERVICE_USER" "$WEB_RELEASE"
  tar -xzf "$WEB_ARCHIVE" -C "$WEB_RELEASE" --no-same-owner
  chown -R "$SERVICE_USER:$SERVICE_USER" "$WEB_RELEASE"
  install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 755 "$WEB_RELEASE/bin"
  ln -s "$BUN_BIN" "$WEB_RELEASE/bin/bun"
  printf '%s\n' "$RUNTIME_PROFILE" > "$WEB_RELEASE/runtime-profile"
  ACTIVE_WEB_DIR="$WEB_RELEASE"
else
  ACTIVE_WEB_DIR=$(readlink -f "$DEPLOY_ROOT/releases/web/current" 2>/dev/null || true)
fi

PREVIOUS_SERVICES=$("$BUN_BIN" "$ACTIVE_SERVICES_DIR/scripts/deploy-state.ts" previous "$DEPLOY_ROOT/releases/services/current")
PREVIOUS_WEB=$("$BUN_BIN" "$ACTIVE_SERVICES_DIR/scripts/deploy-state.ts" previous "$DEPLOY_ROOT/releases/web/current")
PREVIOUS_LEGACY_CURRENT=$("$BUN_BIN" "$ACTIVE_SERVICES_DIR/scripts/deploy-state.ts" previous "$DEPLOY_ROOT/current")

# Resolve Hosted Studio data dir for pre-cutover backups.
if [[ -z "$STUDIO_DIR" ]]; then
  if [[ "$STATE_DIR" == "/var/lib/napplet-space" && -d "/var/lib/napplet-studio/data" ]]; then
    STUDIO_DIR="/var/lib/napplet-studio/data"
  elif [[ -d "$STATE_DIR/studio" ]]; then
    STUDIO_DIR="$STATE_DIR/studio"
  fi
fi

# Pre-cutover verified hot SQLite backup before building/activating.
if [[ "$SKIP_BACKUP" -eq 0 ]]; then
  if [[ -n "$PREVIOUS_SERVICES" || -f "$STATE_DIR/index/catalog.sqlite" || -f "$STATE_DIR/community/community.sqlite" || ( -n "$STUDIO_DIR" && -d "$STUDIO_DIR" ) ]]; then
    pre_backup_dir="$BACKUP_ROOT/pre-deploy-$RELEASE_ID"
    backup_args=(
      --state-dir "$STATE_DIR"
      --deploy-root "$DEPLOY_ROOT"
      --out-dir "$pre_backup_dir"
      --bun-bin "$BUN_BIN"
    )
    if [[ -n "$STUDIO_DIR" ]]; then
      backup_args+=(--studio-dir "$STUDIO_DIR")
    fi
    bash "$ACTIVE_SERVICES_DIR/scripts/backup.sh" "${backup_args[@]}"
    bash "$ACTIVE_SERVICES_DIR/scripts/backup.sh" --verify "$pre_backup_dir" --bun-bin "$BUN_BIN"
  fi
fi

# Ensure unprivileged runuser invocations inherit a readable working directory
# (avoiding EACCES in posix_spawn when deploy-remote.sh is invoked from /root 0700).
if [[ -n "$STUDIO_SOYLI_SOURCE" && -d "$STUDIO_SOYLI_SOURCE" ]]; then
  STUDIO_SOYLI_SOURCE=$(cd "$STUDIO_SOYLI_SOURCE" && pwd)
fi
cd "$DEPLOY_ROOT"

# Build & verify services release.
STUDIO_SOYLI_BUNDLE=""
if [[ "$DEPLOY_SERVICES" -eq 1 ]]; then
  grasp_commit=$(node -p "require(process.argv[1]).commit" "$SERVICES_RELEASE/services/grasp/upstream.json")
  if [[ -f "$STATE_DIR/grasp/upstream.commit" && "$(cat "$STATE_DIR/grasp/upstream.commit")" != "$grasp_commit" ]]; then
    die "GRASP upstream pin changed. Migrate/restore GRASP state explicitly before deploying."
  fi

  systemd-run --scope --quiet --unit="napplet-services-build-$RELEASE_ID" \
    -p MemoryMax=3G -p CPUQuota=200% -p TasksMax=512 \
    runuser -u "$SERVICE_USER" -- env \
      -u SPACE_MODERATION_FILE -u SPACE_ADMIN_PUBKEYS \
      -u SPACE_DYNAMIC_CREATORS -u SPACE_DYNAMIC_ENABLED \
      -u SPACE_DYNAMIC_SOURCE_ORIGINS -u SPACE_DYNAMIC_BUNDLE_DIR \
      -u SPACE_INDEX_DIR -u SPACE_COMMUNITY_DIR \
      -u SPACE_INDEX_LOCAL_BLOSSOM -u SPACE_ARTIFACT_DIR \
      PATH="$SERVICES_RELEASE/bin:$RUST_ROOT/bin:$GO_ROOT/go/bin:$DEPLOY_ROOT/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
      GOMAXPROCS=2 GOFLAGS=-p=2 CARGO_BUILD_JOBS=2 \
      nice -n 10 bash -ec '
        cd "$1"
        "$2" install --frozen-lockfile
        if [[ "$3" == "legacy-x64" ]]; then
          bash scripts/legacy-images.sh "$1" "$4"
        fi
        "$2" run contracts:verify
        "$2" run typecheck
        "$2" run test:catalog
        "$2" scripts/relay.ts build "$1/bin/napplet-relay"
        "$2" scripts/blossom.ts build "$1/bin/blossom.js"
        "$2" scripts/grasp-build.ts "$1/bin/ngit-grasp"
      ' -- "$SERVICES_RELEASE" "$BUN_BIN" "$RUNTIME_PROFILE" "$DEPLOY_ROOT/tools/legacy-images"

  runuser -u "$SERVICE_USER" -- "$BUN_BIN" "$SERVICES_RELEASE/scripts/moderation-init.ts" "$SPACE_MODERATION_FILE"

  # Default bundled fixture artifact dir when operator has not overridden SPACE_ARTIFACT_DIR.
  export SPACE_ARTIFACT_DIR="${SPACE_ARTIFACT_DIR:-$SERVICES_RELEASE/packages/backend/data/artifacts}"

  # Resolve default discovery relays from @soytec/runtime without monolith packages/nostr file.
  if [[ -z "${SPACE_INDEX_RELAYS:-}" ]]; then
    default_relays=$(cd "$SERVICES_RELEASE" && "$BUN_BIN" -e 'import r from "@soytec/runtime/nostr/discovery-relays.json"; console.log(r.join(","));')
    export SPACE_INDEX_RELAYS="ws://127.0.0.1:$RELAY_PORT/relay,$default_relays"
  fi
  relay_public_hint="wss://${RELAY_DOMAIN:-$DOMAIN/relay}"
  export SPACE_INDEX_HINTS="${SPACE_INDEX_HINTS:-${SPACE_INDEX_RELAYS//ws:\/\/127.0.0.1:$RELAY_PORT\/relay/$relay_public_hint}}"

  export SPACE_CVM_KEY_PATH="${SPACE_CVM_KEY_PATH:-$STATE_DIR/cvm/identity}"
  export SPACE_CVM_DATA_PATH="${SPACE_CVM_DATA_PATH:-$STATE_DIR/cvm/boards.sqlite}"
  export SPACE_CVM_RELAYS="${SPACE_CVM_RELAYS:-ws://127.0.0.1:19351}"
  export SPACE_RELAY_CVM_BIND="${SPACE_RELAY_CVM_BIND:-127.0.0.1:19351}"
  export SPACE_CVM_PUBLIC_RELAYS="${SPACE_CVM_PUBLIC_RELAYS:-$relay_public_hint}"
  export SPACE_CVM_ANNOUNCE="${SPACE_CVM_ANNOUNCE:-1}"

  # Blocker #3: Build & preflight dynamic backend workers when enabled (reusing soy-bwrap in tools/).
  if [[ "${SPACE_DYNAMIC_ENABLED:-0}" == "1" ]]; then
    [[ -n "${SPACE_DYNAMIC_CREATORS:-}" && -n "${SPACE_DYNAMIC_SOURCE_ORIGINS:-}" ]] || \
      die "Dynamic backends require SPACE_DYNAMIC_CREATORS and SPACE_DYNAMIC_SOURCE_ORIGINS in shared/server.env or shared/cvm.env."
    bash "$SERVICES_RELEASE/scripts/backend-sandbox-install.sh" "$DEPLOY_ROOT"
    runuser -u "$SERVICE_USER" -- "$BUN_BIN" "$SERVICES_RELEASE/scripts/backend-workers.ts" "$SERVICES_RELEASE/bin/backend-workers"
    touch "$SERVICES_RELEASE/dynamic-backends-enabled"
    export SPACE_DYNAMIC_BUNDLE_DIR="$SERVICES_RELEASE/bin/backend-workers"
    systemd-run --quiet --wait --pipe --collect \
      --unit="napplet-backend-preflight-$RELEASE_ID" \
      -p User="$SERVICE_USER" -p MemoryMax=1G -p MemorySwapMax=0 -p TasksMax=128 -p CPUQuota=200% \
      -p Delegate=yes -p DelegateSubgroup=supervisor -p OOMPolicy=continue -p RuntimeMaxSec=30s \
      -p NoNewPrivileges=yes -p PrivateTmp=yes -p ProtectHome=yes -p ProtectSystem=strict \
      -p "ReadWritePaths=/sys/fs/cgroup/system.slice/napplet-backend-preflight-$RELEASE_ID.service" -- \
      "$BUN_BIN" "$SERVICES_RELEASE/scripts/backend-preflight.ts" "$SPACE_DYNAMIC_BUNDLE_DIR"
  fi

  SPACE_CVM_PUBKEY=$(runuser -u "$SERVICE_USER" -- env SPACE_CVM_KEY_PATH="$SPACE_CVM_KEY_PATH" "$BUN_BIN" "$SERVICES_RELEASE/apps/cvm/src/index.ts" --identity)
  export SPACE_CVM_PUBKEY

  # Preserve or configure managed TURN when active or explicitly enabled.
  turn_mode="${SPACE_MANAGED_TURN:-auto}"
  if [[ "$turn_mode" == "1" ]] || { [[ "$turn_mode" == "auto" ]] && { systemctl is-active --quiet napplet-turn.service 2>/dev/null || [[ -f "$STATE_DIR/cvm/turn-secret" ]]; }; }; then
    if [[ "$turn_mode" == "1" || -f /etc/napplet-turn/turnserver.conf ]]; then
      bash "$SERVICES_RELEASE/scripts/turn-setup.sh" "$DOMAIN" "$STATE_DIR" "$SERVICE_USER"
    fi
    export SPACE_TURN_SECRET_PATH="${SPACE_TURN_SECRET_PATH:-$STATE_DIR/cvm/turn-secret}"
    export SPACE_TURN_URLS="${SPACE_TURN_URLS:-turn:$DOMAIN:3478?transport=udp,turn:$DOMAIN:3478?transport=tcp}"
  fi

  # Blocker #2: When Hosted Studio is configured, build/verify a Bun-compatible pinned soyLI JS bundle
  # under $DEPLOY_ROOT/tools/soyli/<version>/ readable by napplet-studio BEFORE activation.
  if [[ -f "$STUDIO_CONFIG" && -f "$SERVICES_RELEASE/apps/studio/hosting/main.ts" ]]; then
    if [[ -z "$STUDIO_SOYLI_VERSION" ]]; then
      STUDIO_SOYLI_VERSION=$(node -p "require(process.argv[1]).components.soyli.version" "$SERVICES_RELEASE/deploy/manifest.json")
    fi
    install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 755 "$DEPLOY_ROOT/tools/soyli"
    studio_soyli_dir="$DEPLOY_ROOT/tools/soyli/$STUDIO_SOYLI_VERSION"
    STUDIO_SOYLI_BUNDLE="$studio_soyli_dir/soyli.js"
    studio_soyli_args=(
      --out-dir "$studio_soyli_dir"
      --version "$STUDIO_SOYLI_VERSION"
      --bun-bin "$BUN_BIN"
    )
    if [[ -n "$STUDIO_SOYLI_SOURCE" ]]; then
      studio_soyli_args+=(--source-dir "$STUDIO_SOYLI_SOURCE")
    fi
    systemd-run --scope --quiet --unit="napplet-studio-soyli-$RELEASE_ID" \
      -p MemoryMax=2G -p CPUQuota=200% -p TasksMax=256 \
      runuser -u "$SERVICE_USER" -- env \
        PATH="$SERVICES_RELEASE/bin:$DEPLOY_ROOT/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
        "$BUN_BIN" "$SERVICES_RELEASE/scripts/build-studio-soyli.ts" "${studio_soyli_args[@]}"
    chmod -R a+rX "$studio_soyli_dir"
  fi
fi

# Build & verify stateless web release (soytec/napplet-soy).
if [[ "$DEPLOY_WEB" -eq 1 ]]; then
  systemd-run --scope --quiet --unit="napplet-web-build-$RELEASE_ID" \
    -p MemoryMax=3G -p CPUQuota=200% -p TasksMax=512 \
    runuser -u "$SERVICE_USER" -- env \
      PATH="$WEB_RELEASE/bin:$DEPLOY_ROOT/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
      nice -n 10 bash -ec '
        cd "$1"
        "$2" install --frozen-lockfile
        "$2" run build
      ' -- "$WEB_RELEASE" "$BUN_BIN"
fi

# Automatic rollback trap on any failure after pre-cutover checks start.
CATALOG_SMOKE_PID=""
WEB_SMOKE_PID=""
ACTIVATED=0
STUDIO_CONFIG_MODIFIED=0
SHARED_CANDIDATE=""
SHARED_PARENT_HASH=""
SHARED_ACTIVE_HASH=""
HOST_CADDY_MODIFIED=0
FRAGMENT_CADDY_MODIFIED=0
HAD_PREVIOUS_FRAGMENT=0
[[ -f "$CADDY_FRAGMENT" ]] && HAD_PREVIOUS_FRAGMENT=1

stop_smoke_procs() {
  if [[ -n "$WEB_SMOKE_PID" ]]; then
    kill "$WEB_SMOKE_PID" 2>/dev/null || true
    wait "$WEB_SMOKE_PID" 2>/dev/null || true
    WEB_SMOKE_PID=""
  fi
  if [[ -n "$CATALOG_SMOKE_PID" ]]; then
    kill "$CATALOG_SMOKE_PID" 2>/dev/null || true
    wait "$CATALOG_SMOKE_PID" 2>/dev/null || true
    CATALOG_SMOKE_PID=""
  fi
}

restore_initial_caddy_on_error() {
  if [[ "$PROXY_MODE" == "shared" ]]; then
    if [[ "$HOST_CADDY_MODIFIED" -eq 1 && -f "$DEPLOY_ROOT/shared/Caddyfile.host.previous" ]]; then
      local live_hash
      live_hash=$(sha256sum /etc/caddy/Caddyfile | awk '{print $1}')
      if [[ "$live_hash" == "$SHARED_ACTIVE_HASH" || "$live_hash" == "$SHARED_PARENT_HASH" ]]; then
        cp -p "$DEPLOY_ROOT/shared/Caddyfile.host.previous" /etc/caddy/Caddyfile
        chmod 644 /etc/caddy/Caddyfile
      else
        printf 'Shared /etc/caddy/Caddyfile changed concurrently; preserving operator edit.\n' >&2
      fi
    fi
    if [[ "$FRAGMENT_CADDY_MODIFIED" -eq 1 ]]; then
      if [[ "$HAD_PREVIOUS_FRAGMENT" -eq 1 && -f "$DEPLOY_ROOT/shared/Caddyfile.previous" ]]; then
        cp "$DEPLOY_ROOT/shared/Caddyfile.previous" /etc/napplet-space/Caddyfile
        chmod 644 /etc/napplet-space/Caddyfile
      else
        rm -f /etc/napplet-space/Caddyfile
      fi
    fi
    if [[ "$HOST_CADDY_MODIFIED" -eq 1 || "$FRAGMENT_CADDY_MODIFIED" -eq 1 ]]; then
      systemctl reload caddy || true
    fi
  elif [[ "$FRAGMENT_CADDY_MODIFIED" -eq 1 ]]; then
    if [[ "$HAD_PREVIOUS_FRAGMENT" -eq 1 && -f "$DEPLOY_ROOT/shared/Caddyfile.previous" ]]; then
      cp "$DEPLOY_ROOT/shared/Caddyfile.previous" /etc/napplet-space/Caddyfile
      chmod 644 /etc/napplet-space/Caddyfile
      systemctl reload napplet-space-caddy || true
    else
      systemctl stop napplet-space-caddy || true
      rm -f /etc/napplet-space/Caddyfile
    fi
  fi
}

on_deploy_error() {
  local exit_code=${1:-$?}
  IN_ERROR_HANDLER=1
  trap - ERR
  stop_smoke_procs
  [[ -z "$SHARED_CANDIDATE" ]] || rm -f "$SHARED_CANDIDATE"
  if [[ "$ACTIVATED" -eq 1 ]]; then
    local rb_component=""
    if [[ "$DEPLOY_SERVICES" -eq 1 && -n "$PREVIOUS_SERVICES" && "$DEPLOY_WEB" -eq 1 && -n "$PREVIOUS_WEB" ]]; then
      rb_component="all"
    elif [[ "$DEPLOY_SERVICES" -eq 1 && -n "$PREVIOUS_SERVICES" ]]; then
      rb_component="services"
    elif [[ "$DEPLOY_WEB" -eq 1 && -n "$PREVIOUS_WEB" ]]; then
      rb_component="web"
    fi
    if [[ -n "$rb_component" && -f "$ACTIVE_SERVICES_DIR/scripts/rollback.sh" ]]; then
      printf 'Deployment failed after activation; invoking scripts/rollback.sh (--component %s)...\n' "$rb_component" >&2
      bash "$ACTIVE_SERVICES_DIR/scripts/rollback.sh" \
        --root "$DEPLOY_ROOT" \
        --state-dir "$STATE_DIR" \
        --component "$rb_component" \
        --proxy-mode "$PROXY_MODE" \
        --caddy-config "$CADDY_FRAGMENT" \
        --studio-config "$STUDIO_CONFIG" \
        --cvm-service-file "$CVM_SERVICE_FILE" \
        --catalog-url "http://127.0.0.1:$CATALOG_PORT" \
        --web-url "http://127.0.0.1:$WEB_PORT" \
        --skip-smoke \
        --bun-bin "$BUN_BIN" || true
    else
      printf 'Deployment failed on initial install; restoring prior current symlink, Studio, and host Caddy configuration if modified.\n' >&2
      if [[ "$DEPLOY_SERVICES" -eq 1 && -n "${PREVIOUS_LEGACY_CURRENT:-}" && "$PREVIOUS_LEGACY_CURRENT" != "$SERVICES_RELEASE" && -d "$PREVIOUS_LEGACY_CURRENT" ]]; then
        atomic_symlink "$PREVIOUS_LEGACY_CURRENT" "$DEPLOY_ROOT/current" || true
      fi
      if [[ "$STUDIO_CONFIG_MODIFIED" -eq 1 && -f "$DEPLOY_ROOT/shared/studio.json.previous" ]]; then
        "$BUN_BIN" "$ACTIVE_SERVICES_DIR/scripts/build-studio-soyli.ts" \
          --restore-studio-config "$STUDIO_CONFIG" \
          --backup-path "$DEPLOY_ROOT/shared/studio.json.previous" || true
        systemctl restart napplet-studio.service || true
      fi
      restore_initial_caddy_on_error
    fi
  fi
  exit "$exit_code"
}
DEPLOY_ERROR_TRAP_ARMED=1
trap on_deploy_error ERR

# Pre-cutover candidate smoke test BEFORE switching symlinks or touching live listeners.
CATALOG_SMOKE_PORT=$((CATALOG_PORT + 100))
WEB_SMOKE_PORT=$((WEB_PORT + 1))
SMOKE_CATALOG_URL="http://127.0.0.1:$CATALOG_PORT"
SMOKE_WEB_URL=""

if [[ "$DEPLOY_SERVICES" -eq 1 ]]; then
  SMOKE_CATALOG_URL="http://127.0.0.1:$CATALOG_SMOKE_PORT"
  runuser -u "$SERVICE_USER" -- env \
    NODE_ENV=production \
    SPACE_RELEASE_ID="$RELEASE_ID" \
    SPACE_CATALOG_HOST=127.0.0.1 \
    SPACE_CATALOG_PORT="$CATALOG_SMOKE_PORT" \
    SPACE_SITE_ORIGIN="$SPACE_SITE_ORIGIN" \
    SPACE_MODERATION_FILE="$SPACE_MODERATION_FILE" \
    SPACE_ADMIN_PUBKEYS="${SPACE_ADMIN_PUBKEYS:-}" \
    SPACE_INDEX_DIR="$SPACE_INDEX_DIR" \
    SPACE_INDEX_LOCAL_BLOSSOM="${SPACE_INDEX_LOCAL_BLOSSOM:-}" \
    SPACE_COMMUNITY_DIR="$SPACE_COMMUNITY_DIR" \
    SPACE_CVM_PUBKEY="${SPACE_CVM_PUBKEY:-}" \
    SPACE_CVM_PUBLIC_RELAYS="${SPACE_CVM_PUBLIC_RELAYS:-}" \
    SPACE_BLOSSOM_ORIGIN="$SPACE_BLOSSOM_ORIGIN" \
    SPACE_CLI_DOWNLOAD_DIR="$SPACE_CLI_DOWNLOAD_DIR" \
    SPACE_ARTIFACT_DIR="${SPACE_ARTIFACT_DIR:-}" \
    SPACE_DYNAMIC_ENABLED="${SPACE_DYNAMIC_ENABLED:-0}" \
    SPACE_DYNAMIC_CREATORS="${SPACE_DYNAMIC_CREATORS:-}" \
    SPACE_DYNAMIC_SOURCE_ORIGINS="${SPACE_DYNAMIC_SOURCE_ORIGINS:-}" \
    "$BUN_BIN" "$SERVICES_RELEASE/services/catalog-api/server.ts" > "$SERVICES_RELEASE/smoke-catalog.log" 2>&1 &
  CATALOG_SMOKE_PID=$!

  catalog_ready=0
  for _ in {1..30}; do
    if curl -fsS --max-time 2 "$SMOKE_CATALOG_URL/api/health" >/dev/null 2>&1; then
      catalog_ready=1
      break
    fi
    sleep 1
  done
  [[ "$catalog_ready" -eq 1 ]] || die "Candidate catalog-api failed to start on $SMOKE_CATALOG_URL"
fi

if [[ "$DEPLOY_WEB" -eq 1 ]]; then
  SMOKE_WEB_URL="http://127.0.0.1:$WEB_SMOKE_PORT"
  runuser -u "$SERVICE_USER" -- env \
    NODE_ENV=production \
    HOST=127.0.0.1 \
    PORT="$WEB_SMOKE_PORT" \
    SPACE_RELEASE_ID="$RELEASE_ID" \
    SPACE_CATALOG_URL="$SMOKE_CATALOG_URL" \
    "$BUN_BIN" "$WEB_RELEASE/apps/web/server.ts" > "$WEB_RELEASE/smoke-web.log" 2>&1 &
  WEB_SMOKE_PID=$!

  web_ready=0
  for _ in {1..30}; do
    if curl -fsS --max-time 2 "$SMOKE_WEB_URL/api/health" >/dev/null 2>&1; then
      web_ready=1
      break
    fi
    sleep 1
  done
  [[ "$web_ready" -eq 1 ]] || die "Candidate napplet-web failed to start on $SMOKE_WEB_URL"
fi

pre_smoke_args=()
if [[ "$DEPLOY_SERVICES" -eq 1 ]]; then
  pre_smoke_args+=(--catalog-url "$SMOKE_CATALOG_URL" --expected-services-release "$RELEASE_ID")
fi
if [[ "$DEPLOY_WEB" -eq 1 ]]; then
  pre_smoke_args+=(--web-url "$SMOKE_WEB_URL" --expected-web-release "$RELEASE_ID")
fi
"$BUN_BIN" "$ACTIVE_SERVICES_DIR/scripts/deploy-smoke.ts" "${pre_smoke_args[@]}"
stop_smoke_procs

# Generate split-architecture Caddyfile via scripts/deploy-caddy.ts and validate BEFORE reload.
caddy_args=(
  --mode "$PROXY_MODE"
  --site "$DOMAIN"
  --blossom "$BLOSSOM_DOMAIN"
  --grasp "$GRASP_DOMAIN"
  --web-port "$WEB_PORT"
  --catalog-port "$CATALOG_PORT"
  --studio-port "$STUDIO_PORT"
  --relay-port "$RELAY_PORT"
  --blossom-port "$BLOSSOM_PORT"
  --grasp-port "$GRASP_PORT"
  --output "$DEPLOY_ROOT/shared/Caddyfile.next"
)
if [[ -n "$RELAY_DOMAIN" ]]; then
  caddy_args+=(--relay "$RELAY_DOMAIN")
fi
"$BUN_BIN" "$ACTIVE_SERVICES_DIR/scripts/deploy-caddy.ts" "${caddy_args[@]}"

if [[ "$PROXY_MODE" == "shared" ]]; then
  SHARED_CANDIDATE="/etc/caddy/.napplet-$RELEASE_ID"
  cp -p /etc/caddy/Caddyfile "$DEPLOY_ROOT/shared/Caddyfile.host.previous"
  chmod 600 "$DEPLOY_ROOT/shared/Caddyfile.host.previous"
  SHARED_PARENT_HASH=$(sha256sum /etc/caddy/Caddyfile | awk '{print $1}')
  "$BUN_BIN" "$ACTIVE_SERVICES_DIR/scripts/deploy-caddy.ts" \
    --merge-host /etc/caddy/Caddyfile \
    --fragment /etc/napplet-space/Caddyfile \
    --candidate "$DEPLOY_ROOT/shared/Caddyfile.next" \
    --host-output "$SHARED_CANDIDATE"
  runuser -u caddy -- /usr/bin/caddy validate --config "$SHARED_CANDIDATE" --adapter caddyfile
else
  "$CADDY_BIN" validate --config "$DEPLOY_ROOT/shared/Caddyfile.next" --adapter caddyfile
fi

# Persist non-secret computed topology into shared/runtime.env so scripts/rollback.sh
# can restart every PM2 service (including GRASP, Relay, Blossom, Catalog, Indexer, CVM)
# without losing origins, ports, or relay hints. Operator secrets remain strictly in shared/server.env.
write_runtime_env() {
  local target="$DEPLOY_ROOT/shared/runtime.env"
  local tmp="${target}.next.$$"
  {
    printf '# Auto-generated non-secret deployment topology (do NOT put secrets here; use shared/server.env).\n'
    printf 'SPACE_DOMAIN=%q\n' "$DOMAIN"
    printf 'SPACE_SITE_ORIGIN=%q\n' "$SPACE_SITE_ORIGIN"
    printf 'SPACE_BLOSSOM_ORIGIN=%q\n' "$SPACE_BLOSSOM_ORIGIN"
    printf 'SPACE_BLOSSOM_PORT=%q\n' "$BLOSSOM_PORT"
    printf 'SPACE_BLOSSOM_INSTANCE=%q\n' "$DOMAIN"
    printf 'SPACE_GRASP_ORIGIN=%q\n' "https://$GRASP_DOMAIN"
    printf 'SPACE_GRASP_BIND=%q\n' "127.0.0.1:$GRASP_PORT"
    printf 'SPACE_GRASP_INSTANCE=%q\n' "$DOMAIN"
    printf 'SPACE_RELAY_DOMAIN=%q\n' "$RELAY_DOMAIN"
    printf 'SPACE_RELAY_ORIGIN=%q\n' "https://${RELAY_DOMAIN:-$DOMAIN/relay}"
    printf 'SPACE_RELAY_ALIASES=%q\n' "https://$DOMAIN/relay"
    printf 'SPACE_RELAY_BIND=%q\n' "127.0.0.1:$RELAY_PORT"
    printf 'SPACE_RELAY_CVM_BIND=%q\n' "${SPACE_RELAY_CVM_BIND:-127.0.0.1:19351}"
    printf 'SPACE_RELAY_INSTANCE=%q\n' "$DOMAIN"
    printf 'SPACE_CATALOG_HOST=%q\n' "127.0.0.1"
    printf 'SPACE_CATALOG_PORT=%q\n' "$CATALOG_PORT"
    printf 'SPACE_CATALOG_URL=%q\n' "http://127.0.0.1:$CATALOG_PORT"
    printf 'SPACE_WEB_PORT=%q\n' "$WEB_PORT"
    printf 'SPACE_STUDIO_PORT=%q\n' "$STUDIO_PORT"
    printf 'SPACE_CLI_DOWNLOAD_DIR=%q\n' "$CLI_DOWNLOAD_DIR"
    printf 'SPACE_ARTIFACT_DIR=%q\n' "${SPACE_ARTIFACT_DIR:-}"
    printf 'SPACE_MODERATION_FILE=%q\n' "$SPACE_MODERATION_FILE"
    printf 'SPACE_INDEX_DIR=%q\n' "$SPACE_INDEX_DIR"
    printf 'SPACE_INDEX_RELAYS=%q\n' "${SPACE_INDEX_RELAYS:-}"
    printf 'SPACE_INDEX_HINTS=%q\n' "${SPACE_INDEX_HINTS:-}"
    printf 'SPACE_INDEX_LOCAL_BLOSSOM=%q\n' "${SPACE_INDEX_LOCAL_BLOSSOM:-}"
    printf 'SPACE_COMMUNITY_DIR=%q\n' "$SPACE_COMMUNITY_DIR"
    printf 'SPACE_CVM_KEY_PATH=%q\n' "${SPACE_CVM_KEY_PATH:-$STATE_DIR/cvm/identity}"
    printf 'SPACE_CVM_DATA_PATH=%q\n' "${SPACE_CVM_DATA_PATH:-$STATE_DIR/cvm/boards.sqlite}"
    printf 'SPACE_CVM_RELAYS=%q\n' "${SPACE_CVM_RELAYS:-ws://127.0.0.1:19351}"
    printf 'SPACE_CVM_PUBLIC_RELAYS=%q\n' "${SPACE_CVM_PUBLIC_RELAYS:-}"
    printf 'SPACE_CVM_ANNOUNCE=%q\n' "${SPACE_CVM_ANNOUNCE:-1}"
    printf 'SPACE_CVM_MAX_PEERS=%q\n' "${SPACE_CVM_MAX_PEERS:-8}"
    printf 'SPACE_CVM_PUBKEY=%q\n' "${SPACE_CVM_PUBKEY:-}"
    printf 'SPACE_TURN_URLS=%q\n' "${SPACE_TURN_URLS:-}"
    printf 'SPACE_TURN_SECRET_PATH=%q\n' "${SPACE_TURN_SECRET_PATH:-}"
    printf 'SPACE_TURN_RELAY_ONLY=%q\n' "${SPACE_TURN_RELAY_ONLY:-0}"
    printf 'SPACE_DYNAMIC_ENABLED=%q\n' "${SPACE_DYNAMIC_ENABLED:-0}"
    printf 'SPACE_DYNAMIC_CREATORS=%q\n' "${SPACE_DYNAMIC_CREATORS:-}"
    printf 'SPACE_DYNAMIC_SOURCE_ORIGINS=%q\n' "${SPACE_DYNAMIC_SOURCE_ORIGINS:-}"
    printf 'SPACE_PUBLICDEV=%q\n' "0"
  } > "$tmp"
  chmod 644 "$tmp"
  mv -f "$tmp" "$target"
}
if [[ "$DEPLOY_SERVICES" -eq 1 || ! -f "$DEPLOY_ROOT/shared/runtime.env" ]]; then
  write_runtime_env
fi

# Atomic activation of symlinks (recording previous symlinks for rollback).
if [[ -f /etc/napplet-space/Caddyfile ]]; then
  cp /etc/napplet-space/Caddyfile "$DEPLOY_ROOT/shared/Caddyfile.previous"
  chmod 644 "$DEPLOY_ROOT/shared/Caddyfile.previous"
fi

if [[ "$DEPLOY_SERVICES" -eq 1 ]]; then
  if [[ -n "$PREVIOUS_SERVICES" ]]; then
    atomic_symlink "$PREVIOUS_SERVICES" "$DEPLOY_ROOT/releases/services/previous"
  fi
  atomic_symlink "$SERVICES_RELEASE" "$DEPLOY_ROOT/releases/services/current"
  atomic_symlink "$DEPLOY_ROOT/releases/services/current" "$DEPLOY_ROOT/current"
fi

if [[ "$DEPLOY_WEB" -eq 1 ]]; then
  if [[ -n "$PREVIOUS_WEB" ]]; then
    atomic_symlink "$PREVIOUS_WEB" "$DEPLOY_ROOT/releases/web/previous"
  fi
  atomic_symlink "$WEB_RELEASE" "$DEPLOY_ROOT/releases/web/current"
fi
ACTIVATED=1

# Reload active services.
if [[ "$DEPLOY_SERVICES" -eq 1 ]]; then
  relay_origin="https://${RELAY_DOMAIN:-$DOMAIN/relay}"
  relay_aliases="https://$DOMAIN/relay"
  pm2_run delete napplet-relay || true
  runuser -u "$SERVICE_USER" -- env \
    PM2_HOME="$STATE_DIR/pm2" SPACE_RELEASE_DIR="$SERVICES_RELEASE" SPACE_SERVICE_PREFIX=napplet \
    SPACE_RELAY_BIND="127.0.0.1:$RELAY_PORT" SPACE_RELAY_CVM_BIND="$SPACE_RELAY_CVM_BIND" \
    SPACE_RELAY_BIN="$SERVICES_RELEASE/bin/napplet-relay" SPACE_RELAY_DATA="$STATE_DIR/relay" \
    SPACE_RELAY_ORIGIN="$relay_origin" SPACE_RELAY_ALIASES="$relay_aliases" SPACE_RELAY_INSTANCE="$DOMAIN" \
    SPACE_MODERATION_FILE="$SPACE_MODERATION_FILE" \
    node "$PM2_BIN" start "$SERVICES_RELEASE/infra/relay.ecosystem.config.cjs" --update-env

  relay_ok=0
  relay_ready_timeout="${SPACE_RELAY_READY_TIMEOUT:-180}"
  for _ in $(seq 1 "$relay_ready_timeout"); do
    if curl -fsS --max-time 2 "http://127.0.0.1:$RELAY_PORT/health" >/dev/null 2>&1; then
      relay_ok=1
      break
    fi
    sleep 1
  done
  [[ "$relay_ok" -eq 1 ]] || die "Relay failed readiness check on 127.0.0.1:$RELAY_PORT"

  pm2_run delete napplet-blossom || true
  runuser -u "$SERVICE_USER" -- env \
    PM2_HOME="$STATE_DIR/pm2" BUN_BIN="$BUN_BIN" SPACE_RELEASE_DIR="$SERVICES_RELEASE" SPACE_SERVICE_PREFIX=napplet \
    SPACE_BLOSSOM_PORT="$BLOSSOM_PORT" SPACE_BLOSSOM_BUNDLE="$SERVICES_RELEASE/bin/blossom.js" \
    SPACE_BLOSSOM_DATA="$STATE_DIR/blossom" SPACE_BLOSSOM_ORIGIN="$SPACE_BLOSSOM_ORIGIN" \
    SPACE_BLOSSOM_LOCAL=0 SPACE_BLOSSOM_INSTANCE="$DOMAIN" SPACE_MODERATION_FILE="$SPACE_MODERATION_FILE" \
    node "$PM2_BIN" start "$SERVICES_RELEASE/infra/blossom.ecosystem.config.cjs" --update-env

  blossom_ok=0
  for _ in {1..30}; do
    if curl -fsS --max-time 2 "http://127.0.0.1:$BLOSSOM_PORT/health" >/dev/null 2>&1; then
      blossom_ok=1
      break
    fi
    sleep 1
  done
  [[ "$blossom_ok" -eq 1 ]] || die "Blossom failed readiness check on 127.0.0.1:$BLOSSOM_PORT"

  pm2_run delete napplet-grasp || true
  printf '%s\n' "$grasp_commit" > "$STATE_DIR/grasp/upstream.commit"
  chown "$SERVICE_USER:$SERVICE_USER" "$STATE_DIR/grasp/upstream.commit"
  runuser -u "$SERVICE_USER" -- env \
    PM2_HOME="$STATE_DIR/pm2" SPACE_RELEASE_DIR="$SERVICES_RELEASE" SPACE_SERVICE_PREFIX=napplet \
    SPACE_GRASP_BIN="$SERVICES_RELEASE/bin/ngit-grasp" SPACE_GRASP_DATA="$STATE_DIR/grasp" \
    SPACE_GRASP_ORIGIN="https://$GRASP_DOMAIN" SPACE_GRASP_LOCAL=0 SPACE_GRASP_INSTANCE="$DOMAIN" \
    SPACE_GRASP_BIND="127.0.0.1:$GRASP_PORT" \
    node "$PM2_BIN" start "$SERVICES_RELEASE/infra/grasp.ecosystem.config.cjs" --update-env

  expected_grasp=$(cd "$SERVICES_RELEASE" && "$BUN_BIN" -e 'import { graspVersion } from "./scripts/grasp-build"; console.log(await graspVersion())')
  grasp_ok=0
  for _ in {1..60}; do
    grasp_resp=$(curl -fsS --max-time 2 -H 'Accept: application/nostr+json' "http://127.0.0.1:$GRASP_PORT/" 2>/dev/null) || grasp_resp=""
    if "$BUN_BIN" "$SERVICES_RELEASE/scripts/deploy-state.ts" grasp "$expected_grasp" "Napplet Space Git ($DOMAIN)" <<< "$grasp_resp"; then
      grasp_ok=1
      break
    fi
    sleep 1
  done
  [[ "$grasp_ok" -eq 1 ]] || die "GRASP failed readiness check on 127.0.0.1:$GRASP_PORT"

  pm2_run delete napplet-indexer || true
  runuser -u "$SERVICE_USER" -- env \
    PM2_HOME="$STATE_DIR/pm2" BUN_BIN="$BUN_BIN" SPACE_RELEASE_DIR="$SERVICES_RELEASE" \
    SPACE_RELEASE_ID="$RELEASE_ID" SPACE_SERVICE_PREFIX=napplet \
    SPACE_INDEX_DIR="$SPACE_INDEX_DIR" SPACE_INDEX_RELAYS="$SPACE_INDEX_RELAYS" \
    SPACE_INDEX_HINTS="$SPACE_INDEX_HINTS" SPACE_INDEX_LOCAL_BLOSSOM="${SPACE_INDEX_LOCAL_BLOSSOM:-}" \
    SPACE_MODERATION_FILE="$SPACE_MODERATION_FILE" \
    node "$PM2_BIN" start "$SERVICES_RELEASE/infra/indexer.ecosystem.config.cjs" --update-env

  idx_ok=0
  for _ in {1..60}; do
    if runuser -u "$SERVICE_USER" -- env SPACE_INDEX_DIR="$SPACE_INDEX_DIR" SPACE_RELEASE_ID="$RELEASE_ID" \
      "$BUN_BIN" "$SERVICES_RELEASE/scripts/index-health.ts" >/dev/null 2>&1; then
      idx_ok=1
      break
    fi
    sleep 1
  done
  [[ "$idx_ok" -eq 1 ]] || die "Indexer failed health check for release $RELEASE_ID"

  pm2_run delete napplet-catalog || true
  runuser -u "$SERVICE_USER" -- env \
    PM2_HOME="$STATE_DIR/pm2" BUN_BIN="$BUN_BIN" SPACE_RELEASE_DIR="$SERVICES_RELEASE" \
    SPACE_RELEASE_ID="$RELEASE_ID" SPACE_SERVICE_PREFIX=napplet \
    SPACE_CATALOG_HOST=127.0.0.1 SPACE_CATALOG_PORT="$CATALOG_PORT" \
    SPACE_SITE_ORIGIN="$SPACE_SITE_ORIGIN" SPACE_BLOSSOM_ORIGIN="$SPACE_BLOSSOM_ORIGIN" \
    SPACE_MODERATION_FILE="$SPACE_MODERATION_FILE" SPACE_ADMIN_PUBKEYS="${SPACE_ADMIN_PUBKEYS:-}" \
    SPACE_INDEX_DIR="$SPACE_INDEX_DIR" SPACE_INDEX_RELAYS="$SPACE_INDEX_RELAYS" \
    SPACE_INDEX_HINTS="$SPACE_INDEX_HINTS" SPACE_INDEX_LOCAL_BLOSSOM="${SPACE_INDEX_LOCAL_BLOSSOM:-}" \
    SPACE_COMMUNITY_DIR="$SPACE_COMMUNITY_DIR" \
    SPACE_CVM_PUBKEY="$SPACE_CVM_PUBKEY" SPACE_CVM_RELAYS="$SPACE_CVM_RELAYS" \
    SPACE_CVM_PUBLIC_RELAYS="$SPACE_CVM_PUBLIC_RELAYS" SPACE_CLI_DOWNLOAD_DIR="$SPACE_CLI_DOWNLOAD_DIR" \
    SPACE_ARTIFACT_DIR="${SPACE_ARTIFACT_DIR:-$SERVICES_RELEASE/packages/backend/data/artifacts}" \
    SPACE_DYNAMIC_ENABLED="${SPACE_DYNAMIC_ENABLED:-0}" \
    SPACE_DYNAMIC_CREATORS="${SPACE_DYNAMIC_CREATORS:-}" \
    SPACE_DYNAMIC_SOURCE_ORIGINS="${SPACE_DYNAMIC_SOURCE_ORIGINS:-}" \
    node "$PM2_BIN" start "$SERVICES_RELEASE/infra/catalog.ecosystem.config.cjs" --update-env

  live_cat_ok=0
  for _ in {1..30}; do
    if curl -fsS --max-time 2 "http://127.0.0.1:$CATALOG_PORT/api/health" >/dev/null 2>&1; then
      live_cat_ok=1
      break
    fi
    sleep 1
  done
  [[ "$live_cat_ok" -eq 1 ]] || die "Catalog API failed readiness check on 127.0.0.1:$CATALOG_PORT"

  # Blocker #3: Strict CVM exclusivity — NEVER run both systemd napplet-cvm.service and PM2 napplet-cvm
  # against the same identity + boards.sqlite.
  if [[ "$CVM_USE_SYSTEMD" -eq 1 ]]; then
    pm2_run delete napplet-cvm || true
    bash "$SERVICES_RELEASE/scripts/backend-service.sh" \
      "$SERVICES_RELEASE" "$BUN_BIN" "$DEPLOY_ROOT" "$STATE_DIR" "$SERVICE_USER"
    runuser -u "$SERVICE_USER" -- env \
      SPACE_CVM_PUBKEY="$SPACE_CVM_PUBKEY" SPACE_CVM_RELAYS="$SPACE_CVM_RELAYS" \
      SPACE_DYNAMIC_ENABLED="${SPACE_DYNAMIC_ENABLED:-0}" \
      "$BUN_BIN" "$SERVICES_RELEASE/scripts/cvm-health.ts"
  else
    if [[ -f "$CVM_SERVICE_FILE" ]]; then
      systemctl disable --now napplet-cvm.service || true
    fi
    pm2_run delete napplet-cvm || true
    runuser -u "$SERVICE_USER" -- env \
      PM2_HOME="$STATE_DIR/pm2" BUN_BIN="$BUN_BIN" SPACE_RELEASE_DIR="$SERVICES_RELEASE" \
      SPACE_CVM_KEY_PATH="$SPACE_CVM_KEY_PATH" SPACE_CVM_DATA_PATH="$SPACE_CVM_DATA_PATH" \
      SPACE_CVM_RELAYS="$SPACE_CVM_RELAYS" SPACE_CVM_PUBLIC_RELAYS="$SPACE_CVM_PUBLIC_RELAYS" \
      SPACE_CVM_ANNOUNCE="$SPACE_CVM_ANNOUNCE" SPACE_CVM_MAX_PEERS="${SPACE_CVM_MAX_PEERS:-8}" \
      SPACE_TURN_URLS="${SPACE_TURN_URLS:-}" SPACE_TURN_SECRET_PATH="${SPACE_TURN_SECRET_PATH:-}" \
      SPACE_TURN_RELAY_ONLY="${SPACE_TURN_RELAY_ONLY:-0}" \
      SPACE_MODERATION_FILE="$SPACE_MODERATION_FILE" SPACE_DYNAMIC_ENABLED=0 \
      node "$PM2_BIN" start "$SERVICES_RELEASE/infra/cvm.ecosystem.config.cjs" --update-env
    runuser -u "$SERVICE_USER" -- env \
      SPACE_CVM_PUBKEY="$SPACE_CVM_PUBKEY" SPACE_CVM_RELAYS="$SPACE_CVM_RELAYS" SPACE_DYNAMIC_ENABLED=0 \
      "$BUN_BIN" "$SERVICES_RELEASE/scripts/cvm-health.ts"
  fi

  if [[ -n "${BUILDER_CVM_RELAYS:-}" ]]; then
    pm2_run delete napplet-builder-cvm || true
    runuser -u "$SERVICE_USER" -- env \
      PM2_HOME="$STATE_DIR/pm2" BUN_BIN="$BUN_BIN" SPACE_RELEASE_DIR="$SERVICES_RELEASE" \
      BUILDER_CVM_DATA_PATH="${BUILDER_CVM_DATA_PATH:-$STATE_DIR/builder-cvm/builder.sqlite}" \
      BUILDER_CVM_KEY_PATH="${BUILDER_CVM_KEY_PATH:-$STATE_DIR/builder-cvm/identity}" \
      BUILDER_CVM_RELAYS="$BUILDER_CVM_RELAYS" \
      node "$PM2_BIN" start "$SERVICES_RELEASE/infra/builder-cvm.ecosystem.config.cjs" --update-env
  fi

  if [[ -f "$STUDIO_CONFIG" && -f "$SERVICES_RELEASE/apps/studio/hosting/main.ts" ]]; then
    if [[ -n "$STUDIO_SOYLI_BUNDLE" && -f "$STUDIO_SOYLI_BUNDLE" ]]; then
      "$BUN_BIN" "$SERVICES_RELEASE/scripts/build-studio-soyli.ts" \
        --update-studio-config "$STUDIO_CONFIG" \
        --studio-bun-bin "$DEPLOY_ROOT/current/bin/bun" \
        --soyli-bundle "$STUDIO_SOYLI_BUNDLE" \
        --backup-path "$DEPLOY_ROOT/shared/studio.json.previous"
      STUDIO_CONFIG_MODIFIED=1
    fi
    install -o root -g root -m 644 "$SERVICES_RELEASE/infra/studio.service" /etc/systemd/system/napplet-studio.service
    install -o root -g root -m 755 "$SERVICES_RELEASE/scripts/studio-egress.sh" /usr/local/libexec/napplet-studio-egress
    systemctl daemon-reload
    systemctl restart napplet-studio.service
    studio_ok=0
    for _ in {1..30}; do
      if curl -fsS --max-time 2 "http://127.0.0.1:$STUDIO_PORT/health" >/dev/null 2>&1; then
        studio_ok=1
        break
      fi
      sleep 1
    done
    [[ "$studio_ok" -eq 1 ]] || die "Hosted Studio failed health check on 127.0.0.1:$STUDIO_PORT"
  fi
fi

if [[ "$DEPLOY_WEB" -eq 1 ]]; then
  pm2_run delete napplet-web || true
  runuser -u "$SERVICE_USER" -- env \
    PM2_HOME="$STATE_DIR/pm2" BUN_BIN="$BUN_BIN" SPACE_RELEASE_DIR="$WEB_RELEASE" \
    SPACE_RELEASE_ID="$RELEASE_ID" PORT="$WEB_PORT" SPACE_CATALOG_URL="http://127.0.0.1:$CATALOG_PORT" \
    node "$PM2_BIN" start "$WEB_RELEASE/infra/ecosystem.config.cjs" --update-env

  live_web_ok=0
  for _ in {1..30}; do
    if curl -fsS --max-time 2 "http://127.0.0.1:$WEB_PORT/api/health" >/dev/null 2>&1; then
      live_web_ok=1
      break
    fi
    sleep 1
  done
  [[ "$live_web_ok" -eq 1 ]] || die "Stateless napplet-web failed readiness check on 127.0.0.1:$WEB_PORT"
fi

pm2_run save

# Ensure PM2 boot unit is installed and enabled.
cat > /etc/systemd/system/napplet-space.service <<UNIT
[Unit]
Description=napplet.soy PM2 processes
After=network.target
[Service]
Type=forking
User=$SERVICE_USER
Environment=PM2_HOME=$STATE_DIR/pm2
Environment=PATH=$DEPLOY_ROOT/bin:/usr/sbin:/usr/bin:/sbin:/bin
PIDFile=$STATE_DIR/pm2/pm2.pid
ExecStart=/usr/bin/node $PM2_BIN resurrect
ExecStop=/usr/bin/node $PM2_BIN kill
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT

# Install & reload validated Caddy configuration.
if [[ "$PROXY_MODE" == "shared" ]]; then
  [[ "$(sha256sum /etc/caddy/Caddyfile | awk '{print $1}')" == "$SHARED_PARENT_HASH" ]] || die "/etc/caddy/Caddyfile changed concurrently during deployment; refusing to overwrite."
  "$BUN_BIN" "$ACTIVE_SERVICES_DIR/scripts/deploy-caddy.ts" \
    --merge-host /etc/caddy/Caddyfile \
    --fragment /etc/napplet-space/Caddyfile \
    --candidate /etc/napplet-space/Caddyfile \
    --host-output "$SHARED_CANDIDATE"
  SHARED_ACTIVE_HASH=$(sha256sum "$SHARED_CANDIDATE" | awk '{print $1}')
  FRAGMENT_CADDY_MODIFIED=1
  install -m 644 "$DEPLOY_ROOT/shared/Caddyfile.next" /etc/napplet-space/Caddyfile
  HOST_CADDY_MODIFIED=1
  install -m 644 "$SHARED_CANDIDATE" /etc/caddy/Caddyfile
  runuser -u caddy -- /usr/bin/caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
  systemctl daemon-reload
  systemctl enable napplet-space
  systemctl reload caddy
  systemctl is-active --quiet caddy
  rm -f "$SHARED_CANDIDATE"
  SHARED_CANDIDATE=""
else
  cat > /etc/systemd/system/napplet-space-caddy.service <<UNIT
[Unit]
Description=napplet.soy dedicated Caddy HTTPS proxy
After=network-online.target
Wants=network-online.target
[Service]
User=$SERVICE_USER
Group=$SERVICE_USER
Environment=HOME=$STATE_DIR
Environment=XDG_DATA_HOME=$STATE_DIR/caddy
ExecStart=$CADDY_BIN run --config /etc/napplet-space/Caddyfile --adapter caddyfile
ExecReload=$CADDY_BIN reload --config /etc/napplet-space/Caddyfile --adapter caddyfile
Restart=on-failure
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
ProtectSystem=full
PrivateTmp=true
[Install]
WantedBy=multi-user.target
UNIT
  FRAGMENT_CADDY_MODIFIED=1
  install -m 644 "$DEPLOY_ROOT/shared/Caddyfile.next" /etc/napplet-space/Caddyfile
  systemctl daemon-reload
  systemctl enable napplet-space
  systemctl enable napplet-space-caddy
  if systemctl is-active --quiet napplet-space-caddy; then
    systemctl reload napplet-space-caddy
  else
    systemctl start napplet-space-caddy
  fi
  systemctl is-active --quiet napplet-space-caddy
fi

printf '%s:%s:%s\n' "$PROXY_MODE" "$WEB_PORT" "$CATALOG_PORT" > "$DEPLOY_ROOT/shared/deploy-profile"

# Post-cutover end-to-end smoke verification (loopback + public edge).
POST_EDGE_URL="${EDGE_URL:-https://$DOMAIN}"
post_smoke_args=(--catalog-url "http://127.0.0.1:$CATALOG_PORT")
if [[ "$DEPLOY_WEB" -eq 1 || -n "$ACTIVE_WEB_DIR" ]]; then
  post_smoke_args+=(--web-url "http://127.0.0.1:$WEB_PORT" --edge-url "$POST_EDGE_URL")
fi
if [[ "$DEPLOY_SERVICES" -eq 1 ]]; then
  post_smoke_args+=(--expected-services-release "$RELEASE_ID")
fi
if [[ "$DEPLOY_WEB" -eq 1 ]]; then
  post_smoke_args+=(--expected-web-release "$RELEASE_ID")
fi
if [[ "$ALLOW_UNCONFIGURED_CVM" -eq 1 ]]; then
  post_smoke_args+=(--allow-unconfigured-cvm)
fi

"$BUN_BIN" "$ACTIVE_SERVICES_DIR/scripts/deploy-smoke.ts" "${post_smoke_args[@]}"

trap - ERR
printf 'Activated split release %s (component=%s) for https://%s (Blossom: https://%s, GRASP: https://%s).\n' \
  "$RELEASE_ID" "$COMPONENT" "$DOMAIN" "$BLOSSOM_DOMAIN" "$GRASP_DOMAIN"
