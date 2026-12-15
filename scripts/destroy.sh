#!/usr/bin/env bash
set -euo pipefail
umask 077
export AWS_PAGER=""
# Terraform then leaves out the advice it gives a person at a prompt: init's
# "You may now begin working with Terraform" paragraphs and plan's "run
# terraform apply" hint, which do not apply inside this script. Warnings and
# errors are unchanged. CI sets it too.
export TF_IN_AUTOMATION=1

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TF_DIR="$SCRIPT_DIR/../terraform"
# shellcheck source=lib/terraform-outputs.sh
source "$SCRIPT_DIR/lib/terraform-outputs.sh"
# shellcheck source=lib/ui.sh
source "$SCRIPT_DIR/lib/ui.sh"
ui_color_decide
# Terraform colours its output even in a pipe; see deploy-terraform.sh.
TF_COLOR_ARGS=()
[[ "$AIDLC_COLOR" == 1 ]] || TF_COLOR_ARGS=(-no-color)
ENVIRONMENT="dev"
ASSUME_YES="${AIDLC_YES:-0}"

if [[ $# -gt 0 && "$1" != --* ]]; then
    ENVIRONMENT="$1"
    shift
fi
while [[ $# -gt 0 ]]; do
    case "$1" in
        --yes)
            ASSUME_YES=1
            shift
            ;;
        *)
            echo "Usage: $0 [environment] [--yes]" >&2
            exit 2
            ;;
    esac
done

CONFIG_TF_DIR="${AIDLC_CONFIG_DIR:-$TF_DIR}"
TFVARS_FILE="${AIDLC_TFVARS_FILE:-$CONFIG_TF_DIR/environments/${ENVIRONMENT}.tfvars}"
BACKEND_FILE="${AIDLC_BACKEND_FILE:-$CONFIG_TF_DIR/environments/${ENVIRONMENT}.s3.tfbackend}"
BACKUP_DIR="${AIDLC_BACKUP_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/collaborative-ai-dlc/backups}"

if [[ ! -f "$TFVARS_FILE" ]]; then
    echo "$(ui_style '1;31' Error:) Terraform variables file not found: $TFVARS_FILE" >&2
    exit 1
fi
if [[ ! -f "$BACKEND_FILE" ]]; then
    echo "$(ui_style '1;31' Error:) Terraform backend file not found: $BACKEND_FILE" >&2
    exit 1
fi

# Terraform parses these arguments independently, including shell-style quoting.
# Ignore command-specific overrides so console, plan, and destroy use one input
# set without attempting to reproduce Terraform's argument parser.
unset TF_CLI_ARGS_console TF_CLI_ARGS_plan TF_CLI_ARGS_destroy

# The state backup is checked with node before anything is destroyed.
if ! command -v node >/dev/null 2>&1; then
    echo "$(ui_style '1;31' Error:) node is required to check the state backup; nothing was destroyed." >&2
    exit 1
fi

TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/aidlc-destroy.XXXXXX")"
cleanup() {
    rm -rf "$TEMP_DIR"
    # An interrupted pull must not leave part of the state, and its secrets, behind.
    [[ -z "${BACKUP_FILE:-}" ]] || rm -f "$BACKUP_FILE.partial"
}
trap cleanup EXIT

echo "Initializing Terraform for environment: $ENVIRONMENT"
# In a managed install or CI, skips the modules of terraform/tests, as
# deploy-terraform.sh does (empty folder, see there); a developer's own
# checkout keeps them.
TF_INIT_TEST_ARGS=()
if [[ "${AIDLC_MANAGED_INSTALL:-0}" == "1" || "${GITHUB_ACTIONS:-}" == "true" ]]; then
    mkdir -p "$TF_DIR/.terraform/no-tests"
    TF_INIT_TEST_ARGS=(-test-directory=.terraform/no-tests)
fi
terraform -chdir="$TF_DIR" init ${TF_COLOR_ARGS[@]+"${TF_COLOR_ARGS[@]}"} -reconfigure ${TF_INIT_TEST_ARGS[@]+"${TF_INIT_TEST_ARGS[@]}"} -backend-config="$BACKEND_FILE" |
    tf_summarize_init

if ! EFFECTIVE_ENVIRONMENT_IS_PROD="$(
    printf '%s\n' 'var.environment == "prod"' |
        terraform -chdir="$TF_DIR" console \
            -var-file="$TFVARS_FILE" \
            -var="deletion_protection=false" \
            2>"$TEMP_DIR/console.stderr"
)"; then
    echo "$(ui_style '1;31' Error:) Terraform could not resolve the effective environment using the teardown inputs." >&2
    cat "$TEMP_DIR/console.stderr" >&2
    exit 1
fi
if [[ "$EFFECTIVE_ENVIRONMENT_IS_PROD" != "true" && "$EFFECTIVE_ENVIRONMENT_IS_PROD" != "false" ]]; then
    echo "$(ui_style '1;31' Error:) Terraform returned an unexpected result while resolving the effective environment." >&2
    exit 1
fi
if [[ "$ENVIRONMENT" == "prod" || "$EFFECTIVE_ENVIRONMENT_IS_PROD" == "true" ]]; then
    echo "Refusing automated destruction of a production environment." >&2
    echo "Use the documented production break-glass procedure with independently reviewed backups and plans." >&2
    exit 1
fi

if [[ "$ASSUME_YES" != 1 ]]; then
    if [[ ! -t 0 ]]; then
        echo "Destruction requires an interactive terminal or --yes." >&2
        exit 1
    fi
    echo "$(ui_style '1;33' WARNING:) This permanently destroys all AI-DLC resources and application data"
    echo "for environment '$ENVIRONMENT'. The Terraform state bucket is retained."
    read -r -p "Type the environment name '$ENVIRONMENT' to continue: " confirmation
    if [[ "$confirmation" != "$ENVIRONMENT" ]]; then
        echo "Destruction aborted."
        exit 0
    fi
fi

# The destroy plan builds every Lambda package (terraform/modules/lambda-package),
# which needs the root dependencies, as in deploy-terraform.sh.
if [[ "${AIDLC_SKIP_NPM_CI:-0}" != "1" ]]; then
    echo "Installing root npm dependencies..."
    (cd "$SCRIPT_DIR/.." && npm ci --ignore-scripts --no-fund)
fi

# The copy is the only undo of a destroy, so it is kept whatever the state
# bucket's versioning, and the destroy does not start without a complete one:
# a failed or cut-off pull leaves no file under the backup's name.
mkdir -p "$BACKUP_DIR"
BACKUP_FILE="$BACKUP_DIR/terraform-${ENVIRONMENT}-pre-destroy-$(date -u +%Y%m%dT%H%M%SZ).tfstate"
if ! terraform -chdir="$TF_DIR" state pull > "$BACKUP_FILE.partial"; then
    rm -f "$BACKUP_FILE.partial"
    echo "$(ui_style '1;31' Error:) terraform state pull failed; nothing was destroyed." >&2
    exit 1
fi
if ! node -e '
  let state;
  try { state = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); } catch {}
  const valid = state?.version === 4 && typeof state.lineage === "string" &&
    state.lineage !== "" && Number.isInteger(state.serial) && state.serial >= 0 &&
    Array.isArray(state.resources);
  process.exit(valid ? 0 : 1);
