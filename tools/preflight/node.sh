#!/bin/bash
# PM2 fork interpreter. Preserve the PID, IPC channel and all Node arguments.
set -euo pipefail
cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."
node="$PWD/node_modules/node/bin/node"

log() { printf '%s preflight %s\n' "$(date -u +%FT%TZ)" "$1" >&2; }
fail() { log "$1"; exit 1; }

(
  umask 077
  unset NODE_CHANNEL_FD NODE_OPTIONS
  # Lock the physical checkout, including starts via the current symlink.
  flock -x 8 || fail lock_failed
  modules="$PWD/node_modules"
  marker="$modules/.agamajung-lock"
  [[ -f package-lock.json && ! -L package-lock.json ]] || fail lockfile_invalid
  hash=$(sha256sum package-lock.json | cut -d ' ' -f1) || fail hash_failed
  safe_modules() {
    [[ ! -L $modules && ( ! -e $modules || ( -d $modules && -O $modules && $(realpath -e -- "$modules") == "$modules" ) ) ]]
  }
  ready() {
    [[ -x $node && -f $node && $(realpath -e -- "$node") == "$node" ]] &&
      "$node" -e 'if (process.versions.node.split(".")[0] !== "22" || !require.resolve("tsx").startsWith(process.cwd()+"/node_modules/")) process.exit(1)' >/dev/null 2>&1
  }
  safe_modules || fail unsafe_node_modules
  if [[ ! -f $marker || -L $marker || $(<"$marker") != "$hash" ]] || ! ready; then
    log installing_dependencies
    # npm ci clears the existing tree. Never point it at a shared installation.
    safe_modules || fail unsafe_node_modules
    env -i HOME="$HOME" PATH="$PATH" CI=true npm_config_userconfig=/dev/null \
      npm ci --include=dev >/dev/null 2>&1 || fail install_failed
    safe_modules && ready || fail runtime_invalid
    temp=$(mktemp "$modules/.lock.XXXXXXXX")
    printf '%s\n' "$hash" >"$temp"
    mv -T -- "$temp" "$marker"
  fi
  "$node" tools/preflight/storage.mjs
) 8<.
if [[ ${1:-} != --check-only ]]; then
  exec "$node" "$@"
fi
