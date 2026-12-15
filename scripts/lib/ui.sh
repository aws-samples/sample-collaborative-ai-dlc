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

UI_HEARTBEAT_PID=""

# ui_heartbeat_start LABEL
# For a step that prints nothing for a while: until ui_heartbeat_stop, prints
# "  ... still LABEL (30s)" to stderr every AIDLC_HEARTBEAT_SECONDS (15 by
# default; 0 turns it off). Run the step as a plain statement between the
# two calls, so errexit still stops the script when it fails.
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
    # The EXIT trap stops the ticker when the script exits: at the end, on a
    # failed step, on Ctrl-C or SIGTERM.
    ui_heartbeat_chain_exit_trap
    # A SIGKILL runs no trap, and a dead script its parent has not reaped yet
    # still answers kill -0. So the ticker also watches the read end of a
    # FIFO whose only writers are this script (fd 8) and the processes of its
    # step, which inherit it: the kernel closes them when they die, by any
    # signal, and the watcher's cat then ends. What is left: after a SIGKILL
    # the ticker lasts as long as a process the step started, which holds
    # the script's stderr anyway; and without a writable temporary folder
    # (no FIFO), it relies on kill -0 alone, once a second.
    local fifo_dir="" input=/dev/null
    if fifo_dir="$(mktemp -d 2>/dev/null)" && mkfifo "$fifo_dir/ticker" 2>/dev/null; then
        input="$fifo_dir/ticker"
    fi
    # Only the printf keeps stderr: a sleep left behind by the kill in
    # ui_heartbeat_stop must not hold the caller's pipes open.
    (
        watcher=""
        # An async command reads /dev/null unless redirected; <&0 keeps the FIFO.
        if [[ "$input" != /dev/null ]]; then
            cat <&0 >/dev/null 2>&1 &
            watcher=$!
        fi
        elapsed=0
        # sleep reads nothing, but it would inherit the FIFO as stdin and keep
        # it open; </dev/null is deliberate.
        # shellcheck disable=SC2217
        while sleep 1 </dev/null >/dev/null 2>&1; do
            kill -0 "$parent" 2>/dev/null || exit 0
            [[ -z "$watcher" ]] || kill -0 "$watcher" 2>/dev/null || exit 0
            elapsed=$((elapsed + 1))
            if ((elapsed % interval == 0)); then
                printf '  ... still %s (%ds)\n' "$label" "$elapsed" >&2
            fi
        done
    ) <"$input" >/dev/null &
    UI_HEARTBEAT_PID=$!
    # The ticker's open of the FIFO waits for this writer. fd 8 is free in
    # the scripts that use the heartbeat.
    if [[ "$input" != /dev/null ]]; then exec 8>"$input"; fi
    [[ -z "$fifo_dir" ]] || rm -rf "$fifo_dir"
}

# Puts ui_heartbeat_stop in front of the script's own EXIT trap, if it has
# one, so both run. A trap the script sets later replaces this one.
ui_heartbeat_chain_exit_trap() {
    local existing
    existing="$(trap -p EXIT)"
    case "$existing" in
        "") trap ui_heartbeat_stop EXIT ;;
        *ui_heartbeat_stop*) ;;
        *)
            # trap -p prints: trap -- '<command>' EXIT, the command quoted
            # for the shell, so eval puts it back unchanged after the stop.
            # The script's trap sees the exit status in $?, so the stop keeps
            # it; "&& :" gives it back without tripping errexit in the trap.
            existing="${existing#trap -- }"
            eval "trap -- 'ui_heartbeat_exit_status=\$?; ui_heartbeat_stop; ui_heartbeat_status \$ui_heartbeat_exit_status && :; '${existing% EXIT} EXIT"
            ;;
    esac
}

# Returns its argument as the status. A function, not "(exit N)": a subshell
# that exits 143 after a SIGTERM makes bash print a "Terminated" line.
ui_heartbeat_status() {
    return "$1"
}

ui_heartbeat_stop() {
    [[ -n "$UI_HEARTBEAT_PID" ]] || return 0
    exec 8>&-
    kill "$UI_HEARTBEAT_PID" 2>/dev/null || true
    wait "$UI_HEARTBEAT_PID" 2>/dev/null || true
    UI_HEARTBEAT_PID=""
}
