import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { CodeBuildClient, StartBuildCommand } from '@aws-sdk/client-codebuild';
import { S3Client } from '@aws-sdk/client-s3';
import { Logger } from '@aws-lambda-powertools/logger';
import { buildResponse } from '../shared/response.js';
import { logSafeEventIfEnabled } from '../shared/safe-event-logger.js';
import { requirePlatformAdmin } from '../shared/authz.js';
import {
  TOOL_ARCHITECTURES,
  generateToolBuildContext,
  normalizeToolId,
  normalizeToolVersionDefinition,
  recommendedVersionIdFor,
  toolArchitecture,
  toolVersionSnapshot,
} from './tool-catalog.js';
import {
  createPublicFetch,
  draftReleaseDefinition,
  followedVersions,
  normalizeReleaseFeed,
  parseReleaseTags,
  readReleaseTags,
  selectRelease,
} from './tool-releases.js';
import { amd64CoreImageConfigured } from './compute-model.js';
import { codeBuildOverridesFor } from './build-fleet.js';
import { uploadBuildContext } from './build-lifecycle.js';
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

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});
const codebuild = new CodeBuildClient({});
const defaultStore = createToolStore({ ddb });
const defaultEnvironmentStore = createEnvironmentStore({ ddb });

const logger = new Logger({ persistentKeys: { component: 'environments' } });

const toolMetadata = (data, { partial = false } = {}) => {
  const values = {};
  if (!partial || data.name !== undefined) {
    const name = String(data.name ?? '').trim();
    if (!name || name.length > 100) {
      throw Object.assign(new Error('Tool name must be between 1 and 100 characters'), {
        statusCode: 400,
      });
    }
    values.name = name;
  }
  if (!partial || data.description !== undefined) {
    const description = String(data.description ?? '').trim();
    if (description.length > 500) {
      throw Object.assign(new Error('Tool description must not exceed 500 characters'), {
        statusCode: 400,
      });
    }
    values.description = description;
  }
  if (!partial || data.category !== undefined) {
    const category = String(data.category ?? 'cli').trim();
    if (!['language-sdk', 'build-tool', 'cli'].includes(category)) {
      throw Object.assign(new Error('Tool category is invalid'), { statusCode: 400 });
    }
    values.category = category;
  }
  if (!partial || data.publisher !== undefined) {
    const publisher = String(data.publisher ?? '').trim();
    if (publisher.length > 100) {
      throw Object.assign(new Error('Tool publisher must not exceed 100 characters'), {
        statusCode: 400,
      });
    }
    values.publisher = publisher;
  }
  return values;
};

const assertKnownDependencies = async (store, toolId, definition) => {
  for (const dependencyId of definition.dependencies ?? []) {
    if (dependencyId === toolId) {
      throw Object.assign(new Error('A tool cannot depend on itself'), {
        statusCode: 409,
        code: 'TOOL_DEPENDENCY_CYCLE',
      });
    }
    if (!(await store.getTool(dependencyId))) {
      throw Object.assign(new Error(`Dependency tool ${dependencyId} does not exist`), {
        statusCode: 409,
        code: 'TOOL_DEPENDENCY_NOT_FOUND',
      });
    }
  }
};

const assertRecommendationGraph = async (store, tool, candidate) => {
  const architecture = toolArchitecture(candidate.definition);
  const tools = await store.listTools();
  const published = await store.listAllVersions({ publishedOnly: true });
  const toolById = new Map(tools.map((item) => [item.toolId, item]));
  const versionById = new Map(published.map((version) => [version.versionId, version]));
  versionById.set(candidate.versionId, candidate);
  const visiting = new Set();
  const visited = new Set();

  const visit = (toolId) => {
    if (visiting.has(toolId)) {
      throw Object.assign(new Error('Recommended tool dependencies contain a cycle'), {
        statusCode: 409,
        code: 'TOOL_DEPENDENCY_CYCLE',
      });
    }
    if (visited.has(toolId)) return;
    const family = toolById.get(toolId);
    const versionId =
      toolId === tool.toolId ? candidate.versionId : recommendedVersionIdFor(family, architecture);
    const version = versionById.get(versionId);
    if (!version || toolArchitecture(version.definition) !== architecture) {
      throw Object.assign(
        new Error(
          architecture === 'arm64'
            ? `Tool ${toolId} requires a published recommended version`
            : `Tool ${toolId} requires a published recommended ${architecture} version`,
        ),
        { statusCode: 409, code: 'TOOL_RECOMMENDED_DEPENDENCY_MISSING' },
      );
    }
    visiting.add(toolId);
    for (const dependencyId of version.definition.dependencies ?? []) {
      if (!toolById.has(dependencyId)) {
        throw Object.assign(new Error(`Dependency tool ${dependencyId} does not exist`), {
          statusCode: 409,
          code: 'TOOL_DEPENDENCY_NOT_FOUND',
        });
      }
      visit(dependencyId);
    }
    visiting.delete(toolId);
    visited.add(toolId);
  };

  visit(tool.toolId);
};

