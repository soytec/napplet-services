#!/usr/bin/env bash
set -Eeuo pipefail

# Standalone atomic rollback script for split-architecture deployments
# (soytec/napplet-services + soytec/napplet-soy).
#
# Validates all target releases BEFORE mutating any symlink, switches `current`
# symlinks atomically, restores & validates the previous Caddyfile snapshot if
# present, reloads PM2 + systemd services, and runs scripts/deploy-smoke.ts.

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

DEPLOY_ROOT="/opt/napplet-space"
STATE_DIR="/var/lib/napplet-space"
COMPONENT="all"
TARGET_RELEASE=""
DRY_RUN=0
SKIP_SERVICE_RELOAD=0
SKIP_SMOKE=0
CADDY_CONFIG=""
HOST_CADDY_CONFIG=""
STUDIO_CONFIG="${NAPPLET_STUDIO_CONFIG:-/etc/napplet-space/studio.json}"
CVM_SERVICE_FILE="${NAPPLET_CVM_SERVICE_FILE:-/etc/systemd/system/napplet-cvm.service}"
CADDY_BIN=""
PROXY_MODE=""
CATALOG_URL=""
WEB_URL=""
EDGE_URL=""
EDGE_HOST=""
BUN_BIN="${BUN_BIN:-}"
PM2_BIN=""
SERVICE_USER="${NAPPLET_SERVICE_USER:-napplet}"

usage() {
  cat <<'EOF'
Usage:
  scripts/rollback.sh [options]

Options:
  --root <deploy-root>           Deployment root (default: /opt/napplet-space)
  --state-dir <state-dir>        Service state root (default: /var/lib/napplet-space)
  --component all|services|web   Component(s) to roll back (default: all)
  --to <release-id>              Target release ID (default: component's `previous` symlink)
  --dry-run                      Show planned rollback actions without mutating anything
  --skip-service-reload          Switch symlinks & Caddyfile snapshot only (for isolated tests)
  --skip-smoke                   Skip post-rollback scripts/deploy-smoke.ts verification
  --caddy-config <path>          Active Caddyfile path (default: /etc/napplet-space/Caddyfile)
  --host-caddy-config <path>     Shared host Caddyfile path (default: /etc/caddy/Caddyfile)
  --studio-config <path>         Hosted Studio config path (default: /etc/napplet-space/studio.json)
  --cvm-service-file <path>      Systemd CVM unit path (default: /etc/systemd/system/napplet-cvm.service)
  --caddy-bin <path>             Caddy binary path for `caddy validate`
  --proxy-mode dedicated|shared  Caddy mode (default: read from shared/deploy-profile)
  --catalog-url <url>            Catalog API URL for smoke check (default: http://127.0.0.1:19350)
  --web-url <url>                Stateless web URL for smoke check (default: http://127.0.0.1:<web-port>)
  --edge-url <url>               Optional public/edge URL for post-rollback smoke check
  --edge-host <hostname>         Optional Host header for edge smoke probes
  --bun-bin <path>               Explicit Bun binary path
  -h, --help                     Show this help
EOF
}

die() {
  printf 'rollback.sh error: %s\n' "$*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --root)
      DEPLOY_ROOT="${2:?--root requires a path}"
      shift 2
      ;;
    --state-dir)
      STATE_DIR="${2:?--state-dir requires a path}"
      shift 2
      ;;
    --component)
      COMPONENT="${2:?--component requires all|services|web}"
      shift 2
      ;;
    --to)
      TARGET_RELEASE="${2:?--to requires a release id}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --skip-service-reload)
      SKIP_SERVICE_RELOAD=1
      shift
      ;;
    --skip-smoke)
      SKIP_SMOKE=1
      shift
      ;;
    --caddy-config)
      CADDY_CONFIG="${2:?--caddy-config requires a path}"
      shift 2
      ;;
    --host-caddy-config)
      HOST_CADDY_CONFIG="${2:?--host-caddy-config requires a path}"
      shift 2
      ;;
    --studio-config)
      STUDIO_CONFIG="${2:?--studio-config requires a path}"
      shift 2
      ;;
    --cvm-service-file)
      CVM_SERVICE_FILE="${2:?--cvm-service-file requires a path}"
      shift 2
      ;;
    --caddy-bin)
      CADDY_BIN="${2:?--caddy-bin requires a path}"
      shift 2
      ;;
    --proxy-mode)
      PROXY_MODE="${2:?--proxy-mode requires dedicated|shared}"
      shift 2
      ;;
    --catalog-url)
      CATALOG_URL="${2:?--catalog-url requires a url}"
      shift 2
      ;;
    --web-url)
      WEB_URL="${2:?--web-url requires a url}"
      shift 2
      ;;
    --edge-url)
      EDGE_URL="${2:?--edge-url requires a url}"
      shift 2
      ;;
    --edge-host)
      EDGE_HOST="${2:?--edge-host requires a hostname}"
      shift 2
      ;;
    --bun-bin)
      BUN_BIN="${2:?--bun-bin requires a path}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown argument: $1"
      ;;
  esac
done

case "$COMPONENT" in
  all|services|web) ;;
  *) die "Invalid --component \"$COMPONENT\". Expected all, services, or web." ;;
esac

if [[ -n "$TARGET_RELEASE" ]]; then
  if [[ ! "$TARGET_RELEASE" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]] || [[ "$TARGET_RELEASE" == "." || "$TARGET_RELEASE" == ".." ]]; then
    die "Invalid --to release id \"$TARGET_RELEASE\"."
  fi
fi

[[ -d "$DEPLOY_ROOT" ]] || die "Deployment root does not exist: $DEPLOY_ROOT"

