# shellcheck shell=bash
# Output helpers of the deployment scripts. install.sh is downloaded on its
# own and cannot source this file, so it keeps a copy of the functions it
# uses; release-tools.test.mjs checks that the copies stay the same.

# Decides once whether the output uses colour and exports AIDLC_COLOR=1 or 0,
# so a child script whose stdout is a pipe (a filter, tee) follows the
# outermost script. A value already set is kept. Colour is on in a terminal
# and in GitHub Actions, whose log viewer shows it, and off with NO_COLOR or
# TERM=dumb; FORCE_COLOR=1 or CLICOLOR_FORCE=1 turn it on in a pipe.
ui_color_decide() {
    if [[ -z "${AIDLC_COLOR:-}" ]]; then
        AIDLC_COLOR=0
        # bash sets TERM=dumb for itself when the environment has no TERM, as
        # in GitHub Actions, so only an exported TERM counts.
        if [[ -n "${NO_COLOR:-}" || "$(printenv TERM)" == dumb ]]; then
            AIDLC_COLOR=0
        elif [[ "${FORCE_COLOR:-}" == 1 || "${CLICOLOR_FORCE:-}" == 1 || "${GITHUB_ACTIONS:-}" == true ]]; then
            AIDLC_COLOR=1
        elif [[ -t 1 ]]; then
            AIDLC_COLOR=1
        fi
    fi
    export AIDLC_COLOR
}

# ui_style SGR TEXT
# Prints TEXT in the style SGR when colour is on, plain otherwise. Only the
# basic codes, which light and dark terminal themes both map to readable
# shades: 1 bold, 2 dim, 31 red, 32 green, 33 yellow, 36 cyan (and their
# combinations, such as 1;36). Style a prefix or one word, not a sentence.
ui_style() {
    if [[ "${AIDLC_COLOR:-0}" == 1 ]]; then
        printf '\033[%sm%s\033[0m' "$1" "$2"
    else
        printf '%s' "$2"
    fi
}

# ui_phase INDEX TOTAL TITLE
# Prints the header of a numbered phase, such as "[3/6] Plan".
ui_phase() {
    printf '%s %s\n' "$(ui_style '1;36' "[$1/$2]")" "$(ui_style 1 "$3")"
}

# ui_error MESSAGE
# Prints "Error: MESSAGE" to stderr, with a bold red prefix when colour is on.
ui_error() {
    printf '%s %s\n' "$(ui_style '1;31' Error:)" "$1" >&2
}

# ui_warning MESSAGE
# Prints "WARNING: MESSAGE" to stderr, with a bold yellow prefix when colour
# is on.
ui_warning() {
    printf '%s %s\n' "$(ui_style '1;33' WARNING:)" "$1" >&2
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
    # SIGKILL, not SIGTERM: a ticker just forked still holds the script's
    # EXIT trap and stdout for a moment, and bash runs that trap on SIGTERM,
    # so the script's own cleanup would print twice.
    kill -KILL "$UI_HEARTBEAT_PID" 2>/dev/null || true
    wait "$UI_HEARTBEAT_PID" 2>/dev/null || true
    UI_HEARTBEAT_PID=""
}
