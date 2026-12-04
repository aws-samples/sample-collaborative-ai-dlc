import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { CodeBuildClient, StartBuildCommand } from '@aws-sdk/client-codebuild';
import { Logger } from '@aws-lambda-powertools/logger';
import { buildResponse } from '../shared/response.js';
import { logSafeEventIfEnabled } from '../shared/safe-event-logger.js';
import { isPlatformAdmin, requirePlatformAdmin } from '../shared/authz.js';
import {
  SYSTEM_ENVIRONMENT_TEMPLATES,
  applyToolPrerequisites,
  flattenRecipe,
  generateBuildContext,
  normalizeEnvironmentId,
  orderRebuilds,
} from './fixed-tool-recipe.js';
import {
  CATALOG_RECIPE_SCHEMA_VERSION,
  generateCatalogEnvironmentBuildContext,
  rebuildCatalogEnvironmentRecipe,
  resolveCatalogEnvironmentRecipe,
} from './catalog-recipe.js';
import {
  createScanReadClient,
  readImageScanFindings,
  uploadBuildContext,
} from './build-lifecycle.js';
import { publishNotificationEvent } from '../shared/notification-events.js';
import {
  actorFrom,
  createRetryableInitializer,
  parseBody,
  pathParts,
  requireUser,
  responseError,
} from './request.js';
import { createEnvironmentStore } from './store.js';
import { createToolStore } from './tool-store.js';
import {
  assertBaseArchitecture,
  capabilities,
  normalizeCompute,
  prepareRecipesForCompute,
  assertBuildAdmissible,
} from './compute-model.js';
import { runtimeBackendFor } from './runtime-backends/index.js';
import {
  createRefresher,
  nextScheduledRun,
  normalizeRefreshSettings,
  refreshSettingsView,
} from './refresh.js';
import { STANDARD_ENVIRONMENT_ID } from '../shared/environment-default.js';
import { isEnvironmentResolutionError } from '../shared/environment-snapshot.js';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});
const codebuild = new CodeBuildClient({});
// Only read during seeding: a slow ECR call must not hold up a cold start.
const ecr = createScanReadClient();
const defaultStore = createEnvironmentStore({ ddb });
const defaultToolStore = createToolStore({ ddb });

const logger = new Logger({ persistentKeys: { component: 'environments' } });

const configuredCore = () => ({
  coreImageUri: process.env.CORE_IMAGE_URI,
  coreImageDigest: process.env.CORE_IMAGE_DIGEST,
  coreRuntimeArn: process.env.CORE_RUNTIME_ARN,
  coreRuntimeVersion: process.env.CORE_RUNTIME_VERSION || '1',
  coreImageSizeBytes: Number(process.env.CORE_IMAGE_SIZE_BYTES || 0) || null,
  coreAmd64Image:
    process.env.CORE_IMAGE_URI_AMD64 && process.env.CORE_IMAGE_DIGEST_AMD64
      ? {
          imageUri: process.env.CORE_IMAGE_URI_AMD64,
          imageDigest: process.env.CORE_IMAGE_DIGEST_AMD64,
        }
      : null,
});

// Scheduled refresh (refresh.js), switched on per deployment.
const refreshEnabled = () => process.env.MANAGED_ENVIRONMENT_REFRESH_ENABLED === 'true';

// Apply OS updates belongs to the scheduled refresh. With the refresh off, a
// request for it is refused and a rebuild leaves it out, so every build is as
// without the refresh: its image depends only on its base and recipe.
const assertOsUpdatesAllowed = (recipeInput) => {
  if (recipeInput?.osUpdates === true && !refreshEnabled()) {
    throw Object.assign(
      new Error(
        'Apply OS updates needs the scheduled refresh, which this deployment does not enable',
      ),
      { statusCode: 400, code: 'OS_UPDATES_REQUIRE_REFRESH' },
    );
  }
};

const withoutOsUpdates = (recipe) => {
  if (refreshEnabled() || !recipe?.osUpdates) return recipe;
  const { osUpdates: _osUpdates, ...rest } = recipe;
  return rest;
};

// The Standard revision reuses the core image, so its image check is that
// image's ECR scan. A missing or pending scan must not block the API. A scan
// that cannot run is reported (`unavailable`) for the refresh, not stored:
// a stored scan with no findings reads as passed.
const readCoreScan = async (ecrClient, core) => {
  try {
    return await readImageScanFindings({
      ecrClient,
      imageUri: core.coreImageUri,
      imageDigest: core.coreImageDigest,
      withUnavailable: true,
    });
  } catch (error) {
    logger.warn('Core image scan unavailable', { error });
    return null;
  }
};
const storedCoreScan = (scan) => (scan?.unavailable ? null : scan);
const coreScanFindings = async (ecrClient, core) =>
  storedCoreScan(await readCoreScan(ecrClient, core));

