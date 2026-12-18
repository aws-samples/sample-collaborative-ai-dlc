#!/bin/bash
set -euo pipefail

# Disable the AWS CLI v2 pager so commands like `lambda invoke` print their JSON
# result and return immediately instead of opening it in `less` (which would
# otherwise wait for the user to press `q`).
export AWS_PAGER=""
# Terraform then leaves out the advice it gives a person at a prompt: init's
# "You may now begin working with Terraform" paragraphs and plan's "run
# terraform apply" hint, which do not apply inside this script. Warnings and
# errors are unchanged. CI sets it too.
export TF_IN_AUTOMATION=1

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/ui.sh
source "$SCRIPT_DIR/lib/ui.sh"
# Before the argument checks, so their errors follow it too.
ui_color_decide
DEPLOY_ARGS=("$@")
TF_DIR="$SCRIPT_DIR/../terraform"
ENVIRONMENT="dev"
PHASE="all"
PLAN_FILE="$TF_DIR/tfplan"
TF_VAR_ARGS=()
AUTH_MODE_OVERRIDE=""
SSO_CONFIG_FILE=""
SKIP_SEED="false"
USAGE="Usage: $0 [environment] [--phase plan|apply|all] [--plan-file path] [--auth-mode local|hybrid|sso-only] [--sso-config path] [--skip-seed] [--var KEY=VALUE]..."

if [[ $# -gt 0 && "$1" != --* ]]; then
    ENVIRONMENT="$1"
    shift
fi
while [[ $# -gt 0 ]]; do
    case "$1" in
        --phase)
            PHASE="${2:?--phase requires plan, apply, or all}"
            shift 2
            ;;
        --plan-file)
            PLAN_FILE="${2:?--plan-file requires a path}"
            shift 2
            ;;
        --var)
            # Overrides a value from the tfvars file. Terraform gives -var higher
            # precedence than -var-file, which TF_VAR_* env vars do not get: those
            # lose to any key present in the var-file and are silently ignored.
            if [[ "${2:?--var requires KEY=VALUE}" != *=* ]]; then
                ui_error "--var expects KEY=VALUE, got '$2'"
                exit 2
            fi
            TF_VAR_ARGS+=(-var "$2")
            shift 2
            ;;
        --auth-mode)
            AUTH_MODE_OVERRIDE="${2:?--auth-mode requires local, hybrid, or sso-only}"
            shift 2
            ;;
        --sso-config)
            SSO_CONFIG_FILE="${2:?--sso-config requires a JSON file}"
            shift 2
            ;;
        --skip-seed)
            SKIP_SEED="true"
            shift
            ;;
        *)
            echo "$USAGE" >&2
            exit 2
            ;;
    esac
done
if [[ "$PHASE" != "plan" && "$PHASE" != "apply" && "$PHASE" != "all" ]]; then
    ui_error "--phase must be plan, apply, or all"
    exit 2
