#!/bin/sh
# Codex caches this plugin away from the original app. Use the runtime saved by
# that app's installer, even when a GUI launch provides only the system PATH.
set -eu
bridge=${0%/*}/server.mjs
directory=${HOME:?}/.config/repro
file=$directory/connection.json
owner=$(/usr/bin/id -u)
if [ -d "$directory" ] && [ ! -L "$directory" ] &&
   [ "$(/usr/bin/stat -f '%u:%OLp' "$directory" 2>/dev/null)" = "$owner:700" ] &&
   [ -f "$file" ] && [ ! -L "$file" ] &&
   [ "$(/usr/bin/stat -f '%u:%OLp:%l' "$file" 2>/dev/null)" = "$owner:600:1" ] &&
   [ "$(/usr/bin/stat -f '%z' "$file")" -le 8192 ]; then
  runtime=$(/usr/bin/plutil -extract macNode raw -o - -- "$file" 2>/dev/null) || runtime=''
  case "$runtime" in
    /*.app/Contents/Helpers/node)
      if [ -f "$runtime" ] && [ -x "$runtime" ] && [ ! -L "$runtime" ]; then
        exec "$runtime" "$bridge"
      fi ;;
  esac
fi
if command -v node >/dev/null 2>&1; then
  exec node "$bridge"
fi
echo 'Repro needs its original Mac app or Node.js 24.2+ on PATH. Reconnect from Codex & MCP in Repro.' >&2
exit 1
