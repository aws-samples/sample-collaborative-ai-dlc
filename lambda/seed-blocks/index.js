// Seeds the SYSTEM baseline block library from the official aidlc-workflows
// repo at a pinned commit. The seed is the single fetch point: it downloads the
// repo tarball at the pinned ref, parses every core/** file, and writes:
//   - editable BLOCKS (stage/agent/scope/rule/sensor/knowledge/skill/template)
//     into the blocks table, each with its markdown body externalized to S3;
//   - the SENSOR check SCRIPTS (core/tools/aidlc-sensor-<id>.ts) to S3 as each
//     sensor's scriptRef;
//   - the `aidlc-v2` default WORKFLOW (phases + placements + rule refs) derived
//     from the parsed stages;
//   - the INTERNAL RUNTIME files (engine tools, hooks, protocols, conductor) to
//     a commit-pinned S3 snapshot under aidlc-runtime/<ref>/<repo-path> — NOT
//     editable blocks, but available for the execution layer to inject.
//   - a body-free METHODOLOGY CATALOG under aidlc-catalogs/v1/<ref>.json so
//     historical exports survive replacement of the mutable SYSTEM catalog.
//
// The pinned ref comes from the AIDLC_REPO_REF env var (set by Terraform) and
// can be overridden per-invoke with {"ref":"<sha|tag|branch>"}.
//
// Admin one-shot, invoked directly via `aws lambda invoke` (no API route):
//
//   # Dry-run first to preview what would be written
//   aws lambda invoke \
//     --function-name $(terraform output -raw seed_blocks_lambda_name) \
//     --payload '{"dryRun":true}' --cli-binary-format raw-in-base64-out /tmp/out.json
//
//   # Apply (insert-only: adds blocks new since the last run, skips existing)
//   aws lambda invoke \
//     --function-name $(terraform output -raw seed_blocks_lambda_name) \
//     --payload '{}' --cli-binary-format raw-in-base64-out /tmp/out.json
//
//   # Reseed the whole SYSTEM baseline fresh (e.g. after bumping the pin)
//   aws lambda invoke \
//     --function-name $(terraform output -raw seed_blocks_lambda_name) \
//     --payload '{"reseed":true}' --cli-binary-format raw-in-base64-out /tmp/out.json
//
//   # Seed from a specific ref instead of the pinned default
//   aws lambda invoke \
//     --function-name $(terraform output -raw seed_blocks_lambda_name) \
//     --payload '{"reseed":true,"ref":"v2"}' --cli-binary-format raw-in-base64-out /tmp/out.json
//
//   # Stage one allowlisted AI-DLC release into immutable release storage only
//   # (no SYSTEM blocks, no DynamoDB access, no aidlc-runtime/ or aidlc-catalogs/
//   # writes). Preview first, then publish:
//   aws lambda invoke \
//     --function-name $(terraform output -raw seed_blocks_lambda_name) \
//     --payload '{"importRelease":true,"profile":"v2.9.0","dryRun":true}' \
//     --cli-binary-format raw-in-base64-out /tmp/out.json
//   aws lambda invoke \
//     --function-name $(terraform output -raw seed_blocks_lambda_name) \
//     --payload '{"importRelease":true,"profile":"v2.9.0"}' \
//     --cli-binary-format raw-in-base64-out /tmp/out.json
//
//   # After an importer revision bump, publish the SAME profile's corrected
//   # closure at the new revision (a new i<N> prefix; older closures are never
//   # touched), then upgrade the registry record with
//   # PATCH /aidlc-releases/{releaseId} {"expectedRevision":<n>,"importerRevision":<N>}:
//   aws lambda invoke \
//     --function-name $(terraform output -raw seed_blocks_lambda_name) \
//     --payload '{"importRelease":true,"profile":"v2.9.0","importerRevision":2}' \
//     --cli-binary-format raw-in-base64-out /tmp/out.json
//
//   # Stage a CUSTOM FORK commit (import-only until an admin promotes it through
//   # the fidelity guard). The fork must be
//   # pinned to an exact 40-hex SHA and must name the official profile whose
//   # frontmatter dialect it is parsed with:
//   aws lambda invoke \
//     --function-name $(terraform output -raw seed_blocks_lambda_name) \
//     --payload '{"importRelease":true,"custom":{"repository":"acme/aidlc-workflows-fork","sha":"<40-hex-sha>","baseProfile":"v2.9.0"},"dryRun":true}' \
//     --cli-binary-format raw-in-base64-out /tmp/out.json
//
//   # A fork can also live in a GitLab project, private or public, on the
//   # instance in AIDLC_GITLAB_URL (default https://gitlab.com). A private
//   # project needs a token with read_api in the AIDLC_GITLAB_TOKEN_SECRET_ARN
//   # secret (Terraform: aidlc_custom_source_gitlab_*). Nested groups are fine:
//   aws lambda invoke \
//     --function-name $(terraform output -raw seed_blocks_lambda_name) \
//     --payload '{"importRelease":true,"custom":{"repository":"gitlab:acme/platform/aidlc-fork","sha":"<40-hex-sha>","baseProfile":"v2.9.0"},"dryRun":true}' \
//     --cli-binary-format raw-in-base64-out /tmp/out.json
//
// Four modes:
//   - Default (insert-only): a conditional write skips any block that already
//     exists, so re-running only inserts blocks added since the last run. Safe,
//     but it CANNOT update an existing baseline block.
//   - reseed: DELETES every SYSTEM-owned partition (BLOCK#SYSTEM#* and
//     WF#SYSTEM#*) first, then writes the full current baseline fresh. Scoped to
//     SYSTEM only — customer forks (BLOCK#default# / WF#default#) are untouched.
//     Combine with dryRun to preview the clear without deleting.
//   - importRelease: stages one release commit under
//     aidlc-releases/v1/<sha>/i<importerRevision>/ (official) or
//     aidlc-releases/v1/custom/<owner>/<name>/<sha>/i<importerRevision>/ (GitHub
//     fork) or aidlc-releases/v1/custom/gitlab/<url-encoded path>/<sha>/i<N>/
//     (GitLab fork)
//     plus its content-addressed bodies/scripts/runtime objects, and returns
//     before touching DynamoDB. An official commit is resolved only from the
//     compatibility profile allowlist and a fork only from an exact SHA, so this
//     mode rejects {"ref":...} and cannot be combined with reseed.
//   - prepareRelease: publishes and registers one allowlisted official profile. Records start hidden and structurally-valid/importable;
//     this action never approves releases or changes channel pointers.

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import {
  DynamoDBDocumentClient,
  PutCommand,
  ScanCommand,
  BatchWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { SYSTEM_TENANT } from '../shared/tenant.js';
import {
  MAX_REPO_FILES,
  MAX_REPO_RETAINED_BYTES,
  fetchCoreFiles,
  fetchRepoFiles,
} from '../shared/repo-fetch.js';
import { MAX_DISTRIBUTION_BYTES, MAX_DISTRIBUTION_FILES } from '../shared/distribution-archive.js';
import {
  NATIVE_DISTRIBUTION_HARNESSES,
  describeReleaseDistributions,
  planReleaseDistributions,
  publishReleaseDistributions,
} from '../shared/release-distributions.js';
import { resolveAidlcRepoRef } from '../shared/aidlc-ref.js';
import { buildFromFiles } from '../shared/block-mappers.js';
import {
  DEFAULT_STAGE_PERMISSIONS,
  generateStagePolicies,
  validateStagePolicies,
  assertWorkflowItemSize,
} from '../shared/stage-responsibilities.js';
import {
  AIDLC_COMPATIBILITY_PROFILES,
  customProfile,
  profileFor,
} from '../shared/aidlc-compatibility-profiles.js';
import { normalizeAidlcFrontmatter } from '../shared/aidlc-compatibility.js';
import { parseFrontmatterStrict } from '../shared/frontmatter.js';
import {
  getRelease,
  isAccessDenied,
  isReleaseRegistryError,
  registerRelease,
  upgradeReleaseClosure,
} from '../shared/release-registry.js';
import { parseRepositorySlug } from '../shared/aidlc-custom-source.js';
import {
  AIDLC_RELEASE_IMPORTER_REVISION,
  buildReleaseBundle,
  publishReleaseBundle,
  readReleaseManifest,
  releaseKeyArgs,
  releaseManifestKey,
  verifyPublishedRelease,
} from '../shared/aidlc-release.js';
import { inspectReleaseClosure } from '../shared/release-resolver.js';
import {
  buildMethodologyCatalog,
  isNotFound,
  methodologyCatalogKey,
  writeMethodologyCatalog,
} from '../shared/methodology-catalog.js';
import {
  LATEST,
  blockPk,
  versionSk,
  catalogGsi1Pk,
  buildBodyRef,
  buildScriptRef,
} from '../shared/blocks.js';
import {
  META,
  workflowPk,
  phaseSk,
  placementSk,
  ruleRefSk,
  scopeRefSk,
  workflowVersionSk,
  workflowGsi1Pk,
} from '../shared/workflows.js';

const logger = new Logger({ persistentKeys: { component: 'seed-blocks' } });
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});