const resolveBuildDependencies = async (store, version) => {
  const architecture = toolArchitecture(version.definition);
  const resolved = new Map();
  const visiting = new Set([version.toolId]);

  const include = async (toolId) => {
    if (visiting.has(toolId)) {
      throw Object.assign(new Error('Tool dependency cycle detected'), {
        statusCode: 409,
        code: 'TOOL_DEPENDENCY_CYCLE',
      });
    }
    if (resolved.has(toolId)) return;
    const tool = await store.getTool(toolId);
    const recommendedId = recommendedVersionIdFor(tool, architecture);
    const dependency = recommendedId ? await store.getVersion(toolId, recommendedId) : null;
    if (
      !tool ||
      !dependency ||
      dependency.status !== 'PUBLISHED' ||
      toolArchitecture(dependency.definition) !== architecture ||
      !dependency.imageUri ||
      !dependency.imageDigest
    ) {
      throw Object.assign(
        new Error(
          architecture === 'arm64'
            ? `Tool ${version.toolId} requires a published recommended ${toolId} version`
            : `Tool ${version.toolId} requires a published recommended ${architecture} ${toolId} version`,
        ),
        {
          statusCode: 409,
          code: 'TOOL_RECOMMENDED_DEPENDENCY_MISSING',
        },
      );
    }
    visiting.add(toolId);
    for (const nested of dependency.definition.dependencies ?? []) await include(nested);
    visiting.delete(toolId);
    resolved.set(toolId, toolVersionSnapshot(dependency, tool));
  };

  for (const dependencyId of version.definition.dependencies ?? []) await include(dependencyId);
  return [...resolved.values()];
};

// The core image a tool is installed into and validated against. The tool
// pipeline follows the deployment's core (as the arm64 path always has);
// x86_64 uses the amd64 build of that same core.
const coreImageFor = (architecture) =>
  architecture === 'x86_64'
    ? { uri: process.env.CORE_IMAGE_URI_AMD64, digest: process.env.CORE_IMAGE_DIGEST_AMD64 }
    : { uri: process.env.CORE_IMAGE_URI, digest: process.env.CORE_IMAGE_DIGEST };

