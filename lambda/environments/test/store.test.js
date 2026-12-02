import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEnvironmentStore } from '../store.js';

const keyOf = (key) => `${key.pk}|${key.sk}`;

const createDdb = (items) => ({
  send: vi.fn().mockImplementation(async (command) => {
    if (command.constructor.name === 'GetCommand') {
      return { Item: items.get(keyOf(command.input.Key)) };
    }
    if (command.constructor.name === 'TransactWriteCommand') {
      for (const operation of command.input.TransactItems) {
        if (operation.Put) items.set(keyOf(operation.Put.Item), operation.Put.Item);
        if (operation.Update) {
          const current = items.get(keyOf(operation.Update.Key));
          const values = operation.Update.ExpressionAttributeValues;
          items.set(keyOf(operation.Update.Key), {
            ...current,
            currentRevisionId: values[':revision'],
            status: values[':status'],
            updateAvailable: values[':yes'],
            updatedAt: values[':updated'],
          });
        }
      }
      return {};
    }
    if (command.constructor.name === 'UpdateCommand') {
      // Minimal SET applier: "name = :token" pairs, resolving expression
      // attribute names, enough for updateRevision.
      const current = items.get(keyOf(command.input.Key)) ?? {};
      const names = command.input.ExpressionAttributeNames ?? {};
      const values = command.input.ExpressionAttributeValues ?? {};
      const next = { ...current };
      const sets = command.input.UpdateExpression.replace(/^SET\s+/, '').split(', ');
      for (const assignment of sets) {
        const [rawName, token] = assignment.split(' = ');
        next[names[rawName] ?? rawName] = values[token];
      }
      items.set(keyOf(command.input.Key), next);
      return { Attributes: next };
    }
    throw new Error(`Unsupported command ${command.constructor.name}`);
  }),
});