const blocksTable = () => process.env.BLOCKS_TABLE;
const artifactsBucket = () => process.env.ARTIFACTS_BUCKET;
const defaultRef = () => process.env.AIDLC_REPO_REF;

const isConditionalCheckFailed = (err) => err?.name === 'ConditionalCheckFailedException';

// The baseline seed maps blocks with the legacy frontmatter parser, which
// reads invalid YAML as empty frontmatter. Some releases only parse after the
// dialect normalization the release importer applies (2.11.3's
// requirements-analysis `outputs` carries an unquoted ": "), so the seed applies
// it first. A ref with no compatibility profile (a release tag pinned under a
// different commit, or a commit between releases) is read in the newest
// profile's dialect; each normalization matches only the upstream text it
// repairs, so a dialect that does not need it leaves the file as it is.
const versionParts = (profile) => String(profile.upstreamVersion).split('.').map(Number);
const compareVersions = (left, right) => {
  const [a, b] = [versionParts(left), versionParts(right)];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
};
const seedProfileFor = (ref) =>
  profileFor(ref) ?? Object.values(AIDLC_COMPATIBILITY_PROFILES).toSorted(compareVersions).at(-1);

const SEED_STAGES_DIR = 'core/aidlc-common/stages/';

const normalizeSeedFiles = (ref, files) => {
  const profile = seedProfileFor(ref);
  const normalized = new Map();
  for (const [path, content] of files) {
    normalized.set(
      path,
      path.endsWith('.md')
        ? normalizeAidlcFrontmatter({ profile, path, content }).content
        : content,
    );
  }
  // A stage whose frontmatter still does not parse would map to a block with no
  // id and fail later without naming the file. Fail here and name it.
  for (const [path, content] of normalized) {
    if (path.startsWith(SEED_STAGES_DIR) && path.endsWith('.md')) {
      parseFrontmatterStrict(content, { path });
    }
  }
  return normalized;
};

