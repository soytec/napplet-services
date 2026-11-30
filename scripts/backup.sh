#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

# Standalone hot SQLite backup, integrity verifier, and safe restore script
# for split-architecture napplet-services deployments.
#
# Works with system `sqlite3` (.backup) OR without `sqlite3` via `bun:sqlite`
# (VACUUM INTO / PRAGMA integrity_check). Never copies secrets (server.env,
# vault.key, identity keys, or TURN secrets).

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
INITIAL_ARGC=$#

MODE="backup"
if [[ "$INITIAL_ARGC" -eq 0 ]]; then
  # Daily systemd timer (napplet-space-backup.service) invokes backup.sh with no arguments.
  MODE="full-archive"
fi
STATE_DIR="/var/lib/napplet-space"
STATE_DIR_EXPLICIT=0
STUDIO_DIR=""
STUDIO_TARGET=""
DEPLOY_ROOT="/opt/napplet-space"
DEPLOY_ROOT_EXPLICIT=0
BACKUP_ROOT="/var/backups/napplet-space"
RETAIN_COUNT="14"
NO_QUIESCE=0
LOCK_FILE="${NAPPLET_BACKUP_LOCK_FILE:-/var/lock/napplet-space-deploy.lock}"
SERVICE_USER="${NAPPLET_SERVICE_USER:-napplet}"
MODERATION_FILE=""
BUILDER_CVM_DB=""
OUT_DIR=""
VERIFY_DIR=""
RESTORE_DIR=""
TARGET_DIR=""
DRY_RUN=0
FORCE=0
BUN_BIN="${BUN_BIN:-}"
SQLITE_ENGINE="${NAPPLET_BACKUP_SQLITE_ENGINE:-auto}"

usage() {
  cat <<'EOF'
Usage:
  scripts/backup.sh                                    # Full-state daily compressed archive + 14-day retention (systemd timer mode)
  scripts/backup.sh --full-archive [--state-dir <dir>] [--studio-dir <dir>] [--deploy-root <dir>] [--backup-root <dir>] [--retain <N>]
  scripts/backup.sh [--state-dir <dir>] [--studio-dir <dir>] [--deploy-root <dir>] --out-dir <dir>
  scripts/backup.sh --verify <backup-dir-or-archive.tar.gz>
  scripts/backup.sh --restore <backup-dir-or-archive.tar.gz> --target <state-dir> [--studio-target <dir>] [--dry-run] [--force]

Options:
  --full-archive           Create a verified compressed full-state archive (Relay LMDB, GRASP Git, Blossom blobs, previews, all SQLite DBs, shared config) with retention pruning
  --backup                 Create a hot SQLite + moderation + metadata directory snapshot
  --backup-root <dir>      Output root for --full-archive tarballs (default: /var/backups/napplet-space)
  --retain <N>             Number of daily full-state archives to retain (default: 14)
  --no-quiesce             Skip root/PM2/systemd quiesce in --full-archive (for isolated tests)
  --lock-file <path>       Deploy/backup flock path (default: /var/lock/napplet-space-deploy.lock)
  --state-dir <dir>        Service state directory (default: /var/lib/napplet-space)
  --studio-dir <dir>       Studio data directory (default: <state-dir>/studio, or /var/lib/napplet-studio/data on default host)
  --deploy-root <dir>      Deploy root for release/manifest metadata (default: /opt/napplet-space)
  --moderation-file <path> Moderation policy JSON path (default: <state-dir>/moderation/policy.json)
  --builder-cvm-db <path>  Builder CVM SQLite path (default: <state-dir>/builder-cvm/builder.sqlite)
  --out-dir <dir>          Output directory for hot SQLite backup (must not already exist)
  --verify <path>          Verify SHA256SUMS + manifest + SQLite integrity (directory) or tar.gz archive checksum/manifest
  --restore <path>         Restore a verified backup directory or full-state tar.gz archive into --target
  --target <state-dir>     Destination directory for --restore
  --studio-target <dir>    Optional separate destination directory for Studio DBs during directory --restore
  --dry-run                Preview restore actions without writing to disk
  --force                  Allow directory --restore into a non-empty --target directory
  --bun-bin <path>         Explicit Bun binary path (default: auto-detect)
  -h, --help               Show this help
EOF
}

die() {
  printf 'backup.sh error: %s\n' "$*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --full-archive)
      MODE="full-archive"
      shift
      ;;
    --backup)
      MODE="backup"
      shift
      ;;
    --backup-root)
      BACKUP_ROOT="${2:?--backup-root requires a directory}"
      shift 2
      ;;
    --retain)
      RETAIN_COUNT="${2:?--retain requires a positive integer}"
      shift 2
      ;;
    --no-quiesce)
      NO_QUIESCE=1
      shift
      ;;
    --lock-file)
      LOCK_FILE="${2:?--lock-file requires a path}"
      shift 2
      ;;
    --verify)
      MODE="verify"
      VERIFY_DIR="${2:?--verify requires a backup directory}"
      shift 2
      ;;
    --restore)
      MODE="restore"
      RESTORE_DIR="${2:?--restore requires a backup directory}"
      shift 2
      ;;
    --state-dir)
      STATE_DIR="${2:?--state-dir requires a directory}"
      STATE_DIR_EXPLICIT=1
      shift 2
      ;;
    --studio-dir)
      STUDIO_DIR="${2:?--studio-dir requires a directory}"
      shift 2
      ;;
    --deploy-root)
      DEPLOY_ROOT="${2:?--deploy-root requires a directory}"
      DEPLOY_ROOT_EXPLICIT=1
      shift 2
      ;;
    --moderation-file)
      MODERATION_FILE="${2:?--moderation-file requires a path}"
      shift 2
      ;;
    --builder-cvm-db)
      BUILDER_CVM_DB="${2:?--builder-cvm-db requires a path}"
      shift 2
      ;;
    --out-dir|--output|-o)
      OUT_DIR="${2:?--out-dir requires a directory}"
      shift 2
      ;;
    --target)
      TARGET_DIR="${2:?--target requires a directory}"
      shift 2
      ;;
    --studio-target)
      STUDIO_TARGET="${2:?--studio-target requires a directory}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --force)
      FORCE=1
      shift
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

