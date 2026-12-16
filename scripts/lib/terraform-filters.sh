# shellcheck shell=bash
# Filters for Terraform's human-readable output, run as the last command of a
# pipeline such as `terraform plan ... | tf_hide_plan_refresh`. Every filter:
# - matches a copy of each line with the colour codes stripped, and prints the
#   lines it keeps unchanged, as they arrive;
# - ignores Ctrl-C and SIGTERM: the terminal signals the whole process group,
#   and a filter that exited first would end Terraform on a broken pipe before
#   it saved the state and released the lock;
# - relies on the caller's pipefail, which keeps Terraform's exit code.

# Runs awk in place of the calling filter. mawk, the awk of Debian and
# Ubuntu, reads a pipe in blocks and holds Terraform's lines back until a
# block fills or the stream ends; -W interactive makes it read line by line.
# Other awks read a pipe line by line and reject -W interactive. The check
# reads no input: the BSD awk of macOS ignores -W and would take "version"
# for a program and read Terraform's lines from the pipe.
tf_awk_by_line() {
    if awk -W version </dev/null 2>/dev/null | grep -q '^mawk'; then
        exec awk -W interactive "$@"
    fi
    exec awk "$@"
}

# terraform apply PLAN | tf_hide_apply_outputs
# After an apply, Terraform prints every root output, over 80 on a deployed
# stack, including internal endpoints and IDs that public CI logs must not
# carry. This passes every line up to Terraform's "Outputs:" header through as
# it arrives, and drops the list after it.
tf_hide_apply_outputs() (
    trap '' INT TERM
    tf_awk_by_line '
      BEGIN { esc = sprintf("%c", 27) }
      index($0, esc) { colored = 1 }
      {
        line = $0
        gsub(esc "\\[[0-9;]*m", "", line)
        sub(/[ \r]+$/, "", line)
      }
      # Terraform prints the list only after its "Apply complete!" (or
      # "Destroy complete!") line, so an "Outputs:" line before it (a
      # provisioner, say) is passed through.
      line ~ /^(Apply|Destroy) complete!/ { applied = 1 }
      applied && line == "Outputs:" {
        hidden = 1
        # Terraform resets the colour on the next line, which is dropped.
        if (colored) printf "%s[0m", esc
        fflush()
      }
      !hidden { print; fflush() }
    '
)

# terraform init ... | tf_summarize_init
# init prints one line per module it installs, over 300 on a deployed stack,
# and one or two per provider it reuses from the lock file and the shared
# plugin cache. This replaces each run of those lines with one count and
# passes every other line (backend, warnings, errors, the success line)
# through as it arrives. A count still pending when the stream ends is not
# printed: init stopped there, and its error, on stderr, is the last line.
tf_summarize_init() (
    trap '' INT TERM
    tf_awk_by_line '
      BEGIN { esc = sprintf("%c", 27) }
      function report() {
        if (modules) printf "Installed %d modules (%d downloaded).\n", modules, downloads
        if (providers) printf "Using %d providers from the shared cache directory.\n", providers
        modules = downloads = providers = 0
      }
      {
        line = $0
        gsub(esc "\\[[0-9;]*m", "", line)
        sub(/[ \r]+$/, "", line)
      }
      line ~ /^- [^ ]+ in [^ ]+$/ { modules++; next }
      line ~ /^Downloading [^ ]+ [^ ]+ for [^ ]+\.\.\.$/ { downloads++; next }
      line ~ /^- Reusing previous version of [^ ]+ from the dependency lock file$/ { next }
      line ~ /^- Using [^ ]+ v[^ ]+ from the shared cache directory$/ { providers++; next }
      { report(); print; fflush() }
    '
)

