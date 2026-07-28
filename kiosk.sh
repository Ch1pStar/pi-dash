#!/usr/bin/env bash
#
# The kiosk stack, on a Pi with no screen attached.
#
# Runs the same compositor and browser flags a dashboard install would use, but
# on wlroots' headless backend, and points a VNC server at the result. That way
# what you see over VNC is the real kiosk - not a desktop approximation of it -
# so layout, fullscreen behaviour and startup order are all actually under test.
#
#   ./kiosk.sh                     # bridge in replay mode (no hardware needed)
#   ./kiosk.sh --usb /dev/ttyACM0  # against the Pico and a live ECU
#
# Anything passed is forwarded to the bridge verbatim.
#
# VNC listens on localhost only - it carries no authentication, so it must not
# go on the network unaided. Reach it by forwarding the port over SSH:
#
#   ssh -L 5900:localhost:5900 rpi5      # from the client, then connect to localhost:5900
#
set -uo pipefail

readonly HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly WIDTH=1024
readonly HEIGHT=600          # App.ts's design resolution; see CLAUDE.md
readonly URL="http://localhost:8113"
readonly VNC_PORT=5900

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

log() { printf '[kiosk]  %s\n' "$*"; }

# Headless only when there is nothing to draw on. Forcing it unconditionally
# would leave a connected panel dark while the dashboard rendered perfectly into
# a buffer nobody could see.
#
# On the DRM backend cage needs to become DRM master, which it gets through
# libseat. That works from this service because seatd is running and `pi` is in
# the `video` group that owns /run/seatd.sock - a lingering user service has no
# logind seat of its own to fall back on.
headless=1
for status in /sys/class/drm/card*/status; do
    [[ -r "$status" ]] || continue
    if [[ "$(cat "$status")" == "connected" ]]; then
        headless=0
        break
    fi
done

if (( headless )); then
    log "no display connected - headless backend, VNC only"
    export WLR_BACKENDS=headless
    export WLR_LIBINPUT_NO_DEVICES=1
    export WLR_HEADLESS_OUTPUTS=1
else
    log "display connected - DRM backend, GPU rendering"
fi