const ensureSeeded = async (store, { ecrClient = ecr } = {}) => {
  const core = configuredCore();
  if (!core.coreImageUri || !core.coreImageDigest || !core.coreRuntimeArn) {
    throw Object.assign(new Error('Managed environment core runtime is not configured'), {
      statusCode: 503,
    });
  }
  await store.seedSystemEnvironments(core);
  await store.stageCoreRevision({
    ...core,
    coreScanFindings: await coreScanFindings(ecrClient, core),
  });
  await store.reconcileBaseUpdates();
};

const requirePublishedBaseImage = async (store, environmentId) => {
  const environment = await store.getEnvironment(environmentId);
  if (!environment || environment.status === 'RETIRED' || !environment.publishedRevisionId) {
    throw Object.assign(new Error('Base environment must have a published revision'), {
      statusCode: 409,
    });
  }
  const revision = await store.getRevision(environmentId, environment.publishedRevisionId);
  if (!revision?.imageUri || !revision?.imageDigest) {
    throw Object.assign(new Error('Base environment image is unavailable'), {
      statusCode: 409,
    });
  }
  return { environment, revision };
};

const assertAcyclicBase = async (store, environmentId, baseEnvironmentId) => {
  const visited = new Set();
  let candidateId = baseEnvironmentId;
  while (candidateId) {
    if (candidateId === environmentId) {
      throw Object.assign(new Error('Environment base dependency would create a cycle'), {
        statusCode: 409,
      });
    }
    if (visited.has(candidateId)) {
      throw Object.assign(new Error('Environment base dependency contains a cycle'), {
        statusCode: 409,
      });
    }
    visited.add(candidateId);
    const candidate = await store.getEnvironment(candidateId);
    candidateId = candidate?.baseEnvironmentId ?? null;
  }
};

// Resolves the catalog recipe against the published base and applies the
// environment's compute rules (base-architecture check, amd64 base swap) to
// BOTH the recipe and its flattened form. Every create path — create, revise,
// rebuild-on-latest-base — stores what this returns, so the compute rules are
// applied in exactly one place.
const prepareCatalogRecipe = async (store, toolStore, input, baseEnvironmentId, compute) => {
  const { revision: baseRevision } = await requirePublishedBaseImage(store, baseEnvironmentId);
  // Before resolving: an arm64 recipe cannot be resolved against an x86_64
  // base at all, and this is the error the caller should see for it.
  assertBaseArchitecture({ compute, baseRevision, baseEnvironmentId });
  const resolved = await resolveCatalogEnvironmentRecipe({
    input: {
      ...input,
      schemaVersion: CATALOG_RECIPE_SCHEMA_VERSION,
    },
    baseEnvironmentId,
    baseRevision,
    toolStore,
    architecture: compute?.architecture === 'x86_64' ? 'x86_64' : 'arm64',
  });
  return {
    ...resolved,
    ...prepareRecipesForCompute({
      compute,
      baseRevision,
      baseEnvironmentId,
      recipe: resolved.recipe,
      flattenedRecipe: resolved.flattenedRecipe,
    }),
    baseRevision,
  };
};

const assertCatalogRevision = (environmentId, revision) => {
  if (
    environmentId !== 'standard' &&
    revision?.recipe?.schemaVersion !== CATALOG_RECIPE_SCHEMA_VERSION
  ) {
    throw Object.assign(
      new Error(
        'Fixed-tool recipe environments cannot be rebuilt; recreate the environment with catalog tools',
      ),
      {
        statusCode: 409,
        code: 'FIXED_TOOL_RECIPE_UNSUPPORTED',
      },
    );
  }
};

