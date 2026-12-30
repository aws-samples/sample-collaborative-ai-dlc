// The scheduled refresh through the control Lambda: the admin API that owns
// the Scheduler schedule, Run now, the scheduled invocation, and the shared
// rebuild path behind the manual rebuild route.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StartBuildCommand } from '@aws-sdk/client-codebuild';
import { UpdateScheduleCommand } from '@aws-sdk/client-scheduler';
import { createHandler } from '../index.js';
import { requestRevisionId } from '../rebuild.js';

vi.mock('@aws-sdk/client-ecr', async (importOriginal) => ({
  ...(await importOriginal()),
  ECRClient: class {
    send = async () => ({});
  },
}));

const CORE_DIGEST = `sha256:${'a'.repeat(64)}`;
const CATALOG_RECIPE = {
  schemaVersion: 2,
  base: {
    environmentId: 'standard',
    revisionId: 'core-1',
    imageUri: '111111111111.dkr.ecr.eu-west-1.amazonaws.com/core',
    imageDigest: CORE_DIGEST,
  },
  toolVersionIds: [],
  tools: [],
  resolvedTools: [],
  aptPackages: [],
  environmentVariables: {},
  buildCommands: [],
};

const claims = (groups) => ({
  requestContext: {
    authorizer: {
      claims: { sub: 'user-1', email: 'admin@example.com', 'cognito:groups': groups },
    },
  },
});
const admin = claims('platform-admin');

// An in-memory registry with Standard and one environment, `go`, built on it.
const createStore = ({ osUpdates = true, settings = null } = {}) => {
  const environments = new Map([
    [
      'standard',
      {
        environmentId: 'standard',
        status: 'PUBLISHED',
        baseEnvironmentId: null,
        currentRevisionId: 'core-1',
        publishedRevisionId: 'core-1',
      },
    ],
    [
      'go',
      {
        environmentId: 'go',
        status: 'PUBLISHED',
        baseEnvironmentId: 'standard',
        currentRevisionId: 'r-go-1',
        publishedRevisionId: 'r-go-1',
      },
    ],
  ]);
  const revisions = new Map([
    [
      'standard|core-1',
      {
        environmentId: 'standard',
        revisionId: 'core-1',
        status: 'PUBLISHED',
        imageUri: CATALOG_RECIPE.base.imageUri,
        imageDigest: CORE_DIGEST,
        recipe: { schemaVersion: 1 },
      },
    ],
    [
      'go|r-go-1',
      {
        environmentId: 'go',
        revisionId: 'r-go-1',
        status: 'PUBLISHED',
        recipe: { ...CATALOG_RECIPE, ...(osUpdates ? { osUpdates: true } : {}) },
        flattenedRecipe: CATALOG_RECIPE,
      },
    ],
  ]);
  let refresh = settings;
  const lookups = new Map();
  const store = {
    seedSystemEnvironments: vi.fn(),
    stageCoreRevision: vi.fn(),
    reconcileBaseUpdates: vi.fn(),
    listEnvironments: vi.fn(async () => [...environments.values()]),
    getEnvironment: vi.fn(async (id) => environments.get(id) ?? null),
    getRevision: vi.fn(async (id, revisionId) => revisions.get(`${id}|${revisionId}`) ?? null),
    createRevision: vi.fn(async ({ environment, recipe, revisionId, requestId, attributes }) => {
      const revision = {
        ...attributes,
        environmentId: environment.environmentId,
        revisionId,
        requestId,
        status: 'DRAFT',
        recipe,
        flattenedRecipe: recipe,
      };
      revisions.set(`${environment.environmentId}|${revisionId}`, revision);
      environments.set(environment.environmentId, {
        ...environments.get(environment.environmentId),
        currentRevisionId: revisionId,
        status: 'DRAFT',
      });
      return revision;
    }),
    updateRevision: vi.fn(async (id, revisionId, patch) => {
      const next = { ...revisions.get(`${id}|${revisionId}`), ...patch };
      revisions.set(`${id}|${revisionId}`, next);
      return next;
    }),
    updateEnvironment: vi.fn(async (id, patch) => {
      environments.set(id, { ...environments.get(id), ...patch });
      return environments.get(id);
    }),
    getRefreshSettings: vi.fn(async () => refresh),
    saveRefreshSettings: vi.fn(async ({ settings: saved, actor }) => {
      refresh = { ...refresh, ...saved, updatedBy: actor };
      return refresh;
    }),
    recordRefreshRun: vi.fn(async (run) => {
      refresh = { ...refresh, lastRun: run };
    }),
    getLookup: vi.fn(async (kind, id) => lookups.get(`${kind}#${id}`) ?? null),
    putLookup: vi.fn(async (kind, id, environmentId, revisionId) => {
      lookups.set(`${kind}#${id}`, { environmentId, revisionId });
    }),
  };
  return { store, revisions };
};