pids=()
cleanup() {
    # Reverse order, so the browser goes before the compositor it draws on.
    for (( i=${#pids[@]}-1; i>=0; i-- )); do
        kill "${pids[i]}" 2>/dev/null
    done
    wait 2>/dev/null
}
trap cleanup EXIT INT TERM

# --- node ------------------------------------------------------------------

# node here comes from nvm, which lives in ~/.nvm and is put on the PATH by a
# login shell's rc files. A systemd unit inherits none of that, so without this
# the service starts, fails with "exec: node: not found", and restarts forever.
# Sourcing nvm.sh rather than hardcoding a path means a `nvm install` later does
# not quietly break booting.
if ! command -v node >/dev/null 2>&1 && [[ -s "$HOME/.nvm/nvm.sh" ]]; then
    # shellcheck disable=SC1091
    . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1
    export PATH
fi
if ! command -v node >/dev/null 2>&1; then
    log "node not found on PATH and no nvm to fall back to"
    exit 1
fi

# --- wait for the Pico -----------------------------------------------------

# On a cold start everything powers up at once and the Pi can reach this point
# before the Pico's USB has enumerated. The bridge does not tolerate a missing
# port - it throws out of start() and exits - so without this the dash would die
# on every power-on and come back only if something restarted it.
#
# Deliberately no fallback to replay: a car dashboard showing smooth invented
# data because it could not find the ECU is worse than one showing nothing.
for arg in "$@"; do
    case "$arg" in
        /dev/*)
            for _ in $(seq 60); do
                [[ -e "$arg" ]] && break
                sleep 1
            done
            if [[ ! -e "$arg" ]]; then
                log "$arg never appeared - is the Pico powered and plugged in?"
                exit 1
            fi
            ;;
    esac
done

# --- the bridge ------------------------------------------------------------

if curl -sf -o /dev/null --max-time 2 "$URL"; then
    log "bridge already serving $URL, leaving it alone"
else
    log "starting the bridge: $*"
    ( cd "$HERE/server" && exec node src/index.ts "$@" ) &
    pids+=($!)

    for _ in $(seq 40); do
        curl -sf -o /dev/null --max-time 1 "$URL" && break
        sleep 0.5
    done
    if ! curl -sf -o /dev/null --max-time 2 "$URL"; then
        log "bridge never came up on $URL - aborting"
        exit 1
    fi
fi

# --- compositor + browser --------------------------------------------------

# Chromium needs telling to use Wayland; without --ozone-platform it looks for
# an X server, finds none, and exits.
#
# **Do not add --disable-gpu here.** The dashboard is PixiJS, so no WebGL context
# means no dashboard, and the failure is silent and misleading: the page loads,
# opens its WebSocket, fails to get a context and drops the connection, which
# reads as a network fault. Measured 2026-07-28: with the GPU left alone the Pi's
# v3d serves WebGL even on the headless backend - the service screen reports
# "ANGLE (Broadcom, V3D 7.1.7.0, OpenGL ES 3.1)" with no display attached at all.
log "starting cage + chromium at ${WIDTH}x${HEIGHT}"
# --touch-events=enabled is not redundant with the panel being a touchscreen:
# Chromium's default is "auto", which decides once at startup from the devices it
# can see. A USB touchscreen that enumerates a moment after the browser - which
# is the normal case when everything powers up together in a car - is then
# treated as absent for the life of the session, and the page gets no touch
# events at all despite libinput delivering them to the compositor.
cage -- chromium \
    --ozone-platform=wayland \
    --kiosk \
    --touch-events=enabled \
    --noerrdialogs \
    --disable-infobars \
    --no-first-run \
    --disable-session-crashed-bubble \
    --disable-features=Translate \
    --autoplay-policy=no-user-gesture-required \
    --user-data-dir="$HOME/.cache/pi-dash-kiosk" \
    --window-size="${WIDTH},${HEIGHT}" \
    "$URL" >/tmp/pi-dash-kiosk.log 2>&1 &
pids+=($!)

# cage picks its own socket name, so find the one that just appeared rather
# than assuming wayland-0 - a leftover session would make that wrong.
display=""
for _ in $(seq 40); do
    for socket in "$XDG_RUNTIME_DIR"/wayland-*; do
        [[ -S "$socket" ]] || continue
        candidate="$(basename "$socket")"
        if WAYLAND_DISPLAY="$candidate" wlr-randr >/dev/null 2>&1; then
            display="$candidate"
            break 2
        fi
    done
    sleep 0.5
done

if [[ -z "$display" ]]; then
    log "cage never came up - see /tmp/pi-dash-kiosk.log"
    exit 1
fi
export WAYLAND_DISPLAY="$display"
log "compositor on $WAYLAND_DISPLAY"

# The headless backend defaults to 1280x720; the dashboard is laid out for
# 1024x600, so testing at anything else tests the wrong thing. A real panel is
# left alone - it knows its own modes, and forcing a custom one it cannot do is
# how you get a blank screen.
if (( headless )); then
    output="$(wlr-randr | head -1 | cut -d' ' -f1)"
    wlr-randr --output "$output" --custom-mode "${WIDTH}x${HEIGHT}" >/dev/null 2>&1 \
        || log "could not set ${WIDTH}x${HEIGHT} on $output, continuing at its default"
fi

# --- VNC -------------------------------------------------------------------

log "VNC on localhost:$VNC_PORT  (ssh -L $VNC_PORT:localhost:$VNC_PORT rpi5)"
wayvnc 127.0.0.1 "$VNC_PORT" &
pids+=($!)

wait -n
log "a component exited - shutting the rest down"