export const startToolBuild = async ({
  store,
  tool,
  version,
  actor,
  s3Client = s3,
  codebuildClient = codebuild,
}) => {
  if (!['DRAFT', 'FAILED', 'SECURITY_REVIEW', 'READY'].includes(version.status)) {
    throw Object.assign(new Error(`Tool version is ${version.status} and cannot be built`), {
      statusCode: 409,
    });
  }
  const architecture = toolArchitecture(version.definition);
  if (architecture === 'x86_64' && !amd64CoreImageConfigured()) {
    throw Object.assign(
      new Error(
        'No x86_64 core image is published on this deployment; x86_64 tools cannot be built',
      ),
      { statusCode: 409, code: 'AMD64_CORE_IMAGE_MISSING' },
    );
  }
  const core = coreImageFor(architecture);
  const dependencies = await resolveBuildDependencies(store, version);
  const buildAttempt = Number(version.buildAttempt ?? 0) + 1;
  const imageTag = `${version.versionId}-a${buildAttempt}`;
  const context = generateToolBuildContext({
    tool,
    version,
    dependencies,
    coreImageUri: core.uri,
    coreImageDigest: core.digest,
    runtimeCompatibilityVersion: process.env.RUNTIME_COMPATIBILITY_VERSION || '1',
  });
  const prefix = `managed-tools/contexts/${tool.toolId}/${version.versionId}/a${buildAttempt}`;
  await uploadBuildContext({ files: context.files, prefix, s3Client });
  await store.updateVersion(
    tool.toolId,
    version.versionId,
    {
      status: 'QUEUED',
      autoBuild: false,
      buildAttempt,
      imageTag,
      contextPrefix: prefix,
      buildId: null,
      buildArn: null,
      buildLogUrl: null,
      failure: null,
      scanFindings: null,
      verification: null,
      imageUri: null,
      imageDigest: null,
      imageSizeBytes: null,
      securityFindingsAcceptedAt: null,
      securityFindingsAcceptedBy: null,
      ...(['DRAFT', 'FAILED'].includes(version.status) ? { definition: context.definition } : {}),
    },
    { fromStatus: version.status },
  );
  let started;
  try {
    started = await codebuildClient.send(
      new StartBuildCommand({
        projectName: process.env.TOOL_CODEBUILD_PROJECT,
        environmentVariablesOverride: [
          {
            name: 'CONTEXT_BUCKET',
            value: process.env.BUILD_CONTEXT_BUCKET,
            type: 'PLAINTEXT',
          },
          { name: 'CONTEXT_PREFIX', value: prefix, type: 'PLAINTEXT' },
          {
            name: 'TOOL_REPOSITORY_URI',
            value: process.env.TOOL_ECR_REPOSITORY_URI,
            type: 'PLAINTEXT',
          },
          { name: 'TOOL_IMAGE_TAG', value: imageTag, type: 'PLAINTEXT' },
          { name: 'CORE_IMAGE_URI', value: core.uri, type: 'PLAINTEXT' },
          { name: 'CORE_IMAGE_DIGEST', value: core.digest, type: 'PLAINTEXT' },
        ],
        // The project's default fleet is arm64. x86_64 tools build and run
        // their validation natively on an x86 fleet via per-build overrides,
        // the same way x86_64 environments do.
        ...codeBuildOverridesFor(architecture),
      }),
    );
  } catch (error) {
    await store.updateVersion(
      tool.toolId,
      version.versionId,
      {
        status: 'FAILED',
        failure: {
          reason: 'tool_build_start_failed',
          detail: error.message,
          failedAt: new Date().toISOString(),
        },
      },
      { fromStatus: 'QUEUED' },
    );
    throw Object.assign(new Error('Unable to start tool build'), {
      statusCode: 502,
      code: 'TOOL_BUILD_START_FAILED',
    });
  }
  const build = started.build;
  const updated = await store.updateVersion(
    tool.toolId,
    version.versionId,
    {
      status: 'BUILDING',
      buildId: build?.id ?? null,
      buildArn: build?.arn ?? null,
      buildLogUrl: build?.logs?.deepLink ?? null,
      failure: null,
    },
    { fromStatus: 'QUEUED' },
  );
  return { tool, version: updated, requestedBy: actor };
};

const readVersion = ({ response, tool, version }) =>
  version ? response(200, { tool, version }) : response(404, { error: 'Tool version not found' });

const readVersionLogs = ({ response, version }) =>
  version
    ? response(200, {
        buildId: version.buildId,
        buildLogUrl: version.buildLogUrl,
        failure: version.failure,
        scanFindings: version.scanFindings,
        verification: version.verification,
      })
    : response(404, { error: 'Tool version not found' });

const RELEASE_ACTOR = 'platform:releases';

// Publishes, then recommends, the family's drafted releases as its feed
// allows. Returns the family, updated when a recommendation moved, and
// whether anything was published or recommended.
const promoteDraftedReleases = async ({ store, environmentStore, tool: initialTool, versions }) => {
  let tool = initialTool;
  const feed = tool.releaseFeed;
  let promoted = false;
  for (let version of versions.filter((item) => item.releaseOf)) {
    const architecture = toolArchitecture(version.definition);
    try {
      if (version.status === 'READY' && feed.autoPublish) {
        version = await store.publishVersion({ tool, version, actor: RELEASE_ACTOR });
        promoted = true;
      }
      // Only replace the version this release was drafted from, so a
      // recommendation an administrator has since changed is left alone.
      if (
        version.status === 'PUBLISHED' &&
        feed.autoRecommend &&
        recommendedVersionIdFor(tool, architecture) === version.releaseOf
      ) {
        await assertRecommendationGraph(store, tool, version);
        tool = await store.setRecommendedVersion({
          toolId: tool.toolId,
          versionId: version.versionId,
          actor: RELEASE_ACTOR,
          architecture,
          expectedRecommendedVersionId: version.releaseOf,
        });
        await environmentStore.markToolUpdatesAvailable?.(
          tool.toolId,
          version.versionId,
          architecture,
        );
        promoted = true;
      }
    } catch (error) {
      logger.warn('Unable to promote tool release', {
        toolId: tool.toolId,
        versionId: version.versionId,
        error: error.message,
      });
    }
  }
  return { tool, promoted };
};