const clients = () => ({
  s3Client: { send: vi.fn().mockResolvedValue({}) },
  codebuildClient: {
    send: vi.fn().mockImplementation(async (command) => ({
      build: { id: `build-${command.input.idempotencyToken}`, logs: { deepLink: 'https://l' } },
    })),
  },
  schedulerClient: { send: vi.fn().mockResolvedValue({}) },
});

describe('the scheduled refresh', () => {
  beforeEach(() => {
    vi.stubEnv('CORE_IMAGE_URI', CATALOG_RECIPE.base.imageUri);
    vi.stubEnv('CORE_IMAGE_DIGEST', CORE_DIGEST);
    vi.stubEnv('CORE_RUNTIME_ARN', 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/core');
    vi.stubEnv('BUILD_CONTEXT_BUCKET', 'contexts');
    vi.stubEnv('ENVIRONMENT_CODEBUILD_PROJECT', 'environment-build');
    vi.stubEnv('ENVIRONMENT_ECR_REPOSITORY_URI', '111111111111.dkr.ecr.eu-west-1.amazonaws.com/e');
    vi.stubEnv('ENVIRONMENT_ECR_REPOSITORY_NAME', 'e');
    vi.stubEnv('REFRESH_SCHEDULE_NAME', 'aidlc-environment-refresh-dev');
    vi.stubEnv('REFRESH_SCHEDULE_GROUP', 'default');
    vi.stubEnv('REFRESH_TARGET_ARN', 'arn:aws:lambda:eu-west-1:111111111111:function:control');
    vi.stubEnv('REFRESH_SCHEDULER_ROLE_ARN', 'arn:aws:iam::111111111111:role/refresh-scheduler');
  });

  it('saves settings only after the schedule carries them', async () => {
    const { store } = createStore();
    const deps = clients();
    const handler = createHandler({ store, ...deps });

    const response = await handler({
      httpMethod: 'PUT',
      path: '/environments/settings/refresh',
      body: JSON.stringify({
        enabled: true,
        frequency: 'daily',
        time: '02:15',
        timeZone: 'Europe/London',
      }),
      ...admin,
    });

    expect(response.statusCode).toBe(200);
    const [command] = deps.schedulerClient.send.mock.calls[0];
    expect(command).toBeInstanceOf(UpdateScheduleCommand);
    expect(command.input).toMatchObject({
      Name: 'aidlc-environment-refresh-dev',
      ScheduleExpression: 'cron(15 2 * * ? *)',
      ScheduleExpressionTimezone: 'Europe/London',
      State: 'ENABLED',
      Target: {
        Arn: 'arn:aws:lambda:eu-west-1:111111111111:function:control',
        RoleArn: 'arn:aws:iam::111111111111:role/refresh-scheduler',
      },
    });
    expect(JSON.parse(response.body)).toMatchObject({
      enabled: true,
      frequency: 'daily',
      time: '02:15',
      timeZone: 'Europe/London',
      updatedBy: 'admin@example.com',
    });
  });

  it('keeps the saved settings when the schedule cannot be changed', async () => {
    const { store } = createStore();
    const deps = clients();
    deps.schedulerClient.send.mockRejectedValue(
      Object.assign(new Error('denied'), { name: 'AccessDeniedException' }),
    );
    const handler = createHandler({ store, ...deps });

    const response = await handler({
      httpMethod: 'PUT',
      path: '/environments/settings/refresh',
      body: JSON.stringify({ enabled: true }),
      ...admin,
    });

    expect(response.statusCode).toBe(502);
    expect(store.saveRefreshSettings).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', '/environments/settings/refresh'],
    ['PUT', '/environments/settings/refresh'],
    ['POST', '/environments/settings/refresh/run'],
  ])('refuses %s %s to a member', async (httpMethod, path) => {
    const { store } = createStore();
    const deps = clients();
    const handler = createHandler({ store, ...deps });

    const response = await handler({ httpMethod, path, body: '{}', ...claims('member') });

    expect(response.statusCode).toBe(403);
    expect(deps.schedulerClient.send).not.toHaveBeenCalled();
    expect(deps.codebuildClient.send).not.toHaveBeenCalled();
  });

  it('refuses invalid settings', async () => {
    const { store } = createStore();
    const handler = createHandler({ store, ...clients() });

    const response = await handler({
      httpMethod: 'PUT',
      path: '/environments/settings/refresh',
      body: JSON.stringify({ timeZone: 'BST' }),
      ...admin,
    });

    expect(response.statusCode).toBe(400);
  });

  it('builds Standard and opted-in environments straight away on Run now', async () => {
    const { store, revisions } = createStore();
    const deps = clients();
    const handler = createHandler({ store, ...deps });

    const response = await handler({
      httpMethod: 'POST',
      path: '/environments/settings/refresh/run',
      body: '{}',
      ...admin,
    });

    expect(response.statusCode).toBe(202);
    const run = JSON.parse(response.body);
    expect(run).toMatchObject({ trigger: 'manual', requestedBy: 'admin@example.com' });
    expect(run.targets.map(({ environmentId, outcome }) => [environmentId, outcome])).toEqual([
      ['standard', 'started'],
      ['go', 'started'],
    ]);
    const standard = revisions.get(`standard|${run.targets[0].revisionId}`);
    expect(standard).toMatchObject({
      status: 'BUILDING',
      coreImageDigest: CORE_DIGEST,
      recipe: { osUpdates: true, base: { environmentId: 'core', imageDigest: CORE_DIGEST } },
    });
    expect(revisions.get(`go|${run.targets[1].revisionId}`)).toMatchObject({
      status: 'BUILDING',
      recipe: { osUpdates: true },
    });
    expect(store.recordRefreshRun).toHaveBeenCalledWith(run);
  });

  it('submits a scheduled occurrence once, however often it is delivered', async () => {
    const { store } = createStore({ settings: { enabled: true, patchStandard: false } });
    const deps = clients();
    const handler = createHandler({ store, ...deps });
    const event = { action: 'refresh', trigger: 'schedule', scheduledAt: '2026-12-16T03:00:00Z' };

    const first = await handler(event);
    const retry = await handler(event);

    const revisionId = requestRevisionId('go', 'schedule:2026-12-16T03:00:00Z');
    expect(first.targets).toEqual([
      expect.objectContaining({ environmentId: 'go', outcome: 'started', revisionId }),
    ]);
    expect(retry.targets).toEqual([
      expect.objectContaining({ environmentId: 'go', outcome: 'reused', revisionId }),
    ]);
    const builds = deps.codebuildClient.send.mock.calls.map(([command]) => command);
    expect(builds).toHaveLength(1);
    expect(builds[0]).toBeInstanceOf(StartBuildCommand);
    expect(builds[0].input.idempotencyToken).toBe(revisionId);
  });

  it('does nothing at a scheduled time while the refresh is disabled', async () => {
    const { store } = createStore({ settings: { enabled: false } });
    const deps = clients();
    const handler = createHandler({ store, ...deps });

    expect(
      await handler({
        action: 'refresh',
        trigger: 'schedule',
        scheduledAt: '2026-12-16T03:00:00Z',
      }),
    ).toEqual({ skipped: 'disabled' });
    expect(deps.codebuildClient.send).not.toHaveBeenCalled();
  });

  it('refuses a scheduled invocation without its occurrence time', async () => {
    const { store } = createStore({ settings: { enabled: true } });
    const deps = clients();
    const handler = createHandler({ store, ...deps });

    await expect(handler({ action: 'refresh', trigger: 'schedule' })).rejects.toThrow(
      'scheduledAt',
    );
    expect(deps.codebuildClient.send).not.toHaveBeenCalled();
  });
});

describe('a manual rebuild through the shared rebuild path', () => {
  beforeEach(() => {
    vi.stubEnv('CORE_IMAGE_URI', CATALOG_RECIPE.base.imageUri);
    vi.stubEnv('CORE_IMAGE_DIGEST', CORE_DIGEST);
    vi.stubEnv('CORE_RUNTIME_ARN', 'arn:aws:bedrock-agentcore:eu-west-1:111111111111:runtime/core');
    vi.stubEnv('BUILD_CONTEXT_BUCKET', 'contexts');
    vi.stubEnv('ENVIRONMENT_CODEBUILD_PROJECT', 'environment-build');
  });

  it('reuses the revision of a repeated request', async () => {
    const { store } = createStore();
    const deps = clients();
    const handler = createHandler({ store, ...deps });
    const event = {
      httpMethod: 'POST',
      path: '/environments/go/rebuild',
      body: JSON.stringify({ requestId: 'click-1' }),
      ...admin,
    };

    const first = JSON.parse((await handler(event)).body);
    const again = JSON.parse((await handler(event)).body);

    expect(first.revision.revisionId).toBe(requestRevisionId('go', 'click-1'));
    expect(again.revision.revisionId).toBe(first.revision.revisionId);
    expect(deps.codebuildClient.send).toHaveBeenCalledTimes(1);
  });

  it('refuses a request id that is not a short string', async () => {
    const { store } = createStore();
    const handler = createHandler({ store, ...clients() });

    const response = await handler({
      httpMethod: 'POST',
      path: '/environments/go/rebuild',
      body: JSON.stringify({ requestId: 'x'.repeat(201) }),
      ...admin,
    });

    expect(response.statusCode).toBe(400);
  });
});
