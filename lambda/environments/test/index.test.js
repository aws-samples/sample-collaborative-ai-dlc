import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloneOnLatestBase, createHandler } from '../index.js';

vi.mock('@aws-sdk/client-ecr', async (importOriginal) => ({
  ...(await importOriginal()),
  // Handlers built without an ECR client must not reach AWS from unit tests;
  // seeding then sees no core image scan.
  ECRClient: class {
    send = async () => ({});
  },
}));

const BASE = {
  environmentId: 'standard',
  revisionId: 'core-1',
  imageUri: '111111111111.dkr.ecr.eu-west-1.amazonaws.com/core',
  imageDigest: `sha256:${'a'.repeat(64)}`,
};

const RECIPE = {
  schemaVersion: 1,
  base: BASE,
  tools: { node: { version: '24.15.0', source: 'base' } },
  buildTools: {},
  aptPackages: [],
  environmentVariables: {},
  buildCommands: [],
};

const CATALOG_RECIPE = {
  schemaVersion: 2,
  base: BASE,
  toolVersionIds: [],
  tools: [],
  resolvedTools: [],
  aptPackages: [],
  environmentVariables: {},
  buildCommands: [],
};

const claims = (groups = 'member') => ({
  requestContext: {
    authorizer: {
      claims: {
        sub: 'user-1',
        email: 'user@example.com',
        'cognito:groups': groups,
      },
    },
  },
});

const storeBase = () => ({
  seedSystemEnvironments: vi.fn(),
  stageCoreRevision: vi.fn(),
  reconcileBaseUpdates: vi.fn(),
});

