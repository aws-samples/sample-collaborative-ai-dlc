import { seedMembership } from '../../../test/seed-membership.js';
import { beforeAll, beforeEach, afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import gremlin from 'gremlin';
import { PartitionStrategy } from 'gremlin/lib/process/traversal-strategy.js';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommand,
} from '@aws-sdk/client-bedrock-agentcore';
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { BedrockClient, ListInferenceProfilesCommand } from '@aws-sdk/client-bedrock';
import { GetProductsCommand, PricingClient } from '@aws-sdk/client-pricing';
import { mockClient } from 'aws-sdk-client-mock';

const PARTITION = `t-${randomUUID()}`;
const ddbMock = mockClient(DynamoDBDocumentClient);
const lambdaMock = mockClient(LambdaClient);
const agentcoreMock = mockClient(BedrockAgentCoreClient);
const ssmMock = mockClient(SSMClient);
const bedrockMock = mockClient(BedrockClient);
const pricingMock = mockClient(PricingClient);
const parameterNotFound = () =>
  Object.assign(new Error('not found'), { name: 'ParameterNotFound' });
let credentialMetadataHandler;

let handler;
let conn;
let g;

beforeAll(async () => {
  vi.stubEnv('GREMLIN_PARTITION', PARTITION);
  vi.stubEnv('AWS_PROFILE', undefined);
  vi.stubEnv('AGENT_OUTPUTS_TABLE', 'agent-outputs-test');
  vi.stubEnv('QUESTIONS_TABLE', 'agent-questions-test');
  vi.stubEnv('V2_PROCESS_TABLE', 'process-table');
  vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', '/collab/dev');
  vi.stubEnv('AGENT_CREDENTIAL_METADATA_FUNCTION', 'credential-metadata-test');
  vi.stubEnv('AGENT_CREDENTIAL_GRANT_SECRET', 'g'.repeat(48));
  vi.stubEnv('AGENTCORE_RUNTIME_ARN', 'arn:aws:bedrock-agentcore:eu:1:runtime/test');
  ({ handler } = await import('../index.js'));

  const url = `ws://${process.env.NEPTUNE_ENDPOINT}:${process.env.GREMLIN_PORT}/gremlin`;
  conn = new gremlin.driver.DriverRemoteConnection(url);
  g = gremlin.process.AnonymousTraversalSource.traversal()
    .withRemote(conn)
    .withStrategies(
      new PartitionStrategy({
        partitionKey: '_partition',
        writePartition: PARTITION,
        readPartitions: [PARTITION],
      }),
    );
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await conn?.close();
});

beforeEach(async () => {
  ddbMock.reset();
  ddbMock.on(GetCommand).resolves({});
  lambdaMock.reset();
  agentcoreMock.reset();
  ssmMock.reset();
  ssmMock.on(GetParameterCommand).rejects(parameterNotFound());
  bedrockMock.reset();
  bedrockMock.on(ListInferenceProfilesCommand).resolves({ inferenceProfileSummaries: [] });
  pricingMock.reset();
  pricingMock.on(GetProductsCommand).resolves({ PriceList: [] });
  credentialMetadataHandler = () => ({
    ok: true,
    bindings: {
      bedrock: { provider: 'bedrock', source: 'platform' },
      kiro: { provider: 'kiro', source: 'platform' },
    },
  });
  lambdaMock.on(InvokeCommand).callsFake((input) => {
    const request = JSON.parse(Buffer.from(input.Payload).toString());
    return { Payload: Buffer.from(JSON.stringify(credentialMetadataHandler(request))) };
  });
  await g.V().drop().next();
});

const event = ({ path, projectId, taskId, sprintId, executionId, sub }) => ({
  httpMethod: 'GET',
  path,
  pathParameters: {
    ...(projectId ? { projectId } : {}),
    ...(taskId ? { taskId } : {}),
  },
  queryStringParameters: {
    ...(sprintId ? { sprintId } : {}),
    ...(executionId ? { executionId } : {}),
  },
  requestContext: { authorizer: { claims: { sub } } },
});

const seedProject = async (memberId, { executionId = `exec-${randomUUID()}` } = {}) => {
  const projectId = `p-${randomUUID()}`;
  const sprintId = `s-${randomUUID()}`;
  const executionArn = `arn:aws:ecs:eu-west-1:123456789012:task/${randomUUID()}`;
  await g.addV('Project').property('id', projectId).next();
  await g.addV('User').property('id', memberId).next();

  await seedMembership(projectId, memberId, 'owner');
  await g
    .V()
    .has('Project', 'id', projectId)
    .as('p')
    .addV('Sprint')
    .property('id', sprintId)
    .property('current_execution_id', executionId)
    .property('current_execution_arn', executionArn)
    .property('current_agent_status', 'running')
    .as('s')
    .addE('HAS_SPRINT')
    .from_('p')
    .to('s')
    .next();
  await g
    .V()
    .has('Sprint', 'id', sprintId)
    .as('s')
    .addV('Task')
    .property('id', `task-${randomUUID()}`)
    .property('title', 'Private task')
    .property('status', 'todo')
    .property('task_execution_id', executionId)
    .property('task_execution_arn', executionArn)
    .as('t')
    .addE('CONTAINS')
    .from_('s')
    .to('t')
    .next();
  return { projectId, sprintId, executionId, executionArn };
};

describe('legacy project agent history authorization', () => {
  it('rejects non-members and project/sprint scope confusion', async () => {
    const caller = `u-${randomUUID()}`;
    const own = await seedProject(caller);
    const foreign = await seedProject(`u-${randomUUID()}`);

    const denied = await handler(
      event({
        path: `/projects/${foreign.projectId}/agents/tasks`,
        projectId: foreign.projectId,
        sprintId: foreign.sprintId,
        sub: caller,
      }),
    );
    expect(denied.statusCode).toBe(403);

    const mismatched = await handler(
      event({
        path: `/projects/${own.projectId}/agents/tasks`,
        projectId: own.projectId,
        sprintId: foreign.sprintId,
        sub: caller,
      }),
    );
    expect(mismatched.statusCode).toBe(404);
  });

  it('authorizes before lazy status reconciliation can mutate a sprint', async () => {
    const caller = `u-${randomUUID()}`;
    const foreign = await seedProject(`u-${randomUUID()}`);

    const denied = await handler(
      event({
        path: `/projects/${foreign.projectId}/agents`,
        projectId: foreign.projectId,
        sprintId: foreign.sprintId,
        sub: caller,
      }),
    );
    expect(denied.statusCode).toBe(403);

    const status = await g
      .V()
      .has('Sprint', 'id', foreign.sprintId)
      .values('current_agent_status')
      .next();
    expect(status.value).toBe('running');
  });
});

