#!/bin/sh
# Test only. A private Sway process owns one virtual monitor. Refuse to
# connect to an existing compositor, display, PipeWire server or user bus.
set -eu
[ -z "${DISPLAY:-}${WAYLAND_DISPLAY:-}${XDG_RUNTIME_DIR:-}${DBUS_SESSION_BUS_ADDRESS:-}" ] || exit 1
export XDG_RUNTIME_DIR="$HOME/test-runtime"
mkdir -m 700 "$XDG_RUNTIME_DIR"
export XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=sway
export WLR_BACKENDS=headless WLR_LIBINPUT_NO_DEVICES=1 WLR_RENDERER=pixman
command -v gdbus >/dev/null || { echo "Install gdbus to check portal readiness." >&2; exit 1; }
cd "$XDG_RUNTIME_DIR"
cat > sway.conf <<'SWAY'
output HEADLESS-1 mode 1280x800
xwayland disable
SWAY
cat > chooser <<'CHOOSER'
#!/bin/sh
echo request >> "$XDG_RUNTIME_DIR/requests"
if [ ! -f "$XDG_RUNTIME_DIR/cancelled" ]; then
  cat >/dev/null
  touch "$XDG_RUNTIME_DIR/cancelled"
  exit 0
fi
grep -F 'HEADLESS-1' | head -1
CHOOSER
chmod u+x chooser
cat > screencast.conf <<'CONF'
[screencast]
chooser_type=dmenu
chooser_cmd="$XDG_RUNTIME_DIR/chooser"
CONF

exec dbus-run-session -- sh -eu -s -- "$@" <<'RUN'
  cleanup() {
    rc=$?
    if [ "$rc" -ne 0 ]; then
      grep -E 'chooser|session closed|screencopy|\[ERROR\]' wlr.log || true
      for file in *.log; do echo "$file"; tail -18 "$file"; done
    fi
    for pid in $children; do kill "$pid" 2>/dev/null || true; done
  }
  sway -c "$XDG_RUNTIME_DIR/sway.conf" >sway.log 2>&1 &
  children=$!
  trap cleanup EXIT
  for i in $(seq 1 100); do
    for socket in wayland-*; do
      if [ -S "$socket" ]; then export WAYLAND_DISPLAY="$socket"; break 2; fi
    done
    sleep 0.05
  done
  test -n "${WAYLAND_DISPLAY:-}"
  dbus-update-activation-environment WAYLAND_DISPLAY XDG_CURRENT_DESKTOP XDG_SESSION_TYPE XDG_RUNTIME_DIR
  pipewire >pipewire.log 2>&1 &
  children="$! $children"
  for i in $(seq 1 100); do
    if pw-cli info 0 >/dev/null 2>&1; then break; fi
    sleep 0.05
  done
  pw-cli info 0 >/dev/null
  wireplumber >wireplumber.log 2>&1 &
  children="$! $children"
  /usr/libexec/xdg-desktop-portal-wlr -l DEBUG -c "$XDG_RUNTIME_DIR/screencast.conf" >wlr.log 2>&1 &
  children="$! $children"
  /usr/libexec/xdg-desktop-portal >portal.log 2>&1 &
  children="$! $children"
  screencast_ready() {
    gdbus introspect --session --dest org.freedesktop.portal.Desktop --object-path /org/freedesktop/portal/desktop 2>/dev/null |
      grep -q "interface org.freedesktop.portal.ScreenCast"
  }
  for i in $(seq 1 100); do
    if screencast_ready; then break; fi
    sleep 0.05
  done
  screencast_ready || { echo "ScreenCast portal unavailable" >&2; exit 1; }
  if [ "${REPRO_LINUX_AUDIO:-}" = synthetic ]; then
    # A private PulseAudio server with no device discovery. Its only input
    # is the monitor of a null sink fed by a generated test signal.
    export PULSE_RUNTIME_PATH="$XDG_RUNTIME_DIR/synthetic-input"
    mkdir -m 700 "$PULSE_RUNTIME_PATH"
    export ALSA_CONFIG_PATH="$XDG_RUNTIME_DIR/virtual-asound.conf"
    echo 'pcm.!default { type null }' > "$ALSA_CONFIG_PATH"
    pulseaudio -n --daemonize=no --exit-idle-time=-1 --disable-shm=yes \
      -L module-native-protocol-unix \
      -L "module-null-sink sink_name=fixture" \
      -L "module-remap-source master=fixture.monitor source_name=synthetic" >pulse.log 2>&1 &
    children="$! $children"
    for i in $(seq 1 100); do
      if pactl info >/dev/null 2>&1; then break; fi
      sleep 0.05
    done
    pactl set-default-source synthetic
    test "$(pactl get-default-source)" = synthetic
    ffmpeg -nostdin -loglevel error -re -f lavfi -i sine=frequency=643:sample_rate=48000 -f pulse -device fixture signal >tone.log 2>&1 &
    children="$! $children"
  fi
  "$@"
  count=$(wc -l < requests)
  echo "Wayland chooser calls for one cancellation and two recordings: $count"
  test "$count" -eq 3
RUN
