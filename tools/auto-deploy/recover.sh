#!/bin/bash
# This session survives a PM2 daemon restart. Only the pinned controller's
# bootstrap launches it. Stop on a controller change or explicit maintenance.
set -eu
umask 077
root=/workspace/agamajung/auto-deploy
cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."
# A duplicate boot of this revision exits immediately. When the installed
# revision changes, the old loop retires and install.lock still serializes passes.
exec 7>>"$root/recovery-${PWD##*/}.lock"
flock --nonblock 7 || exit 0
while [[ $(<"$root/recovery-controller") == "$PWD" ]]; do
  if [[ ! -e "$root/recovery-paused" ]]; then
    flock -n "$root/install.lock" flock -n "$root/pm2.lock" \
      "$PWD/node_modules/node/bin/node" --import tsx tools/auto-deploy/recover.ts --locked-pass || :
  fi
  sleep 60
done