// A `gitlab:` custom source is read from AIDLC_GITLAB_URL (default gitlab.com)
// with the read token in the Secrets Manager secret AIDLC_GITLAB_TOKEN_SECRET_ARN,
// when one is configured. The secret's value is the token itself, or a JSON
// object whose `token` field holds it, the shape a rotation function keeps
// alongside the token's id and project. A public GitLab project needs no secret.
const gitlabSourceUrl = () => process.env.AIDLC_GITLAB_URL || undefined;
const gitlabTokenSecretArn = () => process.env.AIDLC_GITLAB_TOKEN_SECRET_ARN || '';

const readGitlabToken = async () => {
  const secretId = gitlabTokenSecretArn();
  if (!secretId) return null;
  // Imported on first use: only a GitLab import needs it, and the Lambda
  // runtime provides the SDK (esbuild keeps @aws-sdk/* external).
  const { SecretsManagerClient, GetSecretValueCommand } =
    await import('@aws-sdk/client-secrets-manager');
  const { SecretString } = await new SecretsManagerClient({}).send(
    new GetSecretValueCommand({ SecretId: secretId }),
  );
  const token = gitlabTokenFromSecret(SecretString);
  if (!token) {
    throw new Error(
      'seed-blocks: the GitLab token secret (AIDLC_GITLAB_TOKEN_SECRET_ARN) is empty',
    );
  }
  return token;
};

// The token in a secret value: the trimmed value, or the `token` field of a
// JSON object. Never echoes the value: a malformed secret is reported by shape.
const gitlabTokenFromSecret = (secretString) => {
  const value = String(secretString ?? '').trim();
  if (!value.startsWith('{')) return value;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(
      'seed-blocks: the GitLab token secret (AIDLC_GITLAB_TOKEN_SECRET_ARN) starts with "{" but is not valid JSON',
    );
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    typeof parsed.token !== 'string'
  ) {
    throw new Error(
      'seed-blocks: the GitLab token secret (AIDLC_GITLAB_TOKEN_SECRET_ARN) is JSON without a string "token" field',
    );
  }
  return parsed.token.trim();
};

// The fetch source for a custom profile's canonical repository.
const customFetchSource = async (sourceRepository) => {
  const parsed = parseRepositorySlug(sourceRepository);
  if (parsed.provider === 'gitlab') {
    return {
      provider: 'gitlab',
      path: parsed.path,
      baseUrl: gitlabSourceUrl(),
      token: await readGitlabToken(),
    };
  }
  return { owner: parsed.owner, repo: parsed.repo };
};

// The S3 prefix for the commit-pinned internal runtime snapshot.
const runtimePrefix = (ref) => `aidlc-runtime/${ref}`;
const runtimeKey = (ref, repoPath) => `${runtimePrefix(ref)}/${repoPath}`;

// Builds the two stored items (V#latest pointer + V#1 snapshot) for a block,
// with its body (and, for a sensor, its script) externalized to S3.
const buildItems = (block, bodyRef, scriptRef, now, sourceRef) => {
  const { type, id, name, body, script, ...attrs } = block;
  void body; // externalized into bodyRef
  void script; // externalized into scriptRef
  const base = {
    pk: blockPk(SYSTEM_TENANT, type, id),
    tenantId: SYSTEM_TENANT,
    blockType: type,
    blockId: id,
    name,
    version: 1,
    sourceRef,
    bodyRef,
    ...(scriptRef ? { scriptRef } : {}),
    createdAt: now,
    updatedAt: now,
    ...attrs,
    ...(type === 'STAGE'
      ? { permissions: attrs.permissions ?? DEFAULT_STAGE_PERMISSIONS[id] ?? null }
      : {}),
  };
  return {
    latest: { ...base, sk: LATEST, GSI1PK: catalogGsi1Pk(SYSTEM_TENANT, type), GSI1SK: name },
    snapshot: { ...base, sk: versionSk(1) },
  };
};

