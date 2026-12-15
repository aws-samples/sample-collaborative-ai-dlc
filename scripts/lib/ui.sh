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
# default; 0 turns it off). Call it from the script's own shell, not from a
# subshell or $( ), and run the step as a plain statement between the two
# calls, so errexit still stops the script when it fails.
# An EXIT trap stops the ticker when the script ends: at the end, on a failed
# step, on Ctrl-C or SIGTERM. A script that has its own EXIT trap keeps it and
# calls ui_heartbeat_stop there. Without a trap (SIGKILL), the ticker stops
# within a second of kill -0 failing on the script, which happens only once
# the parent reaps it: under a parent that reaps late, it lasts that long.
ui_heartbeat_start() {
    local label="$1" interval="${AIDLC_HEARTBEAT_SECONDS:-15}" parent="$$"
    ui_heartbeat_stop
    # A whole number of seconds; anything else ("30s", "1.5") would make the
    # ticker's arithmetic fail every second, so it gets the default.
    if [[ "$interval" =~ ^[0-9]+$ ]]; then
        interval=$((10#$interval))
    else
        interval=15
    fi
    [[ "$interval" != 0 ]] || return 0
    [[ -n "$(trap -p EXIT)" ]] || trap ui_heartbeat_stop EXIT
    # Only the printf keeps stderr: a sleep left behind by the kill in
    # ui_heartbeat_stop must not hold the caller's pipes open.
    (
        elapsed=0
        while sleep 1 2>/dev/null; do
            kill -0 "$parent" 2>/dev/null || exit 0
            elapsed=$((elapsed + 1))
            if ((elapsed % interval == 0)); then
                printf '  ... still %s (%ds)\n' "$label" "$elapsed" >&2
            fi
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