describe('project agent capabilities', () => {
  it('passes the project id so AgentCore can resolve space-scoped credentials', async () => {
    const caller = `u-${randomUUID()}`;
    const { projectId } = await seedProject(caller);
    credentialMetadataHandler = (request) => ({
      ok: true,
      bindings: {
        bedrock: { provider: 'bedrock', source: request.projectId ? 'space' : 'platform' },
        kiro: { provider: 'kiro', source: request.projectId ? 'space' : 'platform' },
      },
    });
    agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
      response: {
        transformToString: async () =>
          JSON.stringify({
            ok: true,
            clis: [
              { cli: 'kiro', installed: true, authed: true, available: true },
              { cli: 'claude', installed: true, authed: true, available: true },
              { cli: 'opencode', installed: true, authed: true, available: true },
              { cli: 'codex', installed: true, authed: true, available: true },
            ],
            kiroModels: { models: [], default: null },
          }),
      },
    });

    const response = await handler(
      event({
        path: `/projects/${projectId}/agent-capabilities`,
        projectId,
        sub: caller,
      }),
    );

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({
      available: ['kiro', 'claude', 'opencode', 'codex'],
      credentialSources: { bedrock: 'space', kiro: 'space' },
    });
    const payload = JSON.parse(
      Buffer.from(
        agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)[0].args[0].input.payload,
      ).toString(),
    );
    expect(payload).toMatchObject({
      command: 'capabilities',
      projectId,
      credentialBindings: {
        bedrock: { provider: 'bedrock', source: 'space' },
        kiro: { provider: 'kiro', source: 'space' },
      },
    });
    expect(typeof payload.agentCredentialGrant).toBe('string');
  });

  it('reports admin-disabled CLIs as unavailable', async () => {
    const caller = `u-${randomUUID()}`;
    const { projectId } = await seedProject(caller);
    ssmMock
      .on(GetParameterCommand, { Name: '/collab/dev/disabled-clis' })
      .resolves({ Parameter: { Value: '["codex"]' } });
    agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
      response: {
        transformToString: async () =>
          JSON.stringify({
            ok: true,
            clis: [
              { cli: 'kiro', installed: true, authed: true, available: true },
              { cli: 'codex', installed: true, authed: true, available: true },
            ],
            kiroModels: { models: [], default: null },
          }),
      },
    });

    const response = await handler(
      event({ path: `/projects/${projectId}/agent-capabilities`, projectId, sub: caller }),
    );

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.available).toEqual(['kiro']);
    expect(body.disabledClis).toEqual(['codex']);
    expect(body.runtimeClis).toEqual([
      expect.objectContaining({ cli: 'kiro', enabled: true, available: true }),
      expect.objectContaining({ cli: 'codex', enabled: false, available: false, installed: true }),
    ]);
  });
});