# terraform plan ... | tf_hide_plan_refresh
# Before the planned changes, Terraform prints one line per resource it
# refreshes and per data source it reads, with the resource ID: about 2,500
# lines on a deployed stack, which public CI logs must not carry. This drops
# those lines and passes every other line (changes, warnings, the "Plan:"
# line) through as it arrives. The refresh takes minutes on a deployed stack,
# so the filter shows it is alive: a start line, a running count every 250
# lines, a note while one data source reads for 30 s or more (from
# Terraform's own "Still reading" lines, with the address of the data
# source: a configuration path, not a resource ID), and the
# totals so far before the next line it passes. On a terminal the count is
# one line rewritten in place, updated every 10 lines; AIDLC_UI_TTY=1 or 0
# overrides the check.
tf_hide_plan_refresh() (
    trap '' INT TERM
    local in_place="${AIDLC_UI_TTY:-}"
    if [[ -z "$in_place" ]]; then
        in_place=0
        # \r and the erase code mean nothing on a dumb terminal. bash sets
        # TERM=dumb for itself when TERM is missing, so read the exported one.
        [[ -t 1 && "$(printenv TERM)" != dumb ]] && in_place=1
    fi
    tf_awk_by_line -v in_place="$in_place" '
      BEGIN { esc = sprintf("%c", 27); every = (in_place == 1) ? 10 : 250 }
      function show(text) {
        if (in_place == 1) { printf "\r%s%s[K", text, esc; open = 1 }
        else print text
        fflush()
      }
      function end_line() {
        if (open) printf "\n"
        open = 0
      }
      function counted() {
        if (!started) {
          started = 1
          print "Refreshing the deployed resources..."
          fflush()
        }
        if ((resources + sources) % every) return
        # A new count ends the waits the long-read notes report.
        split("", noted)
        show(sprintf("  Read %d resources and data sources so far (Lambda packages built: %d)...", resources + sources, packages))
      }
      # "[10s elapsed]" or "[1m10s elapsed]" at the end of the line.
      function elapsed_seconds(text,   minutes) {
        sub(/.*\[/, "", text)
        sub(/s elapsed\]$/, "", text)
        minutes = 0
        if (index(text, "m")) {
          minutes = substr(text, 1, index(text, "m") - 1)
          text = substr(text, index(text, "m") + 1)
        }
        return minutes * 60 + text
      }
      # Lambda package builds read for 10 to 25 s each; a note marks only a
      # longer wait, then one every 30 s, for each data source that reads.
      function still_reading(address, seconds) {
        if (seconds < 30 || seconds < noted[address] + 30) return
        noted[address] = seconds
        show(sprintf("  Read %d resources and data sources so far; %s still reading after %ds...", resources + sources, address, seconds))
      }
      function report() {
        end_line()
        if (resources + sources == reported) return
        reported = resources + sources
        printf "Refreshed %d resources and read %d data sources.\n", resources, sources
      }
      {
        line = $0
        gsub(esc "\\[[0-9;]*m", "", line)
        sub(/[ \r]+$/, "", line)
      }
      # The bracket names the resource: [id=...], or a resource identity
      # such as [name=...] or [arn=...] on newer providers.
      line ~ /^[^ ].*: Refreshing state\.\.\.( \[[a-z_]+=.*\])?$/ { resources++; counted(); next }
      line ~ /^[^ ].*: Read complete after [0-9hms.]+( \[[a-z_]+=.*\])?$/ {
        sources++
        # Each Lambda package (terraform/modules/lambda-package) is built
        # while the plan reads it.
        if (line ~ /\.data\.external\.package: /) packages++
        counted()
        next
      }
      line ~ /^[^ ].*: Still reading\.\.\. \[[0-9ms]+ elapsed\]$/ {
        address = line
        sub(/: Still reading\.\.\. \[[0-9ms]+ elapsed\]$/, "", address)
        still_reading(address, elapsed_seconds(line))
        next
      }
      line ~ /^[^ ].*: (Reading\.\.\.|Still reading\.\.\. \[.*\])$/ { next }
      { report(); print; fflush() }
      END { report() }
    '
)
