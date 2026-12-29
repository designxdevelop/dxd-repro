#!/bin/sh
# Codex may cache the plugin separately and launch without a login shell.
set -eu
case ${XDG_DATA_HOME:-} in /*) data=$XDG_DATA_HOME ;; *) data=${HOME:?}/.local/share ;; esac
app=$data/repro-desktop
node=$app/resources/helpers/node
bridge=${0%/*}/server.mjs
if [ -f "$app/.repro-install" ] && [ -f "$node" ] && [ -x "$node" ] && [ ! -L "$node" ]; then
  exec "$node" "$bridge"
fi
if command -v node >/dev/null 2>&1; then
  exec node "$bridge"
fi
echo 'Run install.sh from your Linux Repro download or install Node.js 24.2+ on PATH.' >&2
exit 1