// The published versions the feed check follows, per architecture, and a
// result for each architecture whose published versions are not in the feed.
const releaseBases = (versions, releases, track) => {
  const bases = [];
  const results = [];
  for (const architecture of TOOL_ARCHITECTURES) {
    const published = versions.filter(
      (item) => item.status === 'PUBLISHED' && toolArchitecture(item.definition) === architecture,
    );
    if (!published.length) continue;
    const { followed } = followedVersions(published, releases, track);
    if (!followed.length) {
      // None of this architecture's published versions is in the feed, so
      // they cannot be ordered by the tag pattern. Report the latest created
      // (listVersions returns newest createdAt first) so the panel names one.
      results.push({
        architecture,
        current: published[0].definition.version,
        status: 'CURRENT_NOT_IN_FEED',
        latest: null,
      });
      continue;
    }
    for (const base of followed) bases.push({ architecture, base });
  }
  return { bases, results };
};

// Drafts and builds the newest newer release on one followed version's line,
// unless a version with that number already exists.
const draftNewRelease = async ({
  store,
  tool,
  architecture,
  base,
  selection,
  fetchText,
  s3Client,
  codebuildClient,
}) => {
  const result = {};
  const existing = await store.getVersionByName(
    tool.toolId,
    selection.release.version,
    architecture,
  );
  if (existing) return { status: 'DRAFTED', versionId: existing.versionId };
  try {
    const definition = await draftReleaseDefinition({
      base: base.definition,
      feed: tool.releaseFeed,
      release: selection.release,
      fetchText,
    });
    const created = await store.createVersion({
      tool,
      definition,
      createdBy: RELEASE_ACTOR,
      autoBuild: true,
      releaseOf: base.versionId,
    });
    result.status = 'DRAFTED';
    result.versionId = created.versionId;
    try {
      await startToolBuild({
        store,
        tool,
        version: created,
        actor: RELEASE_ACTOR,
        s3Client,
        codebuildClient,
      });
    } catch (error) {
      result.detail = error.message;
    }
  } catch (error) {
    result.status = 'DRAFT_FAILED';
    result.detail = error.message;
  }
  return result;
};

// Moves a family's drafted releases on (publish, then recommend, as its feed
// allows), then reads the feed and, per architecture, drafts and builds a
// newer release for the newest published version on each line.
export const followToolReleases = async ({
  store,
  environmentStore,
  tool: initialTool,
  fetchText,
  s3Client = s3,
  codebuildClient = codebuild,
  clock = () => new Date().toISOString(),
}) => {
  const feed = initialTool.releaseFeed;
  if (!feed?.enabled) return initialTool;
  let versions = await store.listVersions(initialTool.toolId);
  const { tool, promoted } = await promoteDraftedReleases({
    store,
    environmentStore,
    tool: initialTool,
    versions,
  });

  // The check below reads statuses and recommendations, so it must see
  // what was just published or recommended rather than the earlier list.
  if (promoted) versions = await store.listVersions(tool.toolId);

  let releases = null;
  try {
    releases = parseReleaseTags(await readReleaseTags(feed, fetchText), feed);
  } catch (error) {
    return store.updateTool(tool.toolId, {
      releaseCheck: {
        checkedAt: clock(),
        results: [{ status: 'FEED_FAILED', detail: error.message }],
      },
    });
  }
  const { bases, results } = releaseBases(versions, releases, feed.track);
  for (const { architecture, base } of bases) {
    const selection = selectRelease(releases, base.definition.version, feed.track);
    const result = {
      architecture,
      current: base.definition.version,
      status: selection.status,
      latest: selection.release?.version ?? null,
    };
    if (selection.status === 'NEW_RELEASE') {
      Object.assign(
        result,
        await draftNewRelease({
          store,
          tool,
          architecture,
          base,
          selection,
          fetchText,
          s3Client,
          codebuildClient,
        }),
      );
    }
    results.push(result);
  }
  return store.updateTool(tool.toolId, { releaseCheck: { checkedAt: clock(), results } });
};