describe('environment registry store', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('stages a core update without changing the published Standard revision', async () => {
    vi.stubEnv('RUNTIME_COMPATIBILITY_VERSION', '2');
    const oldDigest = `sha256:${'a'.repeat(64)}`;
    const newDigest = `sha256:${'b'.repeat(64)}`;
    const base = {
      environmentId: 'core',
      revisionId: 'core-1',
      imageUri: 'core-repository',
      imageDigest: oldDigest,
    };
    const recipe = {
      schemaVersion: 1,
      base,
      tools: { node: { version: '24.15.0', source: 'base' } },
      buildTools: {},
      aptPackages: [],
      environmentVariables: {},
      buildCommands: [],
    };
    const items = new Map([
      [
        'ENV#standard|META',
        {
          pk: 'ENV#standard',
          sk: 'META',
          environmentId: 'standard',
          currentRevisionId: 'core-1',
          publishedRevisionId: 'core-1',
          status: 'PUBLISHED',
        },
      ],
      [
        'ENV#standard|REV#core-1',
        {
          pk: 'ENV#standard',
          sk: 'REV#core-1',
          environmentId: 'standard',
          revisionId: 'core-1',
          status: 'PUBLISHED',
          recipe,
          imageDigest: oldDigest,
        },
      ],
    ]);
    const ddb = createDdb(items);
    const store = createEnvironmentStore({
      ddb,
      tableName: 'registry',
      clock: () => '2026-08-10T00:00:00.000Z',
    });

    const staged = await store.stageCoreRevision({
      coreImageUri: 'core-repository',
      coreImageDigest: newDigest,
      coreRuntimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/core',
      coreRuntimeVersion: '2',
      coreAmd64Image: {
        imageUri: 'core-repository-amd64',
        imageDigest: `sha256:${'d'.repeat(64)}`,
      },
    });

    expect(staged).toMatchObject({
      status: 'READY',
      imageDigest: newDigest,
      runtimeCompatibilityVersion: '2',
      verification: { status: 'PASSED', source: 'core-runtime' },
      // The amd64 variant travels with the revision it belongs to.
      amd64Image: { imageUri: 'core-repository-amd64', imageDigest: `sha256:${'d'.repeat(64)}` },
    });
    expect(items.get('ENV#standard|META')).toMatchObject({
      publishedRevisionId: 'core-1',
      currentRevisionId: `core-2-${'b'.repeat(12)}`,
      status: 'UPDATE_AVAILABLE',
      updateAvailable: true,
    });
    // The published revision keeps ITS digest and gains no foreign variant —
    // an x86 environment created in the upgrade window resolves nothing new.
    expect(items.get('ENV#standard|REV#core-1').amd64Image).toBeUndefined();

    // Re-staging the SAME digest as the published revision backfills the
    // variant that belongs to it (pre-existing deployments gain x86 support).
    items.get('ENV#standard|REV#core-1').imageDigest = newDigest;
    const backfilled = await store.stageCoreRevision({
      coreImageUri: 'core-repository',
      coreImageDigest: newDigest,
      coreRuntimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/core',
      coreRuntimeVersion: '2',
      coreAmd64Image: {
        imageUri: 'core-repository-amd64',
        imageDigest: `sha256:${'d'.repeat(64)}`,
      },
    });
    expect(backfilled).toBeNull();
    expect(items.get('ENV#standard|REV#core-1').amd64Image).toEqual({
      imageUri: 'core-repository-amd64',
      imageDigest: `sha256:${'d'.repeat(64)}`,
    });
  });

  it('leaves a patched Standard revision of the deployed core alone', async () => {
    const coreDigest = `sha256:${'a'.repeat(64)}`;
    const items = new Map([
      [
        'ENV#standard|META',
        {
          pk: 'ENV#standard',
          sk: 'META',
          environmentId: 'standard',
          currentRevisionId: 'r-patch',
          publishedRevisionId: 'r-patch',
          status: 'PUBLISHED',
        },
      ],
      [
        'ENV#standard|REV#r-patch',
        {
          pk: 'ENV#standard',
          sk: 'REV#r-patch',
          environmentId: 'standard',
          revisionId: 'r-patch',
          status: 'PUBLISHED',
          reason: 'os-patch',
          recipe: { schemaVersion: 1, osUpdates: true },
          imageDigest: `sha256:${'e'.repeat(64)}`,
          coreImageDigest: coreDigest,
          scanFindings: { status: 'COMPLETE', severityCounts: {} },
        },
      ],
    ]);
    const store = createEnvironmentStore({ ddb: createDdb(items), tableName: 'registry' });
    const core = {
      coreImageUri: 'core-repository',
      coreRuntimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/core',
      coreScanFindings: { status: 'ACTIVE', severityCounts: { HIGH: 3 } },
    };

    expect(await store.stageCoreRevision({ ...core, coreImageDigest: coreDigest })).toBeNull();
    // Its own scan is not replaced by the core image's.
    expect(items.get('ENV#standard|REV#r-patch').scanFindings.severityCounts).toEqual({});

    // A deployment with a new core stages it, as the core image built.
    const staged = await store.stageCoreRevision({
      ...core,
      coreImageDigest: `sha256:${'b'.repeat(64)}`,
    });
    expect(staged.reason).toBe('core-update');
    expect(staged.recipe).not.toHaveProperty('osUpdates');
  });

  // A platform acceptance is withdrawn whether the status poll has returned the
  // core update to READY yet or not; an administrator's acceptance stands, as it
  // does for a built revision.
  it.each([
    ['READY', 'platform', true],
    ['SECURITY_REVIEW', 'platform', true],
    ['READY', 'admin@example.com', false],
  ])(
    'on a rescan of a %s core update accepted by %s, withdraws: %s',
    async (status, acceptor, withdrawn) => {
      const digest = `sha256:${'b'.repeat(64)}`;
      const revisionId = `core-1-${'b'.repeat(12)}`;
      const acceptance = {
        securityFindingsAcceptedAt: '2026-11-20T00:00:00.000Z',
        securityFindingsAcceptedBy: acceptor,
        ...(acceptor === 'platform'
          ? {
              securityFindingsAcceptance: { basis: 'known-findings', baselineRevisionId: 'core-0' },
            }
          : {}),
      };
      const items = new Map([
        [
          'ENV#standard|META',
          {
            pk: 'ENV#standard',
            sk: 'META',
            environmentId: 'standard',
            currentRevisionId: revisionId,
            publishedRevisionId: 'core-0',
            status: 'UPDATE_AVAILABLE',
          },
        ],
        [
          'ENV#standard|REV#core-0',
          {
            pk: 'ENV#standard',
            sk: 'REV#core-0',
            environmentId: 'standard',
            revisionId: 'core-0',
            status: 'PUBLISHED',
            imageDigest: `sha256:${'a'.repeat(64)}`,
          },
        ],
        [
          `ENV#standard|REV#${revisionId}`,
          {
            pk: 'ENV#standard',
            sk: `REV#${revisionId}`,
            environmentId: 'standard',
            revisionId,
            status,
            reason: 'core-update',
            createdBy: 'platform',
            scanFindings: { status: 'ACTIVE', severityCounts: { HIGH: 1 }, findings: [] },
            ...acceptance,
          },
        ],
      ]);
      const store = createEnvironmentStore({ ddb: createDdb(items), tableName: 'registry' });

      const rescanned = await store.stageCoreRevision({
        coreImageUri: 'core-repository',
        coreImageDigest: digest,
        coreRuntimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/core',
        coreScanFindings: { status: 'ACTIVE', severityCounts: { HIGH: 2 }, findings: [] },
      });

      // The refresh judges the new scan again: its tick holds it in review.
      expect(rescanned).toMatchObject({
        status,
        scanFindings: { severityCounts: { HIGH: 2 } },
        ...(withdrawn
          ? {
              securityFindingsAcceptedAt: null,
              securityFindingsAcceptedBy: null,
              securityFindingsAcceptance: null,
            }
          : acceptance),
      });
    },
  );

  it('records the core image scan on Standard revisions and follows rescans', async () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    const newDigest = `sha256:${'b'.repeat(64)}`;
    const scan = (digestValue, counts, evaluatedAt) => ({
      status: 'ACTIVE',
      severityCounts: counts,
      findings: [],
      findingsTruncated: false,
      evaluatedAt,
      imageDigest: digestValue,
    });
    const items = new Map([
      [
        'ENV#standard|META',
        {
          pk: 'ENV#standard',
          sk: 'META',
          environmentId: 'standard',
          currentRevisionId: 'core-1',
          publishedRevisionId: 'core-1',
          status: 'PUBLISHED',
        },
      ],
      [
        'ENV#standard|REV#core-1',
        {
          pk: 'ENV#standard',
          sk: 'REV#core-1',
          environmentId: 'standard',
          revisionId: 'core-1',
          status: 'PUBLISHED',
          recipe: { schemaVersion: 1, base: { environmentId: 'core' }, tools: {} },
          imageDigest: digest,
          imageSizeBytes: 1,
          amd64Image: { imageUri: 'core-amd64', imageDigest: digest },
          scanFindings: null,
        },
      ],
    ]);
    const ddb = createDdb(items);
    const store = createEnvironmentStore({
      ddb,
      tableName: 'registry',
      clock: () => '2026-11-20T00:00:00.000Z',
    });
    const stage = (coreImageDigest, coreScanFindings) =>
      store.stageCoreRevision({
        coreImageUri: 'core-repository',
        coreImageDigest,
        coreRuntimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/core',
        coreRuntimeVersion: '1',
        coreScanFindings,
      });
    const updates = () =>
      ddb.send.mock.calls.filter(([command]) => command.constructor.name === 'UpdateCommand')
        .length;

    // The published revision of the running core gains the scan it never had.
    await stage(digest, scan(digest, { HIGH: 2 }, '2026-11-20T00:00:00.000Z'));
    expect(items.get('ENV#standard|REV#core-1').scanFindings).toMatchObject({
      severityCounts: { HIGH: 2 },
      imageDigest: digest,
    });
    expect(updates()).toBe(1);

    // The same result evaluated later is not rewritten.
    await stage(digest, scan(digest, { HIGH: 2 }, '2026-11-20T01:00:00.000Z'));
    expect(updates()).toBe(1);

    // A rescan with different counts replaces it.
    await stage(digest, scan(digest, { CRITICAL: 1, HIGH: 2 }, '2026-11-20T02:00:00.000Z'));
    expect(items.get('ENV#standard|REV#core-1').scanFindings.severityCounts).toEqual({
      CRITICAL: 1,
      HIGH: 2,
    });
    expect(updates()).toBe(2);

    // No scan available leaves the stored result alone.
    await stage(digest, null);
    expect(updates()).toBe(2);

    // A core update staged while its scan is still pending...
    const staged = await stage(newDigest, null);
    expect(staged.scanFindings).toBeNull();

    // ...gains the scan on a later seed, before anyone publishes it.
    await stage(newDigest, scan(newDigest, { HIGH: 1 }, '2026-11-20T03:00:00.000Z'));
    expect(items.get(`ENV#standard|REV#${staged.revisionId}`).scanFindings).toMatchObject({
      severityCounts: { HIGH: 1 },
      imageDigest: newDigest,
    });
    expect(updates()).toBe(3);

    // The same result is not rewritten on the staged revision either.
    await stage(newDigest, scan(newDigest, { HIGH: 1 }, '2026-11-20T04:00:00.000Z'));
    expect(updates()).toBe(3);

    // Other findings behind the same counts replace the stored ones, on the
    // published and on the staged revision.
    const finding = (id) => ({
      id,
      severity: 'HIGH',
      packageName: 'zlib',
      packageVersion: '1.0',
      uri: null,
    });
    const withFindings = (base, findings, findingsTruncated = false) => ({
      ...base,
      findings,
      findingsTruncated,
    });
    const published = (at) => scan(digest, { CRITICAL: 1, HIGH: 2 }, at);
    await stage(digest, withFindings(published('2026-11-20T05:00:00.000Z'), [finding('CVE-old')]));
    await stage(digest, withFindings(published('2026-11-20T06:00:00.000Z'), [finding('CVE-new')]));
    expect(items.get('ENV#standard|REV#core-1').scanFindings.findings).toEqual([
      finding('CVE-new'),
    ]);
    expect(updates()).toBe(5);

    const pending = (at) => scan(newDigest, { HIGH: 1 }, at);
    await stage(newDigest, withFindings(pending('2026-11-20T07:00:00.000Z'), [finding('CVE-old')]));
    await stage(
      newDigest,
      withFindings(pending('2026-11-20T08:00:00.000Z'), [finding('CVE-old')], true),
    );
    expect(items.get(`ENV#standard|REV#${staged.revisionId}`).scanFindings).toMatchObject({
      findings: [finding('CVE-old')],
      findingsTruncated: true,
    });
    expect(updates()).toBe(7);

    // A result stored from the first page only (no `incomplete`, truncated by
    // the token ECR leaves on the last page) is rewritten once by the full read.
    const fullRead = {
      ...withFindings(pending('2026-11-20T09:00:00.000Z'), [finding('CVE-old')]),
      incomplete: false,
    };
    await stage(newDigest, fullRead);
    expect(items.get(`ENV#standard|REV#${staged.revisionId}`).scanFindings).toMatchObject({
      findingsTruncated: false,
      incomplete: false,
    });
    expect(updates()).toBe(8);
    await stage(newDigest, { ...fullRead, evaluatedAt: '2026-11-20T10:00:00.000Z' });
    expect(updates()).toBe(8);
  });

  it('marks an unpublished dependent when its current revision uses an older base', async () => {
    const environment = {
      environmentId: 'go',
      status: 'FAILED',
      baseEnvironmentId: 'standard',
      currentRevisionId: 'seed-go-1',
      publishedRevisionId: null,
      updateAvailable: false,
    };
    const revision = {
      environmentId: 'go',
      revisionId: 'seed-go-1',
      recipe: { base: { environmentId: 'standard', revisionId: 'core-old' } },
    };
    const ddb = {
      send: vi.fn().mockImplementation(async (command) => {
        if (command.constructor.name === 'QueryCommand') return { Items: [environment] };
        if (command.constructor.name === 'GetCommand') return { Item: revision };
        if (command.constructor.name === 'UpdateCommand') {
          return { Attributes: { ...environment, updateAvailable: true } };
        }
        throw new Error(`Unsupported command ${command.constructor.name}`);
      }),
    };
    const store = createEnvironmentStore({ ddb, tableName: 'registry' });

    const changed = await store.markDependentsUpdateAvailable('standard', 'core-new');

    expect(changed).toEqual([{ ...environment, updateAvailable: true }]);
    const updateCall = ddb.send.mock.calls.find(
      ([command]) => command.constructor.name === 'UpdateCommand',
    );
    expect(updateCall).toBeDefined();
    expect(updateCall[0].input.ExpressionAttributeValues).toMatchObject({
      ':updateAvailable': true,
    });
  });

  it('clears the base-update flag when a latest-base revision is created', async () => {
    const environment = {
      environmentId: 'go',
      status: 'FAILED',
      currentRevisionId: 'seed-go-1',
      updateAvailable: true,
    };
    const recipe = {
      schemaVersion: 1,
      base: {
        environmentId: 'standard',
        revisionId: 'core-new',
        imageUri: 'core-repository',
        imageDigest: `sha256:${'c'.repeat(64)}`,
      },
      tools: {},
      buildTools: {},
      aptPackages: [],
      environmentVariables: {},
      buildCommands: [],
    };
    const ddb = {
      send: vi.fn().mockResolvedValue({}),
    };
    const store = createEnvironmentStore({
      ddb,
      tableName: 'registry',
      ids: () => 'new',
      clock: () => '2026-08-12T12:00:00.000Z',
    });

    await store.createRevision({
      environment,
      recipe,
      createdBy: 'admin@example.com',
      reason: 'latest-base',
      clearUpdateAvailable: true,
    });

    const transaction = ddb.send.mock.calls[0][0].input.TransactItems;
    expect(transaction[1].Update).toMatchObject({
      UpdateExpression:
        'SET currentRevisionId = :revision, #status = :status, updatedAt = :updated, updateAvailable = :no',
      ExpressionAttributeValues: {
        ':revision': 'r-new',
        ':status': 'DRAFT',
        ':updated': '2026-08-12T12:00:00.000Z',
        ':no': false,
      },
    });
  });

  it('only sends expression-name aliases that an environment update uses', async () => {
    const ddb = {
      send: vi.fn().mockResolvedValue({
        Attributes: {
          environmentId: 'custom',
          status: 'BUILDING',
        },
      }),
    };
    const store = createEnvironmentStore({
      ddb,
      tableName: 'registry',
      clock: () => '2026-08-10T00:00:00.000Z',
    });

    await store.updateEnvironment(
      'custom',
      {
        status: 'BUILDING',
        currentRevisionId: 'r-2',
      },
      {
        ifCurrentRevisionId: 'r-2',
        unlessRetired: true,
      },
    );

    expect(ddb.send.mock.calls[0][0].input).toMatchObject({
      ConditionExpression: 'currentRevisionId = :expectedCurrentRevision AND #status <> :retired',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':status': 'BUILDING',
        ':currentRevisionId': 'r-2',
        ':expectedCurrentRevision': 'r-2',
        ':retired': 'RETIRED',
      },
    });
    expect(ddb.send.mock.calls[0][0].input.ExpressionAttributeNames).not.toHaveProperty('#name');
  });

  it('persists resolved recipe prerequisites when a build is queued', async () => {
    const recipe = {
      schemaVersion: 1,
      base: null,
      tools: {},
      buildTools: {},
      aptPackages: [{ name: 'build-essential', version: '12.9' }],
      environmentVariables: {},
      buildCommands: [],
    };
    const ddb = {
      send: vi
        .fn()
        .mockResolvedValueOnce({
          Item: {
            environmentId: 'rust',
            revisionId: 'r-2',
            status: 'DRAFT',
          },
        })
        .mockResolvedValueOnce({
          Attributes: {
            environmentId: 'rust',
            revisionId: 'r-2',
            status: 'QUEUED',
            recipe,
            flattenedRecipe: recipe,
          },
        }),
    };
    const store = createEnvironmentStore({
      ddb,
      tableName: 'registry',
      clock: () => '2026-08-10T00:00:00.000Z',
    });

    await store.updateRevision(
      'rust',
      'r-2',
      {
        status: 'QUEUED',
        recipe,
        flattenedRecipe: recipe,
      },
      { fromStatus: 'DRAFT' },
    );

    expect(ddb.send.mock.calls[1][0].input).toMatchObject({
      ConditionExpression: '#status = :fromStatus',
      ExpressionAttributeValues: {
        ':status': 'QUEUED',
        ':recipe': recipe,
        ':flattenedRecipe': recipe,
        ':fromStatus': 'DRAFT',
      },
    });
  });

  it('reports a stale fromStatus as a conditional failure, not an invalid transition', async () => {
    // An overlapping status poll already moved the revision to READY; the
    // slower one still believes it is VERIFYING and tries to fail it.
    const ddb = {
      send: vi.fn().mockResolvedValue({
        Item: { environmentId: 'x86', revisionId: 'r-1', status: 'READY' },
      }),
    };
    const store = createEnvironmentStore({ ddb, tableName: 'registry' });
    await expect(
      store.updateRevision('x86', 'r-1', { status: 'FAILED' }, { fromStatus: 'VERIFYING' }),
    ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
    // Only the read — no write attempted.
    expect(ddb.send).toHaveBeenCalledTimes(1);
  });

  it('rejects recipe changes after a revision is queued', async () => {
    const ddb = {
      send: vi.fn().mockResolvedValue({
        Item: {
          environmentId: 'rust',
          revisionId: 'r-2',
          status: 'BUILDING',
        },
      }),
    };
    const store = createEnvironmentStore({ ddb, tableName: 'registry' });

    await expect(
      store.updateRevision('rust', 'r-2', {
        recipe: { aptPackages: [{ name: 'build-essential', version: '12.9' }] },
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(ddb.send).toHaveBeenCalledTimes(1);
  });

  it('moves the published pointer and base dependency in one transaction', async () => {
    const environment = {
      environmentId: 'custom',
      status: 'DRAFT',
      baseEnvironmentId: 'standard',
      publishedRevisionId: null,
    };
    const revision = {
      environmentId: 'custom',
      revisionId: 'r-2',
      status: 'READY',
      recipe: {
        base: {
          environmentId: 'jvm',
        },
      },
    };
    const ddb = {
      send: vi
        .fn()
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Item: { ...environment, publishedRevisionId: 'r-2' } })
        .mockResolvedValueOnce({ Item: { ...revision, status: 'PUBLISHED' } }),
    };
    const store = createEnvironmentStore({
      ddb,
      tableName: 'registry',
      clock: () => '2026-08-10T00:00:00.000Z',
    });

    await store.publishRevision({ environment, revision, actor: 'admin@example.com' });

    const transaction = ddb.send.mock.calls[0][0].input.TransactItems;
    expect(transaction[1].Update).toMatchObject({
      ConditionExpression:
        '(attribute_not_exists(publishedRevisionId) OR attribute_type(publishedRevisionId, :nullType)) AND #status <> :retired',
      ExpressionAttributeValues: {
        ':revision': 'r-2',
        ':base': 'jvm',
        ':published': 'PUBLISHED',
        ':nullType': 'NULL',
        ':retired': 'RETIRED',
      },
    });
  });

  it('rejects publication when the published pointer changes concurrently', async () => {
    const environment = {
      environmentId: 'custom',
      status: 'PUBLISHED',
      baseEnvironmentId: 'standard',
      publishedRevisionId: 'r-1',
    };
    const revision = {
      environmentId: 'custom',
      revisionId: 'r-2',
      status: 'READY',
      recipe: { base: { environmentId: 'standard' } },
    };
    const error = Object.assign(new Error('transaction cancelled'), {
      name: 'TransactionCanceledException',
    });
    const ddb = { send: vi.fn().mockRejectedValue(error) };
    const store = createEnvironmentStore({ ddb, tableName: 'registry' });

    await expect(
      store.publishRevision({ environment, revision, actor: 'admin@example.com' }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'PUBLISH_CONFLICT',
    });

    expect(ddb.send.mock.calls[0][0].input.TransactItems[1].Update).toMatchObject({
      ConditionExpression: 'publishedRevisionId = :previousPublished AND #status <> :retired',
      ExpressionAttributeValues: {
        ':previousPublished': 'r-1',
        ':retired': 'RETIRED',
      },
    });
  });
});