' "$BACKUP_FILE.partial"; then
    rm -f "$BACKUP_FILE.partial"
    echo "$(ui_style '1;31' Error:) terraform state pull returned an empty or incomplete state; nothing was destroyed." >&2
    exit 1
fi
chmod 600 "$BACKUP_FILE.partial"
mv "$BACKUP_FILE.partial" "$BACKUP_FILE"
echo "Terraform state backup: $BACKUP_FILE"

echo "Disabling deletion protection for the confirmed teardown"
# terraform-hardening.test.mjs cross-checks this list against every protected
# table, cluster and user pool so a newly protected resource cannot silently drift.
PROTECTION_TARGETS=(
    -target=module.auth.aws_cognito_user_pool.main
    -target=module.neptune.aws_neptune_cluster.main
    -target=module.dynamodb.aws_dynamodb_table.access
    -target=module.dynamodb.aws_dynamodb_table.audit
    -target=module.dynamodb.aws_dynamodb_table.sessions
    -target=module.dynamodb.aws_dynamodb_table.notifications
    -target=module.dynamodb.aws_dynamodb_table.notification_store
    -target=module.dynamodb.aws_dynamodb_table.notification_settings
    -target=module.dynamodb.aws_dynamodb_table.agent_questions
    -target=module.dynamodb.aws_dynamodb_table.agent_outputs
    -target=module.dynamodb.aws_dynamodb_table.blocks
    -target=module.dynamodb.aws_dynamodb_table.environment_registry
    -target=module.dynamodb.aws_dynamodb_table.discussion_read_state
    -target=module.dynamodb.aws_dynamodb_table.yjs_documents
    -target=module.git.aws_dynamodb_table.git_connections
    -target=module.git.aws_dynamodb_table.git_provider_connections
    -target=module.git.aws_dynamodb_table.source_control_bindings
    -target=module.git.aws_dynamodb_table.tracker_connections
    -target=module.agentcore.aws_dynamodb_table.v2_executions
)
STATE_RESOURCES="$(terraform -chdir="$TF_DIR" state list)"
EXISTING_PROTECTION_TARGETS=()
for target in "${PROTECTION_TARGETS[@]}"; do
    address="${target#-target=}"
    if grep -Fqx "$address" <<< "$STATE_RESOURCES"; then
        EXISTING_PROTECTION_TARGETS+=("$target")
    fi