const startBuild = async ({ store, environment, revision, actor, deps }) => {
  assertBuildAdmissible(environment);
  if (revision.status !== 'DRAFT') {
    throw Object.assign(new Error(`Revision is ${revision.status} and cannot be built`), {
      statusCode: 409,
    });
  }
  const maxImageBytes = Number(process.env.MAX_ENVIRONMENT_IMAGE_MB || 2048) * 1024 * 1024;
  if (
    revision.projectedImageSizeBytes &&
    Number(revision.projectedImageSizeBytes) > maxImageBytes
  ) {
    throw Object.assign(
      new Error(
        `Projected image size exceeds the ${Math.round(maxImageBytes / 1024 / 1024)} MiB runtime limit`,
      ),
      { statusCode: 409, code: 'PROJECTED_IMAGE_SIZE_EXCEEDED' },
    );
  }
  const backend = runtimeBackendFor(environment);
  const catalogRecipe = revision.recipe?.schemaVersion === CATALOG_RECIPE_SCHEMA_VERSION;
  const recipe = catalogRecipe ? revision.recipe : applyToolPrerequisites(revision.recipe);
  const flattenedRecipe = catalogRecipe
    ? revision.flattenedRecipe
    : applyToolPrerequisites(revision.flattenedRecipe);
  const context = catalogRecipe
    ? generateCatalogEnvironmentBuildContext({
        environment,
        revision,
        recipe,
        flattenedRecipe,
      })
    : generateBuildContext({
        environment,
        revision,
        flattenedRecipe,
      });
  const prefix = `managed-environments/contexts/${environment.environmentId}/${revision.revisionId}`;
  await uploadBuildContext({ files: context.files, prefix, s3Client: deps.s3 });
  await store.updateRevision(
    environment.environmentId,
    revision.revisionId,
    {
      status: 'QUEUED',
      recipe,
      flattenedRecipe,
      contextPrefix: prefix,
      generatedDockerfile: context.dockerfile,
      failure: null,
    },
    { fromStatus: revision.status },
  );
  let started;
  try {
    started = await deps.codebuild.send(
      new StartBuildCommand({
        projectName: process.env.ENVIRONMENT_CODEBUILD_PROJECT,
        environmentVariablesOverride: [
          {
            name: 'CONTEXT_BUCKET',
            value: process.env.BUILD_CONTEXT_BUCKET,
            type: 'PLAINTEXT',
          },
          { name: 'CONTEXT_PREFIX', value: prefix, type: 'PLAINTEXT' },
          {
            name: 'ENVIRONMENT_ID',
            value: environment.environmentId,
            type: 'PLAINTEXT',
          },
          {
            name: 'REVISION_ID',
            value: revision.revisionId,
            type: 'PLAINTEXT',
          },
          {
            name: 'IMAGE_REPOSITORY_URI',
            value: process.env.ENVIRONMENT_ECR_REPOSITORY_URI,
            type: 'PLAINTEXT',
          },
          {
            name: 'IMAGE_REPOSITORY_NAME',
            value: process.env.ENVIRONMENT_ECR_REPOSITORY_NAME,
            type: 'PLAINTEXT',
          },
          { name: 'IMAGE_TAG', value: revision.revisionId, type: 'PLAINTEXT' },
          { name: 'IMAGE_PLATFORM', value: backend.build.platform, type: 'PLAINTEXT' },
        ],
        // Fleet/image selection belongs to the runtime backend (one CodeBuild
        // project serves every architecture through per-build overrides).
        ...backend.build.codeBuildOverrides,
      }),
    );
  } catch (error) {
    const failure = {
      reason: 'image_build_start_failed',
      detail: error.message,
      failedAt: new Date().toISOString(),
    };
    try {
      await store.updateRevision(
        environment.environmentId,
        revision.revisionId,
        { status: 'FAILED', failure },
        { fromStatus: 'QUEUED' },
      );
      await store.updateEnvironment(
        environment.environmentId,
        {
          status: 'FAILED',
        },
        {
          ifCurrentRevisionId: revision.revisionId,
          unlessRetired: true,
        },
      );
    } catch (stateError) {
      logger.error('Unable to record environment image build start failure', stateError);
    }
    throw Object.assign(new Error('Unable to start environment image build'), {
      statusCode: 502,
      code: 'IMAGE_BUILD_START_FAILED',
    });
  }
  const build = started.build;
  const updatedRevision = await store.updateRevision(
    environment.environmentId,
    revision.revisionId,
    {
      status: 'BUILDING',
      buildId: build?.id ?? null,
      buildArn: build?.arn ?? null,
      buildLogUrl: build?.logs?.deepLink ?? null,
      failure: null,
    },
    { fromStatus: 'QUEUED' },
  );
  try {
    await store.updateEnvironment(
      environment.environmentId,
      { status: 'BUILDING' },
      {
        ifCurrentRevisionId: revision.revisionId,
        unlessRetired: true,
      },
    );
  } catch (error) {
    if (error?.name !== 'ConditionalCheckFailedException') throw error;
  }
  return {
    environment: await store.getEnvironment(environment.environmentId),
    revision: updatedRevision,
    requestedBy: actor,
  };
};

