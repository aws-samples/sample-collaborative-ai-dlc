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

sha256() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi | cut -d' ' -f1
}

# Everything the build reads: the committed frontend tree and root package.json
# (vite.config.ts takes the app version from it), this script (its npm ci
# and build commands), the Node version, the
# generated .env files, the branding assets (symlinks followed, as the build
# reads them) and the VITE_* and NODE_ENV environment.
# Prints nothing outside a Git checkout or with local changes, so the
# deployment builds.
frontend_build_key() {
    local file sources
    sources="$(git rev-parse HEAD:./ HEAD:../package.json HEAD:../scripts/deploy-frontend.sh 2>/dev/null)" || return 0
    [[ -z "$(git status --porcelain --untracked-files=all -- . ../package.json ../scripts/deploy-frontend.sh 2>/dev/null)" ]] || return 0
    {
        printf '%s\n' "$sources"
        node -e 'const env = process.env;
for (const name of Object.keys(env).filter((key) => key.startsWith("VITE_") || key === "NODE_ENV").sort())
  console.log(JSON.stringify([name, env[name]]));
console.log(process.version);'
        for file in .env*; do
            [[ -f "$file" ]] && printf '%s %s\n' "$file" "$(sha256 < "$file")"
        done
        if [[ -d public/branding ]]; then
            find -L public/branding -type f | LC_ALL=C sort | while IFS= read -r file; do
                printf '%s %s\n' "$file" "$(sha256 < "$file")"
            done
        fi
    } | sha256
}

# The cache keeps one build, staged next to it and moved into place with its
# key, so an interrupted save never pairs a key with another build.
save_frontend_build() {
    local cache="$1" key="$2" staging
    mkdir -p "$cache" &&
        find "$cache" -maxdepth 1 -name '.staging.*' -mmin +60 -exec rm -rf {} + &&
        staging="$(mktemp -d "$cache/.staging.XXXXXX")" &&
        cp -R dist "$staging/dist" &&
        printf '%s\n' "$key" > "$staging/key" &&
        rm -rf "$cache/build" &&
        mv "$staging" "$cache/build"
}

# The key is copied with the build and checked again, because another
# installer run may replace the cache after the check below.
reuse_frontend_build() {
    local status=0
    rm -rf dist .cached-build
    cp -R "$BUILD_CACHE/build" .cached-build &&
        [[ "$(cat .cached-build/key)" == "$BUILD_KEY" ]] &&
        mv .cached-build/dist dist || status=$?
    rm -rf .cached-build
    return "$status"
}

# AIDLC_FRONTEND_BUILD_CACHE (set by scripts/install.sh) keeps the last build
# across checkouts. A reused build is copied with new file times, so the entry
# point and static files below are always uploaded again.
BUILD_CACHE="${AIDLC_FRONTEND_BUILD_CACHE:-}"
BUILD_KEY=""
BUILD_REASON=""
if [[ -n "$BUILD_CACHE" ]]; then
    BUILD_KEY="$(frontend_build_key)"
    if [[ -z "$BUILD_KEY" ]]; then
        BUILD_REASON="the checkout has local changes or is not a Git checkout"
    elif [[ ! -f "$BUILD_CACHE/build/key" || ! -d "$BUILD_CACHE/build/dist" ]]; then
        BUILD_REASON="no previous build"
    elif [[ "$(cat "$BUILD_CACHE/build/key")" != "$BUILD_KEY" ]]; then
        BUILD_REASON="the frontend sources or settings changed"
    elif ! reuse_frontend_build 2>/dev/null; then
        BUILD_REASON="the previous build could not be reused"
    fi
fi
if [[ -n "$BUILD_KEY" && -z "$BUILD_REASON" ]]; then
    # The cache path is long and names the home folder; setup.md says where it is.
    echo "Frontend sources and settings unchanged; reusing the previous build"
else
    echo "Building frontend${BUILD_REASON:+ ($BUILD_REASON)}..."
    npm ci --ignore-scripts --no-fund
    # Vite lists every built file at its default level; warnings and errors stay.
    npm run build -- --logLevel warn
    if [[ -n "$BUILD_KEY" ]] && ! save_frontend_build "$BUILD_CACHE" "$BUILD_KEY"; then
        echo "$(ui_style '1;33' Warning:) could not save the frontend build; the next deployment builds again"
    fi
fi

# Upload to S3. The bucket name and the invalidation ID stay out of the
# output, which public CI logs carry: they identify the deployment.
echo "Uploading the frontend..."
# --only-show-errors leaves the sync silent, for a minute on a first upload.
ui_heartbeat_start "uploading"
# Publish hashed chunks before the entry point, and retain previous chunks for
# already-open tabs. Deleting them during deployment breaks lazy imports in
# editors that loaded the previous entry point. Chunk names carry a hash of
# their content, so --size-only skips the ones the bucket already has.
# --only-show-errors keeps the per-file upload lines (over a thousand) out of
# the deployment output.
aws s3 sync dist/assets/ s3://$BUCKET_NAME/assets/ --cache-control "public,max-age=31536000,immutable" --size-only --only-show-errors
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
