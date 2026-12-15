# shellcheck shell=bash
# Every `terraform output` call reads the whole state, which takes seconds on a
# deployed stack. The deployment scripts read all outputs with one call and
# look the values up locally. The cache is a snapshot of the state when it was
# loaded, so load it after the apply.

TF_OUTPUTS_JSON=""
# Terraform's stderr from a failed load, printed again by every lookup.
TF_OUTPUTS_ERROR=""

# tf_outputs_load [terraform global options, e.g. -chdir=DIR]
# A failed read does not stop the script here: each lookup then fails with
# Terraform's error, as each `terraform output -raw` call did before.
tf_outputs_load() {
    local stderr_file
    stderr_file="$(mktemp "${TMPDIR:-/tmp}/aidlc-tf-outputs.XXXXXX")"
    if TF_OUTPUTS_JSON="$(terraform "$@" output -json 2>"$stderr_file")"; then
        TF_OUTPUTS_ERROR=""
    else
        TF_OUTPUTS_JSON=""
        TF_OUTPUTS_ERROR="$(cat "$stderr_file")"
    fi
    rm -f "$stderr_file"
}

# tf_output_value NAME [raw|json]
# raw (the default) prints a string, number or bool like `terraform output -raw
# NAME`; json prints the value like `terraform output -json NAME`. Both fail
# with Terraform's message when the output is missing or null, and raw also
# fails for a list or map.
tf_output_value() {
    if [[ -n "$TF_OUTPUTS_ERROR" ]]; then
        printf '%s\n' "$TF_OUTPUTS_ERROR" >&2
        return 1
    fi
    # The values reach node on stdin, never in argv or the environment.
    printf '%s' "$TF_OUTPUTS_JSON" | node -e '
      const [name, format] = process.argv.slice(1);
      const fail = (summary, detail) => {
        console.error(`Error: ${summary}\n\n${detail}`);
        process.exit(1);
      };
      let input = "";
      process.stdin.on("data", (chunk) => (input += chunk)).on("end", () => {
        if (!input) fail("Terraform outputs not loaded", "Call tf_outputs_load first.");
        const outputs = JSON.parse(input);
        if (!Object.hasOwn(outputs, name)) {
          fail(`Output "${name}" not found`, "The output variable requested could not be found in the state file.");
        }
        const { value } = outputs[name];
        if (format === "json") return process.stdout.write(JSON.stringify(value));
        if (typeof value === "object") {
          fail("Unsupported value for raw output", `The -raw option only supports strings, numbers, and boolean values, but output value "${name}" is not one.`);
        }
        process.stdout.write(String(value));
      });
    ' "$1" "${2:-raw}"
}

# In GitHub Actions, registers with ::add-mask:: the loaded values that
# identify the deployment and that the deployment summary prints: the SSO
# endpoints with the Cognito domain and user pool ID in them, the CloudFront
# hostname DNS records point at, and the NAT egress addresses. The log then
# shows *** for them in this step and every later step of the job. Does nothing
# outside GitHub Actions or when no outputs are loaded.
tf_mask_outputs_in_ci() {
    [[ "${GITHUB_ACTIONS:-}" == "true" && -n "$TF_OUTPUTS_JSON" ]] || return 0
    printf '%s' "$TF_OUTPUTS_JSON" | node -e '
      const names = ["oidc_idp_callback_url", "saml_acs_url", "saml_entity_id",
        "cognito_hosted_ui_domain", "user_pool_id", "dns_target", "nat_egress_public_ips"];
      let input = "";
      process.stdin.on("data", (chunk) => (input += chunk)).on("end", () => {
        const outputs = JSON.parse(input);
        const values = new Set();
        for (const value of names.flatMap((name) => [outputs[name]?.value ?? []].flat())) {
          // None of these has whitespace; a line break would start another
          // workflow command, so such a value is not echoed at all.
          if (typeof value !== "string" || !value || /\s/.test(value)) continue;
          values.add(value);
          // The bare hostname of a URL, which a line can print on its own.
          if (URL.canParse(value) && new URL(value).host) values.add(new URL(value).host);
        }
        // The runner decodes %25 in a command, so a literal % is sent as %25
        // and the registered mask matches the printed value.
        for (const value of values) console.log(`::add-mask::${value.replaceAll("%", "%25")}`);
      });
    '
}

# terraform apply PLAN | tf_hide_apply_outputs
# After an apply, Terraform prints every root output, over 80 on a deployed
# stack, including internal endpoints and IDs that public CI logs must not
# carry. This passes every line up to Terraform's "Outputs:" header through as
# it arrives, and drops the list after it.
# The filter ignores Ctrl-C and SIGTERM: the terminal signals the whole process
# group, and a filter that exited first would end Terraform on a broken pipe
# before it saved the state and released the lock.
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
# It ignores Ctrl-C and SIGTERM for the reason given at tf_hide_apply_outputs.
tf_summarize_init() (
    trap '' INT TERM
    exec awk '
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
# Terraform's own "Still reading" lines, without the address), and the
# totals so far before the next line it passes. On a terminal the count is
# one line rewritten in place, updated every 10 lines; AIDLC_UI_TTY=1 or 0
# overrides the check.
# It ignores Ctrl-C and SIGTERM for the reason given at tf_hide_apply_outputs.
tf_hide_plan_refresh() (
    trap '' INT TERM
    local in_place="${AIDLC_UI_TTY:-}"
    if [[ -z "$in_place" ]]; then
        in_place=0
        # \r and the erase code mean nothing on a dumb terminal. bash sets
        # TERM=dumb for itself when TERM is missing, so read the exported one.
        [[ -t 1 && "$(printenv TERM)" != dumb ]] && in_place=1
    fi
    exec awk -v in_place="$in_place" '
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
        # A new count ends the wait the long-read note reports.
        noted = 0
        show(sprintf("  Refreshed %d so far (Lambda packages built: %d)...", resources + sources, packages))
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
      # longer wait, then one every 30 s.
      function still_reading(seconds) {
        if (seconds < 30 || seconds < noted + 30) return
        noted = seconds
        show(sprintf("  Refreshed %d so far; one data source still reading after %ds...", resources + sources, seconds))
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
      line ~ /^[^ ].*: Still reading\.\.\. \[[0-9ms]+ elapsed\]$/ { still_reading(elapsed_seconds(line)); next }
      line ~ /^[^ ].*: (Reading\.\.\.|Still reading\.\.\. \[.*\])$/ { next }
      { report(); print; fflush() }
      END { report() }
    '
)