// Model lists and prices come from AWS at run time; each test loads its own
// handler module so no list or price table cached by another test is in play.
describe('picker models and prices', () => {
  const PRICE_LIST = JSON.parse(
    readFileSync(
      new URL('../../shared/test/fixtures/price-list-sample.json', import.meta.url),
      'utf8',
    ),
  );
  const PRICING_PARAMETER = '/collab/dev/model-pricing';
  const model = (id) => ({ id, name: id, description: null });
  const profile = (id) => ({ inferenceProfileId: id, inferenceProfileName: id, status: 'ACTIVE' });
  let fresh;

  beforeEach(async () => {
    vi.stubEnv('BEDROCK_REGION', 'us-east-1');
    vi.resetModules();
    ({ handler: fresh } = await import('../index.js'));
  });

  const runtimeAnswers = (codexModels) =>
    agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
      response: {
        transformToString: async () =>
          JSON.stringify({
            ok: true,
            clis: [{ cli: 'codex', installed: true, authed: true, available: true }],
            kiroModels: { models: [], default: null },
            ...(codexModels ? { codexModels } : {}),
          }),
      },
    });
  const pickerModels = async () => {
    const caller = `u-${randomUUID()}`;
    const { projectId } = await seedProject(caller);
    const request = event({
      path: `/projects/${projectId}/agent-capabilities`,
      projectId,
      sub: caller,
    });
    return {
      request: { ...request, queryStringParameters: { models: '1' } },
      response: await fresh({ ...request, queryStringParameters: { models: '1' } }),
    };
  };
  const storedTable = async () => {
    const { refreshPricing, serializePriceTable } = await import('../../shared/model-pricing.js');
    return serializePriceTable(
      await refreshPricing({ getProducts: async () => PRICE_LIST, region: 'us-east-1' }),
    );
  };

  it('returns every list as read and marks only the models that have no price', async () => {
    ssmMock
      .on(GetParameterCommand, { Name: PRICING_PARAMETER })
      .resolves({ Parameter: { Value: await storedTable() } });
    // The region lists more inference profiles than one page holds.
    bedrockMock
      .on(ListInferenceProfilesCommand)
      .resolves({
        inferenceProfileSummaries: [profile('us.anthropic.claude-sonnet-4-6')],
        nextToken: 'page-2',
      })
      .on(ListInferenceProfilesCommand, { nextToken: 'page-2' })
      .resolves({ inferenceProfileSummaries: [profile('us.anthropic.claude-opus-9')] });
    runtimeAnswers({
      source: 'catalog',
      models: [model('openai.gpt-6.1-terra'), model('openai.gpt-9-unlisted')],
    });

    const { response } = await pickerModels();

    expect(response.statusCode).toBe(200);
    const { models } = JSON.parse(response.body);
    expect(models.codexSource).toBe('catalog');
    expect(models.codex).toEqual([
      model('openai.gpt-6.1-terra'),
      { ...model('openai.gpt-9-unlisted'), priced: false },
    ]);
    expect(models.claude).toEqual([
      {
        id: 'us.anthropic.claude-opus-9',
        name: 'us.anthropic.claude-opus-9',
        description: null,
        priced: false,
      },
      {
        id: 'us.anthropic.claude-sonnet-4-6',
        name: 'us.anthropic.claude-sonnet-4-6',
        description: null,
      },
    ]);
    expect(models.opencode.map((m) => [m.id, m.priced])).toEqual([
      ['amazon-bedrock/us.anthropic.claude-opus-9', false],
      ['amazon-bedrock/us.anthropic.claude-sonnet-4-6', undefined],
    ]);
  });

  it('answers with the lists and no price marks when pricing is unavailable', async () => {
    ssmMock.on(GetParameterCommand, { Name: PRICING_PARAMETER }).rejects(new Error('Throttled'));
    pricingMock.on(GetProductsCommand).rejects(new Error('Rate exceeded'));
    bedrockMock
      .on(ListInferenceProfilesCommand)
      .resolves({ inferenceProfileSummaries: [profile('us.anthropic.claude-sonnet-4-6')] });
    runtimeAnswers({ source: 'catalog', models: [model('openai.gpt-9-unlisted')] });

    const { response } = await pickerModels();

    expect(response.statusCode).toBe(200);
    const { models } = JSON.parse(response.body);
    expect(models.codex).toEqual([model('openai.gpt-9-unlisted')]);
    expect(models.claude).toEqual([
      {
        id: 'us.anthropic.claude-sonnet-4-6',
        name: 'us.anthropic.claude-sonnet-4-6',
        description: null,
      },
    ]);
    expect(ssmMock.commandCalls(PutParameterCommand)).toHaveLength(0);
  });

  it('marks every model as unpriced while no price table exists', async () => {
    runtimeAnswers({ source: 'catalog', models: [model('openai.gpt-6.1-terra')] });

    const { response } = await pickerModels();

    expect(JSON.parse(response.body).models.codex).toEqual([
      { ...model('openai.gpt-6.1-terra'), priced: false },
    ]);
  });

  it('offers no built-in Codex list after a failed catalogue lookup, then the last list read', async () => {
    runtimeAnswers({ source: 'error', models: [] });
    const first = await pickerModels();
    expect(JSON.parse(first.response.body).models).toMatchObject({
      codex: [],
      codexSource: 'error',
    });

    runtimeAnswers({ source: 'catalog', models: [model('openai.gpt-6.1-terra')] });
    expect(JSON.parse((await fresh(first.request)).body).models.codexSource).toBe('catalog');

    runtimeAnswers({ source: 'error', models: [] });
    const cached = JSON.parse((await fresh(first.request)).body).models;
    expect(cached.codexSource).toBe('cached');
    expect(cached.codex.map((m) => m.id)).toEqual(['openai.gpt-6.1-terra']);
  });

  it('does not bring back models that a later successful, empty answer removed', async () => {
    const kiroAnswers = (models) =>
      agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
        response: {
          transformToString: async () =>
            JSON.stringify({
              ok: true,
              clis: [{ cli: 'kiro', installed: true, authed: true, available: true }],
              kiroModels: { models, default: null },
              codexModels: {
                source: 'catalog',
                models: models.map((m) => model(`openai.${m.id}`)),
              },
            }),
        },
      });
    const read = async (request) => JSON.parse((await fresh(request)).body).models;

    // Successful populated list.
    kiroAnswers([{ id: 'auto', name: 'Auto' }]);
    const { request, response } = await pickerModels();
    expect(JSON.parse(response.body).models.kiro).toEqual([{ id: 'auto', name: 'Auto' }]);

    // Successful empty list.
    kiroAnswers([]);
    expect(await read(request)).toMatchObject({ kiro: [], codex: [] });

    // Failed runtime probe: the last successful answer was "no models".
    agentcoreMock.on(InvokeAgentRuntimeCommand).rejects(new Error('runtime unreachable'));
    expect(await read(request)).toMatchObject({ kiro: [], codex: [] });
  });

  it('reports the runtime lists as failed when the probe fails, and keeps the Claude list', async () => {
    bedrockMock
      .on(ListInferenceProfilesCommand)
      .resolves({ inferenceProfileSummaries: [profile('us.anthropic.claude-sonnet-4-6')] });
    agentcoreMock.on(InvokeAgentRuntimeCommand).rejects(new Error('runtime unreachable'));

    const { response } = await pickerModels();

    expect(response.statusCode).toBe(200);
    const { models } = JSON.parse(response.body);
    expect(models).toMatchObject({ codex: [], codexSource: 'error', kiro: [] });
    expect(models.sources).toEqual({
      claude: 'catalog',
      opencode: 'catalog',
      kiro: 'error',
      codex: 'error',
    });
    expect(models.claude.map((m) => m.id)).toEqual(['us.anthropic.claude-sonnet-4-6']);
  });

  it('answers with an empty Claude list when the profile lookup fails', async () => {
    bedrockMock.on(ListInferenceProfilesCommand).rejects(new Error('ThrottlingException'));
    runtimeAnswers({ source: 'catalog', models: [model('openai.gpt-6.1-terra')] });

    const { response } = await pickerModels();

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).models).toMatchObject({ claude: [], opencode: [] });
  });

  it('rebuilds the price table from the Price List on the scheduled event', async () => {
    pricingMock
      .on(GetProductsCommand)
      .resolves({ PriceList: [] })
      .on(GetProductsCommand, {
        Filters: [
          { Type: 'TERM_MATCH', Field: 'provider', Value: 'Anthropic' },
          { Type: 'TERM_MATCH', Field: 'regionCode', Value: 'us-east-1' },
          { Type: 'TERM_MATCH', Field: 'feature', Value: 'On-demand Inference' },
        ],
      })
      .resolves({
        PriceList: PRICE_LIST.filter((row) => row.product.attributes.provider === 'Anthropic').map(
          // The SDK returns lazy JSON String objects.
          (row) => new String(JSON.stringify(row)),
        ),
        NextToken: 'more',
      })
      .on(GetProductsCommand, { NextToken: 'more' })
      .resolves({ PriceList: [] })
      .on(GetProductsCommand, {
        Filters: [
          { Type: 'TERM_MATCH', Field: 'provider', Value: 'OpenAI' },
          { Type: 'TERM_MATCH', Field: 'regionCode', Value: 'us-east-1' },
          { Type: 'TERM_MATCH', Field: 'feature', Value: 'On-demand Inference' },
        ],
      })
      .resolves({
        PriceList: PRICE_LIST.filter((row) => row.product.attributes.provider === 'OpenAI'),
      });
    ssmMock.on(PutParameterCommand).resolves({});

    const result = await fresh({ action: 'refresh-model-pricing' });

    expect(result).toEqual({ refreshed: true });
    for (const call of pricingMock.commandCalls(GetProductsCommand)) {
      expect(call.args[0].input.ServiceCode).toBe('AmazonBedrockFoundationModels');
    }
    const [put] = ssmMock.commandCalls(PutParameterCommand);
    expect(put.args[0].input).toMatchObject({
      Name: PRICING_PARAMETER,
      Type: 'String',
      Tier: 'Intelligent-Tiering',
      Overwrite: true,
    });
    const { parsePriceTable } = await import('../../shared/model-pricing.js');
    const written = parsePriceTable(put.args[0].input.Value);
    expect(written.region).toBe('us-east-1');
    expect(written.prices).toEqual(parsePriceTable(await storedTable()).prices);
    expect(put.args[0].input.Value.length).toBeLessThan(4096);
  });

  it.each([
    ['is throttled', () => pricingMock.on(GetProductsCommand).rejects(new Error('Rate exceeded'))],
    [
      'fails on a later page',
      () =>
        pricingMock
          .on(GetProductsCommand)
          .resolves({ PriceList: PRICE_LIST, NextToken: 'more' })
          .on(GetProductsCommand, { NextToken: 'more' })
          .rejects(new Error('Rate exceeded')),
    ],
    ['returns no product', () => pricingMock.on(GetProductsCommand).resolves({ PriceList: [] })],
  ])('leaves the stored table alone when the Price List %s', async (_label, arrange) => {
    arrange();

    expect(await fresh({ action: 'refresh-model-pricing' })).toEqual({ refreshed: false });
    expect(ssmMock.commandCalls(PutParameterCommand)).toHaveLength(0);
  });
});

