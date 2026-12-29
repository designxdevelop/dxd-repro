#!/bin/sh
# Per-user desktop integration. The library and recordings live outside this folder.
set -eu
die() { echo "Repro: $*" >&2; exit 1; }
src=$(CDPATH= cd -P "$(dirname "$0")" && pwd)
[ -x "$src/repro" ] && [ -x "$src/resources/helpers/node" ] &&
  [ -f "$src/resources/app/package.json" ] && [ -f "$src/resources/app/dist/main.cjs" ] &&
  [ -f "$src/resources/workspace/server/index.mjs" ] || die "Extract the full Repro archive before installing."
case $HOME in /*) ;; *) die "HOME must be an absolute path." ;; esac
case ${XDG_DATA_HOME:-} in /*) data=$XDG_DATA_HOME ;; *) data=$HOME/.local/share ;; esac
app=$data/repro-desktop
bin=$HOME/.local/bin/repro
id=dev.repro.Repro
desktop=$data/applications/$id.desktop
icon=$data/icons/hicolor/512x512/apps/$id.png

# Refuse to overwrite an unrelated app, command or desktop entry.
[ ! -L "$app" ] || die "Refusing to replace a symbolic link at $app."
if [ -e "$app" ]; then
  [ -f "$app/.repro-install" ] || die "An unrelated installation already exists at $app."
else
  for file in "$desktop" "$icon"; do
    [ ! -e "$file" ] && [ ! -L "$file" ] || die "A file already exists at $file."
  done
fi
if [ -L "$bin" ] || [ -e "$bin" ]; then
  [ -L "$bin" ] && [ "$(readlink "$bin")" = "$app/repro" ] || die "A command already exists at $bin."
fi

# The desktop specification requires quoting twice, for the value and for Exec.
case $bin in *'='*|*[[:cntrl:]]*) die "The command path contains a character unsupported by desktop launchers." ;; esac
exec_path=$(printf '%s\n' "$bin" | sed -e 's/\\/\\\\\\\\/g' -e 's/["$`]/\\\\&/g' -e 's/%/%%/g')
mkdir -p "$(dirname "$bin")" "$(dirname "$desktop")" "$(dirname "$icon")"
stage=$(mktemp -d "$data/.repro-install.XXXXXXXX")
cleanup() {
  if [ -d "$stage/previous" ] && [ ! -e "$app" ]; then mv "$stage/previous" "$app" || return; fi
  rm -rf "$stage"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
case "$stage/" in "$src/"*) die "Extract the app outside your desktop data folder first." ;; esac
cp -R "$src" "$stage/app"
touch "$stage/app/.repro-install"
cp "$stage/app/resources/workspace/dist/icon-512.png" "$stage/icon"
cat > "$stage/desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Repro
Comment=Record a bug and send it to a coding agent
Exec="$exec_path" %u
Icon=$id
StartupWMClass=$id
Terminal=false
Categories=AudioVideo;Recorder;
MimeType=x-scheme-handler/repro;
EOF

if [ -d "$app" ]; then mv "$app" "$stage/previous"; fi
mv "$stage/app" "$app"
if [ ! -L "$bin" ]; then ln -s "$app/repro" "$bin"; fi
mv -f "$stage/icon" "$icon"
mv -f "$stage/desktop" "$desktop"
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$data/applications" || echo "Repro: sign out and back in to refresh desktop entries." >&2
fi
printf 'Repro installed. Launch it from your app menu or run "%s".\n' "$bin"