describe('managed environment handler', () => {
  beforeEach(() => {
    vi.stubEnv('CORE_IMAGE_URI', BASE.imageUri);
    vi.stubEnv('CORE_IMAGE_DIGEST', BASE.imageDigest);
    vi.stubEnv('CORE_RUNTIME_ARN', 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/core');
    vi.stubEnv('BUILD_CONTEXT_BUCKET', 'contexts');
    vi.stubEnv('ENVIRONMENT_CODEBUILD_PROJECT', 'environment-build');
    vi.stubEnv(
      'ENVIRONMENT_ECR_REPOSITORY_URI',
      '111111111111.dkr.ecr.eu-west-1.amazonaws.com/environments',
    );
    vi.stubEnv('ENVIRONMENT_ECR_REPOSITORY_NAME', 'environments');
  });

  it('logs a sanitized API Gateway event when event logging is enabled', async () => {
    const eventLogger = { logEventIfEnabled: vi.fn() };
    const handler = createHandler({ store: storeBase(), eventLogger });

    await handler({
      httpMethod: 'OPTIONS',
      path: '/environments',
      headers: { Authorization: 'Bearer admin-secret' },
      body: JSON.stringify({
        recipe: { environmentVariables: { SERVICE_TOKEN: 'recipe-secret' } },
      }),
    });

    const logged = eventLogger.logEventIfEnabled.mock.calls[0][0];
    expect(logged).not.toHaveProperty('headers');
    expect(JSON.stringify(logged)).not.toContain('admin-secret');
    expect(JSON.parse(logged.body).recipe.environmentVariables).toEqual({
      SERVICE_TOKEN: '[REDACTED]',
    });
  });

  it('records the core image scan on the Standard revision while seeding', async () => {
    const store = {
      ...storeBase(),
      listEnvironments: vi.fn().mockResolvedValue([]),
    };
    const ecrClient = {
      send: vi.fn().mockResolvedValue({
        imageScanStatus: { status: 'ACTIVE' },
        imageScanFindings: {
          findingSeverityCounts: { CRITICAL: 1, HIGH: 2 },
          findings: [{ name: 'CVE-1', severity: 'HIGH' }],
        },
      }),
    };
    const handler = createHandler({ store, ecrClient });

    const response = await handler({ httpMethod: 'GET', path: '/environments', ...claims() });

    expect(response.statusCode).toBe(200);
    expect(ecrClient.send.mock.calls[0][0].input).toEqual({
      repositoryName: 'core',
      imageId: { imageDigest: BASE.imageDigest },
    });
    expect(store.stageCoreRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        coreImageDigest: BASE.imageDigest,
        coreScanFindings: expect.objectContaining({
          status: 'ACTIVE',
          severityCounts: { CRITICAL: 1, HIGH: 2 },
          imageDigest: BASE.imageDigest,
        }),
      }),
    );
  });

  it('keeps serving when the core image scan cannot be read', async () => {
    const store = {
      ...storeBase(),
      listEnvironments: vi.fn().mockResolvedValue([]),
    };
    const ecrClient = {
      send: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDeniedException' })),
    };
    const handler = createHandler({ store, ecrClient });

    const response = await handler({ httpMethod: 'GET', path: '/environments', ...claims() });

    expect(response.statusCode).toBe(200);
    expect(store.stageCoreRevision).toHaveBeenCalledWith(
      expect.objectContaining({ coreScanFindings: null }),
    );
  });

  it('allows authenticated users to list only published environments', async () => {
    const store = {
      ...storeBase(),
      listEnvironments: vi.fn().mockResolvedValue([{ environmentId: 'standard' }]),
    };
    const handler = createHandler({ store });
    const response = await handler({
      httpMethod: 'GET',
      path: '/environments',
      ...claims(),
    });
    expect(response.statusCode).toBe(200);
    expect(store.listEnvironments).toHaveBeenCalledWith({
      publishedOnly: true,
    });
  });

  it('reports deployment capabilities so the UI can hide unconfigured compute types', async () => {
    const handler = createHandler({ store: storeBase() });

    // Default deployment: enable_instances_compute is off.
    const disabled = await handler({
      httpMethod: 'GET',
      path: '/environments/capabilities',
      ...claims(),
    });
    expect(disabled.statusCode).toBe(200);
    const disabledBody = JSON.parse(disabled.body);
    expect(disabledBody).toMatchObject({
      instancesCompute: false,
      amd64CoreImage: false,
      default: { type: 'microvms', architecture: 'arm64' },
    });
    // The matrix is the contract the UI renders from: only microVMs/arm64
    // is selectable, and every unavailable cell carries its reason.
    expect(
      disabledBody.combinations.map((c) => [c.type, c.architecture, c.available, c.reason ?? null]),
    ).toEqual([
      ['microvms', 'arm64', true, null],
      ['microvms', 'x86_64', false, 'MICROVMS_ARCHITECTURE_UNSUPPORTED'],
      ['instances', 'arm64', false, 'INSTANCES_COMPUTE_NOT_CONFIGURED'],
      ['instances', 'x86_64', false, 'INSTANCES_COMPUTE_NOT_CONFIGURED'],
    ]);

    // Instances-enabled deployment.
    vi.stubEnv('MANAGED_INSTANCES_OPERATOR_ROLE_ARN', 'arn:aws:iam::1:role/operator');
    vi.stubEnv('MANAGED_INSTANCES_SUBNETS', '["subnet-1"]');
    vi.stubEnv('MANAGED_INSTANCES_SECURITY_GROUPS', '["sg-1"]');
    vi.stubEnv('MANAGED_INSTANCES_ALLOWED_TYPES', '["c7i.large"]');
    vi.stubEnv('MANAGED_INSTANCES_ALLOWED_TYPES_ARM64', '["m8g.large"]');
    vi.stubEnv('CORE_IMAGE_URI_AMD64', '111111111111.dkr.ecr.eu-west-1.amazonaws.com/core');
    vi.stubEnv('CORE_IMAGE_DIGEST_AMD64', `sha256:${'d'.repeat(64)}`);
    const enabled = await handler({
      httpMethod: 'GET',
      path: '/environments/capabilities',
      ...claims(),
    });
    const enabledBody = JSON.parse(enabled.body);
    expect(enabledBody).toMatchObject({ instancesCompute: true, amd64CoreImage: true });
    expect(
      enabledBody.combinations.filter((c) => c.available).map((c) => c.type + '/' + c.architecture),
    ).toEqual(['microvms/arm64', 'instances/arm64', 'instances/x86_64']);
    expect(
      enabledBody.combinations.find((c) => c.type === 'instances' && c.architecture === 'x86_64'),
    ).toMatchObject({ allowedInstanceTypes: ['c7i.large'] });
    expect(
      enabledBody.combinations.find((c) => c.type === 'instances' && c.architecture === 'arm64'),
    ).toMatchObject({ allowedInstanceTypes: ['m8g.large'] });

    // An empty allowlist disables that architecture on the endpoint too.
    vi.stubEnv('MANAGED_INSTANCES_ALLOWED_TYPES', '[]');
    const emptyX86 = JSON.parse(
      (await handler({ httpMethod: 'GET', path: '/environments/capabilities', ...claims() })).body,
    );
    expect(
      emptyX86.combinations.find((c) => c.type === 'instances' && c.architecture === 'x86_64'),
    ).toMatchObject({ available: false, reason: 'NO_INSTANCE_TYPES' });
    vi.unstubAllEnvs();
  });

  it('requires fixed-tool environments to be recreated with catalog tools', async () => {
    const environment = {
      environmentId: 'go',
      status: 'FAILED',
      baseEnvironmentId: 'standard',
      currentRevisionId: 'seed-go-1',
      publishedRevisionId: null,
      updateAvailable: true,
    };
    const failedRevision = {
      environmentId: 'go',
      revisionId: 'seed-go-1',
      status: 'FAILED',
      recipe: {
        ...RECIPE,
        base: {
          ...BASE,
          revisionId: 'core-old',
          imageDigest: `sha256:${'b'.repeat(64)}`,
        },
      },
      flattenedRecipe: RECIPE,
    };
    const latestBase = {
      environmentId: 'standard',
      revisionId: 'core-new',
      status: 'PUBLISHED',
      imageUri: BASE.imageUri,
      imageDigest: `sha256:${'c'.repeat(64)}`,
      recipe: {
        ...RECIPE,
        base: {
          environmentId: 'core',
          revisionId: 'core-new',
          imageUri: BASE.imageUri,
          imageDigest: `sha256:${'c'.repeat(64)}`,
        },
      },
      flattenedRecipe: RECIPE,
    };
    const replacement = {
      environmentId: 'go',
      revisionId: 'r-new',
      status: 'DRAFT',
      recipe: failedRevision.recipe,
      flattenedRecipe: failedRevision.flattenedRecipe,
    };
    const store = {
      ...storeBase(),
      getEnvironment: vi.fn().mockImplementation(async (environmentId) =>
        environmentId === 'standard'
          ? {
              environmentId: 'standard',
              status: 'PUBLISHED',
              publishedRevisionId: latestBase.revisionId,
              currentRevisionId: latestBase.revisionId,
            }
          : environment,
      ),
      getRevision: vi.fn().mockImplementation(async (environmentId, revisionId) => {
        if (environmentId === 'standard' && revisionId === latestBase.revisionId) {
          return latestBase;
        }
        return failedRevision;
      }),
      createRevision: vi
        .fn()
        .mockImplementation(async ({ recipe: nextRecipe, flattenedRecipe }) => ({
          ...replacement,
          recipe: nextRecipe,
          flattenedRecipe,
        })),
      updateRevision: vi.fn().mockImplementation(async (_environmentId, _revisionId, patch) => ({
        ...replacement,
        ...patch,
      })),
      updateEnvironment: vi.fn().mockResolvedValue(environment),
    };
    const s3Client = { send: vi.fn().mockResolvedValue({}) };
    const codebuildClient = {
      send: vi.fn().mockResolvedValue({
        build: {
          id: 'environment-build:build-1',
          arn: 'arn:aws:codebuild:eu-west-1:111111111111:build/build-1',
        },
      }),
    };
    const handler = createHandler({ store, s3Client, codebuildClient });

    const response = await handler({
      httpMethod: 'POST',
      path: '/environments/go/rebuild',
      body: '{}',
      ...claims('platform-admin'),
    });

    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body)).toMatchObject({
      code: 'FIXED_TOOL_RECIPE_REQUIRES_RECREATION',
    });
    expect(store.createRevision).not.toHaveBeenCalled();
    expect(codebuildClient.send).not.toHaveBeenCalled();
  });

  it('rejects a default microVM environment derived from a published x86_64 base', async () => {
    const x86Parent = {
      environmentId: 'x86-parent',
      status: 'PUBLISHED',
      baseEnvironmentId: 'standard',
      publishedRevisionId: 'r-x86',
      currentRevisionId: 'r-x86',
    };
    const x86Revision = {
      environmentId: 'x86-parent',
      revisionId: 'r-x86',
      status: 'PUBLISHED',
      imageUri: '111111111111.dkr.ecr.eu-west-1.amazonaws.com/environments',
      imageDigest: `sha256:${'d'.repeat(64)}`,
      recipe: { ...CATALOG_RECIPE, architecture: 'x86_64' },
      flattenedRecipe: { ...CATALOG_RECIPE, architecture: 'x86_64' },
    };
    const store = {
      ...storeBase(),
      getEnvironment: vi
        .fn()
        .mockImplementation(async (environmentId) =>
          environmentId === 'x86-parent' ? x86Parent : null,
        ),
      getRevision: vi.fn().mockResolvedValue(x86Revision),
      createEnvironment: vi.fn(),
    };
    const handler = createHandler({ store });

    const response = await handler({
      httpMethod: 'POST',
      path: '/environments',
      body: JSON.stringify({
        name: 'Derived',
        baseEnvironmentId: 'x86-parent',
        recipe: CATALOG_RECIPE,
      }),
      ...claims('platform-admin'),
    });

    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body)).toMatchObject({
      code: 'BASE_ARCHITECTURE_MISMATCH',
    });
    expect(store.createEnvironment).not.toHaveBeenCalled();
  });

  describe('x86_64 environments with catalog tools', () => {
    const amdDigest = `sha256:${'b'.repeat(64)}`;
    const standard = {
      environmentId: 'standard',
      status: 'PUBLISHED',
      publishedRevisionId: 'core-1',
    };
    const standardRevision = {
      ...BASE,
      environmentId: 'standard',
      status: 'PUBLISHED',
      recipe: CATALOG_RECIPE,
      flattenedRecipe: CATALOG_RECIPE,
      amd64Image: { imageUri: BASE.imageUri, imageDigest: amdDigest },
    };
    const toolVersion = (versionId, architecture) => ({
      toolId: 'go',
      versionId,
      status: 'PUBLISHED',
      imageUri: '111111111111.dkr.ecr.eu-west-1.amazonaws.com/tools',
      imageDigest: `sha256:${(architecture === 'x86_64' ? 'e' : 'f').repeat(64)}`,
      definition: {
        version: '1.24.6',
        ...(architecture === 'x86_64' ? { architecture } : {}),
        executables: [{ name: 'go', path: 'bin/go' }],
        dependencies: [],
        aptPackages: [],
        environmentVariables: {},
        verification: { preset: 'go' },
      },
    });
    const toolStore = {
      listTools: vi.fn().mockResolvedValue([{ toolId: 'go', name: 'Go SDK' }]),
      listAllVersions: vi
        .fn()
        .mockResolvedValue([toolVersion('tv-go-arm', 'arm64'), toolVersion('tv-go-x86', 'x86_64')]),
    };
    const create = (toolVersionIds) => {
      const store = {
        ...storeBase(),
        getEnvironment: vi
          .fn()
          .mockImplementation(async (id) => (id === 'standard' ? standard : null)),
        getRevision: vi.fn().mockResolvedValue(standardRevision),
        createEnvironment: vi.fn().mockImplementation(async (item) => item),
      };
      const handler = createHandler({ store, toolStore });
      return {
        store,
        response: handler({
          httpMethod: 'POST',
          path: '/environments',
          body: JSON.stringify({
            environmentId: 'go-x86',
            name: 'Go x86',
            compute: { type: 'instances', architecture: 'x86_64' },
            recipe: { ...CATALOG_RECIPE, toolVersionIds },
          }),
          ...claims('platform-admin'),
        }),
      };
    };

    beforeEach(() => {
      vi.stubEnv('MANAGED_INSTANCES_OPERATOR_ROLE_ARN', 'arn:aws:iam::1:role/operator');
      vi.stubEnv('MANAGED_INSTANCES_SUBNETS', '["subnet-1"]');
      vi.stubEnv('MANAGED_INSTANCES_SECURITY_GROUPS', '["sg-1"]');
      vi.stubEnv('MANAGED_INSTANCES_ALLOWED_TYPES', '["m6i.large"]');
      vi.stubEnv('CORE_IMAGE_URI_AMD64', BASE.imageUri);
      vi.stubEnv('CORE_IMAGE_DIGEST_AMD64', amdDigest);
    });

    it('builds from the amd64 core with the x86_64 tool image', async () => {
      const { store, response } = create(['tv-go-x86']);
      const result = await response;
      expect(result.statusCode).toBe(201);
      const { recipe, flattenedRecipe } = store.createEnvironment.mock.calls[0][0];
      expect(recipe.architecture).toBe('x86_64');
      expect(recipe.base.imageDigest).toBe(amdDigest);
      expect(recipe.tools).toEqual([
        expect.objectContaining({ versionId: 'tv-go-x86', architecture: 'x86_64' }),
      ]);
      expect(flattenedRecipe.resolvedTools).toEqual([
        expect.objectContaining({ versionId: 'tv-go-x86' }),
      ]);
    });

    it('rejects an arm64 tool build with an actionable error', async () => {
      const { store, response } = create(['tv-go-arm']);
      const result = await response;
      expect(result.statusCode).toBe(409);
      expect(JSON.parse(result.body)).toMatchObject({ code: 'TOOL_ARCHITECTURE_MISMATCH' });
      expect(store.createEnvironment).not.toHaveBeenCalled();
    });
  });

  it('rejects retrying a failed revision pinned to an outdated base', async () => {
    const environment = {
      environmentId: 'go',
      status: 'FAILED',
      baseEnvironmentId: 'standard',
      currentRevisionId: 'seed-go-1',
      publishedRevisionId: null,
      updateAvailable: true,
    };
    const failedRevision = {
      environmentId: 'go',
      revisionId: 'seed-go-1',
      status: 'FAILED',
      recipe: CATALOG_RECIPE,
      flattenedRecipe: CATALOG_RECIPE,
    };
    const store = {
      ...storeBase(),
      getEnvironment: vi.fn().mockResolvedValue(environment),
      getRevision: vi.fn().mockResolvedValue(failedRevision),
      createRevision: vi.fn(),
    };
    const codebuildClient = { send: vi.fn() };
    const handler = createHandler({ store, codebuildClient });

    const response = await handler({
      httpMethod: 'POST',
      path: '/environments/go/revisions/seed-go-1/retry',
      body: '{}',
      ...claims('platform-admin'),
    });

    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body)).toMatchObject({
      code: 'BASE_UPDATE_AVAILABLE',
    });
    expect(store.createRevision).not.toHaveBeenCalled();
    expect(codebuildClient.send).not.toHaveBeenCalled();
  });

  it('blocks direct builds for fixed-tool custom environments', async () => {
    const environment = {
      environmentId: 'fixed-java',
      status: 'DRAFT',
      baseEnvironmentId: 'standard',
      currentRevisionId: 'fixed-1',
      publishedRevisionId: null,
      updateAvailable: false,
    };
    const fixedToolRevision = {
      environmentId: environment.environmentId,
      revisionId: environment.currentRevisionId,
      status: 'DRAFT',
      recipe: RECIPE,
      flattenedRecipe: RECIPE,
    };
    const store = {
      ...storeBase(),
      getEnvironment: vi.fn().mockResolvedValue(environment),
      getRevision: vi.fn().mockResolvedValue(fixedToolRevision),
    };
    const handler = createHandler({ store, codebuildClient: { send: vi.fn() } });

    const response = await handler({
      httpMethod: 'POST',
      path: '/environments/fixed-java/revisions/fixed-1/build',
      body: '{}',
      ...claims('platform-admin'),
    });

    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body)).toMatchObject({
      code: 'FIXED_TOOL_RECIPE_UNSUPPORTED',
    });
  });

  it('rejects non-admin mutations', async () => {
    const store = { ...storeBase() };
    const handler = createHandler({ store });
    const response = await handler({
      httpMethod: 'POST',
      path: '/environments',
      body: JSON.stringify({ name: 'Custom' }),
      ...claims(),
    });
    expect(response.statusCode).toBe(403);
    expect(JSON.parse(response.body)).toMatchObject({
      code: 'PLATFORM_ADMIN_REQUIRED',
    });
  });

  it('rejects environment IDs reserved by control routes', async () => {
    const store = { ...storeBase() };
    const handler = createHandler({ store });
    const response = await handler({
      httpMethod: 'POST',
      path: '/environments',
      body: JSON.stringify({
        environmentId: 'rebuild',
        name: 'Rebuild',
        baseEnvironmentId: 'standard',
        recipe: RECIPE,
      }),
      ...claims('platform-admin'),
    });

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toMatch(/reserved/);
  });

  it('retries a failed build with a new immutable revision tag', async () => {
    const environment = {
      environmentId: 'custom',
      name: 'Custom',
      status: 'FAILED',
      currentRevisionId: 'r-old',
      baseEnvironmentId: 'standard',
    };
    const failed = {
      environmentId: 'custom',
      revisionId: 'r-old',
      status: 'FAILED',
      recipe: CATALOG_RECIPE,
      flattenedRecipe: CATALOG_RECIPE,
    };
    const replacement = {
      ...failed,
      revisionId: 'r-new',
      status: 'DRAFT',
      imageDigest: null,
    };
    const store = {
      ...storeBase(),
      getEnvironment: vi.fn().mockResolvedValue(environment),
      getRevision: vi.fn().mockResolvedValue(failed),
      createRevision: vi.fn().mockResolvedValue(replacement),
      updateRevision: vi.fn().mockImplementation(async (_environmentId, _revisionId, patch) => ({
        ...replacement,
        ...patch,
      })),
      updateEnvironment: vi.fn().mockImplementation(async (_environmentId, patch) => ({
        ...environment,
        ...patch,
      })),
    };
    const s3Client = { send: vi.fn().mockResolvedValue({}) };
    const codebuildClient = {
      send: vi.fn().mockResolvedValue({
        build: {
          id: 'environment-build:123',
          arn: 'arn:aws:codebuild:eu-west-1:111111111111:build/environment-build:123',
          logs: {
            deepLink: 'https://console.aws.amazon.com/codebuild/builds/123',
          },
        },
      }),
    };
    const handler = createHandler({ store, s3Client, codebuildClient });
    const response = await handler({
      httpMethod: 'POST',
      path: '/environments/custom/revisions/r-old/retry',
      body: '{}',
      ...claims('platform-admin'),
    });

    expect(response.statusCode).toBe(202);
    expect(store.createRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'retry',
        recipe: CATALOG_RECIPE,
        flattenedRecipe: CATALOG_RECIPE,
      }),
    );
    expect(store.updateRevision).toHaveBeenNthCalledWith(
      1,
      'custom',
      'r-new',
      expect.objectContaining({
        status: 'QUEUED',
        recipe: CATALOG_RECIPE,
        flattenedRecipe: CATALOG_RECIPE,
      }),
      { fromStatus: 'DRAFT' },
    );
    const startInput = codebuildClient.send.mock.calls[0][0].input;
    expect(startInput.environmentVariablesOverride).toContainEqual(
      expect.objectContaining({ name: 'IMAGE_TAG', value: 'r-new' }),
    );
    expect(s3Client.send).toHaveBeenCalled();
  });

  it('marks a queued revision failed when CodeBuild cannot start', async () => {
    const environment = {
      environmentId: 'custom',
      name: 'Custom',
      status: 'DRAFT',
      currentRevisionId: 'r-1',
      baseEnvironmentId: 'standard',
    };
    const draft = {
      environmentId: 'custom',
      revisionId: 'r-1',
      status: 'DRAFT',
      recipe: CATALOG_RECIPE,
      flattenedRecipe: CATALOG_RECIPE,
    };
    const store = {
      ...storeBase(),
      getEnvironment: vi.fn().mockResolvedValue(environment),
      getRevision: vi.fn().mockResolvedValue(draft),
      updateRevision: vi.fn().mockImplementation(async (_environmentId, _revisionId, patch) => ({
        ...draft,
        ...patch,
      })),
      updateEnvironment: vi.fn().mockImplementation(async (_environmentId, patch) => ({
        ...environment,
        ...patch,
      })),
    };
    const handler = createHandler({
      store,
      s3Client: { send: vi.fn().mockResolvedValue({}) },
      codebuildClient: {
        send: vi.fn().mockRejectedValue(new Error('service unavailable')),
      },
    });

    const response = await handler({
      httpMethod: 'POST',
      path: '/environments/custom/revisions/r-1/build',
      body: '{}',
      ...claims('platform-admin'),
    });

    expect(response.statusCode).toBe(502);
    expect(JSON.parse(response.body)).toMatchObject({
      error: 'Unable to start environment image build',
      code: 'IMAGE_BUILD_START_FAILED',
    });
    expect(store.updateRevision).toHaveBeenLastCalledWith(
      'custom',
      'r-1',
      expect.objectContaining({
        status: 'FAILED',
        failure: expect.objectContaining({
          reason: 'image_build_start_failed',
          detail: 'service unavailable',
        }),
      }),
      { fromStatus: 'QUEUED' },
    );
    expect(store.updateEnvironment).toHaveBeenCalledWith(
      'custom',
      expect.objectContaining({ status: 'FAILED' }),
      {
        ifCurrentRevisionId: 'r-1',
        unlessRetired: true,
      },
    );
  });

  it('returns a conflict when a revision is published before it is ready', async () => {
    const environment = {
      environmentId: 'custom',
      status: 'BUILDING',
      currentRevisionId: 'r-1',
    };
    const store = {
      ...storeBase(),
      getEnvironment: vi.fn().mockResolvedValue(environment),
      getRevision: vi.fn().mockResolvedValue({
        environmentId: 'custom',
        revisionId: 'r-1',
        status: 'BUILDING',
      }),
      publishRevision: vi.fn(),
    };
    const handler = createHandler({ store });

    const response = await handler({
      httpMethod: 'POST',
      path: '/environments/custom/revisions/r-1/publish',
      body: '{}',
      ...claims('platform-admin'),
    });

    expect(response.statusCode).toBe(409);
    expect(store.publishRevision).not.toHaveBeenCalled();
  });

  it('records security findings acceptance for the status worker to continue', async () => {
    const environment = {
      environmentId: 'custom',
      status: 'SECURITY_REVIEW',
      currentRevisionId: 'r-1',
    };
    const revision = {
      environmentId: 'custom',
      revisionId: 'r-1',
      status: 'SECURITY_REVIEW',
    };
    const store = {
      ...storeBase(),
      getEnvironment: vi.fn().mockResolvedValue(environment),
      getRevision: vi.fn().mockResolvedValue(revision),
      updateRevision: vi.fn().mockResolvedValue({
        ...revision,
        securityFindingsAcceptedAt: '2026-08-11T00:00:00.000Z',
        securityFindingsAcceptedBy: 'user@example.com',
      }),
    };
    const handler = createHandler({ store });

    const response = await handler({
      httpMethod: 'POST',
      path: '/environments/custom/revisions/r-1/acknowledge',
      body: '{}',
      ...claims('platform-admin'),
    });

    expect(response.statusCode).toBe(202);
    expect(JSON.parse(response.body)).toMatchObject({
      pending: true,
      revision: {
        status: 'SECURITY_REVIEW',
        securityFindingsAcceptedBy: 'user@example.com',
      },
    });
    expect(store.updateRevision).toHaveBeenCalledWith(
      'custom',
      'r-1',
      expect.objectContaining({
        securityFindingsAcceptedBy: 'user@example.com',
      }),
      { fromStatus: 'SECURITY_REVIEW' },
    );
  });

  it('accepts findings on a legacy security-only failure without rebuilding', async () => {
    const environment = {
      environmentId: 'custom',
      status: 'FAILED',
      currentRevisionId: 'r-1',
    };
    const revision = {
      environmentId: 'custom',
      revisionId: 'r-1',
      status: 'FAILED',
      imageDigest: `sha256:${'b'.repeat(64)}`,
      failure: { reason: 'critical_vulnerability_findings' },
    };
    const store = {
      ...storeBase(),
      getEnvironment: vi.fn().mockResolvedValue(environment),
      getRevision: vi.fn().mockResolvedValue(revision),
      updateRevision: vi.fn().mockResolvedValue({
        ...revision,
        status: 'SECURITY_REVIEW',
        failure: null,
        securityFindingsAcceptedBy: 'user@example.com',
      }),
      updateEnvironment: vi.fn().mockResolvedValue({
        ...environment,
        status: 'SECURITY_REVIEW',
      }),
    };
    const handler = createHandler({ store });

    const response = await handler({
      httpMethod: 'POST',
      path: '/environments/custom/revisions/r-1/acknowledge',
      body: '{}',
      ...claims('platform-admin'),
    });

    expect(response.statusCode).toBe(202);
    expect(store.updateRevision).toHaveBeenCalledWith(
      'custom',
      'r-1',
      expect.objectContaining({
        status: 'SECURITY_REVIEW',
        failure: null,
        securityFindingsAcceptedBy: 'user@example.com',
      }),
      { fromStatus: 'FAILED' },
    );
    expect(store.updateEnvironment).toHaveBeenCalledWith(
      'custom',
      { status: 'SECURITY_REVIEW' },
      {
        ifCurrentRevisionId: 'r-1',
        unlessRetired: true,
      },
    );
  });

  it('accepts findings when the status poll concurrently reopens a legacy failure', async () => {
    const environment = {
      environmentId: 'custom',
      status: 'FAILED',
      currentRevisionId: 'r-1',
    };
    const failed = {
      environmentId: 'custom',
      revisionId: 'r-1',
      status: 'FAILED',
      imageDigest: `sha256:${'b'.repeat(64)}`,
      failure: { reason: 'critical_vulnerability_findings' },
    };
    const reopened = {
      ...failed,
      status: 'SECURITY_REVIEW',
      failure: null,
    };
    const conditionalFailure = Object.assign(new Error('revision advanced'), {
      name: 'ConditionalCheckFailedException',
    });
    const store = {
      ...storeBase(),
      getEnvironment: vi.fn().mockResolvedValue(environment),
      getRevision: vi.fn().mockResolvedValueOnce(failed).mockResolvedValueOnce(reopened),
      updateRevision: vi
        .fn()
        .mockRejectedValueOnce(conditionalFailure)
        .mockResolvedValueOnce({
          ...reopened,
          securityFindingsAcceptedBy: 'user@example.com',
        }),
      updateEnvironment: vi.fn().mockResolvedValue({
        ...environment,
        status: 'SECURITY_REVIEW',
      }),
    };
    const handler = createHandler({ store });

    const response = await handler({
      httpMethod: 'POST',
      path: '/environments/custom/revisions/r-1/acknowledge',
      body: '{}',
      ...claims('platform-admin'),
    });

    expect(response.statusCode).toBe(202);
    expect(store.updateRevision).toHaveBeenNthCalledWith(
      2,
      'custom',
      'r-1',
      expect.objectContaining({
        securityFindingsAcceptedBy: 'user@example.com',
      }),
      { fromStatus: 'SECURITY_REVIEW' },
    );
  });

  it('keeps the Standard environment managed by the protected core runtime', async () => {
    const store = {
      ...storeBase(),
      getEnvironment: vi.fn().mockResolvedValue({
        environmentId: 'standard',
        status: 'PUBLISHED',
        publishedRevisionId: 'core-1',
      }),
      createRevision: vi.fn(),
    };
    const handler = createHandler({ store });

    const response = await handler({
      httpMethod: 'PUT',
      path: '/environments/standard',
      body: JSON.stringify({ baseEnvironmentId: 'standard', recipe: RECIPE }),
      ...claims('platform-admin'),
    });

    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body).error).toMatch(/protected core runtime/);
    expect(store.createRevision).not.toHaveBeenCalled();
  });

  it('rejects a base assignment that would create a dependency cycle', async () => {
    const environments = new Map([
      [
        'custom',
        {
          environmentId: 'custom',
          status: 'PUBLISHED',
          baseEnvironmentId: 'standard',
          publishedRevisionId: 'custom-1',
        },
      ],
      [
        'child',
        {
          environmentId: 'child',
          status: 'PUBLISHED',
          baseEnvironmentId: 'custom',
          publishedRevisionId: 'child-1',
        },
      ],
    ]);
    const store = {
      ...storeBase(),
      getEnvironment: vi
        .fn()
        .mockImplementation((environmentId) => environments.get(environmentId)),
      getRevision: vi.fn().mockResolvedValue({ recipe: CATALOG_RECIPE }),
      createRevision: vi.fn(),
    };
    const handler = createHandler({ store });

    const response = await handler({
      httpMethod: 'PUT',
      path: '/environments/custom',
      body: JSON.stringify({ baseEnvironmentId: 'child', recipe: CATALOG_RECIPE }),
      ...claims('platform-admin'),
    });

    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body).error).toMatch(/create a cycle/);
    expect(store.createRevision).not.toHaveBeenCalled();
  });
});

