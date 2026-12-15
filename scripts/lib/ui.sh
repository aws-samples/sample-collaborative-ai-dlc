# shellcheck shell=bash
# Output helpers of the deployment scripts. install.sh is downloaded on its
# own and cannot source this file, so it keeps a copy of the functions it
# uses; release-tools.test.mjs checks that the copies stay the same.

# ui_phase INDEX TOTAL TITLE
# Prints the header of a numbered phase, such as "[3/6] Plan".
ui_phase() {
    printf '[%s/%s] %s\n' "$1" "$2" "$3"
}

UI_HEARTBEAT_PID=""

# ui_heartbeat_start LABEL
# For a step that prints nothing for a while: until ui_heartbeat_stop, prints
# "  ... still LABEL (30s)" to stderr every AIDLC_HEARTBEAT_SECONDS (15 by
# default; 0 turns it off). Run the step as a plain statement between the
# two calls, so errexit still stops the script when it fails.
ui_heartbeat_start() {
    local label="$1" interval="${AIDLC_HEARTBEAT_SECONDS:-15}" parent="$$"
    ui_heartbeat_stop
    [[ "$interval" != 0 ]] || return 0
    # A script that exits on a failed step stops the ticker in its EXIT
    # trap. A script with its own EXIT trap keeps it: the ticker then ends
    # at its next tick, once it sees the script is gone.
    [[ -n "$(trap -p EXIT)" ]] || trap ui_heartbeat_stop EXIT
    # Only the printf keeps stderr: a sleep left behind by the kill in
    # ui_heartbeat_stop must not hold the caller's pipes open.
    (
        elapsed=0
        while sleep "$interval" </dev/null >/dev/null 2>&1; do
            kill -0 "$parent" 2>/dev/null || exit 0
            elapsed=$((elapsed + interval))
            printf '  ... still %s (%ds)\n' "$label" "$elapsed" >&2
        done
    ) </dev/null >/dev/null &
    UI_HEARTBEAT_PID=$!
}

ui_heartbeat_stop() {
    [[ -n "$UI_HEARTBEAT_PID" ]] || return 0
    kill "$UI_HEARTBEAT_PID" 2>/dev/null || true
    wait "$UI_HEARTBEAT_PID" 2>/dev/null || true
    UI_HEARTBEAT_PID=""
}