resolve_bun() {
  if [[ -n "$BUN_BIN" ]]; then
    [[ -x "$BUN_BIN" ]] || die "Configured Bun binary is not executable: $BUN_BIN"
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

select_sqlite_engine() {
  case "$SQLITE_ENGINE" in
    sqlite3)
      command -v sqlite3 >/dev/null 2>&1 || die "Requested sqlite3 engine, but sqlite3 is not installed."
      printf 'sqlite3\n'
      ;;
    bun)
      [[ -n "$BUN_BIN" ]] || die "Requested bun SQLite engine, but bun was not found."
      printf 'bun\n'
      ;;
    auto)
      if command -v sqlite3 >/dev/null 2>&1; then
        printf 'sqlite3\n'
      elif [[ -n "$BUN_BIN" ]]; then
        printf 'bun\n'
      else
        die "Neither sqlite3 nor bun is available to snapshot/verify SQLite databases."
      fi
      ;;
    *)
      die "Unsupported NAPPLET_BACKUP_SQLITE_ENGINE: $SQLITE_ENGINE (expected auto, sqlite3, or bun)"
      ;;
  esac
}

ACTIVE_ENGINE=$(select_sqlite_engine)

compute_sha256() {
  local file=$1
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  elif [[ -n "$BUN_BIN" ]]; then
    "$BUN_BIN" -e '
      import { createHash } from "node:crypto";
      import { readFileSync } from "node:fs";
      process.stdout.write(createHash("sha256").update(readFileSync(process.argv[1])).digest("hex") + "\n");
    ' "$file"
  else
    die "No SHA-256 tool available (need sha256sum, shasum, or bun)."
  fi
}

file_size_bytes() {
  local file=$1
  if [[ -n "$BUN_BIN" ]]; then
    "$BUN_BIN" -e 'import { statSync } from "node:fs"; console.log(statSync(process.argv[1]).size);' "$file"
  else
    wc -c < "$file" | tr -d '[:space:]'
  fi
}

