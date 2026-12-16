#!/bin/bash

set -e

# Disable the AWS CLI v2 pager so AWS CLI calls return immediately instead of
# opening their result in `less` (which would otherwise wait for the user to
# press `q`).
export AWS_PAGER=""

ENVIRONMENT=${1:-dev}
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TF_DIR="$SCRIPT_DIR/../terraform"
CONFIG_TF_DIR="${AIDLC_CONFIG_DIR:-$TF_DIR}"
# shellcheck source=lib/ui.sh
source "$SCRIPT_DIR/lib/ui.sh"
ui_color_decide

# Discover available environments from terraform/environments/*.tfvars.
# The *.tfvars glob never matches *.tfvars.example, so no grep -v needed.
# Fall back to "dev prod" so a fresh public clone (no .tfvars yet) still works.
AVAILABLE_ENVS=$(find "$CONFIG_TF_DIR/environments" -maxdepth 1 -type f -name '*.tfvars' -exec basename {} .tfvars \; 2>/dev/null | tr '\n' ' ')
if [[ -z "${AVAILABLE_ENVS// }" ]]; then
    AVAILABLE_ENVS="dev prod"
fi

if ! echo " $AVAILABLE_ENVS " | grep -q " $ENVIRONMENT "; then
    echo "Usage: $0 <environment>"
    echo "Available environments: $AVAILABLE_ENVS"
    exit 1
fi

echo "Deploying frontend for environment: $ENVIRONMENT"

# Generate .env from Terraform outputs
"$SCRIPT_DIR/generate-env.sh" "$ENVIRONMENT"

# Get S3 bucket name from Terraform output
# shellcheck source=lib/terraform-outputs.sh
source "$SCRIPT_DIR/lib/terraform-outputs.sh"
cd "$TF_DIR"
tf_outputs_load
printf '%s' "$TF_OUTPUTS_JSON" | tf_mask_outputs_in_ci

# Safety: the initialized backend MUST match the requested environment before we
# read the bucket/distribution — otherwise the `s3 sync --delete` below could
# wipe the wrong environment's bucket.
INIT_ENV=$(tf_output_value environment 2>/dev/null || echo "")
if [[ -n "$INIT_ENV" && "$INIT_ENV" != "$ENVIRONMENT" ]]; then
    echo "$(ui_style '1;31' Error:) terraform is initialized for '$INIT_ENV' but you requested '$ENVIRONMENT'."
    echo "Re-init the correct backend first:"
    echo "  terraform init -backend-config=environments/$ENVIRONMENT.s3.tfbackend -reconfigure"
    exit 1
fi

BUCKET_NAME=$(tf_output_value s3_bucket_name 2>/dev/null || echo "")
CLOUDFRONT_ID=$(tf_output_value cloudfront_distribution_id 2>/dev/null || echo "")

if [[ -z "$BUCKET_NAME" ]]; then
    echo "$(ui_style '1;31' Error:) Could not get S3 bucket name from Terraform output"
    echo "Make sure Terraform has been deployed first"
    exit 1
fi

# Build frontend
cd "$SCRIPT_DIR/../frontend"

# Optional branding assets (docs/getting-started/setup.md#branding): served
# from /branding/, referenced by the VITE_BRAND_* settings.
rm -rf public/branding
if [[ -n "${AIDLC_BRANDING_DIR:-}" ]]; then
    if [[ ! -d "$AIDLC_BRANDING_DIR" ]]; then
        echo "$(ui_style '1;31' Error:) AIDLC_BRANDING_DIR is not a directory: $AIDLC_BRANDING_DIR"
        exit 1
    fi
    echo "Copying branding assets from $AIDLC_BRANDING_DIR"
    mkdir -p public/branding
    cp -R "$AIDLC_BRANDING_DIR/." public/branding/
fi

echo "Building frontend..."
npm ci --ignore-scripts --no-fund
# Vite lists every built file at its default level; warnings and errors stay.
npm run build -- --logLevel warn

# Upload to S3. The bucket name and the invalidation ID stay out of the
# output, which public CI logs carry: they identify the deployment.
echo "Uploading the frontend..."
# --only-show-errors leaves the sync silent, for a minute on a first upload.
ui_heartbeat_start "uploading"
# Publish hashed chunks before the entry point, and retain previous chunks for
# already-open tabs. Deleting them during deployment breaks lazy imports in
# editors that loaded the previous entry point. --only-show-errors keeps the
# per-file upload lines (over a thousand) out of the deployment output.
aws s3 sync dist/assets/ s3://$BUCKET_NAME/assets/ --cache-control "public,max-age=31536000,immutable" --only-show-errors
echo "Uploaded hashed assets."
aws s3 sync dist/ s3://$BUCKET_NAME --exclude "assets/*" --cache-control "no-cache" --only-show-errors
ui_heartbeat_stop
echo "Uploaded the entry point and static files."

# Invalidate CloudFront cache if distribution exists
if [[ -n "$CLOUDFRONT_ID" ]]; then
    aws cloudfront create-invalidation --distribution-id "$CLOUDFRONT_ID" --paths "/*" \
        --query Invalidation.Id --output text >/dev/null
    echo "CloudFront invalidation requested for /*"
fi

echo "Frontend deployment complete!"