// A capability discovery is stored once per set of inputs and read back from
// the process table (capabilities-store.js). Each test loads its own handler,
// as a new container would, over one in-memory copy of that table's records.
describe('stored capability discoveries', () => {
  const FUNCTION = 'agents-test';
  const HOUR = 60 * 60 * 1000;
  const model = (id) => ({ id, name: id, description: null });
  const profile = (id) => ({ inferenceProfileId: id, inferenceProfileName: id, status: 'ACTIVE' });
  let fresh;
  let records;
  let refreshEvents;
  let keyRevisions;

  const loadHandler = async () => {
    vi.resetModules();
    ({ handler: fresh } = await import('../index.js'));
  };
  // A CLI named by a string is installed and has a credential.
  const runtimeAnswers = (
    clis,
    codexModels = { source: 'catalog', models: [] },
    kiroModels = { models: [], default: null, source: 'catalog' },
  ) =>
    agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
      response: {
        transformToString: async () =>
          JSON.stringify({
            ok: true,
            clis: clis.map((cli) =>
              typeof cli === 'string'
                ? { cli, installed: true, authed: true, available: true }
                : cli,
            ),
            kiroModels,
            codexModels,
          }),
      },
    });
  // What a runtime reports for a CLI whose `--version` check did not finish.
  const checkFailed = (cli) => ({
    cli,
    installed: false,
    authed: true,
    available: false,
    checkFailed: true,
  });
  // The requests the metadata broker got for effective credentials.
  const brokerRequests = () =>
    lambdaMock
      .commandCalls(InvokeCommand)
      .map((call) => call.args[0].input)
      .filter((input) => input.InvocationType !== 'Event')
      .map((input) => JSON.parse(Buffer.from(input.Payload).toString()));
  const probes = () => agentcoreMock.commandCalls(InvokeAgentRuntimeCommand).length;
  const member = async () => {
    const caller = `u-${randomUUID()}`;
    const { projectId } = await seedProject(caller);
    return {
      ...event({ path: `/projects/${projectId}/agent-capabilities`, projectId, sub: caller }),
      queryStringParameters: { models: '1' },
    };
  };
  const read = async (request) => {
    const response = await fresh(request);
    return { status: response.statusCode, ...JSON.parse(response.body) };
  };

  beforeEach(async () => {
    vi.stubEnv('BEDROCK_REGION', 'us-east-1');
    vi.stubEnv('CORE_RUNTIME_VERSION', '19');
    vi.stubEnv('AWS_LAMBDA_FUNCTION_NAME', FUNCTION);
    await loadHandler();
    records = new Map();
    const stored = (pk) => String(pk).startsWith('CAPABILITIES#');
    ddbMock.on(GetCommand).callsFake(async (input) => ({ Item: records.get(input.Key.pk) }));
    ddbMock.on(PutCommand).callsFake(async (input) => {
      if (stored(input.Item.pk)) records.set(input.Item.pk, input.Item);
      return {};
    });
    ddbMock.on(UpdateCommand).callsFake(async (input) => {
      const item = records.get(input.Key.pk);
      const values = input.ExpressionAttributeValues ?? {};
      if (!item || (':seen' in values && item.retryAt !== values[':seen'])) {
        throw Object.assign(new Error('The conditional request failed'), {
          name: 'ConditionalCheckFailedException',
        });
      }
      const next = { ...item };
      if (':next' in values) {
        next.retryAt = values[':next'];
        next.refreshingUntil = values[':until'];
      } else {
        delete next.refreshingUntil;
      }
      records.set(input.Key.pk, next);
      return {};
    });
    keyRevisions = { bedrock: '1:1700000000000', kiro: '1:1700000000000' };
    credentialMetadataHandler = () => ({
      ok: true,
      bindings: {
        bedrock: { provider: 'bedrock', source: 'platform' },
        kiro: { provider: 'kiro', source: 'platform' },
      },
      revisions: keyRevisions,
    });
    refreshEvents = [];
    lambdaMock.on(InvokeCommand).callsFake((input) => {
      const request = JSON.parse(Buffer.from(input.Payload).toString());
      if (input.InvocationType === 'Event') {
        expect(input.FunctionName).toBe(FUNCTION);
        refreshEvents.push(request);
        return { StatusCode: 202 };
      }
      return { Payload: Buffer.from(JSON.stringify(credentialMetadataHandler(request))) };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.stubEnv('CORE_RUNTIME_VERSION', undefined);
    vi.stubEnv('AWS_LAMBDA_FUNCTION_NAME', undefined);
    vi.stubEnv('ENVIRONMENT_REGISTRY_TABLE', undefined);
  });

  it('probes the runtime once; a new container answers from what was stored', async () => {
    bedrockMock
      .on(ListInferenceProfilesCommand)
      .resolves({ inferenceProfileSummaries: [profile('us.anthropic.claude-sonnet-4-6')] });
    runtimeAnswers(['claude', 'codex'], {
      source: 'catalog',
      models: [model('openai.gpt-6.1-terra')],
    });
    const request = await member();

    const first = await read(request);
    await loadHandler();
    const second = await read(request);

    expect(first.status).toBe(200);
    expect(first.available).toEqual(['claude', 'codex']);
    expect(first.models.claude.map((m) => m.id)).toEqual(['us.anthropic.claude-sonnet-4-6']);
    expect(first.models.codex.map((m) => m.id)).toEqual(['openai.gpt-6.1-terra']);
    expect(second).toEqual(first);
    expect(first.refreshing).toBeUndefined();
    // Neither the runtime nor the Claude model list was asked a second time.
    expect(probes()).toBe(1);
    expect(bedrockMock.commandCalls(ListInferenceProfilesCommand)).toHaveLength(1);
  });

  it('answers another space on the same runtime and platform keys from the same discovery', async () => {
    runtimeAnswers(['claude']);

    const [first, second] = [await read(await member()), await read(await member())];

    expect(second.available).toEqual(first.available);
    expect(probes()).toBe(1);
    expect(records.size).toBe(1);
  });

  it('never answers from a discovery made before a key was saved again', async () => {
    runtimeAnswers(['claude']);
    const request = await member();
    expect((await read(request)).available).toEqual(['claude']);

    keyRevisions = { ...keyRevisions, kiro: '2:1700000900000' };
    runtimeAnswers(['claude', 'kiro']);

    expect((await read(request)).available).toEqual(['claude', 'kiro']);
    expect(probes()).toBe(2);
  });

  it('never answers from a discovery made on an older runtime version', async () => {
    runtimeAnswers(['claude']);
    const request = await member();
    await read(request);

    vi.stubEnv('CORE_RUNTIME_VERSION', '20');
    runtimeAnswers(['claude', 'codex']);

    expect((await read(request)).available).toEqual(['claude', 'codex']);
    expect(probes()).toBe(2);
  });

  it('returns a discovery older than an hour and has it read again once, in the background', async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    runtimeAnswers(['claude']);
    const request = await member();
    await read(request);

    clock.mockReturnValue(start + HOUR - 1);
    expect((await read(request)).refreshing).toBeUndefined();
    expect(refreshEvents).toEqual([]);

    clock.mockReturnValue(start + HOUR);
    const due = await read(request);
    const again = await read(request);

    // What is stored is returned at once; the runtime is not probed by the request.
    expect(due).toMatchObject({ status: 200, available: ['claude'], refreshing: true });
    expect(again).toMatchObject({ available: ['claude'], refreshing: true });
    expect(probes()).toBe(1);
    // The event names whose discovery is due and nothing else.
    expect(refreshEvents).toEqual([
      {
        action: 'refresh-capabilities',
        projectId: request.pathParameters.projectId,
        userId: request.requestContext.authorizer.claims.sub,
      },
    ]);

    // The event this function sent itself reads the runtime and stores the answer.
    runtimeAnswers(['claude', 'codex']);
    expect(await fresh(refreshEvents[0])).toEqual({ refreshed: true });
    expect(probes()).toBe(2);
    const after = await read(request);
    expect(after.available).toEqual(['claude', 'codex']);
    expect(after.refreshing).toBeUndefined();
    expect(refreshEvents).toHaveLength(1);
  });

  it('reads a discovery with a failed lookup again after five minutes, not after an hour', async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    runtimeAnswers(['codex'], { source: 'error', models: [] });
    const request = await member();
    expect((await read(request)).models.codexSource).toBe('error');

    clock.mockReturnValue(start + 5 * 60 * 1000 - 1);
    expect((await read(request)).refreshing).toBeUndefined();

    clock.mockReturnValue(start + 5 * 60 * 1000);
    expect((await read(request)).refreshing).toBe(true);
    expect(refreshEvents).toHaveLength(1);
    expect(probes()).toBe(1);
  });

  it('keeps answering from what is stored when the background read cannot be started', async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    runtimeAnswers(['claude']);
    const request = await member();
    await read(request);
    lambdaMock.on(InvokeCommand, { InvocationType: 'Event' }).rejects(new Error('AccessDenied'));

    clock.mockReturnValue(start + HOUR);
    const due = await read(request);

    expect(due).toMatchObject({ status: 200, available: ['claude'] });
    // Nothing is running, so the page is not told to wait for newer lists.
    expect(due.refreshing).toBeUndefined();
    expect((await read(request)).refreshing).toBeUndefined();
  });

  it('does not store a probe the runtime did not answer', async () => {
    agentcoreMock.on(InvokeAgentRuntimeCommand).rejects(new Error('runtime unreachable'));
    const request = await member();

    expect(await read(request)).toMatchObject({ status: 200, available: [] });
    expect(records.size).toBe(0);

    runtimeAnswers(['claude']);
    expect((await read(request)).available).toEqual(['claude']);
  });

  it('probes as before when the stored discovery cannot be read', async () => {
    runtimeAnswers(['claude']);
    const request = await member();
    ddbMock.on(GetCommand).callsFake(async (input) => {
      if (String(input.Key.pk).startsWith('CAPABILITIES#')) throw new Error('Throttled');
      return {};
    });

    expect(await read(request)).toMatchObject({ status: 200, available: ['claude'] });
    expect(await read(request)).toMatchObject({ status: 200, available: ['claude'] });
    expect(probes()).toBe(2);
  });

  it.each([
    [
      'the deployment does not say what the runtime serves',
      () => vi.stubEnv('CORE_RUNTIME_VERSION', undefined),
    ],
    [
      'the metadata broker reports no key revisions',
      () => {
        keyRevisions = undefined;
      },
    ],
  ])('probes on every request and stores nothing while %s', async (_label, arrange) => {
    arrange();
    runtimeAnswers(['claude']);
    const request = await member();

    expect((await read(request)).available).toEqual(['claude']);
    expect((await read(request)).available).toEqual(['claude']);

    expect(probes()).toBe(2);
    expect(records.size).toBe(0);
  });

  it('fills the discovery a new runtime version leads to, so the first member finds it', async () => {
    runtimeAnswers(['claude', 'kiro']);

    // A deployment only queues the read: its apply must not wait for a probe.
    expect(await fresh({ action: 'refresh-capabilities', defer: true })).toEqual({ queued: true });
    expect(probes()).toBe(0);
    expect(refreshEvents).toEqual([{ action: 'refresh-capabilities' }]);

    expect(await fresh(refreshEvents[0])).toEqual({ refreshed: true });
    expect(probes()).toBe(1);

    // A space on the core runtime with the platform's keys reads that discovery.
    expect(await read(await member())).toMatchObject({
      status: 200,
      available: ['claude', 'kiro'],
    });
    expect(probes()).toBe(1);
  });

  // A re-read with a failed lookup is stored for every container, so it must
  // not take away a list the stored discovery had.
  it('keeps the list of a lookup that fails in a re-read, and takes the rest from it', async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const claudeList = { inferenceProfileSummaries: [profile('us.anthropic.claude-sonnet-4-6')] };
    bedrockMock.on(ListInferenceProfilesCommand).resolves(claudeList);
    runtimeAnswers(['claude'], { source: 'catalog', models: [model('openai.gpt-6.1-terra')] });
    const request = await member();
    await read(request);
    // The due re-read, in a container that read nothing before.
    const reread = async (at) => {
      clock.mockReturnValue(at);
      refreshEvents.length = 0;
      expect((await read(request)).refreshing).toBe(true);
      await loadHandler();
      expect(await fresh(refreshEvents[0])).toEqual({ refreshed: true });
      await loadHandler();
      return read(request);
    };

    // The Codex catalogue and the Claude list both fail; the runtime now has Codex.
    runtimeAnswers(['claude', 'codex'], { source: 'error', models: [] });
    bedrockMock.on(ListInferenceProfilesCommand).rejects(new Error('ThrottlingException'));
    const kept = await reread(start + HOUR);

    expect(kept.available).toEqual(['claude', 'codex']);
    expect(kept.models.codex.map((m) => m.id)).toEqual(['openai.gpt-6.1-terra']);
    expect(kept.models.claude.map((m) => m.id)).toEqual(['us.anthropic.claude-sonnet-4-6']);
    expect(kept.models.sources).toMatchObject({ codex: 'cached', claude: 'cached' });
    expect(kept.refreshing).toBeUndefined();

    // Read again after five minutes, not an hour; a second failure keeps the list too.
    const keptAgain = await reread(start + HOUR + 5 * 60 * 1000);
    expect(keptAgain.models.codex.map((m) => m.id)).toEqual(['openai.gpt-6.1-terra']);
    expect(keptAgain.models.sources).toMatchObject({ codex: 'cached', claude: 'cached' });

    // A lookup that answers again replaces the kept list, an empty answer included.
    runtimeAnswers(['claude', 'codex'], { source: 'catalog', models: [] });
    bedrockMock.on(ListInferenceProfilesCommand).resolves(claudeList);
    const answered = await reread(start + HOUR + 10 * 60 * 1000);
    expect(answered.models.codex).toEqual([]);
    expect(answered.models.sources).toMatchObject({ codex: 'catalog', claude: 'catalog' });
  });

  // A CLI check that timed out says nothing about the image. Stored for an
  // hour, it would hide the CLI from every reader of the record.
  it('reads a discovery with a failed CLI check again after five minutes, and offers the CLI once the check answers', async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    // Every lookup answered; only `codex --version` did not finish.
    const codexModels = { source: 'catalog', models: [model('openai.gpt-6.1-terra')] };
    runtimeAnswers(['claude', checkFailed('codex')], codexModels);
    const request = await member();
    expect((await read(request)).available).toEqual(['claude']);

    // The runtime has recovered; the stored answer is not an hour's truth.
    runtimeAnswers(['claude', 'codex'], codexModels);
    clock.mockReturnValue(start + 5 * 60 * 1000 - 1);
    expect((await read(request)).refreshing).toBeUndefined();
    clock.mockReturnValue(start + 5 * 60 * 1000);
    expect(await read(request)).toMatchObject({ available: ['claude'], refreshing: true });
    expect(await fresh(refreshEvents[0])).toEqual({ refreshed: true });

    await loadHandler();
    const recovered = await read(request);
    expect(recovered.available).toEqual(['claude', 'codex']);
    expect(recovered.refreshing).toBeUndefined();
    // The complete answer is kept for the hour again.
    clock.mockReturnValue(start + 5 * 60 * 1000 + HOUR - 1);
    expect((await read(request)).refreshing).toBeUndefined();
  });

  it('keeps a CLI whose check fails in a re-read, with its model list', async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    runtimeAnswers(['claude', 'kiro'], undefined, {
      models: [model('auto')],
      default: 'auto',
      source: 'catalog',
    });
    const request = await member();
    await read(request);
    const reread = async (at) => {
      clock.mockReturnValue(at);
      refreshEvents.length = 0;
      expect((await read(request)).refreshing).toBe(true);
      await loadHandler();
      expect(await fresh(refreshEvents[0])).toEqual({ refreshed: true });
      await loadHandler();
      return read(request);
    };

    // The Kiro check times out in the re-read; Codex is new in the image.
    runtimeAnswers(['claude', 'codex', checkFailed('kiro')], undefined, {
      models: [],
      default: null,
      source: 'error',
    });
    const kept = await reread(start + HOUR);

    expect(kept.available).toEqual(['claude', 'codex', 'kiro']);
    expect(kept.runtimeClis.find((entry) => entry.cli === 'kiro')).toMatchObject({
      installed: true,
      available: true,
    });
    expect(kept.models.kiro.map((m) => m.id)).toEqual(['auto']);
    expect(kept.models.sources.kiro).toBe('cached');

    // Asked again after five minutes; a check that answers "not there" is taken.
    runtimeAnswers([
      'claude',
      'codex',
      { cli: 'kiro', installed: false, authed: true, available: false },
    ]);
    const answered = await reread(start + HOUR + 5 * 60 * 1000);
    expect(answered.available).toEqual(['claude', 'codex']);
    expect(answered.models.sources.kiro).toBe('catalog');
  });

  it('does not fall back to a model list read before a key was saved', async () => {
    runtimeAnswers(['codex'], { source: 'catalog', models: [model('openai.gpt-6.1-terra')] });
    const request = await member();
    expect((await read(request)).models.codex.map((m) => m.id)).toEqual(['openai.gpt-6.1-terra']);

    // The same container; the first discovery with the new key has a failed lookup.
    keyRevisions = { ...keyRevisions, bedrock: '2:1700000900000' };
    runtimeAnswers(['codex'], { source: 'error', models: [] });
    const after = await read(request);

    expect(after.models.codex).toEqual([]);
    expect(after.models.sources.codex).toBe('error');
  });

  it('uses a personal key in a space only for a member of that space', async () => {
    // The broker resolves a user's own key ahead of the platform's.
    credentialMetadataHandler = (request) => ({
      ok: true,
      bindings: {
        bedrock: request.userId
          ? { provider: 'bedrock', source: 'user', userId: request.userId }
          : { provider: 'bedrock', source: 'platform' },
        kiro: { provider: 'kiro', source: 'platform' },
      },
      revisions: keyRevisions,
    });
    runtimeAnswers(['claude']);
    const request = await member();
    const { projectId } = request.pathParameters;
    const memberId = request.requestContext.authorizer.claims.sub;
    const leased = () =>
      JSON.parse(
        Buffer.from(
          agentcoreMock.commandCalls(InvokeAgentRuntimeCommand).at(-1).args[0].input.payload,
        ),
      ).credentialBindings.bedrock;

    // Whoever sent the event: a user outside the space is not resolved or leased.
    const outsider = `u-${randomUUID()}`;
    expect(await fresh({ action: 'refresh-capabilities', projectId, userId: outsider })).toEqual({
      refreshed: true,
    });
    expect(brokerRequests().at(-1)).not.toHaveProperty('userId');
    expect(brokerRequests().at(-1)).toMatchObject({ projectId });
    expect(leased()).toEqual({ provider: 'bedrock', source: 'platform' });

    expect(await fresh({ action: 'refresh-capabilities', projectId, userId: memberId })).toEqual({
      refreshed: true,
    });
    expect(brokerRequests().at(-1)).toMatchObject({ projectId, userId: memberId });
    expect(leased()).toEqual({ provider: 'bedrock', source: 'user', userId: memberId });
  });

  it('takes only identifiers from a refresh event', async () => {
    runtimeAnswers(['claude']);
    const request = await member();
    await read(request);
    const stored = [...records.keys()];

    // What an earlier form of the event carried is not read any more: the
    // runtime, the credentials and the key are the ones this function resolves.
    expect(
      await fresh({
        action: 'refresh-capabilities',
        key: 'f'.repeat(64),
        runtimeTarget: { agentRuntimeArn: 'arn:aws:bedrock-agentcore:eu:1:runtime/other' },
        credentialBindings: { bedrock: { provider: 'bedrock', source: 'user', userId: 'u-other' } },
      }),
    ).toEqual({ refreshed: true });
    expect([...records.keys()]).toEqual(stored);
    const probe = JSON.parse(
      Buffer.from(
        agentcoreMock.commandCalls(InvokeAgentRuntimeCommand).at(-1).args[0].input.payload,
      ),
    );
    expect(
      agentcoreMock.commandCalls(InvokeAgentRuntimeCommand).at(-1).args[0].input,
    ).toMatchObject({ agentRuntimeArn: 'arn:aws:bedrock-agentcore:eu:1:runtime/test' });
    expect(probe.credentialBindings).toEqual({
      bedrock: { provider: 'bedrock', source: 'platform' },
      kiro: { provider: 'kiro', source: 'platform' },
    });

    // An identifier that is not one is refused before anything is read.
    const before = probes();
    for (const scope of [{ projectId: { $ne: '' } }, { userId: ['u-1'] }, { projectId: 7 }]) {
      expect(await fresh({ action: 'refresh-capabilities', ...scope })).toEqual({
        refreshed: false,
      });
    }
    expect(probes()).toBe(before);
  });

  it('reads the due discovery of a space on a managed environment again on its runtime', async () => {
    const managedRuntime = 'arn:aws:bedrock-agentcore:eu:1:runtime/managed';
    const registry = {
      META: {
        environmentId: 'env-1',
        name: 'Managed environment',
        status: 'PUBLISHED',
        publishedRevisionId: 'r-1',
      },
      'REV#r-1': {
        revisionId: 'r-1',
        status: 'PUBLISHED',
        runtimeArn: managedRuntime,
        runtimeEndpoint: 'r-1',
        imageDigest: 'sha256:managed',
        runtimeCompatibilityVersion: '1',
        verification: { status: 'PASSED' },
      },
    };
    vi.stubEnv('ENVIRONMENT_REGISTRY_TABLE', 'environment-registry');
    ddbMock
      .on(GetCommand)
      .callsFake(async (input) =>
        input.Key.pk === 'ENV#env-1'
          ? { Item: registry[input.Key.sk] }
          : { Item: records.get(input.Key.pk) },
      );
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    runtimeAnswers(['claude']);
    const request = await member();
    await g
      .V()
      .has('Project', 'id', request.pathParameters.projectId)
      .property('environment_id', 'env-1')
      .next();
    // The first member of a space on the environment makes its discovery.
    expect(await read(request)).toMatchObject({ status: 200, available: ['claude'] });
    expect(await read(request)).toMatchObject({ status: 200, available: ['claude'] });
    expect(probes()).toBe(1);

    clock.mockReturnValue(start + HOUR);
    expect((await read(request)).refreshing).toBe(true);
    runtimeAnswers(['claude', 'codex']);
    expect(await fresh(refreshEvents[0])).toEqual({ refreshed: true });

    // The event carried no runtime: the space's environment was resolved again,
    // and the answer is stored where the member's next request reads it.
    expect(
      agentcoreMock.commandCalls(InvokeAgentRuntimeCommand).at(-1).args[0].input,
    ).toMatchObject({ agentRuntimeArn: managedRuntime, qualifier: 'r-1' });
    expect(await read(request)).toMatchObject({ available: ['claude', 'codex'] });
    expect(probes()).toBe(2);
    expect(records.size).toBe(1);
  });

  it('reports a fill that fails without throwing, and keeps what is stored', async () => {
    runtimeAnswers(['claude']);
    const request = await member();
    await read(request);
    agentcoreMock.on(InvokeAgentRuntimeCommand).rejects(new Error('runtime unreachable'));

    expect(await fresh({ action: 'refresh-capabilities' })).toEqual({ refreshed: false });

    expect((await read(request)).available).toEqual(['claude']);
  });

  it('tells a caller who is not a member nothing, and reads no stored key and probes nothing for them', async () => {
    // The metadata broker reads the space's and the caller's stored keys.
    const brokerReads = () =>
      lambdaMock
        .commandCalls(InvokeCommand)
        .filter((call) => call.args[0].input.InvocationType !== 'Event').length;
    runtimeAnswers(['claude']);
    const request = await member();
    await read(request);
    expect(brokerReads()).toBe(1);
    const outsider = {
      ...request,
      requestContext: { authorizer: { claims: { sub: `u-${randomUUID()}` } } },
    };

    const response = await fresh(outsider);

    expect(response.statusCode).toBe(403);
    expect(JSON.parse(response.body)).toEqual({ error: 'Not a project member' });
    expect(brokerReads()).toBe(1);
    expect(probes()).toBe(1);
  });
});