fi
# A saved plan already has its variables resolved, and terraform rejects -var
# when applying one. Fail here rather than letting the override look accepted.
if [[ "$PHASE" == "apply" && ${#TF_VAR_ARGS[@]} -gt 0 ]]; then
    ui_error "--var applies at plan time; a saved plan already contains its variables."
    echo "Pass --var with --phase plan (or --phase all)." >&2
    exit 2
fi
if [[ "$PHASE" == "apply" && ( -n "$AUTH_MODE_OVERRIDE" || -n "$SSO_CONFIG_FILE" ) ]]; then
    ui_error "--auth-mode and --sso-config apply at plan time; a saved plan already contains their values."
    exit 2
fi

CONFIG_TF_DIR="${AIDLC_CONFIG_DIR:-$TF_DIR}"
TFVARS_FILE="${AIDLC_TFVARS_FILE:-$CONFIG_TF_DIR/environments/${ENVIRONMENT}.tfvars}"
SSO_TFVARS_FILE="${AIDLC_SSO_TFVARS_FILE:-$CONFIG_TF_DIR/environments/${ENVIRONMENT}.sso.tfvars.json}"
GATEWAY_TFVARS_FILE="${AIDLC_GATEWAY_TFVARS_FILE:-$CONFIG_TF_DIR/environments/${ENVIRONMENT}.gateway.tfvars.json}"
BACKEND_FILE="${AIDLC_BACKEND_FILE:-$CONFIG_TF_DIR/environments/${ENVIRONMENT}.s3.tfbackend}"
if [[ "$PLAN_FILE" != /* ]]; then
    PLAN_FILE="$(pwd)/$PLAN_FILE"
fi

configure_docker_build_args() {
    if [[ -n "${TF_VAR_docker_build_args+x}" ]]; then
        return
    fi

    local detected_build_args
    detected_build_args="$(node "$SCRIPT_DIR/docker-proxy-build-args.mjs")"
    if [[ "$detected_build_args" == "{}" ]]; then
        return
    fi

    export TF_VAR_docker_build_args="$detected_build_args"
    echo "Forwarding detected proxy settings to Docker image builds."
}

tfvar_string() {
    local name="$1"
    local file="$2"
    local value
    value=$(awk -F= -v key="$name" '$1 ~ "^[[:space:]]*" key "[[:space:]]*$" { gsub(/[[:space:]\"]/, "", $2); print $2; exit }' "$file")
    printf '%s' "$value"
}

# How to refresh an old epoch. The managed installer passes the exact command
# for its installation; on its own this script names the --var form.
os_packages_refresh_hint() {
    local current_week="$1"
    if [[ -n "${AIDLC_OS_PACKAGES_REFRESH_COMMAND:-}" ]]; then
        printf 'To refresh them, run: %s' "$AIDLC_OS_PACKAGES_REFRESH_COMMAND"
        return
    fi
    printf "To refresh them, run the installer's update --refresh-os-packages, or pass --var os_packages_epoch=%s." "$current_week"
}

# Reports which os_packages_epoch the plan uses. Terraform gives --var
# precedence over the tfvars files, and both over TF_VAR_os_packages_epoch.
report_os_packages_epoch() {
    local value="" source="default" arg current_week deployed
    for arg in ${TF_VAR_ARGS[@]+"${TF_VAR_ARGS[@]}"}; do
        if [[ "$arg" == os_packages_epoch=* ]]; then
            value="${arg#os_packages_epoch=}"
            source="--var"
        fi
    done
    if [[ "$source" == "default" ]] && grep -qE '^[[:space:]]*os_packages_epoch[[:space:]]*=' "$TFVARS_FILE"; then
        value="$(tfvar_string os_packages_epoch "$TFVARS_FILE")"
        source="$TFVARS_FILE"
    elif [[ "$source" == "default" && -n "${TF_VAR_os_packages_epoch+x}" ]]; then
        value="$TF_VAR_os_packages_epoch"
        source="TF_VAR_os_packages_epoch"
    fi
    # The file name is enough to tell the sources apart; the full path is long
    # and names the operator's home folder.
    echo "OS package epoch: ${value:-none} (${source##*/})"

    current_week="$(date -u +%G-W%V)"
    if [[ "$source" != "--var" && "$value" =~ ^[0-9]{4}-W[0-9]{2}$ && "$value" < "$current_week" ]]; then
        echo "$(ui_style 2 Note:) the images' OS packages were last refreshed in $value. $(os_packages_refresh_hint "$current_week")" >&2
        echo "  A refresh rebuilds the AgentCore and Yjs images and creates a new AgentCore runtime version: run it when no intent is running." >&2
    fi

    # States from releases without the output have no deployed epoch to keep.
    # This runs before the plan, so it reads the deployed state directly: the
    # output cache is loaded after the apply.
    deployed="$(terraform -chdir="$TF_DIR" output -raw os_packages_epoch 2>/dev/null || true)"
    if [[ -z "$value" && -n "$deployed" ]]; then
        ui_warning "the deployed images were built with OS package epoch $deployed, but this plan has none."
        ui_warning "applying it rebuilds both images under their source-hash tags. Every operator must use the same"
        ui_warning "tfvars file: add os_packages_epoch = \"$deployed\" to $TFVARS_FILE, or pass --var os_packages_epoch=$deployed."
    fi
}

# inspect_plan PLAN_FILE
# Runs the destruction and active-execution checks on the saved plan, and
# sets PLAN_CHANGES_RESOURCES (1 or 0) for the apply's heartbeat.
inspect_plan() {
    local plan_file="$1"
    local plan_json="${plan_file}.json"
    echo "Checking the plan for deletions and active executions..."
    # Reading a plan of 2,000 resources and checking it takes several seconds.
    ui_heartbeat_start "checking the plan"
    terraform show -json "$plan_file" > "$plan_json"
    node "$SCRIPT_DIR/inspect-terraform-plan.mjs" "$plan_json"
    node "$SCRIPT_DIR/check-active-executions.mjs" "$plan_json"
    PLAN_CHANGES_RESOURCES="$(plan_changes_resources "$plan_json")"
    ui_heartbeat_stop
    rm -f "$plan_json"
}

# Prints 1 when the plan creates, changes or deletes a resource, else 0. The
# apply of such a plan prints Terraform's own progress lines.
plan_changes_resources() {
    node -e '
      const plan = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      const quiet = new Set(["no-op", "read"]);
      const changes = (plan.resource_changes ?? []).some((change) =>
        (change.change?.actions ?? []).some((action) => !quiet.has(action)));
      process.stdout.write(changes ? "1" : "0");
    ' "$1"
}

# shellcheck source=lib/terraform-outputs.sh
source "$SCRIPT_DIR/lib/terraform-outputs.sh"
# shellcheck source=lib/terraform-filters.sh
source "$SCRIPT_DIR/lib/terraform-filters.sh"
# Terraform does not read NO_COLOR and colours its output even in a pipe, so
# a log written through tee would carry its escape codes.
TF_COLOR_ARGS=()
[[ "$AIDLC_COLOR" == 1 ]] || TF_COLOR_ARGS=(-no-color)

# Run on its own, the script numbers the phases of --phase in their headers.
# Under the installer (AIDLC_MANAGED_INSTALL=1), which numbers its own phases,
# it prints none.
case "$PHASE" in
    plan) DEPLOY_PHASES=(Prepare Plan) ;;
    apply) DEPLOY_PHASES=(Apply "After apply") ;;
    *) DEPLOY_PHASES=(Prepare Plan Apply "After apply") ;;