const cloneOnLatestBase = async ({
  store,
  environment,
  actor,
  reason = 'latest-base',
  expectedCurrentRevisionId = null,
}) => {
  if (environment.status === 'RETIRED') {
    throw Object.assign(new Error('Retired environments cannot be rebuilt'), {
      statusCode: 409,
    });
  }
  // Before the replacement revision exists: an unavailable compute must not
  // leave a DRAFT attempt behind.
  assertBuildAdmissible(environment);
  const sourceRevisionId = environment.publishedRevisionId ?? environment.currentRevisionId;
  if (!sourceRevisionId) {
    throw Object.assign(new Error('Environment has no recipe to rebuild'), {
      statusCode: 409,
    });
  }
  if (!environment.baseEnvironmentId) {
    throw Object.assign(new Error('The Standard environment follows the core runtime'), {
      statusCode: 409,
    });
  }
  const sourceRevision = await store.getRevision(environment.environmentId, sourceRevisionId);
  if (!sourceRevision?.recipe) {
    throw Object.assign(new Error('Environment recipe is unavailable'), {
      statusCode: 409,
    });
  }
  const { revision: latestBase } = await requirePublishedBaseImage(
    store,
    environment.baseEnvironmentId,
  );
  const rebuilt = rebuildCatalogEnvironmentRecipe({
    sourceRecipe: withoutOsUpdates(sourceRevision.recipe),
    baseEnvironmentId: environment.baseEnvironmentId,
    baseRevision: latestBase,
  });
  const { recipe, flattenedRecipe } = prepareRecipesForCompute({
    compute: environment.compute,
    baseRevision: latestBase,
    baseEnvironmentId: environment.baseEnvironmentId,
    recipe: rebuilt.recipe,
    flattenedRecipe: rebuilt.flattenedRecipe,
  });
  return store.createRevision({
    environment,
    recipe,
    flattenedRecipe,
    createdBy: actor,
    reason,
    clearUpdateAvailable: true,
    expectedCurrentRevisionId,
  });
};

// A Standard revision that applies OS updates to the deployed core image. It is
// built, scanned and verified like any environment revision, with its own
// runtime, so it changes Standard without a deployment. Standard's own
// revisions stay the core image as built (stageCoreRevision).
const createStandardPatchRevision = async ({ store, actor, expectedCurrentRevisionId = null }) => {
  const core = configuredCore();
  const environment = await store.getEnvironment(STANDARD_ENVIRONMENT_ID);
  if (!environment?.publishedRevisionId) {
    throw Object.assign(new Error('Standard has no published revision to patch'), {
      statusCode: 409,
    });
  }
  const published = await store.getRevision(
    STANDARD_ENVIRONMENT_ID,
    environment.publishedRevisionId,
  );
  if (!published) {
    throw Object.assign(new Error('Standard has no published revision to patch'), {
      statusCode: 409,
    });
  }
  // The template, not the published recipe: a recipe stored by an earlier
  // deployment names the base tools of the core it was created for (an older
  // Node.js, say), and the build verifies the patched image against them.
  const template = SYSTEM_ENVIRONMENT_TEMPLATES.find(
    (candidate) => candidate.id === STANDARD_ENVIRONMENT_ID,
  );
  const recipe = {
    ...template.recipe,
    base: {
      environmentId: 'core',
      revisionId: `core-${core.coreRuntimeVersion}-${String(core.coreImageDigest)
        .replace(/^sha256:/, '')
        .slice(0, 12)}`,
      imageUri: core.coreImageUri,
      imageDigest: core.coreImageDigest,
    },
    osUpdates: true,
  };
  return store.createRevision({
    environment,
    recipe,
    flattenedRecipe: flattenRecipe(recipe),
    createdBy: actor,
    reason: 'os-patch',
    expectedCurrentRevisionId,
    attributes: {
      coreImageDigest: core.coreImageDigest,
      ...(core.coreAmd64Image ? { amd64Image: core.coreAmd64Image } : {}),
    },
  });
};