describe('default environment for new spaces', () => {
  const teamBase = {
    environmentId: 'team-base',
    name: 'Team Base',
    status: 'PUBLISHED',
    baseEnvironmentId: 'standard',
    publishedRevisionId: 'r-1',
    currentRevisionId: 'r-1',
  };
  const environments = {
    'team-base': teamBase,
    draft: { ...teamBase, environmentId: 'draft', status: 'DRAFT', publishedRevisionId: null },
    retired: { ...teamBase, environmentId: 'retired', status: 'RETIRED' },
    unverified: { ...teamBase, environmentId: 'unverified' },
    incompatible: { ...teamBase, environmentId: 'incompatible' },
    // Created before `default` was a platform path.
    default: { ...teamBase, environmentId: 'default', name: 'Default' },
  };
  // Mirrors resolvePublishedEnvironment (covered against the registry in store.test.js).
  const resolutionErrors = {
    draft: 'ENVIRONMENT_NOT_PUBLISHED',
    retired: 'ENVIRONMENT_NOT_PUBLISHED',
    unverified: 'ENVIRONMENT_REVISION_UNVERIFIED',
    incompatible: 'ENVIRONMENT_COMPATIBILITY_UNSUPPORTED',
  };

  const storeWith = (current = null) => ({
    ...storeBase(),
    getEnvironment: vi.fn(async (environmentId) => environments[environmentId] ?? null),
    resolvePublishedEnvironment: vi.fn(async (environmentId) => {
      const code = resolutionErrors[environmentId];
      if (code) throw Object.assign(new Error('Environment is not usable'), { code });
      return { environment: environments[environmentId] };
    }),
    listRevisions: vi.fn().mockResolvedValue([]),
    getRevision: vi.fn().mockResolvedValue({ revisionId: 'r-1', status: 'PUBLISHED' }),
    getDefaultEnvironment: vi.fn().mockResolvedValue(current),
    setDefaultEnvironment: vi.fn(async ({ environmentId, actor }) =>
      environmentId === 'standard'
        ? null
        : { environmentId, updatedBy: actor, updatedAt: '2026-10-23T00:00:00.000Z' },
    ),
    updateEnvironment: vi.fn(async (environmentId, patch) => ({
      ...environments[environmentId],
      ...patch,
    })),
  });

  const call = (handler, httpMethod, path, body, groups = 'platform-admin') =>
    handler({
      httpMethod,
      path,
      ...(body ? { body: JSON.stringify(body) } : {}),
      ...claims(groups),
    });

  beforeEach(() => {
    vi.stubEnv('CORE_IMAGE_URI', BASE.imageUri);
    vi.stubEnv('CORE_IMAGE_DIGEST', BASE.imageDigest);
    vi.stubEnv('CORE_RUNTIME_ARN', 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/core');
  });

  it('reports standard when no default is set', async () => {
    const response = await call(
      createHandler({ store: storeWith() }),
      'GET',
      '/environments/settings/default',
    );
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({
      environmentId: 'standard',
      updatedAt: null,
      updatedBy: null,
    });
  });

  it('sets a published environment as the default', async () => {
    const store = storeWith();
    const response = await call(createHandler({ store }), 'PUT', '/environments/settings/default', {
      environmentId: 'team-base',
    });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({
      environmentId: 'team-base',
      updatedBy: 'user@example.com',
    });
    expect(store.setDefaultEnvironment).toHaveBeenCalledWith({
      environmentId: 'team-base',
      actor: 'user@example.com',
    });
  });

  it('resets the default to standard', async () => {
    const store = storeWith({ environmentId: 'team-base' });
    const response = await call(createHandler({ store }), 'PUT', '/environments/settings/default', {
      environmentId: 'standard',
    });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).environmentId).toBe('standard');
    expect(store.setDefaultEnvironment).toHaveBeenCalledWith({
      environmentId: 'standard',
      actor: 'user@example.com',
    });
  });

  it.each([
    ['draft', 'ENVIRONMENT_NOT_PUBLISHED'],
    ['retired', 'ENVIRONMENT_NOT_PUBLISHED'],
    ['unverified', 'ENVIRONMENT_REVISION_UNVERIFIED'],
    ['incompatible', 'ENVIRONMENT_COMPATIBILITY_UNSUPPORTED'],
  ])('refuses a %s environment as the default', async (environmentId, code) => {
    const store = storeWith();
    const response = await call(createHandler({ store }), 'PUT', '/environments/settings/default', {
      environmentId,
    });
    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body).code).toBe(code);
    expect(store.resolvePublishedEnvironment).toHaveBeenCalledWith(environmentId);
    expect(store.setDefaultEnvironment).not.toHaveBeenCalled();
  });

  it('refuses a missing environment as the default', async () => {
    const store = storeWith();
    const response = await call(createHandler({ store }), 'PUT', '/environments/settings/default', {
      environmentId: 'missing',
    });
    expect(response.statusCode).toBe(404);
    expect(store.setDefaultEnvironment).not.toHaveBeenCalled();
  });

  it('keeps an existing environment with the id default reachable', async () => {
    const store = storeWith();
    const response = await call(createHandler({ store }), 'GET', '/environments/default');
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).environment.environmentId).toBe('default');
    expect(store.getDefaultEnvironment).not.toHaveBeenCalled();
  });

  it('requires an environmentId', async () => {
    const response = await call(
      createHandler({ store: storeWith() }),
      'PUT',
      '/environments/settings/default',
      {},
    );
    expect(response.statusCode).toBe(400);
  });

  it.each(['GET', 'PUT'])('is platform-admin only (%s)', async (method) => {
    const store = storeWith();
    const response = await call(
      createHandler({ store }),
      method,
      '/environments/settings/default',
      { environmentId: 'team-base' },
      'member',
    );
    expect(response.statusCode).toBe(403);
    expect(store.setDefaultEnvironment).not.toHaveBeenCalled();
  });

  it('reserves the settings id for new environments', async () => {
    const store = { ...storeWith(), createEnvironment: vi.fn() };
    const response = await call(createHandler({ store }), 'POST', '/environments', {
      name: 'Settings',
      environmentId: 'settings',
    });
    expect(response.statusCode).toBe(400);
    expect(store.createEnvironment).not.toHaveBeenCalled();
  });

  it('will not retire the default environment', async () => {
    const store = storeWith({ environmentId: 'team-base' });
    const response = await call(createHandler({ store }), 'POST', '/environments/team-base/retire');
    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body).code).toBe('DEFAULT_ENVIRONMENT');
    expect(store.updateEnvironment).not.toHaveBeenCalled();
  });

  it('retires an environment that is not the default', async () => {
    const store = storeWith({ environmentId: 'other' });
    const response = await call(createHandler({ store }), 'POST', '/environments/team-base/retire');
    expect(response.statusCode).toBe(200);
    expect(store.updateEnvironment).toHaveBeenCalledWith(
      'team-base',
      expect.objectContaining({ status: 'RETIRED' }),
    );
  });
});