describe('resolvePublishedEnvironment (default environment check)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const storeFor = (revision) => {
    const items = new Map([
      [
        'ENV#team|META',
        {
          pk: 'ENV#team',
          sk: 'META',
          environmentId: 'team',
          name: 'Team',
          status: 'PUBLISHED',
          publishedRevisionId: 'r-1',
        },
      ],
      [
        'ENV#team|REV#r-1',
        {
          pk: 'ENV#team',
          sk: 'REV#r-1',
          environmentId: 'team',
          revisionId: 'r-1',
          status: 'PUBLISHED',
          runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/team',
          imageDigest: `sha256:${'e'.repeat(64)}`,
          runtimeCompatibilityVersion: '2',
          verification: { status: 'PASSED' },
          ...revision,
        },
      ],
    ]);
    return createEnvironmentStore({ ddb: createDdb(items), tableName: 'registry' });
  };

  it('resolves a verified, compatible published revision', async () => {
    vi.stubEnv('RUNTIME_COMPATIBILITY_VERSION', '2');
    const { snapshot } = await storeFor().resolvePublishedEnvironment('team');
    expect(snapshot).toMatchObject({ environmentId: 'team', revisionId: 'r-1' });
  });

  it.each([
    [
      'failed verification',
      { verification: { status: 'FAILED' } },
      '2',
      'ENVIRONMENT_REVISION_UNVERIFIED',
    ],
    ['no runtime', { runtimeArn: null }, '2', 'ENVIRONMENT_REVISION_INCOMPLETE'],
    ['an unpublished revision', { status: 'READY' }, '2', 'ENVIRONMENT_NOT_PUBLISHED'],
    ['an older compatibility version', {}, '4', 'ENVIRONMENT_COMPATIBILITY_UNSUPPORTED'],
  ])('rejects %s', async (_case, revision, compatibilityVersion, code) => {
    vi.stubEnv('RUNTIME_COMPATIBILITY_VERSION', compatibilityVersion);
    await expect(storeFor(revision).resolvePublishedEnvironment('team')).rejects.toMatchObject({
      code,
    });
  });
});