esac
DEPLOY_PHASE_INDEX=0
deploy_phase() {
    [[ "${AIDLC_MANAGED_INSTALL:-0}" != 1 ]] || return 0
    DEPLOY_PHASE_INDEX=$((DEPLOY_PHASE_INDEX + 1))
    ui_phase "$DEPLOY_PHASE_INDEX" "${#DEPLOY_PHASES[@]}" "$1"
}

# In GitHub Actions, masks the values of the deployed state before the plan or
# the apply can print them (resource IDs, changed outputs). The values this
# apply creates are masked right after it.
mask_deployed_outputs_in_ci() {
    [[ "${GITHUB_ACTIONS:-}" == "true" ]] || return 0
    local outputs
    # Without a state there is nothing to mask. The values go straight to the
    # mask, so the cache holds only what the apply leaves.
    outputs="$(terraform -chdir="$TF_DIR" output -json 2>/dev/null)" || return 0
    printf '%s' "$outputs" | tf_mask_outputs_in_ci
}

# Reads the outputs loaded after the apply.
tf_output() {
    tf_output_value "$1" 2>/dev/null || true
}

# Images deployed from a pinned tag, which the OS package epoch does not rebuild.
prebuilt_images() {
    tf_output_value prebuilt_images json 2>/dev/null | node -e '
      let s = "";
      process.stdin.on("data", (d) => (s += d)).on("end", () => {
        try { process.stdout.write(JSON.parse(s).join(", ")); } catch {}
      });
    ' || true
}

# The installer prints its own summary, which has no OS packages line.
warn_pinned_images() {
    local os_packages_epoch prebuilt
    os_packages_epoch="$(tf_output os_packages_epoch)"
    [[ -n "$os_packages_epoch" ]] || return 0
    prebuilt="$(prebuilt_images)"
    [[ -n "$prebuilt" ]] || return 0
    ui_warning "OS package epoch $os_packages_epoch is configured, but pinned images are not rebuilt ($prebuilt). Remove their *_image_tag variables from $TFVARS_FILE to refresh them."
}