done

if (( ${#EXISTING_PROTECTION_TARGETS[@]} > 0 )); then
    PREPARATION_PLAN="$TEMP_DIR/teardown-preparation.tfplan"
    PREPARATION_PLAN_JSON="$TEMP_DIR/teardown-preparation.tfplan.json"
    terraform -chdir="$TF_DIR" plan ${TF_COLOR_ARGS[@]+"${TF_COLOR_ARGS[@]}"} \
        -var-file="$TFVARS_FILE" \
        -var="deletion_protection=false" \
        "${EXISTING_PROTECTION_TARGETS[@]}" \
        -out="$PREPARATION_PLAN"
    terraform -chdir="$TF_DIR" show -json "$PREPARATION_PLAN" > "$PREPARATION_PLAN_JSON"
    node "$SCRIPT_DIR/inspect-terraform-plan.mjs" \
        "$PREPARATION_PLAN_JSON" \
        --deletion-protection-only
    terraform -chdir="$TF_DIR" apply ${TF_COLOR_ARGS[@]+"${TF_COLOR_ARGS[@]}"} -auto-approve "$PREPARATION_PLAN"
else
    echo "No protected data stores remain in Terraform state; skipping protection updates."
fi

echo "Destroying AI-DLC environment: $ENVIRONMENT"
terraform -chdir="$TF_DIR" destroy ${TF_COLOR_ARGS[@]+"${TF_COLOR_ARGS[@]}"} \
    -var-file="$TFVARS_FILE" \
    -var="deletion_protection=false" \
    -auto-approve

STATE_BUCKET="$(awk -F= '$1 ~ /^[[:space:]]*bucket[[:space:]]*$/ { gsub(/[[:space:]\"]/, "", $2); print $2; exit }' "$BACKEND_FILE")"
echo ""
echo "Environment destruction complete"
printf '  Environment:  %s\n' "$ENVIRONMENT"
printf '  State backup: %s\n' "$BACKUP_FILE"
if [[ -n "$STATE_BUCKET" ]]; then
    printf '  State bucket: s3://%s (retained)\n' "$STATE_BUCKET"
fi
