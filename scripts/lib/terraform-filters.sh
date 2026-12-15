# shellcheck shell=bash
# Filters for Terraform's human-readable output, run as the last command of a
# pipeline such as `terraform plan ... | tf_hide_plan_refresh`. Every filter:
# - matches a copy of each line with the colour codes stripped, and prints the
#   lines it keeps unchanged, as they arrive;
# - ignores Ctrl-C and SIGTERM: the terminal signals the whole process group,
#   and a filter that exited first would end Terraform on a broken pipe before
#   it saved the state and released the lock;
# - relies on the caller's pipefail, which keeps Terraform's exit code.

# terraform apply PLAN | tf_hide_apply_outputs
# After an apply, Terraform prints every root output, over 80 on a deployed
# stack, including internal endpoints and IDs that public CI logs must not
# carry. This passes every line up to Terraform's "Outputs:" header through as
# it arrives, and drops the list after it.
tf_hide_apply_outputs() (
    trap '' INT TERM
    exec awk '
      BEGIN { esc = sprintf("%c", 27) }
      index($0, esc) { colored = 1 }
      {
        line = $0
        gsub(esc "\\[[0-9;]*m", "", line)
        sub(/[ \r]+$/, "", line)
      }
      line == "Outputs:" {
        hidden = 1
        # Terraform resets the colour on the next line, which is dropped.
        if (colored) printf "%s[0m", esc
        fflush()
      }
      !hidden { print; fflush() }
    '
)