print_deployment_summary() {
    local application_url region deployed_environment custom_domain aliases auth_mode providers nat_ips os_packages_epoch prebuilt
    local oidc_callback saml_acs saml_entity_id
    application_url="$(tf_output application_url)"
    region="$(tf_output aws_region)"
    deployed_environment="$(tf_output environment)"
    custom_domain="$(tf_output custom_domain_enabled)"
    auth_mode="$(tf_output auth_mode)"

    echo ""
    echo "Infrastructure deployment complete"
    if [[ -n "$application_url" ]]; then
        printf '  Application URL: %s\n' "$application_url"
    else
        echo "  Application URL: unavailable (run 'terraform -chdir=terraform output -raw application_url')"
    fi
    printf '  Environment:     %s\n' "${deployed_environment:-$ENVIRONMENT}"
    printf '  Region:          %s\n' "${region:-unknown}"
    if [[ "$custom_domain" == "true" ]]; then
        printf '  Custom domain:   %s\n' "$(tf_output application_domain)"
        aliases="$(tf_output_value application_aliases json 2>/dev/null || true)"
        print_dns_instructions "$aliases"
    fi
    printf '  Authentication:  %s\n' "${auth_mode:-local}"
    os_packages_epoch="$(tf_output os_packages_epoch)"
    if [[ -n "$os_packages_epoch" ]]; then
        prebuilt="$(prebuilt_images)"
        if [[ -z "$prebuilt" ]]; then
            printf '  OS packages:     refreshed for epoch %s\n' "$os_packages_epoch"
        else
            printf '  OS packages:     epoch %s configured; pinned images are not rebuilt (%s)\n' "$os_packages_epoch" "$prebuilt"
        fi
    fi
    if [[ "$auth_mode" != "local" ]]; then
        providers="$(tf_output_value sso_providers json 2>/dev/null || printf '[]')"
        printf '  SSO providers:   %s\n' "$(printf '%s' "$providers" | node -e '
          let s = "";
          process.stdin.on("data", (d) => (s += d)).on("end", () => {
            try {
              process.stdout.write(JSON.parse(s).map((p) => p.displayName).join(", "));
            } catch {
              process.stdout.write("unavailable");
            }
          });
        ')"
    fi
    oidc_callback="$(tf_output oidc_idp_callback_url)"
    saml_acs="$(tf_output saml_acs_url)"
    saml_entity_id="$(tf_output saml_entity_id)"
    [[ -n "$oidc_callback" ]] && printf '  OIDC callback:   %s\n' "$oidc_callback"
    [[ -n "$saml_acs" ]] && printf '  SAML ACS:        %s\n' "$saml_acs"
    [[ -n "$saml_entity_id" ]] && printf '  SAML entity ID:  %s\n' "$saml_entity_id"
    # The apply no longer prints the output list, so this is where operators
    # find the addresses to allowlist, for every lambda_vpc_scope: with
    # "required", source-control, trackers and the AgentCore runtime use them.
    nat_ips="$(tf_output_value nat_egress_public_ips json 2>/dev/null || true)"
    [[ -n "$nat_ips" && "$nat_ips" != "[]" ]] && printf '  NAT egress IPs:  %s\n' "$nat_ips"
    printf '  Next step:       %s/deploy-frontend.sh %s\n' "$SCRIPT_DIR" "$ENVIRONMENT"
}