const workflowSnapshotItem = (item, version) => {
  const snapshot = { ...item, sk: workflowVersionSk(version, item.sk), version };
  delete snapshot.GSI1PK;
  delete snapshot.GSI1SK;
  if (snapshot.type === 'StagePlacement' && snapshot.pinnedVersion == null) {
    // Baseline block versions are seeded as V#1 in the same run.
    snapshot.pinnedVersion = 1;
  }
  return snapshot;
};

// Builds the items for a baseline workflow partition: the META header (carrying
// the workflow catalog GSI1 keys), the inline phase tree, stage placements, rule
// refs, and immutable V#1 workflow snapshot rows.
const buildWorkflowItems = (wf, now, sourceRef) => {
  const pk = workflowPk(SYSTEM_TENANT, wf.id);
  const meta = {
    pk,
    sk: META,
    type: 'Workflow',
    tenantId: SYSTEM_TENANT,
    workflowId: wf.id,
    name: wf.name,
    objective: wf.objective ?? '',
    basedOn: null,
    defaultScope: wf.defaultScope ?? null,
    status: 'PUBLISHED',
    version: 1,
    sourceRef,
    createdAt: now,
    updatedAt: now,
    GSI1PK: workflowGsi1Pk(SYSTEM_TENANT),
    GSI1SK: wf.name,
  };
  const phases = (wf.phases ?? []).map((node) => ({
    pk,
    sk: phaseSk(node.path, node.phaseId),
    type: 'Phase',
    phaseId: node.phaseId,
    name: node.name ?? node.phaseId,
    kind: node.kind ?? 'phase',
    path: node.path,
    parentPath: node.path.includes('.') ? node.path.split('.').slice(0, -1).join('.') : null,
    order: Number(node.path.split('.').at(-1)),
  }));
  const placements = (wf.placements ?? []).map((p) => ({
    pk,
    sk: placementSk(p.stageId),
    type: 'StagePlacement',
    stageId: p.stageId,
    stageTenant: p.stageTenant ?? SYSTEM_TENANT,
    pinnedVersion: p.pinnedVersion ?? null,
    phasePath: p.phasePath ?? null,
    order: typeof p.order === 'number' ? p.order : 0,
    scopeMembership: p.scopeMembership ?? {},
    permissions: p.permissions ?? DEFAULT_STAGE_PERMISSIONS[p.stageId] ?? null,
  }));
  // Responsibilities are platform defaults for the seeded SYSTEM workflow.
  // The upstream catalog and signed release imports keep their original bytes.
  const mappingsAdded = (wf.placements ?? []).some(
    (placement) => !placement.permissions && DEFAULT_STAGE_PERMISSIONS[placement.stageId],
  );
  meta.cedarPolicies =
    wf.cedarPolicies && !mappingsAdded ? wf.cedarPolicies : generateStagePolicies(placements);
  validateStagePolicies(meta.cedarPolicies);
  const ruleRefs = (wf.ruleRefs ?? []).map((rr) => ({
    pk,
    sk: ruleRefSk(rr.layer, rr.ruleId),
    type: 'RuleRef',
    ruleId: rr.ruleId,
    layer: rr.layer,
    ruleTenant: rr.ruleTenant ?? SYSTEM_TENANT,
  }));
  const scopeRefs = (wf.scopeRefs ?? []).map((sr) => ({
    pk,
    sk: scopeRefSk(sr.scopeId),
    type: 'ScopeRef',
    scopeId: sr.scopeId,
    scopeTenant: sr.scopeTenant ?? SYSTEM_TENANT,
  }));
  const liveItems = [meta, ...phases, ...placements, ...ruleRefs, ...scopeRefs];
  const snapshots = liveItems.map((item) => workflowSnapshotItem(item, 1));
  for (const item of [...liveItems, ...snapshots]) assertWorkflowItemSize(item);
  return {
    meta,
    children: [...phases, ...placements, ...ruleRefs, ...scopeRefs, ...snapshots],
  };
};

