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

# terraform output -json | tf_mask_outputs_in_ci
# In GitHub Actions, registers with ::add-mask:: the values of the outputs on
# stdin that identify the deployment and that the deployment summary prints:
# the SSO endpoints with the Cognito domain and user pool ID in them, the
# CloudFront hostname DNS records point at, and the NAT egress addresses. The
# log then shows *** for them in this step and every later step of the job.
# It reads the outputs on stdin, not the cache, so a mask before the apply
# leaves the cache empty. Empty input masks nothing. Outside GitHub Actions it
# reads its input and masks nothing, so the writer never meets a closed pipe.
tf_mask_outputs_in_ci() {
    if [[ "${GITHUB_ACTIONS:-}" != "true" ]]; then
        cat >/dev/null
        return 0
    fi
    node -e '
      const names = ["oidc_idp_callback_url", "saml_acs_url", "saml_entity_id",
        "cognito_hosted_ui_domain", "user_pool_id", "dns_target", "nat_egress_public_ips"];
      let input = "";
      process.stdin.on("data", (chunk) => (input += chunk)).on("end", () => {
        if (!input) return;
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
