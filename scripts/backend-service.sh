#!/usr/bin/env bash
set -Eeuo pipefail

# Configure and restart systemd napplet-cvm.service with bounded offline backend workers.
# Preserves existing shared/cvm.env settings (SPACE_TURN_*, SPACE_MODERATION_FILE,
# SPACE_DYNAMIC_*, SPACE_CVM_*) while updating the active release and worker bundle path.

release=${1:?release directory required}
bun_bin=${2:?bun binary required}
deploy_root=${3:-/opt/napplet-space}
state_dir=${4:-/var/lib/napplet-space}
service_user=${5:-${NAPPLET_SERVICE_USER:-napplet}}
service_file=${NAPPLET_CVM_SERVICE_FILE:-/etc/systemd/system/napplet-cvm.service}
skip_systemctl=${NAPPLET_SKIP_SYSTEMCTL:-0}

if [[ "$skip_systemctl" != 1 ]]; then
  [[ $EUID == 0 ]] || { echo 'Configure the CVM service as root.' >&2; exit 1; }
fi
release_real=$(cd "$release" 2>/dev/null && pwd -P || true)
deploy_root_real=$(cd "$deploy_root" 2>/dev/null && pwd -P || true)
[[ -n "$release_real" && -n "$deploy_root_real" && "$release_real" == "$deploy_root_real"/releases/* && -x "$bun_bin" ]] || {
  echo "Invalid release or bun binary for backend-service.sh: release=$release bun=$bun_bin" >&2
  exit 1
}

cvm_env="$deploy_root/shared/cvm.env"
cvm_env_prev="$deploy_root/shared/cvm.env.previous"
mkdir -p "$deploy_root/shared" "$(dirname "$service_file")"

if [[ -f "$cvm_env" && ! -L "$cvm_env" ]]; then
  cp "$cvm_env" "${cvm_env_prev}.next.$$"
  chmod 600 "${cvm_env_prev}.next.$$"
  mv -f "${cvm_env_prev}.next.$$" "$cvm_env_prev"
fi

# Only this narrow allowlisted configuration crosses into the CVM; never the whole server.env.
# Preserve existing shared/cvm.env entries as fallback defaults when not explicitly overridden in env.
python3 - "$cvm_env" "$release" <<'PY'
import os
import shlex
import sys

env_path, release_dir = sys.argv[1], sys.argv[2]
fields = [
    'SPACE_CVM_KEY_PATH',
    'SPACE_CVM_DATA_PATH',
    'SPACE_CVM_RELAYS',
    'SPACE_CVM_PUBLIC_RELAYS',
    'SPACE_CVM_ANNOUNCE',
    'SPACE_CVM_MAX_PEERS',
    'SPACE_TURN_URLS',
    'SPACE_TURN_SECRET_PATH',
    'SPACE_TURN_RELAY_ONLY',
    'SPACE_DYNAMIC_CREATORS',
    'SPACE_DYNAMIC_SOURCE_ORIGINS',
    'SPACE_MODERATION_FILE',
]

existing = {}
if os.path.isfile(env_path) and not os.path.islink(env_path):
    with open(env_path, 'r', encoding='utf-8') as f:
        for raw_line in f:
            line = raw_line.strip()
            if not line or line.startswith('#') or '=' not in line:
                continue
            key, val = line.split('=', 1)
            key = key.strip()
            val = val.strip()
            try:
                parsed = shlex.split(val)
                existing[key] = parsed[0] if len(parsed) == 1 else val.strip('"\'')
            except ValueError:
                existing[key] = val.strip('"\'')

values = {}
for key in fields:
    env_val = os.environ.get(key)
    if env_val is not None and env_val != '':
        values[key] = env_val
    elif key in existing:
        values[key] = existing[key]
    else:
        values[key] = ''

dynamic_flag = os.environ.get('SPACE_DYNAMIC_ENABLED')
if dynamic_flag is None or dynamic_flag == '':
    dynamic_flag = existing.get('SPACE_DYNAMIC_ENABLED', '1') or '1'
values['SPACE_DYNAMIC_ENABLED'] = dynamic_flag
if dynamic_flag == '1':
    values['SPACE_DYNAMIC_BUNDLE_DIR'] = release_dir + '/bin/backend-workers'
else:
    values['SPACE_DYNAMIC_BUNDLE_DIR'] = ''

tmp_path = f"{env_path}.next.{os.getpid()}"
with open(tmp_path, 'w', encoding='utf-8') as f:
    for key, value in values.items():
        if any(ord(c) < 32 for c in value):
            raise SystemExit('Invalid CVM configuration: ' + key)
        escaped = value.replace('\\', '\\\\').replace('"', '\\"')
        f.write(f'{key}="{escaped}"\n')
os.chmod(tmp_path, 0o600)
os.replace(tmp_path, env_path)
PY

unit_tmp="${service_file}.next.$$"
cat > "$unit_tmp" <<UNIT
[Unit]
Description=Napplet CVM with bounded offline backend workers
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
User=$service_user
Group=$service_user
WorkingDirectory=$release
EnvironmentFile=$cvm_env
ExecStart=$bun_bin --no-env-file $release/apps/cvm/src/index.ts
Restart=on-failure
RestartSec=3
TimeoutStopSec=45
KillMode=control-group
Delegate=cpu memory pids
DelegateSubgroup=supervisor
OOMPolicy=continue
MemoryMax=1G
MemorySwapMax=0
TasksMax=128
CPUQuota=200%
LimitCORE=0
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=yes
ProtectSystem=strict
ReadWritePaths=$state_dir/cvm /sys/fs/cgroup/system.slice/napplet-cvm.service
UMask=0077
[Install]
WantedBy=multi-user.target
UNIT
chmod 644 "$unit_tmp"
mv -f "$unit_tmp" "$service_file"

if [[ "$skip_systemctl" != 1 ]]; then
  systemctl daemon-reload
  systemctl enable napplet-cvm.service
  systemctl restart napplet-cvm.service
fi
