#!/bin/bash
set -euo pipefail
umask 077

root=/workspace/agamajung/auto-deploy
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."
exec 9>>"$root/controller.lock"
/usr/bin/flock --nonblock --conflict-exit-code 75 9

# Only the installed controller owns recovery. It cannot itself be the
# watchdog because an empty PM2 daemon would have no process to run it.
if [[ $PWD == "$root"/controllers/* && -f .installed ]]; then
  marker=$(mktemp "$root/.recovery-controller.XXXXXXXX")
  printf '%s\n' "$PWD" >"$marker"
  mv -T -- "$marker" "$root/recovery-controller"
  clean=(env -i "HOME=$HOME" "USER=$(id -un)" "LOGNAME=$(id -un)" "PATH=$PATH" TZ=Asia/Seoul)
  if [[ -n ${PM2_HOME:-} ]]; then clean+=("PM2_HOME=$PM2_HOME"); fi
  "${clean[@]}" setsid --fork "$PWD/tools/auto-deploy/recover.sh" 3>&- 9>&- </dev/null >>"$root/recovery.log" 2>&1
fi

exec "$PWD/tools/preflight/node.sh" --import tsx tools/auto-deploy/index.ts