# Without a Route53 zone in this account nothing resolves to the distribution
# until the operator publishes the records, so print exactly what is needed.
print_dns_instructions() {
    local aliases_json="$1" target host
    [[ "$(tf_output dns_managed_by_terraform)" == "true" ]] && return 0
    target="$(tf_output dns_target)"
    [[ -z "$target" ]] && return 0

    echo ""
    echo "  DNS is managed outside this deployment. Create these records:"
    while IFS= read -r host; do
        [[ -z "$host" ]] && continue
        printf '    %s  A     -> %s\n' "$host" "$target"
        printf '    %s  AAAA  -> %s\n' "$host" "$target"
    done < <(printf '%s' "$aliases_json" | node -e '
      let s = "";
      process.stdin.on("data", (d) => (s += d)).on("end", () => {
        try {
          for (const host of JSON.parse(s)) console.log(host);
        } catch {
          // No aliases output available; the records cannot be listed.
        }
      });
    ')
    echo "    Use an alias/ANAME record where your provider supports it, otherwise a"
    echo "    CNAME. Apex domains require alias records; a CNAME is not valid there."
    echo ""
}

# Fails the deployment when AWS does not run the Lambda code and images this
# apply built. It runs before any data step, so new data never meets old code.
verify_deployed_code() {
    local region start="$SECONDS" elapsed verified=0
    if [[ "${AIDLC_SKIP_DEPLOY_VERIFY:-0}" == "1" ]]; then
        ui_warning "AIDLC_SKIP_DEPLOY_VERIFY=1: the deployed Lambda code and container images were NOT checked."
        ui_warning "if this apply left old code running, nothing reports it. Unset the variable once the cause is fixed."
        return 0
    fi
    echo "Checking that AWS runs the code this deployment built..."
    region="$(tf_output_value aws_region)"
    # terraform show reads the whole state first and prints nothing.
    echo "  Reading the applied state..."
    ui_heartbeat_start "checking the deployed code"
    terraform show -json | AWS_REGION="$region" node "$SCRIPT_DIR/verify-deployed-code.mjs" || verified=$?
    ui_heartbeat_stop
    if [[ "$verified" -ne 0 ]]; then
        ui_error "Terraform applied the plan, but AWS does not run what this deployment built."
        echo "The steps after the apply (authentication inventory, baseline reseed, version preparation) did not run." >&2
        exit 1
    fi
    # Printed like the installer's phase durations, so updates can be compared.
    elapsed=$((SECONDS - start))
    printf 'Deployed code check took %dm%02ds.\n' $((elapsed / 60)) $((elapsed % 60))
}

# The deployed code check reads the AgentCore runtime with the
# bedrock-agentcore-control commands of AWS CLI 2.27.53. An older CLI would
# fail it after the apply, so stop before the plan instead.
require_aws_cli_for_deploy_verify() {
    local version
    if [[ "${AIDLC_SKIP_DEPLOY_VERIFY:-0}" == "1" ]]; then
        return 0
    fi
    version="$(aws --version 2>&1 || true)"
    if [[ "$version" =~ ^aws-cli/([0-9]+)\.([0-9]+)\.([0-9]+) ]] &&
        (( 10#${BASH_REMATCH[1]} * 1000000 + 10#${BASH_REMATCH[2]} * 1000 + 10#${BASH_REMATCH[3]} >= 2027053 )); then
        return 0
    fi
    ui_error "the deployed code check needs AWS CLI 2.27.53 or later; found: ${version:-no aws command}."
    echo "Upgrade the AWS CLI: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html" >&2
    exit 1
}

stop_retired_agent_tasks() {
    local tfvars_file="$1"
    local env_name project_name region cluster_name cluster_arn tasks services

    # Reads the tfvars directly, so --var overrides of environment, project_name
    # or aws_region are not reflected here. Those three belong in the tfvars.
    env_name=$(tfvar_string environment "$tfvars_file")
    project_name=$(tfvar_string project_name "$tfvars_file")
    region=$(tfvar_string aws_region "$tfvars_file")

    env_name=${env_name:-$ENVIRONMENT}
    project_name=${project_name:-collaborative-ai-dlc}
    region=${region:-us-east-1}
    cluster_name="${project_name}-${env_name}-agents"

    cluster_arn=$(aws ecs describe-clusters --region "$region" --clusters "$cluster_name" --query 'clusters[0].clusterArn' --output text 2>/dev/null || true)
    if [[ -z "$cluster_arn" || "$cluster_arn" == "None" ]]; then
        return
    fi

    echo "Stopping retired v1 ECS agent tasks in $cluster_name..."

    services=$(aws ecs list-services --region "$region" --cluster "$cluster_name" --query 'serviceArns[]' --output text 2>/dev/null | awk '$0 != "None"' | xargs || true)
    for service in $services; do
        aws ecs update-service --region "$region" --cluster "$cluster_name" --service "$service" --desired-count 0 >/dev/null
        aws ecs delete-service --region "$region" --cluster "$cluster_name" --service "$service" --force >/dev/null
    done

    while true; do
        tasks="$(aws ecs list-tasks --region "$region" --cluster "$cluster_name" --desired-status RUNNING --query 'taskArns[]' --output text 2>/dev/null || true) $(aws ecs list-tasks --region "$region" --cluster "$cluster_name" --desired-status PENDING --query 'taskArns[]' --output text 2>/dev/null || true)"
        tasks=$(printf '%s\n' $tasks | awk '$0 != "None"' | xargs)
        if [[ -z "$tasks" || "$tasks" == "None" ]]; then
            break
        fi
        for task in $tasks; do
            aws ecs stop-task --region "$region" --cluster "$cluster_name" --task "$task" --reason "Retiring v1 ECS agent runtime" >/dev/null
        done
        aws ecs wait tasks-stopped --region "$region" --cluster "$cluster_name" --tasks $tasks
    done
}

AVAILABLE_ENVS=$(find "$CONFIG_TF_DIR/environments" -maxdepth 1 -type f -name '*.tfvars' -exec basename {} .tfvars \; 2>/dev/null | tr '\n' ' ')
if [[ -z "${AVAILABLE_ENVS// }" ]]; then
    AVAILABLE_ENVS="dev prod"
fi

if ! grep -q " $ENVIRONMENT " <<<" $AVAILABLE_ENVS "; then
    echo "$USAGE"
    echo "Available environments: $AVAILABLE_ENVS"
    exit 1
fi

if [[ ! -f "$TFVARS_FILE" ]]; then
    ui_error "Terraform variables file not found: $TFVARS_FILE"
    exit 1
fi
if [[ ! -f "$BACKEND_FILE" ]]; then
    ui_error "Terraform backend file not found: $BACKEND_FILE"
    exit 1
fi

if [[ -n "$AUTH_MODE_OVERRIDE" && "$AUTH_MODE_OVERRIDE" != "local" && "$AUTH_MODE_OVERRIDE" != "hybrid" && "$AUTH_MODE_OVERRIDE" != "sso-only" ]]; then
    ui_error "--auth-mode must be local, hybrid, or sso-only."
    exit 2
fi

# SSO is first-class Terraform configuration. These flags are ergonomic
# plan-time overrides for standalone deployments and use the same validator as
# install.sh. The resulting values are embedded in the saved plan.
if [[ -n "$SSO_CONFIG_FILE" ]]; then
    [[ -f "$SSO_CONFIG_FILE" ]] || {
        ui_error "SSO configuration file not found: $SSO_CONFIG_FILE"
        exit 2
    }
    effective_auth_mode="${AUTH_MODE_OVERRIDE:-$(tfvar_string auth_mode "$TFVARS_FILE")}"
    effective_auth_mode="${effective_auth_mode:-hybrid}"
    normalized_sso="$(node "$SCRIPT_DIR/sso-config.mjs" "$SSO_CONFIG_FILE" "$effective_auth_mode")"
    TF_VAR_ARGS+=(-var "sso_providers=$normalized_sso")
fi
if [[ -n "$AUTH_MODE_OVERRIDE" ]]; then
    TF_VAR_ARGS+=(-var "auth_mode=$AUTH_MODE_OVERRIDE")
    if [[ "$AUTH_MODE_OVERRIDE" == "local" && -z "$SSO_CONFIG_FILE" ]]; then
        TF_VAR_ARGS+=(-var "sso_providers={}")
    fi
fi

# Keep the token alive through apply (and refresh it for a separately saved plan).
# The shared workflow also wraps older release scripts that predate this guard.
if [[ "$PHASE" != "plan" && "${AIDLC_PUBLIC_ECR_AUTH_WRAPPED:-0}" != "1" ]]; then
    exec node "$SCRIPT_DIR/with-public-ecr-auth.mjs" "$SCRIPT_DIR/.." -- \
        bash "$SCRIPT_DIR/deploy-terraform.sh" ${DEPLOY_ARGS[@]+"${DEPLOY_ARGS[@]}"}
fi
# After the exec above, so the wrapped run prints it once.
echo "Deploying environment: $ENVIRONMENT ($PHASE)"
require_aws_cli_for_deploy_verify

if [[ "$PHASE" == "plan" || "$PHASE" == "all" ]]; then
    deploy_phase Prepare
    configure_docker_build_args

    if [[ "${AIDLC_SKIP_NPM_CI:-0}" != "1" ]]; then
        echo "Installing root npm dependencies..."
        (cd "$SCRIPT_DIR/.." && npm ci --ignore-scripts --no-fund)
    fi

    cd "$TF_DIR"
    echo "Initializing Terraform..."
    # A managed install and CI start from a fresh checkout and never run
    # terraform/tests, whose modules are over 90% of the downloads (about 670
    # of 720, 790 MB). There -test-directory names an empty folder, so init
    # skips them; a missing folder would make Terraform warn about it. Nothing
    # may write into .terraform/no-tests, or init would load what is there. A
    # developer's own checkout keeps them, so `terraform validate` and
    # `terraform test` still work after a deploy.
    TF_INIT_TEST_ARGS=()
    if [[ "${AIDLC_MANAGED_INSTALL:-0}" == "1" || "${GITHUB_ACTIONS:-}" == "true" ]]; then
        mkdir -p .terraform/no-tests
        TF_INIT_TEST_ARGS=(-test-directory=.terraform/no-tests)
    fi
    # -input=false: the filter would hold back a prompt, which has no line end.
    terraform init ${TF_COLOR_ARGS[@]+"${TF_COLOR_ARGS[@]}"} -lockfile=readonly -reconfigure ${TF_INIT_TEST_ARGS[@]+"${TF_INIT_TEST_ARGS[@]}"} -backend-config="$BACKEND_FILE" -input=false |
        tf_summarize_init
    mask_deployed_outputs_in_ci

    deploy_phase Plan
    mkdir -p "$(dirname "$PLAN_FILE")"
    echo "Planning deployment..."
    report_os_packages_epoch
    TF_VAR_FILE_ARGS=(-var-file="$TFVARS_FILE")
    [[ -f "$SSO_TFVARS_FILE" ]] && TF_VAR_FILE_ARGS+=(-var-file="$SSO_TFVARS_FILE")
    [[ -f "$GATEWAY_TFVARS_FILE" ]] && TF_VAR_FILE_ARGS+=(-var-file="$GATEWAY_TFVARS_FILE")
    # pipefail (set above) keeps Terraform's exit code for the pipeline. The
    # filter would hold back a prompt for a missing variable, which has no line
    # end, so Terraform fails instead of asking.
    terraform plan ${TF_COLOR_ARGS[@]+"${TF_COLOR_ARGS[@]}"} -input=false "${TF_VAR_FILE_ARGS[@]}" ${TF_VAR_ARGS[@]+"${TF_VAR_ARGS[@]}"} -out="$PLAN_FILE" |
        tf_hide_plan_refresh
    inspect_plan "$PLAN_FILE"
    if [[ "$PHASE" == "plan" ]]; then
        echo "Terraform plan ready: $PLAN_FILE"
        exit 0
    fi
fi

if [[ ! -f "$PLAN_FILE" ]]; then
    ui_error "Terraform plan not found: $PLAN_FILE"
    exit 1
fi

cd "$TF_DIR"
deploy_phase Apply
if [[ "$PHASE" == "apply" ]]; then
    mask_deployed_outputs_in_ci
    inspect_plan "$PLAN_FILE"
fi
stop_retired_agent_tasks "$TFVARS_FILE"

echo "Applying changes..."
# pipefail (set above) keeps Terraform's exit code for the pipeline.
# An apply without resource changes prints nothing until it ends. With
# changes, Terraform prints its own progress ("Still modifying..."), so the
# heartbeat would only add lines.
[[ "${PLAN_CHANGES_RESOURCES:-1}" == 1 ]] || ui_heartbeat_start "applying"
terraform apply ${TF_COLOR_ARGS[@]+"${TF_COLOR_ARGS[@]}"} "$PLAN_FILE" | tf_hide_apply_outputs
ui_heartbeat_stop
# A managed install prints its own summary and has the status command; its
# checkout path changes with every update, so the hint would mislead there.
if [[ "${AIDLC_MANAGED_INSTALL:-0}" != "1" ]]; then
    printf 'Terraform outputs are not printed; list them with: terraform -chdir=%q output\n' "$PWD"
fi
tf_outputs_load -chdir="$TF_DIR"
printf '%s' "$TF_OUTPUTS_JSON" | tf_mask_outputs_in_ci
deploy_phase "After apply"
verify_deployed_code

# All selection, execution and invocation writers are deployed before this
# additive backfill. It also writes the readiness marker on fresh installations.
# Initialization is idempotent and independent of the optional baseline reseed.
echo "Initializing scoped agent authentication inventory..."
INVENTORY_REGION="$(tf_output_value aws_region)"
INVENTORY_TABLE="$(tf_output_value v2_executions_table_name)"
AWS_REGION="$INVENTORY_REGION" V2_PROCESS_TABLE="$INVENTORY_TABLE" \
    node "$SCRIPT_DIR/initialize-agent-auth-inventory.mjs"

if [[ "${AIDLC_KEEP_PLAN:-0}" != "1" ]]; then
    rm -f "$PLAN_FILE"
fi

if [[ "$SKIP_SEED" == "true" ]]; then
    echo "Skipping AI-DLC default workflow and building-block reseed (--skip-seed)."
else
    # Reseed the SYSTEM baseline (vendor-owned blocks + default workflow).
    # reseed clears the existing SYSTEM partitions and rewrites them from the
    # current baseline. Scoped to SYSTEM only; customer forks are untouched.
    echo "Applying AI-DLC default workflow and building blocks (reseed)"
    # Pin --region to the deployed stack's region: without it the AWS CLI falls
    # back to the profile default. Disable AWS CLI retries because Lambda Invoke
    # is not idempotent, and let the Lambda's 300-second timeout bound the job.
    SEED_RESULT_FILE="$(mktemp "${TMPDIR:-/tmp}/aidlc-seed.XXXXXX")"
    ui_heartbeat_start "applying the default workflow and building blocks"
    SEED_FUNCTION_ERROR="$(
        AWS_MAX_ATTEMPTS=1 aws lambda invoke \
            --function-name "$(tf_output seed_blocks_lambda_name)" \
            --region "$(tf_output aws_region)" \
            --payload '{"reseed":true}' \
            --cli-binary-format raw-in-base64-out \
            --cli-read-timeout 0 \
            "$SEED_RESULT_FILE" \
            --query FunctionError \
            --output text
    )"
    ui_heartbeat_stop
    if [[ -n "$SEED_FUNCTION_ERROR" && "$SEED_FUNCTION_ERROR" != "None" ]]; then
        ui_error "baseline seed Lambda failed ($SEED_FUNCTION_ERROR):"
        cat "$SEED_RESULT_FILE" >&2
        rm -f "$SEED_RESULT_FILE"
        exit 1
    fi
    rm -f "$SEED_RESULT_FILE"
    echo "AI-DLC default workflow and building blocks applied."
fi

# Immutable release preparation imports from upstream, so it runs after the
# baseline reseed: an upstream outage then cannot leave the new code running
# against the previous baseline. Every supported version must still be
# present before deployment is reported successful; approvals, channels and
# existing intent pins stay untouched.
echo "Preparing supported AI-DLC versions..."
PREPARE_STATUS=0
AWS_REGION="$INVENTORY_REGION" SEED_BLOCKS_FUNCTION="$(tf_output seed_blocks_lambda_name)" \
    node "$SCRIPT_DIR/prepare-aidlc-releases.mjs" || PREPARE_STATUS=$?
if [[ "$PREPARE_STATUS" -ne 0 ]]; then
    ui_error "infrastructure is applied and the baseline step finished, but AI-DLC version preparation failed."
    echo "Retry it with: AWS_REGION=$INVENTORY_REGION SEED_BLOCKS_FUNCTION=$(tf_output seed_blocks_lambda_name) node scripts/prepare-aidlc-releases.mjs" >&2
    exit "$PREPARE_STATUS"
fi

if [[ "${AIDLC_MANAGED_INSTALL:-0}" != "1" ]]; then
    print_deployment_summary
else
    warn_pinned_images
fi
