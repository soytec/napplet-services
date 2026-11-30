#!/usr/bin/env bash
set -Eeuo pipefail
[[ $EUID == 0 ]] || { echo 'Install backend sandbox prerequisites as root.' >&2; exit 1; }
deploy_root=${1:-/opt/napplet-space}
soy_bwrap="$deploy_root/tools/soy-bwrap"
install -d -m 755 "$deploy_root/tools"
# Reuse existing soy-bwrap binary when already installed; otherwise install bubblewrap and copy it.
if [[ ! -x "$soy_bwrap" ]]; then
  if ! command -v bwrap >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
    apt-get update -qq
    apt-get install -y -qq --no-upgrade bubblewrap
  fi
  # A dedicated, root-owned executable gives Ubuntu a narrow userns exception.
  # Do not disable apparmor_restrict_unprivileged_userns globally.
  install -o root -g root -m 755 /usr/bin/bwrap "$soy_bwrap"
fi
if [[ -f /sys/module/apparmor/parameters/enabled ]] && grep -q Y /sys/module/apparmor/parameters/enabled; then
  desired_profile=$(cat <<PROFILE
abi <abi/4.0>,
include <tunables/global>
$soy_bwrap flags=(unconfined) {
  userns,
}
PROFILE
)
  current_profile=""
  [[ ! -f /etc/apparmor.d/napplet-bwrap ]] || current_profile=$(cat /etc/apparmor.d/napplet-bwrap)
  if [[ "$current_profile" != "$desired_profile" ]]; then
    printf '%s\n' "$desired_profile" > /etc/apparmor.d/napplet-bwrap
    apparmor_parser -r /etc/apparmor.d/napplet-bwrap
  fi
fi