export const createHandler = ({
  store = defaultStore,
  toolStore = defaultToolStore,
  s3Client = s3,
  codebuildClient = codebuild,
  ecrClient = ecr,
  eventLogger = logger,
  notify = publishNotificationEvent,
} = {}) => {
  const deps = { s3: s3Client, codebuild: codebuildClient };
  const initialize = createRetryableInitializer(() => ensureSeeded(store, { ecrClient }));
  const refresher = createRefresher({
    store,
    startBuild: (args) => startBuild({ ...args, deps }),
    cloneOnLatestBase,
    createStandardPatchRevision,
    // The staged core update's revision with the scan read again, or null when
    // none is staged. `scanUnavailable` names the scan status when the core
    // image scan cannot run, so the refresh can replace the update.
    rescanCoreUpdate: async () => {
      const core = configuredCore();
      const scan = await readCoreScan(ecrClient, core);
      const revision = await store.stageCoreRevision({
        ...core,
        coreScanFindings: storedCoreScan(scan),
      });
      return revision
        ? { revision, scanUnavailable: scan?.unavailable ? scan.status : null }
        : null;
    },
    notify,
    logger,
  });
  return async (event, context) => {
    if (context) logger.addContext(context);
    // The fixed-rate refresh tick (EventBridge); a no-op unless enabled.
    if (event?.action === 'refresh') {
      if (!refreshEnabled()) return { enabled: false };
      await initialize();
      return { enabled: true, ...(await refresher.tick()) };
    }
    if (event?.httpMethod) logSafeEventIfEnabled(eventLogger, event);
    const response = buildResponse(event);
    if (event.httpMethod === 'OPTIONS') return response(200, {});
    const missingUser = requireUser(event);
    if (missingUser) return response(missingUser.statusCode, { error: missingUser.error });
    try {
      await initialize();
      const parts = pathParts(event);
      const environmentIndex = parts.lastIndexOf('environments');
      const tail = environmentIndex >= 0 ? parts.slice(environmentIndex + 1) : [];
      const environmentId = tail[0] ?? null;
      const revisionIndex = tail.indexOf('revisions');
      const revisionId = revisionIndex >= 0 ? tail[revisionIndex + 1] : null;
      const action = tail.at(-1);
      const actor = actorFrom(event);
      const admin = isPlatformAdmin(event);

      if (event.httpMethod === 'GET' && tail.length === 0) {
        const publishedOnly = event.queryStringParameters?.published === 'true' || !admin;
        return response(200, await store.listEnvironments({ publishedOnly }));
      }

      // Deployment capabilities — the (compute type × architecture) matrix
      // this deployment can build and run, so the settings UI renders exactly
      // the selectable combinations instead of surfacing a 409 at draft
      // creation.
      if (event.httpMethod === 'GET' && tail.length === 1 && environmentId === 'capabilities') {
        return response(200, {
          ...capabilities(),
          refresh: refreshEnabled(),
          toolReleases: process.env.MANAGED_TOOL_RELEASES_ENABLED === 'true',
        });
      }

      // Refresh settings, and a run on demand. Only when the deployment
      // enables the refresh; the tick reads the same settings.
      if (environmentId === 'settings' && tail[1] === 'refresh' && tail.length <= 3) {
        const denied = requirePlatformAdmin(event);
        if (denied)
          return response(denied.statusCode, {
            error: denied.error,
            code: denied.code,
          });
        if (!refreshEnabled()) {
          return response(404, {
            error: 'Scheduled refresh is not enabled on this deployment',
            code: 'REFRESH_DISABLED',
          });
        }
        if (tail.length === 2 && event.httpMethod === 'GET') {
          return response(200, refreshSettingsView(await store.getRefreshSettings()));
        }
        if (tail.length === 2 && event.httpMethod === 'PUT') {
          const settings = normalizeRefreshSettings(parseBody(event));
          const current = await store.getRefreshSettings();
          const saved = await store.saveRefreshSettings({
            settings,
            // A requested run stays due; otherwise the schedule decides.
            nextRunAt: current?.pendingRun
              ? current.nextRunAt
              : nextScheduledRun(settings.schedule, new Date()),
            actor,
          });
          return response(200, refreshSettingsView(saved));
        }
        // Run now only records the request: the next tick (within five
        // minutes) starts the builds, so this request never waits on them.
        if (tail.length === 3 && tail[2] === 'run' && event.httpMethod === 'POST') {
          await store.requestRefreshRun({ actor });
          return response(202, refreshSettingsView(await store.getRefreshSettings()));
        }
        return response(405, { error: 'Method not allowed' });
      }

      // Default environment for new spaces. Unset means Standard. A two-segment
      // path no environment route uses, so no existing environment id is shadowed.
      if (tail.length === 2 && environmentId === 'settings' && tail[1] === 'default') {
        const denied = requirePlatformAdmin(event);
        if (denied)
          return response(denied.statusCode, {
            error: denied.error,
            code: denied.code,
          });
        if (event.httpMethod === 'GET') {
          const current = await store.getDefaultEnvironment();
          return response(200, {
            environmentId: current?.environmentId ?? STANDARD_ENVIRONMENT_ID,
            updatedAt: current?.updatedAt ?? null,
            updatedBy: current?.updatedBy ?? null,
          });
        }
        if (event.httpMethod === 'PUT') {
          const requested = String(parseBody(event).environmentId ?? '').trim();
          if (!requested) return response(400, { error: 'environmentId is required' });
          if (requested !== STANDARD_ENVIRONMENT_ID) {
            const candidate = await store.getEnvironment(requested);
            if (!candidate) return response(404, { error: 'Environment not found' });
            // The same check space creation applies, so a saved default is used.
            try {
              await store.resolvePublishedEnvironment(requested);
            } catch (error) {
              if (!isEnvironmentResolutionError(error)) throw error;
              return response(409, {
                error: `This environment cannot be the default for new spaces: ${error.message}`,
                code: error.code,
              });
            }
          }
          const saved = await store.setDefaultEnvironment({ environmentId: requested, actor });
          return response(200, {
            environmentId: requested,
            updatedAt: saved?.updatedAt ?? null,
            updatedBy: saved?.updatedBy ?? null,
          });
        }
        return response(405, { error: 'Method not allowed' });
      }

      if (event.httpMethod === 'POST' && tail.length === 0) {
        const denied = requirePlatformAdmin(event);
        if (denied)
          return response(denied.statusCode, {
            error: denied.error,
            code: denied.code,
          });
        const data = parseBody(event);
        if (!data.name?.trim()) return response(400, { error: 'name is required' });
        assertOsUpdatesAllowed(data.recipe);
        const id = normalizeEnvironmentId(data.environmentId || data.name);
        if (id === 'rebuild' || id === 'capabilities' || id === 'settings') {
          return response(400, { error: 'environmentId is reserved by the platform' });
        }
        const baseEnvironmentId = data.baseEnvironmentId || 'standard';
        const compute = normalizeCompute(data.compute);
        await assertAcyclicBase(store, id, baseEnvironmentId);
        const prepared = await prepareCatalogRecipe(
          store,
          toolStore,
          data.recipe,
          baseEnvironmentId,
          compute,
        );
        const created = await store.createEnvironment({
          environmentId: id,
          name: data.name.trim(),
          description: String(data.description ?? '').trim(),
          baseEnvironmentId,
          recipe: prepared.recipe,
          flattenedRecipe: prepared.flattenedRecipe,
          compute,
          createdBy: actor,
          autoRebuild: data.autoRebuild !== false,
        });
        return response(201, created);
      }

      if (event.httpMethod === 'POST' && tail.length === 1 && !environmentId) {
        return response(404, { error: 'Environment not found' });
      }

      if (event.httpMethod === 'POST' && environmentId === 'rebuild') {
        const denied = requirePlatformAdmin(event);
        if (denied)
          return response(denied.statusCode, {
            error: denied.error,
            code: denied.code,
          });
        const data = parseBody(event);
        const all = await store.listEnvironments();
        const selected = Array.isArray(data.environmentIds)
          ? all.filter((item) => data.environmentIds.includes(item.environmentId))
          : all.filter((item) => item.updateAvailable);
        // Admission happens for the whole batch before any revision is
        // created. Environments named explicitly must all be buildable (409
        // otherwise, nothing started); the implicit "everything with an
        // update" batch skips the unbuildable ones and reports them, so one
        // environment on a disabled compute cannot block the others.
        const candidates = selected.filter((item) => item.baseEnvironmentId);
        const skipped = [];
        const admitted = candidates.filter((item) => {
          try {
            assertBuildAdmissible(item);
            return true;
          } catch (error) {
            skipped.push({
              environmentId: item.environmentId,
              code: error.code,
              error: error.message,
            });
            return false;
          }
        });
        if (Array.isArray(data.environmentIds) && skipped.length > 0) {
          return response(409, {
            error: 'Some environments cannot be built on this deployment',
            code: skipped[0].code,
            environments: skipped,
          });
        }
        const builds = [];
        for (const environment of orderRebuilds(admitted)) {
          const revision = await cloneOnLatestBase({
            store,
            environment,
            actor,
          });
          builds.push(
            await startBuild({
              store,
              environment: await store.getEnvironment(environment.environmentId),
              revision,
              actor,
              deps,
            }),
          );
        }
        return response(202, { builds, ...(skipped.length ? { skipped } : {}) });
      }

      const environment = environmentId ? await store.getEnvironment(environmentId) : null;
      if (!environment) return response(404, { error: 'Environment not found' });

      if (event.httpMethod === 'GET' && tail.length === 1) {
        if (!admin && (!environment.publishedRevisionId || environment.status === 'RETIRED')) {
          return response(404, { error: 'Environment not found' });
        }
        const revisions = admin ? await store.listRevisions(environmentId) : [];
        const publishedRevision = environment.publishedRevisionId
          ? await store.getRevision(environmentId, environment.publishedRevisionId)
          : null;
        return response(200, { environment, revisions, publishedRevision });
      }

      if (event.httpMethod !== 'GET' && environment.status === 'RETIRED') {
        return response(409, {
          error: 'Retired environments cannot be changed',
        });
      }

      if (event.httpMethod === 'PUT' && tail.length === 1) {
        const denied = requirePlatformAdmin(event);
        if (denied)
          return response(denied.statusCode, {
            error: denied.error,
            code: denied.code,
          });
        if (environmentId === 'standard') {
          return response(409, {
            error: 'The Standard environment follows the protected core runtime',
          });
        }
        assertCatalogRevision(
          environmentId,
          await store.getRevision(environmentId, environment.currentRevisionId),
        );
        const data = parseBody(event);
        assertOsUpdatesAllowed(data.recipe);
        const baseEnvironmentId =
          data.baseEnvironmentId || environment.baseEnvironmentId || 'standard';
        await assertAcyclicBase(store, environmentId, baseEnvironmentId);
        const prepared = await prepareCatalogRecipe(
          store,
          toolStore,
          data.recipe,
          baseEnvironmentId,
          environment.compute,
        );
        const revision = await store.createRevision({
          environment,
          recipe: prepared.recipe,
          flattenedRecipe: prepared.flattenedRecipe,
          createdBy: actor,
        });
        const updated = await store.updateEnvironment(environmentId, {
          ...(data.name?.trim() ? { name: data.name.trim() } : {}),
          ...(data.description !== undefined
            ? { description: String(data.description).trim() }
            : {}),
        });
        return response(200, { environment: updated, revision });
      }

      // Auto rebuild: whether the refresh may rebuild this environment. A
      // setting of the environment, not of a revision, so it creates none.
      if (event.httpMethod === 'PUT' && tail.length === 2 && action === 'auto-rebuild') {
        const denied = requirePlatformAdmin(event);
        if (denied)
          return response(denied.statusCode, {
            error: denied.error,
            code: denied.code,
          });
        if (environmentId === STANDARD_ENVIRONMENT_ID) {
          return response(409, {
            error: 'Standard is refreshed by the deployment refresh settings',
          });
        }
        const { enabled } = parseBody(event);
        if (typeof enabled !== 'boolean') {
          return response(400, { error: 'enabled must be true or false' });
        }
        return response(
          200,
          await store.updateEnvironment(environmentId, { autoRebuild: enabled }),
        );
      }

      if (event.httpMethod === 'POST' && action === 'rebuild') {
        const denied = requirePlatformAdmin(event);
        if (denied)
          return response(denied.statusCode, {
            error: denied.error,
            code: denied.code,
          });
        const revision = await cloneOnLatestBase({ store, environment, actor });
        return response(
          202,
          await startBuild({
            store,
            environment: await store.getEnvironment(environmentId),
            revision,
            actor,
            deps,
          }),
        );
      }

      const effectiveRevisionId =
        revisionId || (action === 'build' ? environment.currentRevisionId : null);
      const revision = effectiveRevisionId
        ? await store.getRevision(environmentId, effectiveRevisionId)
        : null;

      if (event.httpMethod === 'GET' && revisionId && action === revisionId) {
        if (!admin && revisionId !== environment.publishedRevisionId) {
          return response(404, { error: 'Revision not found' });
        }
        return revision ? response(200, revision) : response(404, { error: 'Revision not found' });
      }

      if (event.httpMethod === 'GET' && action === 'logs') {
        if (!admin)
          return response(403, {
            error: 'Platform administrator access required',
          });
        return revision
          ? response(200, {
              buildId: revision.buildId,
              buildLogUrl: revision.buildLogUrl,
              failure: revision.failure,
              scanFindings: revision.scanFindings,
              verification: revision.verification,
            })
          : response(404, { error: 'Revision not found' });
      }

      if (event.httpMethod === 'POST' && action === 'build') {
        const denied = requirePlatformAdmin(event);
        if (denied)
          return response(denied.statusCode, {
            error: denied.error,
            code: denied.code,
          });
        if (!revision) return response(404, { error: 'Revision not found' });
        assertCatalogRevision(environmentId, revision);
        if (environment.updateAvailable) {
          return response(409, {
            error: 'A newer base is available; rebuild on the latest base',
            code: 'BASE_UPDATE_AVAILABLE',
          });
        }
        return response(202, await startBuild({ store, environment, revision, actor, deps }));
      }

      if (event.httpMethod === 'POST' && action === 'retry') {
        const denied = requirePlatformAdmin(event);
        if (denied)
          return response(denied.statusCode, {
            error: denied.error,
            code: denied.code,
          });
        if (!revision) return response(404, { error: 'Revision not found' });
        assertCatalogRevision(environmentId, revision);
        if (environment.updateAvailable) {
          return response(409, {
            error: 'A newer base is available; rebuild on the latest base',
            code: 'BASE_UPDATE_AVAILABLE',
          });
        }
        if (revision.status !== 'FAILED') {
          return response(409, {
            error: 'Only failed revisions can be retried',
          });
        }
        assertBuildAdmissible(environment);
        const replacement = await store.createRevision({
          environment,
          recipe: revision.recipe,
          flattenedRecipe: revision.flattenedRecipe,
          createdBy: actor,
          reason: 'retry',
        });
        return response(
          202,
          await startBuild({
            store,
            environment: await store.getEnvironment(environmentId),
            revision: replacement,
            actor,
            deps,
          }),
        );
      }

      if (event.httpMethod === 'POST' && action === 'acknowledge') {
        const denied = requirePlatformAdmin(event);
        if (denied)
          return response(denied.statusCode, {
            error: denied.error,
            code: denied.code,
          });
        if (!revision) return response(404, { error: 'Revision not found' });
        const legacySecurityFailure =
          revision.status === 'FAILED' &&
          revision.failure?.reason === 'critical_vulnerability_findings' &&
          Boolean(revision.imageDigest);
        if (revision.status !== 'SECURITY_REVIEW' && !legacySecurityFailure) {
          return response(409, {
            error: 'Revision is not awaiting security findings acceptance',
          });
        }
        const acceptedAt = new Date().toISOString();
        const acceptance = {
          securityFindingsAcceptedAt: acceptedAt,
          securityFindingsAcceptedBy: actor,
        };
        let acknowledged;
        try {
          acknowledged = await store.updateRevision(
            environmentId,
            revision.revisionId,
            {
              ...(legacySecurityFailure ? { status: 'SECURITY_REVIEW', failure: null } : {}),
              ...acceptance,
            },
            { fromStatus: revision.status },
          );
        } catch (error) {
          if (!legacySecurityFailure || error?.name !== 'ConditionalCheckFailedException') {
            throw error;
          }
          const latest = await store.getRevision(environmentId, revision.revisionId);
          if (latest?.status !== 'SECURITY_REVIEW') throw error;
          acknowledged = await store.updateRevision(
            environmentId,
            revision.revisionId,
            acceptance,
            { fromStatus: 'SECURITY_REVIEW' },
          );
        }
        let updatedEnvironment = environment;
        if (legacySecurityFailure && environment.currentRevisionId === revision.revisionId) {
          try {
            updatedEnvironment = await store.updateEnvironment(
              environmentId,
              { status: 'SECURITY_REVIEW' },
              {
                ifCurrentRevisionId: revision.revisionId,
                unlessRetired: true,
              },
            );
          } catch (error) {
            if (error?.name !== 'ConditionalCheckFailedException') throw error;
          }
        }
        return response(202, {
          environment: updatedEnvironment,
          revision: acknowledged,
          pending: true,
        });
      }

      if (event.httpMethod === 'POST' && action === 'publish') {
        const denied = requirePlatformAdmin(event);
        if (denied)
          return response(denied.statusCode, {
            error: denied.error,
            code: denied.code,
          });
        if (!revision) return response(404, { error: 'Revision not found' });
        assertCatalogRevision(environmentId, revision);
        if (revision.status !== 'READY') {
          return response(409, {
            error: 'Only READY revisions can be published',
          });
        }
        if (environmentId !== 'standard' && revision.recipe?.base?.environmentId) {
          await assertAcyclicBase(store, environmentId, revision.recipe.base.environmentId);
        }
        const published = await store.publishRevision({
          environment,
          revision,
          actor,
        });
        const dependents = await store.markDependentsUpdateAvailable(
          environmentId,
          revision.revisionId,
        );
        return response(200, { ...published, dependents });
      }

      if (
        (event.httpMethod === 'POST' && action === 'retire') ||
        (event.httpMethod === 'DELETE' && tail.length === 1)
      ) {
        const denied = requirePlatformAdmin(event);
        if (denied)
          return response(denied.statusCode, {
            error: denied.error,
            code: denied.code,
          });
        if (environmentId === 'standard') {
          return response(409, {
            error: 'The Standard environment cannot be retired',
          });
        }
        if (['BUILDING', 'VERIFYING'].includes(environment.status)) {
          return response(409, {
            error: 'Wait for active environment validation to finish before retiring',
          });
        }
        if ((await store.getDefaultEnvironment())?.environmentId === environmentId) {
          return response(409, {
            error:
              'This environment is the default for new spaces; choose another default before retiring it',
            code: 'DEFAULT_ENVIRONMENT',
          });
        }
        const retired = await store.updateEnvironment(environmentId, {
          status: 'RETIRED',
          retiredAt: new Date().toISOString(),
          retiredBy: actor,
        });
        return response(200, retired);
      }

      return response(405, { error: 'Method not allowed' });
    } catch (error) {
      logger.error('Managed environment request failed', error);
      return responseError(response, error);
    }
  };
};

export const handler = createHandler();

export {
  startBuild,
  cloneOnLatestBase,
  createStandardPatchRevision,
  prepareCatalogRecipe,
  assertAcyclicBase,
};