describe('direct agent history authorization', () => {
  it('blocks cross-project output reads', async () => {
    const caller = `u-${randomUUID()}`;
    const foreignMember = `u-${randomUUID()}`;
    const foreign = await seedProject(foreignMember);
    ddbMock.on(QueryCommand).resolves({
      Items: [
        {
          executionId: foreign.executionId,
          projectId: foreign.projectId,
          status: 'completed',
          outputText: 'private output',
        },
      ],
    });

    const denied = await handler(
      event({
        path: `/agents/${foreign.executionId}`,
        taskId: foreign.executionId,
        sub: caller,
      }),
    );
    expect(denied.statusCode).toBe(403);

    const allowed = await handler(
      event({
        path: `/agents/${foreign.executionId}`,
        taskId: foreign.executionId,
        sub: foreignMember,
      }),
    );
    expect(allowed.statusCode).toBe(200);
    expect(JSON.parse(allowed.body).outputText).toBe('private output');
  });

  it('blocks cross-project questions and strips internal callback fields', async () => {
    const caller = `u-${randomUUID()}`;
    const foreignMember = `u-${randomUUID()}`;
    const foreign = await seedProject(foreignMember);
    ddbMock.on(QueryCommand).resolves({
      Items: [
        {
          questionId: 'q-1',
          agentTaskId: foreign.executionId,
          projectId: foreign.projectId,
          sprintId: foreign.sprintId,
          taskToken: 'internal-step-functions-token',
          questions: [{ text: 'Private decision?' }],
          status: 'pending',
          createdAt: 1,
        },
      ],
    });

    const denied = await handler(
      event({
        path: `/agents/${foreign.executionId}/questions`,
        taskId: foreign.executionId,
        sub: caller,
      }),
    );
    expect(denied.statusCode).toBe(403);

    const allowed = await handler(
      event({
        path: `/agents/${foreign.executionId}/questions`,
        taskId: foreign.executionId,
        sub: foreignMember,
      }),
    );
    expect(allowed.statusCode).toBe(200);
    const [question] = JSON.parse(allowed.body).questions;
    expect(question).toMatchObject({ questionId: 'q-1', status: 'pending' });
    expect(question).not.toHaveProperty('taskToken');
    expect(question).not.toHaveProperty('projectId');
    expect(question).not.toHaveProperty('sprintId');
  });

  it('uses graph ownership after an output row expires', async () => {
    const member = `u-${randomUUID()}`;
    const owned = await seedProject(member);
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    const allowed = await handler(
      event({
        path: `/agents/${encodeURIComponent(owned.executionArn)}`,
        taskId: owned.executionArn,
        executionId: owned.executionId,
        sub: member,
      }),
    );
    expect(allowed.statusCode).toBe(200);
    expect(JSON.parse(allowed.body)).toMatchObject({ status: 'FAILED' });
  });
});