describe('scheduled refresh', () => {
  const STANDARD_ENVIRONMENT = {
    environmentId: 'standard',
    name: 'Standard Node/Python',
    status: 'PUBLISHED',
    currentRevisionId: 'core-1',
    publishedRevisionId: 'core-1',
    baseEnvironmentId: null,
  };
  const STANDARD_REVISION = {
    environmentId: 'standard',
    revisionId: 'core-1',
    status: 'PUBLISHED',
    createdBy: 'platform',
    recipe: { ...RECIPE, base: { ...BASE, environmentId: 'core' } },
  };

  beforeEach(() => {
    vi.stubEnv('CORE_IMAGE_URI', BASE.imageUri);
    vi.stubEnv('CORE_IMAGE_DIGEST', `sha256:${'c'.repeat(64)}`);
    vi.stubEnv('CORE_RUNTIME_ARN', 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/core');
    vi.stubEnv('CORE_IMAGE_URI_AMD64', BASE.imageUri);
    vi.stubEnv('CORE_IMAGE_DIGEST_AMD64', `sha256:${'d'.repeat(64)}`);
    vi.stubEnv('BUILD_CONTEXT_BUCKET', 'contexts');
    vi.stubEnv('ENVIRONMENT_CODEBUILD_PROJECT', 'environment-build');
    vi.stubEnv('MANAGED_ENVIRONMENT_REFRESH_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const refreshStore = (overrides = {}) => ({
    ...storeBase(),
    listRevisionsByStatus: vi.fn().mockResolvedValue([]),
    getRefreshSettings: vi.fn().mockResolvedValue(null),
    saveRefreshSettings: vi.fn(async ({ settings, nextRunAt, actor }) => ({
      ...settings,
      nextRunAt,
      updatedBy: actor,
    })),
    ...overrides,
  });

  it('is off unless the deployment enables it', async () => {
    vi.stubEnv('MANAGED_ENVIRONMENT_REFRESH_ENABLED', 'false');
    const store = refreshStore();
    const handler = createHandler({ store });

    expect(await handler({ action: 'refresh' })).toEqual({ enabled: false });
    expect(store.getRefreshSettings).not.toHaveBeenCalled();
    const response = await handler({
      httpMethod: 'GET',
      path: '/environments/settings/refresh',
      ...claims('platform-admin'),
    });
    expect(response.statusCode).toBe(404);
    expect(JSON.parse(response.body).code).toBe('REFRESH_DISABLED');
    const capabilities = await handler({
      httpMethod: 'GET',
      path: '/environments/capabilities',
      ...claims(),
    });
    expect(JSON.parse(capabilities.body).refresh).toBe(false);
  });

  it('saves the settings and schedules the next run', async () => {
    const store = refreshStore();
    const handler = createHandler({ store });

    const response = await handler({
      httpMethod: 'PUT',
      path: '/environments/settings/refresh',
      body: JSON.stringify({
        schedule: { frequency: 'daily', time: '03:00', timeZone: 'Europe/London' },
        publishMode: 'known-findings',
      }),
      ...claims('platform-admin'),
    });

    expect(response.statusCode).toBe(200);
    const saved = store.saveRefreshSettings.mock.calls[0][0];
    expect(saved.settings).toMatchObject({
      schedule: { frequency: 'daily', time: '03:00', timeZone: 'Europe/London' },
      publishMode: 'known-findings',
      patchStandard: true,
    });
    expect(Date.parse(saved.nextRunAt)).toBeGreaterThan(Date.now());
    expect(saved.actor).toBe('user@example.com');
  });

  it('rejects invalid settings and non-admins', async () => {
    const handler = createHandler({ store: refreshStore() });

    const invalid = await handler({
      httpMethod: 'PUT',
      path: '/environments/settings/refresh',
      body: JSON.stringify({ schedule: { frequency: 'hourly' } }),
      ...claims('platform-admin'),
    });
    expect(invalid.statusCode).toBe(400);

    const member = await handler({
      httpMethod: 'GET',
      path: '/environments/settings/refresh',
      ...claims(),
    });
    expect(member.statusCode).toBe(403);
  });

  it('records Run now without starting a build, and the next tick starts it', async () => {
    const patched = {
      environmentId: 'standard',
      revisionId: 'r-patch',
      status: 'DRAFT',
      reason: 'os-patch',
      createdBy: 'platform',
    };
    let settings = { patchStandard: true, nextRunAt: null };
    const store = refreshStore({
      getRefreshSettings: vi.fn(async () => settings),
      requestRefreshRun: vi.fn(async ({ actor }) => {
        const pendingRun = { requestedBy: actor, requestedAt: new Date().toISOString() };
        settings = { ...settings, nextRunAt: pendingRun.requestedAt, pendingRun };
        return pendingRun;
      }),
      claimRefreshRun: vi.fn(async ({ nextRunAt }) => {
        const { pendingRun } = settings;
        settings = { ...settings, nextRunAt, pendingRun: undefined };
        return { pendingRun };
      }),
      recordRefreshRun: vi.fn(),
      getEnvironment: vi.fn().mockResolvedValue(STANDARD_ENVIRONMENT),
      getRevision: vi.fn().mockResolvedValue(STANDARD_REVISION),
      listEnvironments: vi.fn().mockResolvedValue([STANDARD_ENVIRONMENT]),
      createRevision: vi.fn(async ({ recipe, flattenedRecipe }) => ({
        ...patched,
        recipe,
        flattenedRecipe,
      })),
      updateRevision: vi.fn(async (_id, _revisionId, patch) => ({ ...patched, ...patch })),
      updateEnvironment: vi.fn(async (_id, patch) => ({ ...STANDARD_ENVIRONMENT, ...patch })),
    });
    const s3Client = { send: vi.fn().mockResolvedValue({}) };
    const codebuildClient = { send: vi.fn().mockResolvedValue({ build: { id: 'b-1' } }) };
    const handler = createHandler({ store, s3Client, codebuildClient });

    const response = await handler({
      httpMethod: 'POST',
      path: '/environments/settings/refresh/run',
      body: '{}',
      ...claims('platform-admin'),
    });

    expect(response.statusCode).toBe(202);
    expect(JSON.parse(response.body).pendingRun).toMatchObject({
      requestedBy: 'user@example.com',
    });
    expect(codebuildClient.send).not.toHaveBeenCalled();
    expect(store.createRevision).not.toHaveBeenCalled();

    const { run } = await handler({ action: 'refresh' });
    expect(run).toMatchObject({
      trigger: 'manual',
      requestedBy: 'user@example.com',
      started: [{ environmentId: 'standard', reason: 'os-patch' }],
    });
    const created = store.createRevision.mock.calls[0][0];
    expect(created).toMatchObject({
      reason: 'os-patch',
      createdBy: 'platform',
      attributes: {
        coreImageDigest: `sha256:${'c'.repeat(64)}`,
        amd64Image: { imageDigest: `sha256:${'d'.repeat(64)}` },
      },
    });
    expect(created.recipe).toMatchObject({
      osUpdates: true,
      base: { environmentId: 'core', imageDigest: `sha256:${'c'.repeat(64)}` },
    });
    expect(created.flattenedRecipe.osUpdates).toBe(true);
    // Base tools come from the template, not the stored recipe (Node 24.15.0
    // here), so verification checks what the deployed core ships.
    expect(created.recipe.tools.node.version).not.toBe('24.15.0');
    // The generated Dockerfile applies the OS updates on the deployed core.
    const queued = store.updateRevision.mock.calls[0][2];
    expect(queued.generatedDockerfile).toContain(`FROM ${BASE.imageUri}@sha256:${'c'.repeat(64)}`);
    expect(queued.generatedDockerfile).toContain('apt-get upgrade -y');
    expect(store.recordRefreshRun).toHaveBeenCalled();
  });

  it('keeps a requested run due when the settings are saved', async () => {
    const pendingRun = {
      requestedBy: 'admin@example.com',
      requestedAt: '2026-11-27T12:00:00.000Z',
    };
    const store = refreshStore({
      getRefreshSettings: vi
        .fn()
        .mockResolvedValue({ nextRunAt: pendingRun.requestedAt, pendingRun }),
    });
    const handler = createHandler({ store });

    await handler({
      httpMethod: 'PUT',
      path: '/environments/settings/refresh',
      body: JSON.stringify({ schedule: { frequency: 'weekly' } }),
      ...claims('platform-admin'),
    });

    expect(store.saveRefreshSettings.mock.calls[0][0].nextRunAt).toBe(pendingRun.requestedAt);
  });

  describe('Apply OS updates', () => {
    const standard = {
      environmentId: 'standard',
      status: 'PUBLISHED',
      publishedRevisionId: 'core-1',
      currentRevisionId: 'core-1',
    };
    const standardRevision = {
      ...BASE,
      environmentId: 'standard',
      status: 'PUBLISHED',
      recipe: CATALOG_RECIPE,
      flattenedRecipe: CATALOG_RECIPE,
    };
    const team = {
      environmentId: 'team',
      status: 'PUBLISHED',
      baseEnvironmentId: 'standard',
      publishedRevisionId: 'r-1',
      currentRevisionId: 'r-1',
    };
    const teamRevision = {
      environmentId: 'team',
      revisionId: 'r-1',
      status: 'PUBLISHED',
      recipe: { ...CATALOG_RECIPE, osUpdates: true },
    };
    const rebuildStore = () => ({
      ...storeBase(),
      getEnvironment: vi.fn(async (id) => (id === 'standard' ? standard : team)),
      getRevision: vi.fn(async (id) => (id === 'standard' ? standardRevision : teamRevision)),
      createRevision: vi.fn(async (input) => input),
      createEnvironment: vi.fn(),
    });

    it('is refused on a new environment when the refresh is off', async () => {
      vi.stubEnv('MANAGED_ENVIRONMENT_REFRESH_ENABLED', 'false');
      const store = rebuildStore();
      const handler = createHandler({ store });

      const response = await handler({
        httpMethod: 'POST',
        path: '/environments',
        body: JSON.stringify({ name: 'Team', recipe: { ...CATALOG_RECIPE, osUpdates: true } }),
        ...claims('platform-admin'),
      });

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).code).toBe('OS_UPDATES_REQUIRE_REFRESH');
      expect(store.createEnvironment).not.toHaveBeenCalled();
    });

    it('is left out of a rebuild when the refresh is off, and kept when it is on', async () => {
      vi.stubEnv('MANAGED_ENVIRONMENT_REFRESH_ENABLED', 'false');
      const off = rebuildStore();
      await cloneOnLatestBase({ store: off, environment: team, actor: 'platform' });
      const offInput = off.createRevision.mock.calls[0][0];
      expect(offInput.recipe).not.toHaveProperty('osUpdates');
      expect(offInput.flattenedRecipe).not.toHaveProperty('osUpdates');

      vi.stubEnv('MANAGED_ENVIRONMENT_REFRESH_ENABLED', 'true');
      const on = rebuildStore();
      await cloneOnLatestBase({ store: on, environment: team, actor: 'platform' });
      expect(on.createRevision.mock.calls[0][0].recipe.osUpdates).toBe(true);
    });
  });

  it('patches Standard over a staged core update whose image scan cannot run', async () => {
    const staged = {
      environmentId: 'standard',
      revisionId: 'core-1-cccccccccccc',
      status: 'READY',
      createdBy: 'platform',
      reason: 'core-update',
      scanFindings: null,
    };
    const patched = {
      environmentId: 'standard',
      revisionId: 'r-patch',
      status: 'DRAFT',
      reason: 'os-patch',
      createdBy: 'platform',
    };
    const environment = { ...STANDARD_ENVIRONMENT, currentRevisionId: staged.revisionId };
    const store = refreshStore({
      getRefreshSettings: vi.fn().mockResolvedValue({
        publishMode: 'clean',
        patchStandard: true,
        updatedAt: '2026-11-29T12:00:00.000Z',
        nextRunAt: '2026-11-30T03:00:00.000Z',
      }),
      claimRefreshRun: vi.fn().mockResolvedValue({ pendingRun: null }),
      recordRefreshRun: vi.fn(),
      listRevisionsByStatus: vi.fn(async (status) => (status === 'READY' ? [staged] : [])),
      getEnvironment: vi.fn().mockResolvedValue(environment),
      getRevision: vi.fn(async (_id, revisionId) =>
        revisionId === staged.revisionId ? staged : STANDARD_REVISION,
      ),
      listEnvironments: vi.fn().mockResolvedValue([environment]),
      publishRevision: vi.fn(),
      createRevision: vi.fn(async ({ recipe, flattenedRecipe }) => ({
        ...patched,
        recipe,
        flattenedRecipe,
      })),
      updateRevision: vi.fn(async (_id, _revisionId, patch) => ({ ...patched, ...patch })),
      updateEnvironment: vi.fn(async (_id, patch) => ({ ...environment, ...patch })),
    });
    store.stageCoreRevision.mockResolvedValue(staged);
    const ecrClient = {
      send: vi.fn().mockResolvedValue({
        imageScanStatus: { status: 'UNSUPPORTED_IMAGE', description: 'unsupported' },
      }),
    };
    const s3Client = { send: vi.fn().mockResolvedValue({}) };
    const codebuildClient = { send: vi.fn().mockResolvedValue({ build: { id: 'b-1' } }) };
    const handler = createHandler({ store, ecrClient, s3Client, codebuildClient });

    const { run, published } = await handler({ action: 'refresh' });

    expect(published).toEqual([]);
    expect(store.publishRevision).not.toHaveBeenCalled();
    expect(run.started).toEqual([expect.objectContaining({ environmentId: 'standard' })]);
    // A scan that cannot run is not stored: the UI would show it as passed.
    for (const [input] of store.stageCoreRevision.mock.calls) {
      expect(input.coreScanFindings).toBeNull();
    }
  });

  it('reads the core scan again for a staged core update that has none', async () => {
    const staged = {
      environmentId: 'standard',
      revisionId: 'core-1-cccccccccccc',
      status: 'READY',
      createdBy: 'platform',
      reason: 'core-update',
      scanFindings: null,
    };
    const store = refreshStore({
      getRefreshSettings: vi.fn().mockResolvedValue({
        publishMode: 'clean',
        updatedAt: '2026-11-29T12:00:00.000Z',
        nextRunAt: null,
      }),
      listRevisionsByStatus: vi.fn().mockResolvedValue([staged]),
      getEnvironment: vi.fn().mockResolvedValue({
        ...STANDARD_ENVIRONMENT,
        currentRevisionId: staged.revisionId,
      }),
      getRevision: vi.fn().mockResolvedValue(staged),
      listEnvironments: vi.fn().mockResolvedValue([]),
      publishRevision: vi.fn(),
      recordRefreshRun: vi.fn(),
    });
    store.stageCoreRevision.mockResolvedValue(staged);
    const ecrClient = { send: vi.fn().mockRejectedValue(new Error('scan not ready')) };
    const handler = createHandler({ store, ecrClient });

    const result = await handler({ action: 'refresh' });

    expect(result.published).toEqual([]);
    // Once when the service starts, once more for the pending scan.
    expect(store.stageCoreRevision).toHaveBeenCalledTimes(2);
    expect(store.publishRevision).not.toHaveBeenCalled();
  });

  it('runs the refresh tick when the deployment enables it', async () => {
    const store = refreshStore({
      getEnvironment: vi.fn().mockResolvedValue(STANDARD_ENVIRONMENT),
      listEnvironments: vi.fn().mockResolvedValue([]),
    });
    const handler = createHandler({ store });

    expect(await handler({ action: 'refresh' })).toMatchObject({
      enabled: true,
      deployment: null,
      run: null,
    });
  });

  describe('a core update waiting for review', () => {
    const staged = {
      environmentId: 'standard',
      revisionId: 'core-1-cccccccccccc',
      status: 'READY',
      createdBy: 'platform',
      reason: 'core-update',
      scanFindings: {
        status: 'ACTIVE',
        settled: true,
        severityCounts: { HIGH: 1 },
        findings: [{ id: 'CVE-7', packageName: 'curl', severity: 'HIGH' }],
        findingsTruncated: false,
      },
    };
    const stagedStore = () => {
      let current = staged;
      return refreshStore({
        getRefreshSettings: vi.fn().mockResolvedValue({
          publishMode: 'known-findings',
          updatedAt: '2026-11-29T12:00:00.000Z',
          nextRunAt: null,
        }),
        listRevisionsByStatus: vi.fn(async (status) =>
          current.status === status ? [current] : [],
        ),
        getEnvironment: vi.fn().mockResolvedValue({
          ...STANDARD_ENVIRONMENT,
          currentRevisionId: staged.revisionId,
          publishedRevisionId: 'core-1',
        }),
        getRevision: vi.fn(async (_id, revisionId) =>
          revisionId === staged.revisionId ? current : STANDARD_REVISION,
        ),
        listEnvironments: vi.fn().mockResolvedValue([]),
        publishRevision: vi.fn(),
        updateRevision: vi.fn(async (_id, _revisionId, patch) => {
          current = { ...current, ...patch };
          return current;
        }),
        updateEnvironment: vi.fn(async (_id, patch) => ({ ...STANDARD_ENVIRONMENT, ...patch })),
        recordRefreshRun: vi.fn(),
      });
    };

    it('is announced by the refresh tick', async () => {
      const store = stagedStore();
      store.stageCoreRevision.mockResolvedValue(staged);
      const notify = vi.fn().mockResolvedValue(true);
      const handler = createHandler({ store, notify });

      const result = await handler({ action: 'refresh' });

      expect(result.reviewNotified).toEqual([
        { environmentId: 'standard', revisionId: staged.revisionId },
      ]);
      expect(notify).toHaveBeenCalledWith(
        'environment.review_needed',
        expect.objectContaining({ revisionId: staged.revisionId, reason: 'core-update' }),
      );
      // Held in the check stage, where the acknowledge API accepts it.
      expect(store.updateRevision).toHaveBeenCalledWith(
        'standard',
        staged.revisionId,
        { status: 'SECURITY_REVIEW' },
        { fromStatus: 'READY' },
      );
      expect(store.updateEnvironment).toHaveBeenCalledWith(
        'standard',
        { status: 'SECURITY_REVIEW' },
        { ifCurrentRevisionId: staged.revisionId, unlessRetired: true },
      );
      expect(store.publishRevision).not.toHaveBeenCalled();
    });

    it('stays an administrator decision, unannounced, with the refresh off', async () => {
      vi.stubEnv('MANAGED_ENVIRONMENT_REFRESH_ENABLED', 'false');
      const store = stagedStore();
      const notify = vi.fn().mockResolvedValue(true);
      const handler = createHandler({ store, notify });

      expect(await handler({ action: 'refresh' })).toEqual({ enabled: false });
      expect(notify).not.toHaveBeenCalled();
      expect(store.updateRevision).not.toHaveBeenCalled();
      expect(store.updateEnvironment).not.toHaveBeenCalled();
      expect(store.publishRevision).not.toHaveBeenCalled();
      expect(store.recordRefreshRun).not.toHaveBeenCalled();
    });
  });

  it('turns Auto rebuild on and off without a new revision', async () => {
    const environment = {
      environmentId: 'custom',
      status: 'PUBLISHED',
      baseEnvironmentId: 'standard',
    };
    const store = refreshStore({
      getEnvironment: vi.fn(async (id) => (id === 'standard' ? STANDARD_ENVIRONMENT : environment)),
      updateEnvironment: vi.fn(async (_id, patch) => ({ ...environment, ...patch })),
      createRevision: vi.fn(),
    });
    const handler = createHandler({ store });
    const put = (path, body) =>
      handler({
        httpMethod: 'PUT',
        path,
        body: JSON.stringify(body),
        ...claims('platform-admin'),
      });

    const off = await put('/environments/custom/auto-rebuild', { enabled: false });
    expect(off.statusCode).toBe(200);
    expect(JSON.parse(off.body).autoRebuild).toBe(false);
    expect(store.updateEnvironment).toHaveBeenCalledWith('custom', { autoRebuild: false });
    expect(store.createRevision).not.toHaveBeenCalled();

    expect((await put('/environments/custom/auto-rebuild', { enabled: 'no' })).statusCode).toBe(
      400,
    );
    expect((await put('/environments/standard/auto-rebuild', { enabled: true })).statusCode).toBe(
      409,
    );
  });
});