resolve_bun() {
  if [[ -n "$BUN_BIN" && -x "$BUN_BIN" ]]; then
    return 0
  fi
  if command -v bun >/dev/null 2>&1; then
    BUN_BIN=$(command -v bun)
    return 0
  fi
  for candidate in \
    "$DEPLOY_ROOT/releases/services/current/bin/bun" \
    "$DEPLOY_ROOT/current/bin/bun" \
    "$DEPLOY_ROOT/bin/bun"
  do
    if [[ -x "$candidate" ]]; then
      BUN_BIN="$candidate"
      return 0
    fi
  done
  BUN_BIN=""
}

resolve_bun

realpath_dir() {
  local target=$1
  if [[ ! -d "$target" ]]; then
    return 1
  fi
  (cd "$target" && pwd -P)
}

# Portable POSIX atomic symlink replacement (works on GNU Linux and BSD/macOS).
atomic_symlink() {
  local target=$1
  local link_path=$2
  local parent base tmp_link
  parent=$(dirname "$link_path")
  base=$(basename "$link_path")
  tmp_link="$parent/.${base}.rollback.$$"
  rm -f "$tmp_link"
  ln -s "$target" "$tmp_link"
  if mv -Tf "$tmp_link" "$link_path" 2>/dev/null; then
    return 0
  fi
  if [[ -n "$BUN_BIN" ]]; then
    "$BUN_BIN" -e '
      import { renameSync } from "node:fs";
      renameSync(process.argv[1], process.argv[2]);
    ' "$tmp_link" "$link_path"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import os, sys; os.replace(sys.argv[1], sys.argv[2])' "$tmp_link" "$link_path"
  else
    rm -f "$link_path"
    mv -f "$tmp_link" "$link_path"
  fi
}