sqlite_snapshot() {
  local src=$1
  local dst=$2
  local open_mode=${3:-ro}
  mkdir -p "$(dirname "$dst")"
  rm -f "$dst"
  if [[ "$ACTIVE_ENGINE" == "sqlite3" && "$dst" != *\"* && "$dst" != *\\* && "$dst" != *$'\n'* ]]; then
    sqlite3 -bail "$src" ".timeout 10000" ".backup \"$dst\""
    # Normalize snapshot copy out of WAL mode so it is self-contained with zero sidecar files.
    sqlite3 -bail -batch -noheader -list "$dst" "PRAGMA journal_mode=DELETE;" >/dev/null
    rm -f "${dst}-wal" "${dst}-shm"
  else
    [[ -n "$BUN_BIN" ]] || die "bun is required for SQLite VACUUM INTO snapshot of $src"
    "$BUN_BIN" -e '
      import { Database } from "bun:sqlite";
      const [src, dst, mode] = process.argv.slice(1);
      const db = mode === "rw" ? new Database(src) : new Database(src, { readonly: true });
      try {
        db.exec("PRAGMA busy_timeout = 10000;");
        db.prepare("VACUUM INTO ?").run(dst);
      } finally {
        db.close();
      }
    ' "$src" "$dst" "$open_mode"
  fi
  chmod 600 "$dst"
}

sqlite_integrity_check() {
  local db_path=$1
  local result=""
  if [[ "$ACTIVE_ENGINE" == "sqlite3" ]]; then
    result=$(sqlite3 -readonly -batch -noheader -list "$db_path" "PRAGMA integrity_check;" 2>&1) || {
      printf 'PRAGMA integrity_check failed for %s: %s\n' "$db_path" "$result" >&2
      return 1
    }
    if [[ "$result" != "ok" ]]; then
      printf 'SQLite integrity failure for %s: %s\n' "$db_path" "$result" >&2
      return 1
    fi
  else
    [[ -n "$BUN_BIN" ]] || die "bun is required for SQLite integrity check of $db_path"
    "$BUN_BIN" -e '
      import { Database } from "bun:sqlite";
      const dbPath = process.argv[1];
      const db = new Database(dbPath, { readonly: true });
      try {
        const rows = db.query("PRAGMA integrity_check").all() as Array<{ integrity_check?: string }>;
        if (rows.length !== 1 || rows[0]?.integrity_check !== "ok") {
          console.error("SQLite integrity failure for " + dbPath + ": " + JSON.stringify(rows));
          process.exit(1);
        }
      } finally {
        db.close();
      }
    ' "$db_path"
  fi
}

is_dir_non_empty() {
  local dir=$1
  [[ -d "$dir" ]] || return 1
  local first
  first=$(find "$dir" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null || true)
  [[ -n "$first" ]]
}

validate_rel_path() {
  local rel=$1
  [[ -n "$rel" ]] || return 1
  [[ "$rel" != /* ]] || return 1
  case "/$rel/" in
    *"/../"*|*"/./"*) return 1 ;;
  esac
  [[ "$rel" =~ ^[A-Za-z0-9._/-]+$ ]] || return 1
  return 0
}

verify_backup() {
  local bdir=$1
  if [[ -f "$bdir" && ! -L "$bdir" ]]; then
    local backup_data_py="$SCRIPT_DIR/backup-data.py"
    [[ -f "$backup_data_py" ]] || die "Missing scripts/backup-data.py required to verify archive: $bdir"
    local verify_json
    verify_json=$(python3 "$backup_data_py" verify --archive "$bdir")
    printf 'Archive backup verified OK: %s (%s)\n' "$bdir" "$verify_json"
    return 0
  fi
  [[ -d "$bdir" && ! -L "$bdir" ]] || die "Backup path does not exist: $bdir"
  [[ -f "$bdir/SHA256SUMS" && ! -L "$bdir/SHA256SUMS" ]] || die "Missing SHA256SUMS in $bdir"
  [[ -f "$bdir/backup-manifest.json" && ! -L "$bdir/backup-manifest.json" ]] || die "Missing backup-manifest.json in $bdir"

  local line_count=0
  local verified_dbs=0
  local line_re='^([a-f0-9]{64})  (.+)$'
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -n "$line" ]] || continue
    line_count=$((line_count + 1))
    if [[ ! "$line" =~ $line_re ]]; then
      die "Malformed SHA256SUMS entry on line $line_count."
    fi
    local expected_sha="${BASH_REMATCH[1]}"
    local rel_path="${BASH_REMATCH[2]}"
    validate_rel_path "$rel_path" || die "Unsafe path in SHA256SUMS: $rel_path"
    local full_path="$bdir/$rel_path"
    [[ -f "$full_path" && ! -L "$full_path" ]] || die "Missing or non-regular backed-up file: $rel_path"
    local actual_sha
    actual_sha=$(compute_sha256 "$full_path")
    if [[ "$actual_sha" != "$expected_sha" ]]; then
      die "SHA-256 mismatch for $rel_path (expected $expected_sha, got $actual_sha)"
    fi
    case "$rel_path" in
      databases/*.sqlite)
        sqlite_integrity_check "$full_path"
        verified_dbs=$((verified_dbs + 1))
        ;;
    esac
  done < "$bdir/SHA256SUMS"

  [[ "$line_count" -gt 0 ]] || die "SHA256SUMS is empty in $bdir"

  # Cross-check backup-manifest.json against SHA256SUMS and actual files on disk.
  [[ -n "$BUN_BIN" ]] || die "bun is required to validate backup-manifest.json."
  "$BUN_BIN" -e '
    import { createHash } from "node:crypto";
    import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
    import { join } from "node:path";

    const bdir = process.argv[1];
    const manifest = JSON.parse(readFileSync(join(bdir, "backup-manifest.json"), "utf8"));
    if (manifest?.schema !== "soytec-backup/v1") {
      throw new Error("Unsupported backup-manifest.json schema: " + String(manifest?.schema));
    }
    if (!Array.isArray(manifest.databases) || !Array.isArray(manifest.files)) {
      throw new Error("Invalid backup-manifest.json structure.");
    }
    const sumsRaw = readFileSync(join(bdir, "SHA256SUMS"), "utf8").trim().split("\n").filter(Boolean);
    const sums = new Map<string, string>();
    for (const line of sumsRaw) {
      const m = /^([a-f0-9]{64})  (.+)$/.exec(line);
      if (!m) throw new Error("Invalid SHA256SUMS line.");
      if (sums.has(m[2])) throw new Error("Duplicate SHA256SUMS entry: " + m[2]);
      sums.set(m[2], m[1]);
    }
    if (!sums.has("backup-manifest.json")) {
      throw new Error("backup-manifest.json is not covered by SHA256SUMS.");
    }
    // Verify no unexpected or unchecksummed files exist inside the backup directory.
    const onDisk = new Set<string>();
    const walk = (dir: string, prefix: string) => {
      for (const entry of readdirSync(dir)) {
        const rel = prefix ? `${prefix}/${entry}` : entry;
        const full = join(dir, entry);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) throw new Error("Unexpected symlink in backup: " + rel);
        if (st.isDirectory()) walk(full, rel);
        else if (st.isFile()) {
          if (rel !== "SHA256SUMS") onDisk.add(rel);
        } else {
          throw new Error("Unsupported file type in backup: " + rel);
        }
      }
    };
    walk(bdir, "");
    for (const rel of onDisk) {
      if (!sums.has(rel)) throw new Error("Unchecksummed file found in backup: " + rel);
    }
    for (const entry of [...manifest.databases, ...manifest.files]) {
      if (typeof entry?.relativePath !== "string" || typeof entry?.sha256 !== "string") {
        throw new Error("Invalid manifest entry.");
      }
      const recorded = sums.get(entry.relativePath);
      if (!recorded || recorded !== entry.sha256) {
        throw new Error("Manifest checksum mismatch for " + entry.relativePath);
      }
      const full = join(bdir, entry.relativePath);
      if (!existsSync(full) || lstatSync(full).isSymbolicLink()) {
        throw new Error("Manifest file missing or symlinked: " + entry.relativePath);
      }
      const digest = createHash("sha256").update(readFileSync(full)).digest("hex");
      if (digest !== entry.sha256) {
        throw new Error("Disk checksum mismatch for " + entry.relativePath);
      }
    }
    const modPath = join(bdir, "moderation/policy.json");
    if (existsSync(modPath)) {
      const policy = JSON.parse(readFileSync(modPath, "utf8"));
      if (policy?.version !== 1) {
        throw new Error("Invalid moderation policy version in backup.");
      }
    }
  ' "$bdir"

  printf 'Backup verified OK: %s (%d checksummed files, %d SQLite DBs passed PRAGMA integrity_check)\n' \
    "$bdir" "$line_count" "$verified_dbs"
}

run_backup() {
  [[ -d "$STATE_DIR" ]] || die "State directory does not exist: $STATE_DIR"
  if [[ -z "$STUDIO_DIR" ]]; then
    if [[ -d "$STATE_DIR/studio" ]]; then
      STUDIO_DIR="$STATE_DIR/studio"
    elif [[ "$STATE_DIR" == "/var/lib/napplet-space" && -d "/var/lib/napplet-studio/data" ]]; then
      STUDIO_DIR="/var/lib/napplet-studio/data"
    else
      STUDIO_DIR="$STATE_DIR/studio"
    fi
  fi
  if [[ -z "$MODERATION_FILE" ]]; then
    MODERATION_FILE="$STATE_DIR/moderation/policy.json"
  fi
  if [[ -z "$BUILDER_CVM_DB" ]]; then
    BUILDER_CVM_DB="$STATE_DIR/builder-cvm/builder.sqlite"
  fi
  if [[ -z "$OUT_DIR" ]]; then
    OUT_DIR="/var/backups/napplet-space/backup-$(date -u +%Y%m%dT%H%M%SZ)"
  fi

  [[ ! -e "$OUT_DIR" ]] || die "Output backup directory already exists: $OUT_DIR"
  mkdir -p "$(dirname "$OUT_DIR")"

  local staging
  staging=$(mktemp -d "$(dirname "$OUT_DIR")/.backup-staging-XXXXXX")
  chmod 700 "$staging"
  cleanup_staging() {
    if [[ -n "${staging:-}" && -d "$staging" ]]; then
      rm -rf "$staging"
    fi
  }
  trap cleanup_staging EXIT

  mkdir -p "$staging/databases" "$staging/metadata"
  local records_file="$staging/.records.tsv"
  : > "$records_file"

  record_entry() {
    local kind=$1
    local name=$2
    local rel=$3
    local src=$4
    local full="$staging/$rel"
    local sha bytes
    sha=$(compute_sha256 "$full")
    bytes=$(file_size_bytes "$full")
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$kind" "$name" "$rel" "$src" "$sha" "$bytes" >> "$records_file"
  }

  snapshot_db_if_present() {
    local name=$1
    local src=$2
    local rel=$3
    if [[ ! -e "$src" ]]; then
      return 0
    fi
    [[ -f "$src" && ! -L "$src" ]] || die "Refusing to snapshot non-regular SQLite path ($name): $src"
    sqlite_snapshot "$src" "$staging/$rel"
    sqlite_integrity_check "$staging/$rel"
    record_entry "db" "$name" "$rel" "$src"
  }

  # Snapshot all active SQLite databases
  snapshot_db_if_present "catalog-index" "$STATE_DIR/index/catalog.sqlite" "databases/index/catalog.sqlite"
  snapshot_db_if_present "catalog-discovery" "$STATE_DIR/index/discovery.sqlite" "databases/index/discovery.sqlite"
  snapshot_db_if_present "community" "$STATE_DIR/community/community.sqlite" "databases/community/community.sqlite"
  snapshot_db_if_present "blossom" "$STATE_DIR/blossom/index.sqlite" "databases/blossom/index.sqlite"
  snapshot_db_if_present "studio-requests" "$STUDIO_DIR/requests.sqlite" "databases/studio/requests.sqlite"
  snapshot_db_if_present "studio-state" "$STUDIO_DIR/studio.sqlite" "databases/studio/studio.sqlite"
  if [[ -d "$STUDIO_DIR/owners" ]]; then
    local owner_db owner_dir owner_name
    while IFS= read -r owner_db; do
      [[ -n "$owner_db" ]] || continue
      owner_dir=$(dirname "$owner_db")
      owner_name=$(basename "$owner_dir")
      if [[ "$owner_name" =~ ^[A-Za-z0-9._-]+$ ]]; then
        snapshot_db_if_present "studio-state:$owner_name" "$owner_db" "databases/studio/owners/$owner_name/studio.sqlite"
      fi
    done < <(find "$STUDIO_DIR/owners" -mindepth 2 -maxdepth 2 -name 'studio.sqlite' -type f 2>/dev/null | LC_ALL=C sort)
  fi
  snapshot_db_if_present "builder-cvm" "$BUILDER_CVM_DB" "databases/builder-cvm/builder.sqlite"
  snapshot_db_if_present "cvm" "$STATE_DIR/cvm/boards.sqlite" "databases/cvm/boards.sqlite"
  snapshot_db_if_present "cvm-dynamic" "$STATE_DIR/cvm/boards.sqlite.dynamic.sqlite" "databases/cvm/boards.sqlite.dynamic.sqlite"

  # Snapshot moderation policy JSON if present
  if [[ -e "$MODERATION_FILE" ]]; then
    [[ -f "$MODERATION_FILE" && ! -L "$MODERATION_FILE" ]] || die "Moderation policy is not a regular file: $MODERATION_FILE"
    mkdir -p "$staging/moderation"
    cp "$MODERATION_FILE" "$staging/moderation/policy.json"
    chmod 600 "$staging/moderation/policy.json"
    record_entry "file" "moderation-policy" "moderation/policy.json" "$MODERATION_FILE"
  fi

  # Capture current release symlinks & public deploy manifest metadata (never secrets!)
  local meta_root=""
  if [[ "$DEPLOY_ROOT_EXPLICIT" -eq 1 || "$STATE_DIR_EXPLICIT" -eq 0 ]]; then
    if [[ -d "$DEPLOY_ROOT" ]]; then
      meta_root="$DEPLOY_ROOT"
    fi
  fi

  [[ -n "$BUN_BIN" ]] || die "bun is required to write backup-manifest.json and release metadata."
  "$BUN_BIN" -e '
    import { existsSync, lstatSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
    import { join } from "node:path";

    const [staging, metaRoot] = process.argv.slice(1);
    const readLinkSafe = (p: string) => {
      try {
        const st = lstatSync(p);
        return st.isSymbolicLink() ? readlinkSync(p) : null;
      } catch {
        return null;
      }
    };
    const releases = metaRoot
      ? {
          deployRoot: metaRoot,
          legacyCurrent: readLinkSafe(join(metaRoot, "current")),
          services: {
            current: readLinkSafe(join(metaRoot, "releases/services/current")),
            previous: readLinkSafe(join(metaRoot, "releases/services/previous")),
          },
          web: {
            current: readLinkSafe(join(metaRoot, "releases/web/current")),
            previous: readLinkSafe(join(metaRoot, "releases/web/previous")),
          },
        }
      : { deployRoot: null, legacyCurrent: null, services: { current: null, previous: null }, web: { current: null, previous: null } };
    writeFileSync(join(staging, "metadata/releases.json"), JSON.stringify(releases, null, 2) + "\n", { mode: 0o600 });

    if (metaRoot) {
      const candidates = [
        join(metaRoot, "releases/services/current/deploy/manifest.json"),
        join(metaRoot, "current/deploy/manifest.json"),
        join(metaRoot, "deploy/manifest.json"),
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          writeFileSync(join(staging, "metadata/deploy-manifest.json"), readFileSync(candidate, "utf8"), { mode: 0o600 });
          break;
        }
      }
      const profilePath = join(metaRoot, "shared/deploy-profile");
      if (existsSync(profilePath)) {
        writeFileSync(join(staging, "metadata/deploy-profile"), readFileSync(profilePath, "utf8"), { mode: 0o600 });
      }
    }
  ' "$staging" "$meta_root"

  record_entry "file" "releases-metadata" "metadata/releases.json" "${meta_root:-none}"
  if [[ -f "$staging/metadata/deploy-manifest.json" ]]; then
    record_entry "file" "deploy-manifest" "metadata/deploy-manifest.json" "${meta_root}/deploy/manifest.json"
  fi
  if [[ -f "$staging/metadata/deploy-profile" ]]; then
    record_entry "file" "deploy-profile" "metadata/deploy-profile" "${meta_root}/shared/deploy-profile"
  fi

  # Generate backup-manifest.json from recorded entries
  "$BUN_BIN" -e '
    import { readFileSync, writeFileSync } from "node:fs";
    import { hostname } from "node:os";
    import { join } from "node:path";

    const [staging, recordsPath, engine, stateDir, studioDir] = process.argv.slice(1);
    const lines = readFileSync(recordsPath, "utf8").split("\n").filter(Boolean);
    const databases: Array<Record<string, unknown>> = [];
    const files: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      const [kind, name, relativePath, sourcePath, sha256, bytesStr] = line.split("\t");
      const entry = { name, relativePath, sourcePath, sha256, bytes: Number(bytesStr) };
      if (kind === "db") databases.push({ ...entry, integrity: "ok" });
      else files.push(entry);
    }
    const manifest = {
      schema: "soytec-backup/v1",
      createdAt: new Date().toISOString(),
      hostname: hostname(),
      sqliteEngine: engine,
      stateDir,
      studioDir,
      databases,
      files,
    };
    writeFileSync(join(staging, "backup-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
  ' "$staging" "$records_file" "$ACTIVE_ENGINE" "$STATE_DIR" "$STUDIO_DIR"

  rm -f "$records_file"

  # Write deterministic SHA256SUMS covering all files in the backup directory
  local rel_list
  rel_list=$(cd "$staging" && find . -type f ! -name 'SHA256SUMS' | sed 's|^\./||' | LC_ALL=C sort)
  : > "$staging/SHA256SUMS"
  local rel sha
  while IFS= read -r rel; do
    [[ -n "$rel" ]] || continue
    sha=$(compute_sha256 "$staging/$rel")
    printf '%s  %s\n' "$sha" "$rel" >> "$staging/SHA256SUMS"
  done <<< "$rel_list"
  chmod 600 "$staging/SHA256SUMS"

  # Self-verify before publishing backup directory atomically
  verify_backup "$staging" >/dev/null

  mv "$staging" "$OUT_DIR"
  staging=""
  trap - EXIT
  printf 'Backup created and verified: %s (engine=%s)\n' "$OUT_DIR" "$ACTIVE_ENGINE"
}

run_full_archive() {
  [[ "$RETAIN_COUNT" =~ ^[1-9][0-9]*$ ]] || die "Invalid --retain value \"$RETAIN_COUNT\" (expected positive integer)."
  [[ -d "$STATE_DIR" ]] || die "State directory does not exist: $STATE_DIR"
  local backup_data_py="$SCRIPT_DIR/backup-data.py"
  [[ -f "$backup_data_py" ]] || die "Missing $backup_data_py for full-state archive backup."

  if [[ "$NO_QUIESCE" -eq 0 ]]; then
    [[ $EUID -eq 0 ]] || die "Run full-state backup as root (or pass --no-quiesce for isolated archive tests)."
    if command -v flock >/dev/null 2>&1; then
      mkdir -p "$(dirname "$LOCK_FILE")"
      exec 9>"$LOCK_FILE"
      flock -n 9 || die "A deployment or backup is already running."
    fi
  fi

  local pm2_bin="$DEPLOY_ROOT/tools/node_modules/pm2/bin/pm2"
  if [[ "$NO_QUIESCE" -eq 0 ]]; then
    [[ -f "$pm2_bin" ]] || die "PM2 installation not found at $pm2_bin."
  fi

  pm2_run_backup() {
    runuser -u "$SERVICE_USER" -- env PM2_HOME="$STATE_DIR/pm2" node "$pm2_bin" "$@"
  }

  local release_path=""
  if [[ -L "$DEPLOY_ROOT/current" || -d "$DEPLOY_ROOT/current" ]]; then
    release_path=$(readlink -f "$DEPLOY_ROOT/current" 2>/dev/null || true)
  elif [[ -L "$DEPLOY_ROOT/releases/services/current" || -d "$DEPLOY_ROOT/releases/services/current" ]]; then
    release_path=$(readlink -f "$DEPLOY_ROOT/releases/services/current" 2>/dev/null || true)
  fi
  local release_name="unknown"
  if [[ -n "$release_path" ]]; then
    release_name=$(basename "$release_path")
  fi

  if [[ -z "$STUDIO_DIR" ]]; then
    if [[ -d "$STATE_DIR/studio" ]]; then
      STUDIO_DIR="$STATE_DIR/studio"
    elif [[ "$STATE_DIR" == "/var/lib/napplet-space" && -d "/var/lib/napplet-studio/data" ]]; then
      STUDIO_DIR="/var/lib/napplet-studio/data"
    fi
  fi

  mkdir -p "$BACKUP_ROOT"
  chmod 700 "$BACKUP_ROOT"
  local work
  work=$(mktemp -d "$BACKUP_ROOT/.snapshot-XXXXXXXX")
  chmod 700 "$work"

  local stopped=0
  local cvm_systemd=0
  local apps_to_stop=()

  restart_quiesced() {
    if [[ "${#apps_to_stop[@]}" -gt 0 ]]; then
      pm2_run_backup restart "${apps_to_stop[@]}"
    fi
    if [[ "$cvm_systemd" -eq 1 ]]; then
      systemctl start napplet-cvm.service
    fi
  }

  recover_full_archive() {
    local code=$?
    trap - EXIT
    if [[ "$stopped" -eq 1 ]]; then
      restart_quiesced || code=1
    fi
    rm -rf "$work"
    exit "$code"
  }
  trap recover_full_archive EXIT

  if [[ "$NO_QUIESCE" -eq 0 ]]; then
    if [[ -n "$release_path" && -f "$release_path/dynamic-backends-enabled" ]] || \
      { command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet napplet-cvm.service 2>/dev/null; }; then
      cvm_systemd=1
    fi

    local candidates=(napplet-relay napplet-blossom napplet-grasp napplet-indexer napplet-catalog napplet-web napplet-builder-cvm)
    if [[ "$cvm_systemd" -ne 1 ]]; then
      candidates+=(napplet-cvm)
    fi

    local pm2_jlist=""
    pm2_jlist=$(pm2_run_backup jlist 2>/dev/null || printf '[]')
    local active_names=""
    active_names=$(python3 -c '
import json, sys
wanted = set(sys.argv[1:])
try:
    items = json.loads(sys.stdin.read() or "[]")
except Exception:
    items = []
seen = []
for item in items:
    name = item.get("name")
    status = (item.get("pm2_env") or {}).get("status")
    if name in wanted and status != "stopped" and name not in seen:
        seen.append(name)
for name in seen:
    print(name)
' "${candidates[@]}" <<< "$pm2_jlist")
    local app_name
    while IFS= read -r app_name; do
      [[ -n "$app_name" ]] || continue
      apps_to_stop+=("$app_name")
    done <<< "$active_names"

    # Quiesce only this installation. Caddy and co-hosted sites keep running.
    stopped=1
    # Stop CVM first: drain bounded calls/builds and checkpoint boards.sqlite + boards.sqlite.dynamic.sqlite.
    if [[ "$cvm_systemd" -eq 1 ]]; then
      systemctl stop napplet-cvm.service
    fi
    if [[ "${#apps_to_stop[@]}" -gt 0 ]]; then
      pm2_run_backup stop "${apps_to_stop[@]}"
    fi
    python3 "$backup_data_py" snapshot \
      --state "$STATE_DIR" \
      --shared "$DEPLOY_ROOT/shared" \
      --destination "$work/snapshot" \
      --release "$release_name"
    restart_quiesced
    stopped=0
  else
    python3 "$backup_data_py" snapshot \
      --state "$STATE_DIR" \
      --shared "$DEPLOY_ROOT/shared" \
      --destination "$work/snapshot" \
      --release "$release_name"
  fi

  # Normalize any WAL SQLite DBs in the snapshot without skewing quiesced state or deadlocking
  # on live exclusive process-ownership lockfiles (index/writer.sqlite, blossom/process.sqlite).
  local snap_db rel_db live_db base_db
  while IFS= read -r snap_db; do
    [[ -n "$snap_db" ]] || continue
    rel_db="${snap_db#"$work/snapshot/state/"}"
    base_db=$(basename "$snap_db")
    if [[ "$base_db" == "writer.sqlite" || "$base_db" == "process.sqlite" ]]; then
      # Ephemeral process-ownership lockfiles hold BEGIN EXCLUSIVE while live; never re-read
      # them live and drop any transient WAL/SHM sidecars in the snapshot.
      rm -f "${snap_db}-wal" "${snap_db}-shm"
      continue
    fi
    if [[ "$NO_QUIESCE" -eq 1 ]]; then
      live_db="$STATE_DIR/$rel_db"
      if [[ -f "$live_db" ]]; then
        sqlite_snapshot "$live_db" "$snap_db"
      fi
      rm -f "${snap_db}-wal" "${snap_db}-shm"
    elif [[ -f "${snap_db}-wal" || -f "${snap_db}-shm" ]]; then
      # Quiesced snapshot already captured a point-in-time copy; normalize the snapshot copy
      # in place without ever re-reading the restarted live database.
      sqlite_snapshot "$snap_db" "${snap_db}.clean" rw
      mv -f "${snap_db}.clean" "$snap_db"
      rm -f "${snap_db}-wal" "${snap_db}-shm"
    fi
    sqlite_integrity_check "$snap_db"
  done < <(find "$work/snapshot/state" -type f -name '*.sqlite' | LC_ALL=C sort)

  # Hot-snapshot Hosted Studio SQLite databases (never copying vault.key or cvm.key).
  if [[ -n "$STUDIO_DIR" && -d "$STUDIO_DIR" ]]; then
    if [[ -f "$STUDIO_DIR/requests.sqlite" && ! -L "$STUDIO_DIR/requests.sqlite" ]]; then
      sqlite_snapshot "$STUDIO_DIR/requests.sqlite" "$work/snapshot/state/studio/requests.sqlite"
      sqlite_integrity_check "$work/snapshot/state/studio/requests.sqlite"
    fi
    if [[ -f "$STUDIO_DIR/studio.sqlite" && ! -L "$STUDIO_DIR/studio.sqlite" ]]; then
      sqlite_snapshot "$STUDIO_DIR/studio.sqlite" "$work/snapshot/state/studio/studio.sqlite"
      sqlite_integrity_check "$work/snapshot/state/studio/studio.sqlite"
    fi
    if [[ -d "$STUDIO_DIR/owners" ]]; then
      local owner_db owner_dir owner_name
      while IFS= read -r owner_db; do
        [[ -n "$owner_db" ]] || continue
        owner_dir=$(dirname "$owner_db")
        owner_name=$(basename "$owner_dir")
        if [[ "$owner_name" =~ ^[A-Za-z0-9._-]+$ ]]; then
          sqlite_snapshot "$owner_db" "$work/snapshot/state/studio/owners/$owner_name/studio.sqlite"
          sqlite_integrity_check "$work/snapshot/state/studio/owners/$owner_name/studio.sqlite"
        fi
      done < <(find "$STUDIO_DIR/owners" -mindepth 2 -maxdepth 2 -name 'studio.sqlite' -type f 2>/dev/null | LC_ALL=C sort)
    fi
  fi

  local name
  name="napplet-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
  if [[ -e "$BACKUP_ROOT/$name" ]]; then
    sleep 1
    name="napplet-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
  fi
  python3 "$backup_data_py" pack --snapshot "$work/snapshot" --archive "$work/$name"
  python3 "$backup_data_py" verify --archive "$work/$name" >/dev/null
  mv "$work/$name" "$work/$name.sha256" "$BACKUP_ROOT/"

  # Retain N newest verified daily archives; incomplete staging directories never count.
  python3 - "$BACKUP_ROOT" "$RETAIN_COUNT" <<'PY'
from pathlib import Path
import sys

root = Path(sys.argv[1])
retain = int(sys.argv[2])
for archive in sorted(root.glob('napplet-????????T??????Z.tar.gz'), reverse=True)[retain:]:
    archive.unlink()
    archive.with_name(archive.name + '.sha256').unlink(missing_ok=True)
PY

  rm -rf "$work"
  trap - EXIT
  printf 'Verified backup: %s/%s\n' "$BACKUP_ROOT" "$name"
}

run_restore() {
  [[ -n "$TARGET_DIR" ]] || die "--restore requires --target <state-dir>"
  if [[ -f "$RESTORE_DIR" && ! -L "$RESTORE_DIR" ]]; then
    local backup_data_py="$SCRIPT_DIR/backup-data.py"
    [[ -f "$backup_data_py" ]] || die "Missing $backup_data_py required to restore archive: $RESTORE_DIR"
    python3 "$backup_data_py" verify --archive "$RESTORE_DIR" >/dev/null
    if [[ "$DRY_RUN" -eq 1 ]]; then
      printf '[dry-run] Would restore full-state archive %s -> %s\n' "$RESTORE_DIR" "$TARGET_DIR"
      return 0
    fi
    python3 "$backup_data_py" restore --archive "$RESTORE_DIR" --destination "$TARGET_DIR"
    printf 'Restored and verified full-state archive %s -> %s\n' "$RESTORE_DIR" "$TARGET_DIR"
    return 0
  fi
  if [[ -z "$STUDIO_TARGET" ]]; then
    STUDIO_TARGET="$TARGET_DIR/studio"
  fi

  # Always verify the backup completely before touching anything on disk.
  verify_backup "$RESTORE_DIR"

  local non_empty_dirs=()
  if is_dir_non_empty "$TARGET_DIR"; then
    non_empty_dirs+=("$TARGET_DIR")
  fi
  if [[ "$STUDIO_TARGET" != "$TARGET_DIR/studio" ]] && is_dir_non_empty "$STUDIO_TARGET"; then
    non_empty_dirs+=("$STUDIO_TARGET")
  fi

  if [[ "${#non_empty_dirs[@]}" -gt 0 && "$FORCE" -ne 1 ]]; then
    local joined_dirs
    joined_dirs=$(printf '%s, ' "${non_empty_dirs[@]}")
    joined_dirs="${joined_dirs%, }"
    if [[ "$DRY_RUN" -eq 1 ]]; then
      printf '[dry-run] Target directory is non-empty (%s); real restore will refuse without --force.\n' "$joined_dirs"
    else
      die "Refusing to overwrite non-empty target directory ($joined_dirs). Pass --force to overwrite."
    fi
  fi

  local restore_plan
  restore_plan=$("$BUN_BIN" -e '
    import { readFileSync } from "node:fs";
    import { join } from "node:path";

    const [bdir, targetDir, studioTarget] = process.argv.slice(1);
    const manifest = JSON.parse(readFileSync(join(bdir, "backup-manifest.json"), "utf8"));
    const rows: string[] = [];
    for (const db of manifest.databases) {
      const rel = String(db.relativePath);
      if (rel.startsWith("databases/studio/")) {
        const sub = rel.slice("databases/studio/".length);
        rows.push(`db\t${rel}\t${join(studioTarget, sub)}\t${db.sha256}`);
      } else if (rel.startsWith("databases/")) {
        const sub = rel.slice("databases/".length);
        rows.push(`db\t${rel}\t${join(targetDir, sub)}\t${db.sha256}`);
      } else {
        throw new Error("Unexpected database path in manifest: " + rel);
      }
    }
    for (const file of manifest.files) {
      const rel = String(file.relativePath);
      if (rel === "moderation/policy.json") {
        rows.push(`file\t${rel}\t${join(targetDir, "moderation/policy.json")}\t${file.sha256}`);
      }
    }
    process.stdout.write(rows.join("\n") + (rows.length ? "\n" : ""));
  ' "$RESTORE_DIR" "$TARGET_DIR" "$STUDIO_TARGET")

  if [[ -z "$restore_plan" ]]; then
    printf 'No restorable databases or policy files found in %s.\n' "$RESTORE_DIR"
    return 0
  fi

  local kind rel dst expected_sha restored_count=0
  while IFS=$'\t' read -r kind rel dst expected_sha; do
    [[ -n "$rel" ]] || continue
    validate_rel_path "$rel" || die "Unsafe path in restore plan: $rel"
    if [[ "$DRY_RUN" -eq 1 ]]; then
      printf '[dry-run] RESTORE %s/%s -> %s\n' "$RESTORE_DIR" "$rel" "$dst"
      restored_count=$((restored_count + 1))
      continue
    fi
    mkdir -p "$(dirname "$dst")"
    local tmp_dst="${dst}.restore.$$"
    cp "$RESTORE_DIR/$rel" "$tmp_dst"
    chmod 600 "$tmp_dst"
    if [[ "$kind" == "db" ]]; then
      sqlite_integrity_check "$tmp_dst"
      # Clear stale WAL/SHM sidecars before swapping in the clean snapshot DB.
      rm -f "${dst}-wal" "${dst}-shm"
    fi
    mv -f "$tmp_dst" "$dst"
    local actual_sha
    actual_sha=$(compute_sha256 "$dst")
    if [[ "$actual_sha" != "$expected_sha" ]]; then
      die "Post-restore SHA-256 mismatch for $dst"
    fi
    if [[ "$kind" == "db" ]]; then
      sqlite_integrity_check "$dst"
    fi
    restored_count=$((restored_count + 1))
  done <<< "$restore_plan"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run] Would restore %d file(s) from %s into %s.\n' "$restored_count" "$RESTORE_DIR" "$TARGET_DIR"
  else
    printf 'Restored and verified %d file(s) from %s into %s.\n' "$restored_count" "$RESTORE_DIR" "$TARGET_DIR"
  fi
}

case "$MODE" in
  backup) run_backup ;;
  full-archive) run_full_archive ;;
  verify) verify_backup "$VERIFY_DIR" ;;
  restore) run_restore ;;
  *) die "Unknown mode: $MODE" ;;
esac