export const createToolsHandler = ({
  store = defaultStore,
  environmentStore = defaultEnvironmentStore,
  s3Client = s3,
  codebuildClient = codebuild,
  eventLogger = logger,
  fetchText = createPublicFetch(),
} = {}) => {
  const initialize = createRetryableInitializer(async () => {
    await store.seedSystemTools({
      architectures: amd64CoreImageConfigured() ? ['arm64', 'x86_64'] : ['arm64'],
    });
    const candidates = [
      ...(await store.listVersionsByStatus('DRAFT')),
      ...(await store.listVersionsByStatus('FAILED')),
    ];
    const autoBuilds = candidates.filter((version) => version.autoBuild);
    for (const version of autoBuilds) {
      const tool = await store.getTool(version.toolId);
      if (!tool) continue;
      try {
        await startToolBuild({
          store,
          tool,
          version,
          actor: 'platform',
          s3Client,
          codebuildClient,
        });
      } catch (error) {
        if (error.code === 'TOOL_RECOMMENDED_DEPENDENCY_MISSING') continue;
        logger.error('Unable to start seeded tool build', error, { versionId: version.versionId });
      }
    }
  });

  const checkAllToolReleases = async () => {
    const tools = (await store.listTools()).filter((tool) => tool.releaseFeed?.enabled);
    const settled = await Promise.allSettled(
      tools.map((tool) =>
        followToolReleases({
          store,
          environmentStore,
          tool,
          fetchText,
          s3Client,
          codebuildClient,
        }),
      ),
    );
    for (const [index, outcome] of settled.entries()) {
      if (outcome.status === 'rejected') {
        logger.error('Tool release check failed', outcome.reason, {
          toolId: tools[index].toolId,
        });
      }
    }
    return { checked: tools.length };
  };

  const listTools = async ({ event, response }) => {
    const publishedOnly = event.queryStringParameters?.published === 'true';
    const tools = await store.listTools();
    return response(
      200,
      await Promise.all(
        tools.map(async (tool) => ({
          ...tool,
          versions: await store.listVersions(tool.toolId, { publishedOnly }),
        })),
      ),
    );
  };

  const createTool = async ({ event, response, actor }) => {
    const data = parseBody(event);
    const metadata = toolMetadata(data);
    const id = normalizeToolId(data.toolId || data.name);
    const tool = await store.createTool({
      toolId: id,
      ...metadata,
      createdBy: actor,
    });
    return response(201, { ...tool, versions: [] });
  };

  const readTool = async ({ response, tool }) =>
    response(200, {
      ...tool,
      versions: await store.listVersions(tool.toolId),
    });

  const updateTool = async ({ event, response, tool }) => {
    const data = parseBody(event);
    const patch = toolMetadata(data, { partial: true });
    if (data.releaseFeed !== undefined) {
      patch.releaseFeed = normalizeReleaseFeed(data.releaseFeed);
    }
    const updated = await store.updateTool(tool.toolId, patch);
    return response(200, updated);
  };

  // Check the family's release feed now rather than at the next tick.
  const checkToolReleases = async ({ response, tool, action }) => {
    if (action !== 'check') return response(405, { error: 'Method not allowed' });
    if (!tool.releaseFeed?.enabled) {
      return response(409, {
        error: 'This tool has no enabled release feed',
        code: 'TOOL_RELEASES_DISABLED',
      });
    }
    const checked = await followToolReleases({
      store,
      environmentStore,
      tool,
      fetchText,
      s3Client,
      codebuildClient,
    });
    return response(200, { ...checked, versions: await store.listVersions(tool.toolId) });
  };

  const createVersion = async ({ event, response, tool, actor }) => {
    const data = parseBody(event);
    const definition = normalizeToolVersionDefinition(data.definition ?? data);
    await assertKnownDependencies(store, tool.toolId, definition);
    const version = await store.createVersion({
      tool,
      definition,
      createdBy: actor,
    });
    return response(201, { tool, version });
  };

  const updateVersion = async ({ event, response, tool, versionId }) => {
    const version = await store.getVersion(tool.toolId, versionId);
    if (!version) return response(404, { error: 'Tool version not found' });
    if (!['DRAFT', 'FAILED'].includes(version.status)) {
      return response(409, { error: 'Only draft or failed tool versions can be edited' });
    }
    const data = parseBody(event);
    const definition = normalizeToolVersionDefinition(data.definition ?? data);
    await assertKnownDependencies(store, tool.toolId, definition);
    if (definition.version !== version.definition.version) {
      return response(409, {
        error: 'Create a new tool version to change the version number',
      });
    }
    if (toolArchitecture(definition) !== toolArchitecture(version.definition)) {
      return response(409, {
        error: 'Create a new tool version to change the architecture',
        code: 'TOOL_ARCHITECTURE_IMMUTABLE',
      });
    }
    const sourceChanged =
      JSON.stringify(definition.source) !== JSON.stringify(version.definition.source);
    const updated = await store.updateVersion(tool.toolId, version.versionId, {
      definition,
      ...(sourceChanged ? { source: null } : {}),
    });
    return response(200, { tool, version: updated });
  };

  const recommendVersion = async ({ event, response, tool, actor }) => {
    const data = parseBody(event);
    const versionIdToRecommend = String(data.versionId ?? '').trim();
    if (!versionIdToRecommend) return response(400, { error: 'versionId is required' });
    const candidate = await store.getVersion(tool.toolId, versionIdToRecommend);
    if (!candidate || candidate.status !== 'PUBLISHED') {
      return response(409, { error: 'Recommended version must be published' });
    }
    await assertRecommendationGraph(store, tool, candidate);
    const architecture = toolArchitecture(candidate.definition);
    const updated = await store.setRecommendedVersion({
      toolId: tool.toolId,
      versionId: versionIdToRecommend,
      actor,
      architecture,
    });
    const environments = await environmentStore.markToolUpdatesAvailable?.(
      tool.toolId,
      versionIdToRecommend,
      architecture,
    );
    return response(200, { tool: updated, environments: environments ?? [] });
  };

  const buildVersion = async ({ response, tool, version, action, actor }) => {
    if (!version) return response(404, { error: 'Tool version not found' });
    if (action === 'build' && version.status !== 'DRAFT') {
      return response(409, { error: 'Only draft tool versions can be built' });
    }
    if (action === 'retry' && !['FAILED', 'SECURITY_REVIEW', 'READY'].includes(version.status)) {
      return response(409, { error: 'Tool version cannot be retried from its current status' });
    }
    return response(
      202,
      await startToolBuild({
        store,
        tool,
        version,
        actor,
        s3Client,
        codebuildClient,
      }),
    );
  };

  const acknowledgeVersion = async ({ event, response, tool, version, actor }) => {
    if (!version) return response(404, { error: 'Tool version not found' });
    if (version.status !== 'SECURITY_REVIEW') {
      return response(409, { error: 'Tool version is not awaiting security review' });
    }
    // The decision covers the image and scan the administrator saw. A
    // recheck or rebuild after the dialog opened needs a new decision.
    const data = parseBody(event) ?? {};
    // A client that predates this check sends neither field.
    if (!('imageDigest' in data) || !('scanEvaluatedAt' in data)) {
      return response(400, {
        error: 'Reload the page, review the current scan, and decide again.',
        code: 'TOOL_SCAN_REVIEW_REQUIRED',
      });
    }
    const reviewed = {
      imageDigest: data.imageDigest ?? null,
      scanEvaluatedAt: data.scanEvaluatedAt ?? null,
    };
    const scanChanged = response(409, {
      error: 'The scan changed after it was shown. Review it and decide again.',
      code: 'TOOL_SCAN_CHANGED',
    });
    if (
      reviewed.imageDigest !== (version.imageDigest ?? null) ||
      reviewed.scanEvaluatedAt !== (version.scanFindings?.evaluatedAt ?? null)
    ) {
      return scanChanged;
    }
    const acceptedAt = new Date().toISOString();
    const updated = await store
      .updateVersion(
        tool.toolId,
        version.versionId,
        {
          status: 'READY',
          securityFindingsAcceptedAt: acceptedAt,
          securityFindingsAcceptedBy: actor,
          verification: {
            ...version.verification,
            securityScan: 'ACCEPTED',
            completedAt: acceptedAt,
          },
          failure: null,
        },
        {
          fromStatus: 'SECURITY_REVIEW',
          imageDigest: reviewed.imageDigest,
          scanEvaluatedAt: reviewed.scanEvaluatedAt,
        },
      )
      .catch((error) => {
        if (error?.name === 'ConditionalCheckFailedException') return null;
        throw error;
      });
    if (!updated) return scanChanged;
    return response(200, { tool, version: updated });
  };

  const publishVersion = async ({ response, tool, version, actor }) => {
    if (!version) return response(404, { error: 'Tool version not found' });
    const published = await store.publishVersion({ tool, version, actor });
    return response(200, { tool: await store.getTool(tool.toolId), version: published });
  };

  // Routes under /tools/{toolId}/versions/{versionId}, once the version is read.
  const handleVersionRequest = async (request) => {
    const { event, versionId, action } = request;
    if (event.httpMethod === 'GET' && versionId && action === versionId) {
      return readVersion(request);
    }
    if (event.httpMethod === 'GET' && action === 'logs') return readVersionLogs(request);
    if (event.httpMethod === 'POST') {
      switch (action) {
        case 'build':
        case 'retry':
          return await buildVersion(request);
        case 'acknowledge':
          return await acknowledgeVersion(request);
        case 'publish':
          return await publishVersion(request);
      }
    }
    return request.response(405, { error: 'Method not allowed' });
  };

  // Routes under /tools/{toolId}.
  const handleToolRequest = async (request) => {
    const { event, response, tail, toolId, versionId, action } = request;
    const tool = toolId ? await store.getTool(toolId) : null;
    if (!tool) return response(404, { error: 'Tool not found' });
    const toolRequest = { ...request, tool };

    if (event.httpMethod === 'GET' && tail.length === 1) return await readTool(toolRequest);
    if (event.httpMethod === 'PUT' && tail.length === 1) return await updateTool(toolRequest);
    if (event.httpMethod === 'POST' && tail.length === 3 && tail[1] === 'releases') {
      return await checkToolReleases(toolRequest);
    }
    if (event.httpMethod === 'POST' && tail.length === 2 && action === 'versions') {
      return await createVersion(toolRequest);
    }
    if (event.httpMethod === 'PUT' && versionId && action === versionId) {
      return await updateVersion(toolRequest);
    }
    if (event.httpMethod === 'PUT' && action === 'recommended') {
      return await recommendVersion(toolRequest);
    }

    const version = versionId ? await store.getVersion(tool.toolId, versionId) : null;
    return await handleVersionRequest({ ...toolRequest, version });
  };

  return async (event, context) => {
    if (context) logger.addContext(context);
    if (event?.httpMethod) logSafeEventIfEnabled(eventLogger, event);
    if (event?.action === 'bootstrap') {
      await initialize();
      return { initialized: true };
    }
    if (event?.action === 'check-releases') return await checkAllToolReleases();
    const response = buildResponse(event);
    if (event.httpMethod === 'OPTIONS') return response(200, {});
    const missingUser = requireUser(event);
    if (missingUser) return response(missingUser.statusCode, { error: missingUser.error });
    const denied = requirePlatformAdmin(event);
    if (denied) {
      return response(denied.statusCode, { error: denied.error, code: denied.code });
    }
    try {
      await initialize();
      const parts = pathParts(event);
      const toolsIndex = parts.lastIndexOf('tools');
      const tail = toolsIndex >= 0 ? parts.slice(toolsIndex + 1) : [];
      const versionIndex = tail.indexOf('versions');
      const request = {
        event,
        response,
        tail,
        toolId: tail[0] ?? null,
        versionId: versionIndex >= 0 ? tail[versionIndex + 1] : null,
        action: tail.at(-1),
        actor: actorFrom(event),
      };

      if (event.httpMethod === 'GET' && tail.length === 0) return await listTools(request);
      if (event.httpMethod === 'POST' && tail.length === 0) return await createTool(request);
      return await handleToolRequest(request);
    } catch (error) {
      logger.error('Managed tool request failed', error);
      return responseError(response, error);
    }
  };
};

export const handler = createToolsHandler();