resolve_component_target() {
  local comp=$1
  local base="$DEPLOY_ROOT/releases/$comp"
  [[ -d "$base" ]] || die "Component releases directory missing for \"$comp\": $base"

  local resolved=""
  if [[ -n "$TARGET_RELEASE" ]]; then
    local candidate="$base/$TARGET_RELEASE"
    if [[ ! -d "$candidate" || -L "$candidate" ]]; then
      die "Rollback target release \"$TARGET_RELEASE\" not found for component \"$comp\" at $candidate"
    fi
    resolved=$(realpath_dir "$candidate") || die "Unable to resolve target release directory: $candidate"
  else
    local prev_link="$base/previous"
    if [[ ! -L "$prev_link" ]]; then
      die "No previous release symlink found for component \"$comp\" at $prev_link (pass --to <release-id> explicitly)."
    fi
    if [[ ! -d "$prev_link" ]]; then
      die "Previous release symlink for component \"$comp\" is dangling: $prev_link"
    fi
    resolved=$(realpath_dir "$prev_link") || die "Failed to resolve previous symlink for \"$comp\": $prev_link"
  fi

  local base_real
  base_real=$(realpath_dir "$base") || die "Failed to resolve component base directory: $base"
  case "$resolved" in
    "$base_real"/*) ;;
    *) die "Rollback target \"$resolved\" escapes component releases directory \"$base_real\"." ;;
  esac

  printf '%s\n' "$resolved"
}

resolve_current_target() {
  local comp=$1
  local curr="$DEPLOY_ROOT/releases/$comp/current"
  if [[ -L "$curr" && -d "$curr" ]]; then
    realpath_dir "$curr" || true
  fi
}

# Phase 1: Validate ALL requested component targets BEFORE making any changes.
COMPONENTS=()
if [[ "$COMPONENT" == "all" ]]; then
  COMPONENTS=("services" "web")
else
  COMPONENTS=("$COMPONENT")
fi

SERVICES_TARGET=""
SERVICES_OLD_CURRENT=""
WEB_TARGET=""
WEB_OLD_CURRENT=""

for comp in "${COMPONENTS[@]}"; do
  resolved=$(resolve_component_target "$comp")
  old_curr=$(resolve_current_target "$comp")
  if [[ "$comp" == "services" ]]; then
    SERVICES_TARGET="$resolved"
    SERVICES_OLD_CURRENT="$old_curr"
  else
    WEB_TARGET="$resolved"
    WEB_OLD_CURRENT="$old_curr"
  fi
done

# Read deploy profile if available
PROFILE_PROXY_MODE="dedicated"
PROFILE_WEB_PORT="3000"
PROFILE_CATALOG_PORT="19350"
if [[ -f "$DEPLOY_ROOT/shared/deploy-profile" ]]; then
  IFS=':' read -r p_mode p_web p_cat < "$DEPLOY_ROOT/shared/deploy-profile" || true
  [[ -z "${p_mode:-}" ]] || PROFILE_PROXY_MODE="$p_mode"
  [[ -z "${p_web:-}" ]] || PROFILE_WEB_PORT="$p_web"
  [[ -z "${p_cat:-}" ]] || PROFILE_CATALOG_PORT="$p_cat"
fi
if [[ -z "$PROXY_MODE" ]]; then
  PROXY_MODE="$PROFILE_PROXY_MODE"
fi
if [[ -z "$CADDY_CONFIG" ]]; then
  CADDY_CONFIG="/etc/napplet-space/Caddyfile"
fi
if [[ -z "$HOST_CADDY_CONFIG" ]]; then
  HOST_CADDY_CONFIG="/etc/caddy/Caddyfile"
fi
if [[ -z "$CATALOG_URL" ]]; then
  CATALOG_URL="http://127.0.0.1:$PROFILE_CATALOG_PORT"
fi
if [[ -z "$WEB_URL" ]]; then
  WEB_URL="http://127.0.0.1:$PROFILE_WEB_PORT"
fi

CADDY_SNAPSHOT="$DEPLOY_ROOT/shared/Caddyfile.previous"
HAS_CADDY_SNAPSHOT=0
if [[ -f "$CADDY_SNAPSHOT" && ! -L "$CADDY_SNAPSHOT" ]]; then
  HAS_CADDY_SNAPSHOT=1
fi
CADDY_HOST_SNAPSHOT="$DEPLOY_ROOT/shared/Caddyfile.host.previous"
HAS_CADDY_HOST_SNAPSHOT=0
if [[ -f "$CADDY_HOST_SNAPSHOT" && ! -L "$CADDY_HOST_SNAPSHOT" ]]; then
  HAS_CADDY_HOST_SNAPSHOT=1
fi
STUDIO_SNAPSHOT="$DEPLOY_ROOT/shared/studio.json.previous"
HAS_STUDIO_SNAPSHOT=0
if [[ -n "$SERVICES_TARGET" && -f "$STUDIO_SNAPSHOT" && ! -L "$STUDIO_SNAPSHOT" ]]; then
  HAS_STUDIO_SNAPSHOT=1
fi

resolve_caddy_bin() {
  if [[ -n "$CADDY_BIN" ]]; then
    return 0
  fi
  if [[ "$PROXY_MODE" == "shared" && -x /usr/bin/caddy ]]; then
    CADDY_BIN=/usr/bin/caddy
  elif [[ -x "$DEPLOY_ROOT/bin/caddy" ]]; then
    CADDY_BIN="$DEPLOY_ROOT/bin/caddy"
  elif command -v caddy >/dev/null 2>&1; then
    CADDY_BIN=$(command -v caddy)
  else
    CADDY_BIN=""
  fi
}

resolve_caddy_bin

find_deploy_caddy_script() {
  local candidate
  for candidate in \
    "${SERVICES_TARGET:+$SERVICES_TARGET/scripts/deploy-caddy.ts}" \
    "$DEPLOY_ROOT/releases/services/current/scripts/deploy-caddy.ts" \
    "$SCRIPT_DIR/deploy-caddy.ts"
  do
    if [[ -n "$candidate" && -f "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

SHARED_MERGE_TMP=""
cleanup_rollback_tmp() {
  if [[ -n "${SHARED_MERGE_TMP:-}" && -f "$SHARED_MERGE_TMP" ]]; then
    rm -f "$SHARED_MERGE_TMP"
  fi
}
trap cleanup_rollback_tmp EXIT

# Phase 2: Validate previous Caddyfile snapshot BEFORE touching symlinks or live config.
# In shared mode, validate the MERGED host Caddyfile (not only the fragment).
if [[ "$HAS_CADDY_SNAPSHOT" -eq 1 || ( "$PROXY_MODE" == "shared" && "$HAS_CADDY_HOST_SNAPSHOT" -eq 1 ) ]]; then
  if [[ -n "$CADDY_BIN" ]]; then
    if [[ "$DRY_RUN" -eq 1 ]]; then
      if [[ "$PROXY_MODE" == "shared" ]]; then
        printf '[dry-run] Would validate merged shared Caddy config (%s + %s) with %s\n' \
          "$HOST_CADDY_CONFIG" "$CADDY_SNAPSHOT" "$CADDY_BIN"
      else
        printf '[dry-run] Would validate Caddyfile snapshot %s with %s\n' "$CADDY_SNAPSHOT" "$CADDY_BIN"
      fi
    elif [[ "$PROXY_MODE" == "shared" ]]; then
      if [[ "$HAS_CADDY_SNAPSHOT" -eq 1 ]]; then
        host_base=""
        if [[ -f "$HOST_CADDY_CONFIG" && ! -L "$HOST_CADDY_CONFIG" ]]; then
          host_base="$HOST_CADDY_CONFIG"
        elif [[ "$HAS_CADDY_HOST_SNAPSHOT" -eq 1 ]]; then
          host_base="$CADDY_HOST_SNAPSHOT"
        fi
        if [[ -n "$host_base" ]]; then
          caddy_helper=$(find_deploy_caddy_script) || die "Shared Caddy rollback validation requires scripts/deploy-caddy.ts."
          [[ -n "$BUN_BIN" ]] || die "Shared Caddy rollback validation requires bun."
          SHARED_MERGE_TMP="$(dirname "$host_base")/.napplet-rollback-check-$$"
          "$BUN_BIN" "$caddy_helper" \
            --merge-host "$host_base" \
            --fragment "$CADDY_CONFIG" \
            --candidate "$CADDY_SNAPSHOT" \
            --host-output "$SHARED_MERGE_TMP"
          "$CADDY_BIN" validate --config "$SHARED_MERGE_TMP" --adapter caddyfile >/dev/null
          rm -f "$SHARED_MERGE_TMP"
          SHARED_MERGE_TMP=""
        else
          "$CADDY_BIN" validate --config "$CADDY_SNAPSHOT" --adapter caddyfile >/dev/null
        fi
      else
        # No prior fragment existed (initial shared deploy failed): validate host snapshot directly.
        "$CADDY_BIN" validate --config "$CADDY_HOST_SNAPSHOT" --adapter caddyfile >/dev/null
      fi
    else
      "$CADDY_BIN" validate --config "$CADDY_SNAPSHOT" --adapter caddyfile >/dev/null
    fi
  elif [[ "$SKIP_SERVICE_RELOAD" -eq 0 && "$DRY_RUN" -eq 0 ]]; then
    die "Caddyfile snapshot exists, but caddy binary was not found to validate it."
  fi
fi

# Dry-run summary
if [[ "$DRY_RUN" -eq 1 ]]; then
  if [[ -n "$SERVICES_TARGET" ]]; then
    printf '[dry-run] Switch %s/releases/services/current -> %s (previous -> %s)\n' \
      "$DEPLOY_ROOT" "$SERVICES_TARGET" "${SERVICES_OLD_CURRENT:-none}"
  fi
  if [[ -n "$WEB_TARGET" ]]; then
    printf '[dry-run] Switch %s/releases/web/current -> %s (previous -> %s)\n' \
      "$DEPLOY_ROOT" "$WEB_TARGET" "${WEB_OLD_CURRENT:-none}"
  fi
  if [[ "$HAS_CADDY_SNAPSHOT" -eq 1 ]]; then
    printf '[dry-run] Restore Caddyfile snapshot %s -> %s (mode=%s)\n' \
      "$CADDY_SNAPSHOT" "$CADDY_CONFIG" "$PROXY_MODE"
  fi
  if [[ "$PROXY_MODE" == "shared" && "$HAS_CADDY_HOST_SNAPSHOT" -eq 1 ]]; then
    printf '[dry-run] Shared host Caddyfile snapshot available at %s (target: %s)\n' \
      "$CADDY_HOST_SNAPSHOT" "$HOST_CADDY_CONFIG"
  fi
  if [[ "$HAS_STUDIO_SNAPSHOT" -eq 1 ]]; then
    printf '[dry-run] Restore Studio config snapshot %s -> %s\n' \
      "$STUDIO_SNAPSHOT" "$STUDIO_CONFIG"
  fi
  if [[ "$SKIP_SERVICE_RELOAD" -eq 0 ]]; then
    printf '[dry-run] Reload PM2 + systemd units for component=%s and run scripts/deploy-smoke.ts\n' "$COMPONENT"
  else
    printf '[dry-run] Skipping service reload (--skip-service-reload)\n'
  fi
  exit 0
fi

# Phase 3: Atomically switch symlinks.
if [[ -n "$SERVICES_TARGET" ]]; then
  atomic_symlink "$SERVICES_TARGET" "$DEPLOY_ROOT/releases/services/current"
  if [[ -n "$SERVICES_OLD_CURRENT" && "$SERVICES_OLD_CURRENT" != "$SERVICES_TARGET" ]]; then
    atomic_symlink "$SERVICES_OLD_CURRENT" "$DEPLOY_ROOT/releases/services/previous"
  fi
  # Maintain legacy compat symlink for infra/studio.service (/opt/napplet-space/current)
  atomic_symlink "$DEPLOY_ROOT/releases/services/current" "$DEPLOY_ROOT/current"
  printf 'Rolled back services -> %s\n' "$(basename "$SERVICES_TARGET")"
fi

if [[ -n "$WEB_TARGET" ]]; then
  atomic_symlink "$WEB_TARGET" "$DEPLOY_ROOT/releases/web/current"
  if [[ -n "$WEB_OLD_CURRENT" && "$WEB_OLD_CURRENT" != "$WEB_TARGET" ]]; then
    atomic_symlink "$WEB_OLD_CURRENT" "$DEPLOY_ROOT/releases/web/previous"
  fi
  printf 'Rolled back web -> %s\n' "$(basename "$WEB_TARGET")"
fi

# Phase 4: Restore previous Caddyfile snapshot(s) if present.
CADDY_RESTORED=0
if [[ "$HAS_CADDY_SNAPSHOT" -eq 1 ]]; then
  if [[ "$SKIP_SERVICE_RELOAD" -eq 0 || "$CADDY_CONFIG" != "/etc/napplet-space/Caddyfile" ]]; then
    mkdir -p "$(dirname "$CADDY_CONFIG")"
    cp "$CADDY_SNAPSHOT" "${CADDY_CONFIG}.rollback.$$"
    chmod 644 "${CADDY_CONFIG}.rollback.$$"
    mv -f "${CADDY_CONFIG}.rollback.$$" "$CADDY_CONFIG"
    CADDY_RESTORED=1
    printf 'Restored Caddyfile snapshot -> %s\n' "$CADDY_CONFIG"
  fi
fi

if [[ "$PROXY_MODE" == "shared" && "$HAS_CADDY_HOST_SNAPSHOT" -eq 1 ]]; then
  if [[ "$SKIP_SERVICE_RELOAD" -eq 0 || "$HOST_CADDY_CONFIG" != "/etc/caddy/Caddyfile" ]]; then
    if [[ "$HAS_CADDY_SNAPSHOT" -eq 0 ]] || { [[ -f "$HOST_CADDY_CONFIG" ]] && ! grep -Fxq "import $CADDY_CONFIG" "$HOST_CADDY_CONFIG"; }; then
      mkdir -p "$(dirname "$HOST_CADDY_CONFIG")"
      cp "$CADDY_HOST_SNAPSHOT" "${HOST_CADDY_CONFIG}.rollback.$$"
      chmod 644 "${HOST_CADDY_CONFIG}.rollback.$$"
      mv -f "${HOST_CADDY_CONFIG}.rollback.$$" "$HOST_CADDY_CONFIG"
      if [[ "$HAS_CADDY_SNAPSHOT" -eq 0 ]]; then
        rm -f "$CADDY_CONFIG"
      fi
      CADDY_RESTORED=1
      printf 'Restored shared host Caddyfile snapshot -> %s\n' "$HOST_CADDY_CONFIG"
    fi
  fi
fi

# Phase 4b: Restore previous Hosted Studio studio.json snapshot if present (preserving perms/ownership).
if [[ "$HAS_STUDIO_SNAPSHOT" -eq 1 ]]; then
  if [[ "$SKIP_SERVICE_RELOAD" -eq 0 || "$STUDIO_CONFIG" != "/etc/napplet-space/studio.json" ]]; then
    studio_helper=""
    for candidate in \
      "${SERVICES_TARGET:+$SERVICES_TARGET/scripts/build-studio-soyli.ts}" \
      "$DEPLOY_ROOT/releases/services/current/scripts/build-studio-soyli.ts" \
      "$SCRIPT_DIR/build-studio-soyli.ts"
    do
      if [[ -n "$candidate" && -f "$candidate" ]]; then
        studio_helper="$candidate"
        break
      fi
    done
    if [[ -n "$studio_helper" && -n "$BUN_BIN" ]]; then
      "$BUN_BIN" "$studio_helper" \
        --restore-studio-config "$STUDIO_CONFIG" \
        --backup-path "$STUDIO_SNAPSHOT" >/dev/null
    else
      python3 - "$STUDIO_CONFIG" "$STUDIO_SNAPSHOT" <<'PY'
import json, os, sys
cfg, snap = sys.argv[1], sys.argv[2]
raw = open(snap, 'r', encoding='utf-8').read()
obj = json.loads(raw)
assert isinstance(obj, dict)
mode, uid, gid = 0o640, None, None
if os.path.exists(cfg):
    st = os.lstat(cfg)
    if os.path.islink(cfg):
        raise SystemExit('Refusing to overwrite symlinked Studio config')
    mode, uid, gid = st.st_mode & 0o7777, st.st_uid, st.st_gid
os.makedirs(os.path.dirname(cfg), exist_ok=True)
tmp = f"{cfg}.rollback.{os.getpid()}"
with open(tmp, 'w', encoding='utf-8') as f:
    f.write(raw)
if os.geteuid() == 0 and uid is not None and gid is not None:
    os.chown(tmp, uid, gid)
os.chmod(tmp, mode)
os.replace(tmp, cfg)
PY
    fi
    printf 'Restored Studio config snapshot -> %s\n' "$STUDIO_CONFIG"
  fi
fi

if [[ "$SKIP_SERVICE_RELOAD" -eq 1 ]]; then
  printf 'Rollback complete (--skip-service-reload).\n'
  exit 0
fi

# Phase 5: Reload PM2 processes and systemd units.
PM2_BIN="$DEPLOY_ROOT/tools/node_modules/pm2/bin/pm2"
[[ -f "$PM2_BIN" ]] || die "PM2 not found at $PM2_BIN"

pm2_run() {
  if [[ $EUID -eq 0 ]] && id "$SERVICE_USER" >/dev/null 2>&1; then
    runuser -u "$SERVICE_USER" -- env PM2_HOME="$STATE_DIR/pm2" PATH="$DEPLOY_ROOT/bin:/usr/sbin:/usr/bin:/sbin:/bin" node "$PM2_BIN" "$@"
  else
    env PM2_HOME="$STATE_DIR/pm2" PATH="$DEPLOY_ROOT/bin:/usr/sbin:/usr/bin:/sbin:/bin" node "$PM2_BIN" "$@"
  fi
}

pm2_start_env() {
  local env_args=()
  while [[ $# -gt 0 && "$1" != "--" ]]; do
    env_args+=("$1")
    shift
  done
  [[ "${1:-}" == "--" ]] && shift
  if [[ $EUID -eq 0 ]] && id "$SERVICE_USER" >/dev/null 2>&1; then
    runuser -u "$SERVICE_USER" -- env PM2_HOME="$STATE_DIR/pm2" PATH="$DEPLOY_ROOT/bin:/usr/sbin:/usr/bin:/sbin:/bin" "${env_args[@]}" node "$PM2_BIN" start "$@"
  else
    env PM2_HOME="$STATE_DIR/pm2" PATH="$DEPLOY_ROOT/bin:/usr/sbin:/usr/bin:/sbin:/bin" "${env_args[@]}" node "$PM2_BIN" start "$@"
  fi
}

wait_http_ready() {
  local url=$1
  local label=$2
  local attempt
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
    if curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  die "$label did not become ready at $url within 30s."
}

release_bun_for() {
  local rel_dir=$1
  if [[ -x "$rel_dir/bin/bun" ]]; then
    printf '%s\n' "$rel_dir/bin/bun"
  elif [[ -n "$BUN_BIN" ]]; then
    printf '%s\n' "$BUN_BIN"
  else
    printf 'bun\n'
  fi
}

# Load non-secret persisted topology env first, then operator server.env overrides/secrets.
if [[ -f "$DEPLOY_ROOT/shared/runtime.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$DEPLOY_ROOT/shared/runtime.env"
  set +a
fi
if [[ -f "$DEPLOY_ROOT/shared/server.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$DEPLOY_ROOT/shared/server.env"
  set +a
fi
if [[ -f "$DEPLOY_ROOT/shared/cvm.env" && ! -L "$DEPLOY_ROOT/shared/cvm.env" ]]; then
  rb_cvm_exports=$(python3 - "$DEPLOY_ROOT/shared/cvm.env" <<'PY'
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
        if key not in allowed or os.environ.get(key):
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
  if [[ -n "$rb_cvm_exports" ]]; then
    eval "$rb_cvm_exports"
  fi
fi
if [[ -z "${SPACE_ADMIN_PUBKEYS:-}" && -f "$DEPLOY_ROOT/shared/admin-pubkeys" ]]; then
  SPACE_ADMIN_PUBKEYS=$(tr -d '\r\n' < "$DEPLOY_ROOT/shared/admin-pubkeys")
  export SPACE_ADMIN_PUBKEYS
fi

if [[ -n "$SERVICES_TARGET" ]]; then
  svc_bun=$(release_bun_for "$SERVICES_TARGET")
  svc_id=$(basename "$SERVICES_TARGET")
  site_domain="${SPACE_DOMAIN:-napplet.soy}"

  if [[ -f "$SERVICES_TARGET/infra/relay.ecosystem.config.cjs" && -x "$SERVICES_TARGET/bin/napplet-relay" ]]; then
    pm2_run delete napplet-relay || true
    pm2_start_env \
      "SPACE_SERVICE_PREFIX=napplet" \
      "SPACE_RELEASE_DIR=$SERVICES_TARGET" "SPACE_RELEASE_ID=$svc_id" \
      "SPACE_RELAY_BIN=$SERVICES_TARGET/bin/napplet-relay" \
      "SPACE_RELAY_DATA=$STATE_DIR/relay" \
      "SPACE_RELAY_BIND=${SPACE_RELAY_BIND:-127.0.0.1:19347}" \
      "SPACE_RELAY_CVM_BIND=${SPACE_RELAY_CVM_BIND:-127.0.0.1:19351}" \
      "SPACE_RELAY_ORIGIN=${SPACE_RELAY_ORIGIN:-https://$site_domain/relay}" \
      "SPACE_RELAY_ALIASES=${SPACE_RELAY_ALIASES:-https://$site_domain/relay}" \
      "SPACE_RELAY_INSTANCE=${SPACE_RELAY_INSTANCE:-$site_domain}" \
      "SPACE_MODERATION_FILE=${SPACE_MODERATION_FILE:-$STATE_DIR/moderation/policy.json}" \
      -- "$SERVICES_TARGET/infra/relay.ecosystem.config.cjs" --update-env
  fi
  if [[ -f "$SERVICES_TARGET/infra/blossom.ecosystem.config.cjs" && -f "$SERVICES_TARGET/bin/blossom.js" ]]; then
    pm2_run delete napplet-blossom || true
    pm2_start_env \
      "BUN_BIN=$svc_bun" "SPACE_SERVICE_PREFIX=napplet" \
      "SPACE_RELEASE_DIR=$SERVICES_TARGET" "SPACE_RELEASE_ID=$svc_id" \
      "SPACE_BLOSSOM_PORT=${SPACE_BLOSSOM_PORT:-19348}" \
      "SPACE_BLOSSOM_BUNDLE=$SERVICES_TARGET/bin/blossom.js" \
      "SPACE_BLOSSOM_DATA=$STATE_DIR/blossom" \
      "SPACE_BLOSSOM_ORIGIN=${SPACE_BLOSSOM_ORIGIN:-https://blossom.$site_domain}" \
      "SPACE_BLOSSOM_LOCAL=0" \
      "SPACE_BLOSSOM_INSTANCE=${SPACE_BLOSSOM_INSTANCE:-$site_domain}" \
      "SPACE_MODERATION_FILE=${SPACE_MODERATION_FILE:-$STATE_DIR/moderation/policy.json}" \
      -- "$SERVICES_TARGET/infra/blossom.ecosystem.config.cjs" --update-env
  fi
  if [[ -f "$SERVICES_TARGET/infra/grasp.ecosystem.config.cjs" && -x "$SERVICES_TARGET/bin/ngit-grasp" ]]; then
    grasp_origin="${SPACE_GRASP_ORIGIN:-https://git.$site_domain}"
    pm2_run delete napplet-grasp || true
    pm2_start_env \
      "SPACE_SERVICE_PREFIX=napplet" \
      "SPACE_RELEASE_DIR=$SERVICES_TARGET" "SPACE_RELEASE_ID=$svc_id" \
      "SPACE_GRASP_BIN=$SERVICES_TARGET/bin/ngit-grasp" \
      "SPACE_GRASP_DATA=$STATE_DIR/grasp" \
      "SPACE_GRASP_ORIGIN=$grasp_origin" \
      "SPACE_GRASP_LOCAL=0" \
      "SPACE_GRASP_INSTANCE=${SPACE_GRASP_INSTANCE:-$site_domain}" \
      "SPACE_GRASP_BIND=${SPACE_GRASP_BIND:-127.0.0.1:19349}" \
      -- "$SERVICES_TARGET/infra/grasp.ecosystem.config.cjs" --update-env
  fi
  if [[ -f "$SERVICES_TARGET/infra/indexer.ecosystem.config.cjs" ]]; then
    pm2_run delete napplet-indexer || true
    pm2_start_env \
      "BUN_BIN=$svc_bun" "SPACE_SERVICE_PREFIX=napplet" \
      "SPACE_RELEASE_DIR=$SERVICES_TARGET" "SPACE_RELEASE_ID=$svc_id" \
      "SPACE_INDEX_DIR=${SPACE_INDEX_DIR:-$STATE_DIR/index}" \
      "SPACE_INDEX_RELAYS=${SPACE_INDEX_RELAYS:-}" \
      "SPACE_INDEX_HINTS=${SPACE_INDEX_HINTS:-}" \
      "SPACE_INDEX_LOCAL_BLOSSOM=${SPACE_INDEX_LOCAL_BLOSSOM:-}" \
      "SPACE_MODERATION_FILE=${SPACE_MODERATION_FILE:-$STATE_DIR/moderation/policy.json}" \
      -- "$SERVICES_TARGET/infra/indexer.ecosystem.config.cjs" --update-env
  fi
  if [[ -f "$SERVICES_TARGET/infra/catalog.ecosystem.config.cjs" ]]; then
    pm2_run delete napplet-catalog || true
    pm2_start_env \
      "BUN_BIN=$svc_bun" "SPACE_SERVICE_PREFIX=napplet" \
      "SPACE_RELEASE_DIR=$SERVICES_TARGET" "SPACE_RELEASE_ID=$svc_id" \
      "SPACE_CATALOG_HOST=${SPACE_CATALOG_HOST:-127.0.0.1}" \
      "SPACE_CATALOG_PORT=${SPACE_CATALOG_PORT:-$PROFILE_CATALOG_PORT}" \
      "SPACE_SITE_ORIGIN=${SPACE_SITE_ORIGIN:-https://$site_domain}" \
      "SPACE_BLOSSOM_ORIGIN=${SPACE_BLOSSOM_ORIGIN:-https://blossom.$site_domain}" \
      "SPACE_MODERATION_FILE=${SPACE_MODERATION_FILE:-$STATE_DIR/moderation/policy.json}" \
      "SPACE_ADMIN_PUBKEYS=${SPACE_ADMIN_PUBKEYS:-}" \
      "SPACE_INDEX_DIR=${SPACE_INDEX_DIR:-$STATE_DIR/index}" \
      "SPACE_INDEX_RELAYS=${SPACE_INDEX_RELAYS:-}" \
      "SPACE_INDEX_HINTS=${SPACE_INDEX_HINTS:-}" \
      "SPACE_INDEX_LOCAL_BLOSSOM=${SPACE_INDEX_LOCAL_BLOSSOM:-}" \
      "SPACE_COMMUNITY_DIR=${SPACE_COMMUNITY_DIR:-$STATE_DIR/community}" \
      "SPACE_CVM_PUBKEY=${SPACE_CVM_PUBKEY:-}" \
      "SPACE_CVM_RELAYS=${SPACE_CVM_RELAYS:-}" \
      "SPACE_CVM_PUBLIC_RELAYS=${SPACE_CVM_PUBLIC_RELAYS:-}" \
      "SPACE_CLI_DOWNLOAD_DIR=${SPACE_CLI_DOWNLOAD_DIR:-$DEPLOY_ROOT/downloads/cli}" \
      "SPACE_ARTIFACT_DIR=${SPACE_ARTIFACT_DIR:-$SERVICES_TARGET/packages/backend/data/artifacts}" \
      "SPACE_DYNAMIC_ENABLED=${SPACE_DYNAMIC_ENABLED:-0}" \
      "SPACE_DYNAMIC_CREATORS=${SPACE_DYNAMIC_CREATORS:-}" \
      "SPACE_DYNAMIC_SOURCE_ORIGINS=${SPACE_DYNAMIC_SOURCE_ORIGINS:-}" \
      "SPACE_PUBLICDEV=0" \
      -- "$SERVICES_TARGET/infra/catalog.ecosystem.config.cjs" --update-env
  fi

  # Blocker #3: Strict CVM exclusivity on rollback (systemd napplet-cvm.service vs PM2 napplet-cvm).
  target_cvm_systemd=0
  if [[ -f "$SERVICES_TARGET/dynamic-backends-enabled" || "${SPACE_DYNAMIC_ENABLED:-0}" == "1" ]]; then
    target_cvm_systemd=1
  elif [[ -f "$CVM_SERVICE_FILE" ]] && {
    (command -v systemctl >/dev/null 2>&1 && { systemctl is-enabled --quiet napplet-cvm.service 2>/dev/null || systemctl is-active --quiet napplet-cvm.service 2>/dev/null; }) ||
    [[ -f "$DEPLOY_ROOT/shared/cvm.env" ]];
  }; then
    target_cvm_systemd=1
  fi

  if [[ "$target_cvm_systemd" -eq 1 ]]; then
    pm2_run delete napplet-cvm || true
    backend_svc_script=""
    for candidate in \
      "$SERVICES_TARGET/scripts/backend-service.sh" \
      "$SCRIPT_DIR/backend-service.sh"
    do
      if [[ -f "$candidate" ]]; then
        backend_svc_script="$candidate"
        break
      fi
    done
    if [[ -n "$backend_svc_script" ]]; then
      if [[ -f "$SERVICES_TARGET/dynamic-backends-enabled" ]]; then
        # Target release explicitly enabled dynamic backends; override any SPACE_DYNAMIC_ENABLED=0
        # persisted in shared/runtime.env by a failed non-dynamic deploy.
        SPACE_DYNAMIC_ENABLED=1 NAPPLET_CVM_SERVICE_FILE="$CVM_SERVICE_FILE" \
          bash "$backend_svc_script" "$SERVICES_TARGET" "$svc_bun" "$DEPLOY_ROOT" "$STATE_DIR" "$SERVICE_USER"
      else
        NAPPLET_CVM_SERVICE_FILE="$CVM_SERVICE_FILE" \
          bash "$backend_svc_script" "$SERVICES_TARGET" "$svc_bun" "$DEPLOY_ROOT" "$STATE_DIR" "$SERVICE_USER"
      fi
    else
      if [[ -f "$DEPLOY_ROOT/shared/cvm.env.previous" ]]; then
        cp "$DEPLOY_ROOT/shared/cvm.env.previous" "$DEPLOY_ROOT/shared/cvm.env.rollback.$$"
        chmod 600 "$DEPLOY_ROOT/shared/cvm.env.rollback.$$"
        mv -f "$DEPLOY_ROOT/shared/cvm.env.rollback.$$" "$DEPLOY_ROOT/shared/cvm.env"
      fi
      systemctl daemon-reload
      systemctl restart napplet-cvm.service
    fi
  else
    if [[ -f "$CVM_SERVICE_FILE" ]] && command -v systemctl >/dev/null 2>&1; then
      systemctl disable --now napplet-cvm.service || true
    fi
    if [[ -f "$SERVICES_TARGET/infra/cvm.ecosystem.config.cjs" && -n "${SPACE_CVM_RELAYS:-}" ]]; then
      pm2_run delete napplet-cvm || true
      pm2_start_env \
        "BUN_BIN=$svc_bun" "SPACE_RELEASE_DIR=$SERVICES_TARGET" "SPACE_RELEASE_ID=$svc_id" \
        "SPACE_CVM_KEY_PATH=${SPACE_CVM_KEY_PATH:-$STATE_DIR/cvm/identity}" \
        "SPACE_CVM_DATA_PATH=${SPACE_CVM_DATA_PATH:-$STATE_DIR/cvm/boards.sqlite}" \
        "SPACE_CVM_RELAYS=$SPACE_CVM_RELAYS" \
        "SPACE_CVM_PUBLIC_RELAYS=${SPACE_CVM_PUBLIC_RELAYS:-$SPACE_CVM_RELAYS}" \
        "SPACE_CVM_ANNOUNCE=${SPACE_CVM_ANNOUNCE:-1}" \
        "SPACE_CVM_MAX_PEERS=${SPACE_CVM_MAX_PEERS:-8}" \
        "SPACE_TURN_URLS=${SPACE_TURN_URLS:-}" \
        "SPACE_TURN_SECRET_PATH=${SPACE_TURN_SECRET_PATH:-}" \
        "SPACE_TURN_RELAY_ONLY=${SPACE_TURN_RELAY_ONLY:-0}" \
        "SPACE_MODERATION_FILE=${SPACE_MODERATION_FILE:-$STATE_DIR/moderation/policy.json}" \
        "SPACE_DYNAMIC_ENABLED=0" \
        -- "$SERVICES_TARGET/infra/cvm.ecosystem.config.cjs" --update-env
    fi
  fi
  if [[ -f "$SERVICES_TARGET/infra/builder-cvm.ecosystem.config.cjs" && -n "${BUILDER_CVM_RELAYS:-}" ]]; then
    pm2_run delete napplet-builder-cvm || true
    pm2_start_env \
      "BUN_BIN=$svc_bun" "SPACE_RELEASE_DIR=$SERVICES_TARGET" "SPACE_RELEASE_ID=$svc_id" \
      "BUILDER_CVM_KEY_PATH=${BUILDER_CVM_KEY_PATH:-$STATE_DIR/builder-cvm/identity}" \
      "BUILDER_CVM_DATA_PATH=${BUILDER_CVM_DATA_PATH:-$STATE_DIR/builder-cvm/builder.sqlite}" \
      "BUILDER_CVM_RELAYS=$BUILDER_CVM_RELAYS" \
      "BUILDER_CVM_PUBLIC_RELAYS=${BUILDER_CVM_PUBLIC_RELAYS:-$BUILDER_CVM_RELAYS}" \
      "BUILDER_CVM_PUBLICATION_RELAYS=${BUILDER_CVM_PUBLICATION_RELAYS:-$BUILDER_CVM_RELAYS}" \
      "BUILDER_CVM_BLOSSOM_SERVERS=${BUILDER_CVM_BLOSSOM_SERVERS:-https://blossom.$site_domain}" \
      "BUILDER_CVM_ANNOUNCE=${BUILDER_CVM_ANNOUNCE:-0}" \
      -- "$SERVICES_TARGET/infra/builder-cvm.ecosystem.config.cjs" --update-env
  fi
  if [[ -f "$STUDIO_CONFIG" && -f "$SERVICES_TARGET/infra/studio.service" ]]; then
    systemctl daemon-reload
    systemctl restart napplet-studio.service
  fi
fi

if [[ -n "$WEB_TARGET" ]]; then
  web_bun=$(release_bun_for "$WEB_TARGET")
  web_id=$(basename "$WEB_TARGET")
  if [[ -f "$WEB_TARGET/infra/ecosystem.config.cjs" ]]; then
    pm2_run delete napplet-web || true
    pm2_start_env \
      "BUN_BIN=$web_bun" "SPACE_RELEASE_DIR=$WEB_TARGET" "SPACE_RELEASE_ID=$web_id" \
      "PORT=${SPACE_WEB_PORT:-$PROFILE_WEB_PORT}" "SPACE_CATALOG_URL=$CATALOG_URL" \
      -- "$WEB_TARGET/infra/ecosystem.config.cjs" --update-env
  fi
fi

pm2_run save --force || true

if [[ "$CADDY_RESTORED" -eq 1 ]]; then
  if [[ "$PROXY_MODE" == "shared" ]]; then
    if [[ -n "$CADDY_BIN" && -f "$HOST_CADDY_CONFIG" ]]; then
      "$CADDY_BIN" validate --config "$HOST_CADDY_CONFIG" --adapter caddyfile >/dev/null
    fi
    systemctl reload caddy
  else
    systemctl reload napplet-space-caddy
  fi
fi

# Phase 6: Wait for active listeners & run post-rollback smoke verification.
if [[ "$SKIP_SMOKE" -eq 0 ]]; then
  has_services_active=0
  has_web_active=0
  if [[ -n "$SERVICES_TARGET" || -L "$DEPLOY_ROOT/releases/services/current" ]]; then
    has_services_active=1
  fi
  if [[ -n "$WEB_TARGET" || -L "$DEPLOY_ROOT/releases/web/current" ]]; then
    has_web_active=1
  fi

  smoke_args=()
  if [[ "$has_services_active" -eq 1 ]]; then
    wait_http_ready "$CATALOG_URL/api/health" "catalog-api"
    smoke_args+=(--catalog-url "$CATALOG_URL")
  fi
  if [[ "$has_web_active" -eq 1 ]]; then
    wait_http_ready "$WEB_URL/api/health" "napplet-web"
    smoke_args+=(--web-url "$WEB_URL")
  fi
  if [[ -n "$EDGE_URL" && "$has_web_active" -eq 1 ]]; then
    smoke_args+=(--edge-url "$EDGE_URL")
  fi
  if [[ -n "$EDGE_HOST" ]]; then
    smoke_args+=(--edge-host "$EDGE_HOST")
  fi

  smoke_dir="${SERVICES_TARGET:-$DEPLOY_ROOT/releases/services/current}"
  smoke_script="$smoke_dir/scripts/deploy-smoke.ts"
  smoke_bun=$(release_bun_for "$smoke_dir")
  if [[ -f "$smoke_script" && "${#smoke_args[@]}" -gt 0 ]]; then
    "$smoke_bun" "$smoke_script" "${smoke_args[@]}"
  fi
fi

printf 'Rollback completed and verified.\n'