// Deletes every SYSTEM-owned partition (BLOCK#SYSTEM#* and WF#SYSTEM#*) so the
// imported baseline can be rewritten fresh. Scoped by a FilterExpression on the
// pk prefix — user-created/forked rows are never matched. Returns the count of
// deleted items (or, on dryRun, the count that would be deleted).
const clearSystemPartitions = async (dryRun) => {
  const keys = [];
  let lastKey;
  do {
    const page = await ddb.send(
      new ScanCommand({
        TableName: blocksTable(),
        FilterExpression: 'begins_with(pk, :blockSys) OR begins_with(pk, :wfSys)',
        ExpressionAttributeValues: {
          ':blockSys': `BLOCK#${SYSTEM_TENANT}#`,
          ':wfSys': `WF#${SYSTEM_TENANT}#`,
        },
        ProjectionExpression: 'pk, sk',
        ExclusiveStartKey: lastKey,
      }),
    );
    for (const item of page.Items || []) keys.push({ pk: item.pk, sk: item.sk });
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);

  if (dryRun) return keys.length;

  for (let i = 0; i < keys.length; i += 25) {
    const group = keys.slice(i, i + 25);
    await ddb.send(
      new BatchWriteCommand({
        RequestItems: {
          [blocksTable()]: group.map((Key) => ({ DeleteRequest: { Key } })),
        },
      }),
    );
  }
  return keys.length;
};

