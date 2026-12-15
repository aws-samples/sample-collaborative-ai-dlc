# shellcheck shell=bash
# Output helpers of the deployment scripts. install.sh is downloaded on its
# own and cannot source this file, so it keeps a copy of each function;
# release-tools.test.mjs checks that the copies stay the same.

# ui_phase INDEX TOTAL TITLE
# Prints the header of a numbered phase, such as "[3/6] Plan".
ui_phase() {
    printf '[%s/%s] %s\n' "$1" "$2" "$3"
}