const putObject = (key, body, contentType) =>
  s3.send(
    new PutObjectCommand({
      Bucket: artifactsBucket(),
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );

// The request options importRelease refuses whatever release it names.
const assertImportOptions = ({ event, reseed }) => {
  if (reseed) {
    throw new Error('seed-blocks: importRelease cannot be combined with reseed');
  }
  if (event?.ref != null) {
    throw new Error(
      'seed-blocks: importRelease resolves its commit from the profile allowlist — remove "ref"',
    );
  }
  // Optional explicit revision assertion. The importer can only ever produce its
  // OWN revision (older ones were produced by mappers that no longer exist), so
  // naming a revision is how an operator states "publish the closure at the
  // revision I am about to upgrade the registry to" — and a payload written for
  // a different deployment fails here instead of publishing an unexpected prefix.
  if (
    event?.importerRevision != null &&
    event.importerRevision !== AIDLC_RELEASE_IMPORTER_REVISION
  ) {
    throw new Error(
      `seed-blocks: importRelease publishes importer revision ${AIDLC_RELEASE_IMPORTER_REVISION}, not ${String(event.importerRevision)}`,
    );
  }
  if (event?.profile != null && event?.custom != null) {
    throw new Error('seed-blocks: importRelease takes either "profile" or "custom", not both');
  }
};
// The release an importRelease request names, validated: an allowlisted
// official `profile` id, or a `custom` fork pinned to an exact SHA together with
// the credentials its source needs (`source` is null for an official profile).
const resolveImportRequest = async ({ event, reseed }) => {
  assertImportOptions({ event, reseed });
  const requested = event?.profile;
  const requestedCustom = event?.custom ?? null;
  if (requestedCustom == null) {
    // Profile id only (never a raw SHA) so the invoke payload is self-describing.
    const profile = typeof requested === 'string' ? profileFor(requested) : null;
    if (!profile || profile.id !== requested) {
      throw new Error(`seed-blocks: unknown AI-DLC release profile "${String(requested)}"`);
    }
    return { profile, source: null };
  }
  if (typeof requestedCustom !== 'object' || Array.isArray(requestedCustom)) {
    throw new Error(
      'seed-blocks: importRelease "custom" must be an object { repository, sha, baseProfile }',
    );
  }
  const profile = customProfile({
    repository: requestedCustom.repository,
    sha: requestedCustom.sha,
    baseProfileId: requestedCustom.baseProfile,
  });
  return { profile, source: await customFetchSource(profile.sourceRepository) };
};
// A custom fork's `core/` files and the native harness distributions
// (`dist/<harness>/`) it may ship for the native export, which cannot fetch them
// from the official repository at the fork's commit. Both come from one archive
// download (a second download of the same commit can hit the source's rate
// limit).
const fetchCustomReleaseFiles = async ({ profile, source }) => {
  const fetched = await fetchRepoFiles(profile.upstreamRef, {
    ...source,
    prefixes: ['core/', ...NATIVE_DISTRIBUTION_HARNESSES.map((harness) => `dist/${harness}/`)],
    maxFiles: MAX_REPO_FILES + NATIVE_DISTRIBUTION_HARNESSES.length * MAX_DISTRIBUTION_FILES,
    maxRetainedBytes:
      MAX_REPO_RETAINED_BYTES + NATIVE_DISTRIBUTION_HARNESSES.length * MAX_DISTRIBUTION_BYTES,
  });
  const files = new Map();
  const distributionFiles = new Map();
  for (const [path, body] of fetched) {
    // The fetch returns only the requested prefixes: core/ or dist/<harness>/.
    if (path.startsWith('core/')) files.set(path, body.toString('utf8'));
    else distributionFiles.set(path, body);
  }
  if (files.size === 0) {
    throw new Error(
      `seed-blocks: ${profile.sourceRepository} has no core/ files at ${profile.upstreamRef}`,
    );
  }
  return { files, distributionFiles };
};
// Stages one release commit into immutable release storage. This path
// deliberately shares nothing with the SYSTEM seed below: no DynamoDB access,
// no SYSTEM partition clear, and no aidlc-runtime/ or aidlc-catalogs/ writes,
// so an import can never change what a running intent resolves to.
//
// Two mutually exclusive sources: an allowlisted official `profile` id, or a
// `custom` fork pinned to an exact SHA. A custom import lands on its own
// `custom/<owner>/<name>/` (or `custom/gitlab/<path>/`) prefix and is recorded T0 and import-only; only an
// admin promotion through the fidelity guard makes it runnable.
//
// A fork's native distributions are stored beside the closure after it is
// published. They are not part of the closure, so its digest and compatibility
// record are unchanged, and they are optional: one that cannot be stored is
// reported as unavailable, decided before anything is written, and never fails
// the import.
const importRelease = async ({ event, dryRun, reseed }) => {
  const { profile, source } = await resolveImportRequest({ event, reseed });
  const { files, distributionFiles } = source
    ? await fetchCustomReleaseFiles({ profile, source })
    : { files: await fetchCoreFiles(profile.upstreamRef), distributionFiles: new Map() };
  const distributionPlan = planReleaseDistributions(distributionFiles);
  const bundle = buildReleaseBundle({ profile, files });
  const { manifest, objects } = bundle;
  const summary = {
    mode: 'importRelease',
    dryRun,
    profile: profile.id,
    custom: manifest.custom === true,
    sourceRepository: manifest.sourceRepository,
    trustTier: manifest.trustTier,
    releaseId: manifest.releaseId,
    sourceSha: manifest.sourceSha,
    importerRevision: manifest.importerRevision,
    mapperFingerprint: manifest.mapperFingerprint ?? null,
    manifestKey: releaseManifestKey(releaseKeyArgs(manifest)),
    catalogKey: manifest.catalog.key,
    closureDigest: manifest.closureDigest,
    objectCount: objects.length,
    runtimeFileCount: manifest.runtimeFiles.length,
    compatibility: manifest.compatibility,
  };
  if (distributionPlan.unavailable.length > 0) {
    logger.warn('seed-blocks importRelease leaves out distributions it cannot store', {
      releaseId: manifest.releaseId,
      unavailable: distributionPlan.unavailable,
    });
  }
  if (dryRun) {
    const result = {
      ...summary,
      status: 'dry-run',
      distributions: describeReleaseDistributions(distributionPlan),
    };
    logger.info('seed-blocks importRelease dry-run', result);
    return result;
  }
  const published = await publishReleaseBundle({ s3, bucket: artifactsBucket(), bundle });
  const stored = await publishReleaseDistributions({
    s3,
    bucket: artifactsBucket(),
    keyArgs: releaseKeyArgs(manifest),
    distributions: distributionPlan.usable,
  });
  const result = {
    ...summary,
    status: published.status,
    distributions: [...stored, ...distributionPlan.unavailable].toSorted((a, b) =>
      a.harness.localeCompare(b.harness),
    ),
  };
  logger.info('seed-blocks importRelease result', result);
  return result;
};
// The current importer's closure for an official profile, when a previous
// deployment already published it. It is read and verified from object storage
// rather than rebuilt, so a redeploy does not depend on the upstream archive. A
// missing manifest returns null and the release is built; a manifest whose
// catalog no longer verifies throws instead of being trusted.
const alreadyPublished = async (event) => {
  if (
    event.importerRevision != null &&
    event.importerRevision !== AIDLC_RELEASE_IMPORTER_REVISION
  ) {
    return null;
  }
  const profile = typeof event.profile === 'string' ? profileFor(event.profile) : null;
  if (!profile || profile.id !== event.profile) return null;
  // This role holds no s3:ListBucket, so S3 answers a GET for an absent key
  // with 403 AccessDenied instead of 404: either way the manifest is not there
  // and the release is built. The build itself still fails on a real denial.
  let manifest;
  try {
    manifest = await readReleaseManifest({
      s3,
      bucket: artifactsBucket(),
      sha: profile.upstreamRef,
      importerRevision: AIDLC_RELEASE_IMPORTER_REVISION,
    });
  } catch (error) {
    if (!isAccessDenied(error)) throw error;
    return null;
  }
  if (!manifest) return null;
  // A missing catalog is rebuilt like any other missing object; a catalog
  // holding other bytes still fails the deployment.
  try {
    await inspectReleaseClosure({
      s3,
      bucket: artifactsBucket(),
      cache: null,
      methodologyRelease: {
        releaseId: manifest.releaseId,
        sourceSha: manifest.sourceSha,
        importerRevision: manifest.importerRevision,
        closureDigest: manifest.closureDigest,
      },
    });
  } catch (error) {
    const missingCatalog =
      error?.code === 'release_closure_mismatch' &&
      error.details?.missingObjectKey === manifest.catalog.key;
    if (!missingCatalog && !isAccessDenied(error) && !isNotFound(error?.cause)) throw error;
    logger.warn('published release catalog is missing; building it again', {
      profile: profile.id,
    });
    return null;
  }
  // Every object the manifest names must still hold its recorded bytes. A
  // missing one is restored by building the release again; an object holding
  // other bytes cannot be overwritten, so that build fails the deployment.
  // Without s3:ListBucket a missing object reads as AccessDenied, which is also
  // a rebuild: publication's own writes and read-back then expose a real denial.
  try {
    await verifyPublishedRelease({ s3, bucket: artifactsBucket(), manifest });
  } catch (error) {
    if (error?.code !== 'release_verification_failed' && !isAccessDenied(error)) throw error;
    logger.warn('published release failed verification; building it again', {
      profile: profile.id,
      keys: error.keys,
    });
    return null;
  }
  return {
    mode: 'importRelease',
    dryRun: false,
    profile: profile.id,
    custom: manifest.custom === true,
    sourceRepository: manifest.sourceRepository,
    trustTier: manifest.trustTier,
    releaseId: manifest.releaseId,
    sourceSha: manifest.sourceSha,
    importerRevision: manifest.importerRevision,
    mapperFingerprint: manifest.mapperFingerprint ?? null,
    manifestKey: releaseManifestKey(releaseKeyArgs(manifest)),
    catalogKey: manifest.catalog.key,
    closureDigest: manifest.closureDigest,
    objectCount: (manifest.objects ?? []).length,
    runtimeFileCount: (manifest.runtimeFiles ?? []).length,
    compatibility: manifest.compatibility,
    status: 'already-published',
  };
};

// An upgrade the registry refuses on purpose leaves the record on its older
// closure and is reported; anything else is a broken publication and fails.
const UPGRADE_REFUSALS = new Set([
  'release_channel_pinned',
  'release_revision_conflict',
  'release_not_selectable',
  'release_capability_unhandled',
]);

// Deployment invokes this once per official profile. Importing stays separate
// from approval: an existing record keeps its admin state, and an older
// closure is moved to the one just published by the same guarded upgrade an
// admin uses, so only new intents pin it.
const prepareRelease = async ({ event, dryRun }) => {
  if (
    event.reseed === true ||
    event.importRelease === true ||
    event.ref != null ||
    event.custom != null
  ) {
    throw new Error(
      'seed-blocks: prepareRelease cannot be combined with reseed, importRelease, ref or custom',
    );
  }
  const published =
    (dryRun ? null : await alreadyPublished(event)) ??
    (await importRelease({ event, dryRun, reseed: false }));
  if (dryRun) return { ...published, mode: 'prepareRelease', registration: 'not-attempted' };
  const existing = await getRelease({
    ddb,
    tableName: blocksTable(),
    releaseId: published.releaseId,
  });
  if (existing) {
    if (
      existing.sourceSha !== published.sourceSha ||
      existing.profileId !== published.profile ||
      existing.importerRevision > published.importerRevision ||
      (existing.importerRevision === published.importerRevision &&
        existing.closureDigest !== published.closureDigest)
    ) {
      throw new Error('seed-blocks: registered release is inconsistent with the deployed importer');
    }
    if (existing.importerRevision === published.importerRevision || existing.custom === true) {
      return { ...published, mode: 'prepareRelease', registration: 'already-registered' };
    }
    try {
      await upgradeReleaseClosure({
        ddb,
        tableName: blocksTable(),
        s3,
        bucket: artifactsBucket(),
        releaseId: published.releaseId,
        expectedRevision: existing.revision,
        importerRevision: published.importerRevision,
        actor: 'deployment',
      });
    } catch (error) {
      if (!isReleaseRegistryError(error) || !UPGRADE_REFUSALS.has(error.code)) throw error;
      logger.warn('registered release kept on its older closure', {
        releaseId: published.releaseId,
        importerRevision: existing.importerRevision,
        code: error.code,
      });
      return {
        ...published,
        mode: 'prepareRelease',
        registration: 'upgrade-refused',
        upgradeRefusal: error.code,
        registeredImporterRevision: existing.importerRevision,
      };
    }
    return { ...published, mode: 'prepareRelease', registration: 'upgraded' };
  }
  const registration = await registerRelease({
    ddb,
    tableName: blocksTable(),
    s3,
    bucket: artifactsBucket(),
    profileId: published.profile,
  });
  return { ...published, mode: 'prepareRelease', registration: registration.status };
};

export const handler = async (event, context) => {
  if (context) logger.addContext(context);
  const dryRun = event?.dryRun === true;
  const reseed = event?.reseed === true;
  if (event?.prepareRelease === true) return prepareRelease({ event, dryRun });
  if (event?.importRelease === true) {
    return importRelease({ event, dryRun, reseed });
  }
  const configuredRef = event?.ref || defaultRef();
  if (!configuredRef) {
    throw new Error('seed-blocks: no repo ref — set AIDLC_REPO_REF or pass {"ref":"<sha>"}');
  }
  const ref = await resolveAidlcRepoRef(configuredRef);
  const now = new Date().toISOString();
  const seeded = [];
  const skipped = [];

  // Fetch + parse the pinned repo. Hard-fails (no fallback) — a partial or
  // stale seed is worse than a clear failure the operator retries.
  const files = normalizeSeedFiles(ref, await fetchCoreFiles(ref));
  const { blocks, workflow, sensorScripts, runtimeFiles } = buildFromFiles(files);
  const workflowItems = buildWorkflowItems(workflow, now, ref);
  const methodologyCatalog = buildMethodologyCatalog({
    ref,
    blocks,
    workflow,
    sensorScripts,
  });

  // Preserve the structured methodology before a reseed replaces the mutable
  // SYSTEM catalog. Historical intents can reconstruct their exact plan from
  // this commit-pinned snapshot without retaining duplicate Markdown bodies.
  if (!dryRun) {
    await writeMethodologyCatalog({
      s3,
      bucket: artifactsBucket(),
      catalog: methodologyCatalog,
    });
  }

  // Reseed: clear the SYSTEM baseline first so the writes below land fresh.
  let cleared = 0;
  if (reseed) {
    cleared = await clearSystemPartitions(dryRun);
  }

  for (const block of blocks) {
    const bodyRef = block.body ? buildBodyRef(block.body) : null;
    const script = block.type === 'SENSOR' ? sensorScripts.get(block.id)?.content : null;
    const scriptRef = script ? buildScriptRef(script) : null;

    if (dryRun) {
      seeded.push(`${block.type}#${block.id}`);
      continue;
    }

    if (bodyRef) {
      await putObject(bodyRef.s3Key, block.body, 'text/markdown');
    }
    if (scriptRef) {
      await putObject(scriptRef.s3Key, script, 'text/plain');
    }

    const { latest, snapshot } = buildItems(block, bodyRef, scriptRef, now, ref);
    try {
      // Guard on V#latest only — its absence means the block is new. The
      // snapshot write follows unconditionally so a half-seeded block heals.
      await ddb.send(
        new PutCommand({
          TableName: blocksTable(),
          Item: latest,
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
      await ddb.send(new PutCommand({ TableName: blocksTable(), Item: snapshot }));
      seeded.push(`${block.type}#${block.id}`);
    } catch (err) {
      if (isConditionalCheckFailed(err)) {
        skipped.push(`${block.type}#${block.id}`);
        continue;
      }
      throw err;
    }
  }

  // The default workflow is usable directly, including its responsibilities.
  // Guard on META; only a new seed (or the normal deployment reseed) writes it.
  const wf = workflow;
  if (dryRun) {
    seeded.push(`WORKFLOW#${wf.id}`);
  } else {
    const { meta, children } = workflowItems;
    try {
      await ddb.send(
        new PutCommand({
          TableName: blocksTable(),
          Item: meta,
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
      for (const child of children) {
        await ddb.send(new PutCommand({ TableName: blocksTable(), Item: child }));
      }
      seeded.push(`WORKFLOW#${wf.id}`);
    } catch (err) {
      if (isConditionalCheckFailed(err)) {
        skipped.push(`WORKFLOW#${wf.id}`);
      } else {
        throw err;
      }
    }
  }

  // Internal runtime snapshot: the engine tools, hooks, protocols, and
  // conductor, written to a commit-pinned S3 prefix so the execution layer can
  // load the exact files this baseline was seeded from. Content-addressed by
  // commit, so re-seeding the same ref just overwrites identical bytes.
  let runtimeWritten = 0;
  for (const [repoPath, content] of runtimeFiles) {
    if (dryRun) {
      runtimeWritten += 1;
      continue;
    }
    const contentType = repoPath.endsWith('.ts') ? 'text/plain' : 'text/markdown';
    await putObject(runtimeKey(ref, repoPath), content, contentType);
    runtimeWritten += 1;
  }

  // A manifest pins what this snapshot contains, for execution-time discovery.
  if (!dryRun) {
    await putObject(
      `${runtimePrefix(ref)}/manifest.json`,
      JSON.stringify(
        {
          ref,
          seededAt: now,
          runtimeFiles: [...runtimeFiles.keys()].toSorted(),
          sensorScripts: [...sensorScripts.values()].map((s) => s.path).toSorted(),
        },
        null,
        2,
      ),
      'application/json',
    );
  }

  const result = {
    dryRun,
    reseed,
    ref,
    cleared,
    total: blocks.length + 1,
    runtimeFiles: runtimeWritten,
    sensorScripts: sensorScripts.size,
    methodologyCatalog: methodologyCatalogKey(ref),
    seeded,
    skipped,
  };
  logger.info('seed-blocks result', { ...result, seeded: seeded.length });
  return result;
};
