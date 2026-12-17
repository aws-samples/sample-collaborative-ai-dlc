import { randomUUID, generateKeyPairSync, sign } from 'node:crypto';
import { readFile, mkdtemp, writeFile, truncate, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { BlobServiceClient } from '@azure/storage-blob';
import { filesFromCompatibilityFixture } from '../../aidlc-compatibility.js';
import { buildReleaseBundle } from '../../aidlc-release.js';
import {
  releaseCatalogKey,
  releaseKeyArgs,
  runtimeObjectKey,
} from '../../aidlc-release-contract.js';
import { methodologyReleasePinFromManifest } from '../../release-resolver-core.js';
import { canonicalJson } from '../../workflow-checkpoint.js';
import { sha256 } from '../../blocks.js';
import { createDatabase, migrateDatabase } from '../postgres/database.js';
import { createPostgresLibrary } from '../postgres/catalog.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { createAzureBlobStore } from '../azure/blob.js';
import { validateReleaseBundle } from '../release-bundle.js';
import { createEngineDataHttp } from '../engine-store-http.js';
import { issueGatewayGrant } from '../../gateway-grant.js';
import { createRemoteCatalog } from '../../../agentcore/engine-data-client.js';
import { CONDUCTOR_REPO_PATH } from '../../engine-catalog-core.js';

let pool, container, blobs, library, bundle, pin, platform;
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const keyId = 'catalog-contract-key';
const run = promisify(execFile);
const extendBundle = (bodies) => {
  const extras = bodies.map((body, index) => {
    const digest = sha256(body);
    return {
      key: runtimeObjectKey(digest),
      body,
      bytes: Buffer.byteLength(body),
      sha256: digest,
      role: 'runtime',
      path: `core/engine/boundary-${index}.txt`,
      contentType: 'text/plain',
    };
  });
  const objects = [...bundle.objects, ...extras].toSorted((a, b) => a.key.localeCompare(b.key));
  const { closureDigest: _digest, ...base } = bundle.manifest;
  const manifest = {
    ...base,
    objects: objects.map(({ body: _body, contentType: _type, ...record }) => record),
    runtimeFiles: [
      ...base.runtimeFiles,
      ...extras.map(({ path: repoPath, key, sha256: digest }) => ({
        path: repoPath,
        key,
        sha256: digest,
      })),
    ].toSorted((a, b) => a.path.localeCompare(b.path)),
  };
  return {
    ...bundle,
    objects,
    manifest: { ...manifest, closureDigest: sha256(canonicalJson(manifest)) },
  };
};
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  const service = BlobServiceClient.fromConnectionString(process.env.PLATFORM_TEST_BLOB_CONNECTION);
  container = service.getContainerClient(`catalog-test-${randomUUID()}`);
  await container.create();
  blobs = createAzureBlobStore({
    service,
    containerName: container.containerName,
  });
  platform = await createPostgresPlatform({
    provider: 'local',
    pool,
    blobs,
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: '1',
      runtimeProfile: 'none',
    },
  });
  library = platform.library;
  const fixture = JSON.parse(
    await readFile(
      new URL('../../test/fixtures/aidlc-compatibility/current-stable.json', import.meta.url),
      'utf8',
    ),
  );
  bundle = buildReleaseBundle({
    profileId: 'current-stable',
    files: filesFromCompatibilityFixture({
      profileId: 'current-stable',
      fixture,
    }),
  });
  pin = methodologyReleasePinFromManifest(bundle.manifest);
  await library.repository.publishReleaseBundle({ bundle, publishedBy: 'catalog-test-operator' });
}, 60_000);
afterAll(async () => {
  await container?.delete();
  await pool?.end();
});

const remoteCatalog = async (overrides = {}) => {
  const scope = {
    mode: 'execution',
    projectId: randomUUID(),
    intentId: randomUUID(),
    executionId: randomUUID(),
    ...overrides,
  };
  const grantId = randomUUID();
  const token = await issueGatewayGrant(scope, {
    keyId,
    sign: async (bytes) => sign('sha256', bytes, keys.privateKey),
    randomId: () => grantId,
    ttlSeconds: 60,
  });
  const handler = createEngineDataHttp({
    execution: platform.execution,
    library,
    publicKeyFor: async (id) => (id === keyId ? keys.publicKey : null),
    isRetired: platform.grants.isRetired,
  });
  const invoke = async (event) => {
    const response = await handler(
      new Request('http://127.0.0.1/engine-data', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
      }),
    );
    expect(response.status).toBe(200);
    return JSON.parse(response.body);
  };
  return {
    catalog: createRemoteCatalog({ invoke, grant: () => token }),
    invoke,
    token,
    scope,
    grantId,
  };
};

it('preflights UTF-8 object bytes and the exact aggregate publication limit', () => {
  const objectLimit = 5 * 1024 * 1024;
  const body = '\u00e9'.repeat(objectLimit / 2);
  expect(validateReleaseBundle(extendBundle([body])).objectBytes).toBe(
    validateReleaseBundle(bundle).objectBytes + objectLimit,
  );
  expect(() => validateReleaseBundle(extendBundle([`${body}x`]))).toThrow(/oversized/);
  const bodies = [];
  let remaining = 50 * 1024 * 1024 - validateReleaseBundle(bundle).objectBytes;
  while (remaining) {
    const size = Math.min(objectLimit, remaining);
    bodies.push(String.fromCharCode(65 + bodies.length).repeat(size));
    remaining -= size;
  }
  expect(validateReleaseBundle(extendBundle(bodies)).objectBytes).toBe(50 * 1024 * 1024);
  expect(() => validateReleaseBundle(extendBundle([...bodies, '!']))).toThrow(
    /exceeds its byte limit/,
  );
  const badLength = structuredClone(bundle);
  badLength.manifest.catalog.bytes++;
  const { closureDigest: _digest, ...base } = badLength.manifest;
  badLength.manifest.closureDigest = sha256(canonicalJson(base));
  expect(() => validateReleaseBundle(badLength)).toThrow(/Catalog byte length/);
});

it('publishes reviewed bundles only on explicit local apply, without registering or selecting a release', async () => {
  const name = `publication_${randomUUID().replaceAll('-', '')}`;
  await pool.query(`CREATE DATABASE "${name}"`);
  const url = new URL(process.env.PLATFORM_TEST_DATABASE);
  url.pathname = `/${name}`;
  const database = createDatabase({ provider: 'local', connectionString: url.href });
  const directory = await mkdtemp(path.join(tmpdir(), 'aidlc-publication-'));
  const file = path.join(directory, 'bundle.json');
  const script = fileURLToPath(
    new URL('../../../../scripts/platform-release.mjs', import.meta.url),
  );
  const env = {
    PATH: process.env.PATH,
    HISTORY_DATABASE_URL: url.href,
    HISTORY_BLOB_CONNECTION: process.env.PLATFORM_TEST_BLOB_CONNECTION,
    HISTORY_BLOB_CONTAINER: container.containerName,
  };
  try {
    await migrateDatabase(database);
    await writeFile(file, JSON.stringify(bundle), { mode: 0o600 });
    const preview = await run(process.execPath, [script, '--file', file], {
      env: { PATH: process.env.PATH },
      timeout: 15000,
    });
    expect(JSON.parse(preview.stdout)).toMatchObject({
      operation: 'validate',
      applied: false,
      verification: 'bundle-integrity',
      releaseId: bundle.manifest.releaseId,
      objectCount: bundle.objects.length,
      registration: 'unchanged',
      channels: 'unchanged',
      execution: 'not-invoked',
    });
    await run(process.execPath, [script, '--file', file], { env, timeout: 15000 });
    expect((await database.query('SELECT count(*) FROM catalog_releases')).rows[0].count).toBe('0');
    await expect(
      run(process.execPath, [script, '--file', file, '--apply'], { env, timeout: 15000 }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining('INVALID_IDENTIFIER') });
    const args = [script, '--file', file, '--apply', '--published-by', 'publication-test-operator'];
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await run(process.execPath, args, { env, timeout: 15000 });
      expect(JSON.parse(result.stdout)).toMatchObject({ operation: 'publish', applied: true });
    }
    expect((await database.query('SELECT count(*) FROM catalog_releases')).rows[0].count).toBe('1');
    expect(
      (await database.query('SELECT count(*) FROM release_registry_versions')).rows[0].count,
    ).toBe('0');
    expect(
      (await database.query('SELECT count(*) FROM release_channel_versions')).rows[0].count,
    ).toBe('0');
    const stored = createPostgresLibrary(database, { blobs });
    expect(await stored.repository.readManifest(releaseKeyArgs(bundle.manifest))).toEqual(
      bundle.manifest,
    );
    const first = bundle.objects[0];
    expect(await stored.repository.readText(first.key)).toBe(first.body);
    const bad = structuredClone(bundle);
    bad.objects[0].body += '\nUnverified bytes';
    await writeFile(file, JSON.stringify(bad), { mode: 0o600 });
    await expect(run(process.execPath, args, { env, timeout: 15000 })).rejects.toMatchObject({
      stderr: expect.stringContaining('release_closure_mismatch'),
    });
    expect(await stored.repository.readText(first.key)).toBe(first.body);
    await writeFile(file, JSON.stringify(bundle), { mode: 0o600 });
    const remoteDatabase = new URL(url);
    remoteDatabase.hostname = 'remote.invalid';
    await expect(
      run(process.execPath, args, {
        env: {
          ...env,
          HISTORY_DATABASE_URL: remoteDatabase.href,
        },
        timeout: 15000,
      }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining('LOCAL_ENDPOINT_REQUIRED'),
      stdout: '',
    });
    await expect(
      run(process.execPath, args, {
        env: {
          ...env,
          HISTORY_BLOB_CONNECTION: `${env.HISTORY_BLOB_CONNECTION};blobendpoint=https://remote.invalid`,
        },
        timeout: 15000,
      }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining('LOCAL_ENDPOINT_REQUIRED') });
    await expect(
      run(process.execPath, [script, '--file', directory], {
        env: { PATH: process.env.PATH },
        timeout: 5000,
      }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining('RELEASE_FILE_INVALID') });
    const huge = path.join(directory, 'oversized.json');
    await writeFile(huge, '');
    await truncate(huge, 128 * 1024 * 1024 + 1);
    await expect(
      run(process.execPath, [script, '--file', huge], {
        env: { PATH: process.env.PATH },
        timeout: 5000,
      }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining('RELEASE_FILE_INVALID') });
  } finally {
    await rm(directory, { recursive: true, force: true });
    await database.end();
    await pool.query(`DROP DATABASE "${name}"`);
  }
});

it('copies baseline membership once and keeps catalog publication fenced through failures and revocation', async () => {
  const database = `catalog_author_${randomUUID().replaceAll('-', '')}`;
  await pool.query(`CREATE DATABASE "${database}"`);
  const url = new URL(process.env.PLATFORM_TEST_DATABASE);
  url.pathname = `/${database}`;
  const isolated = createDatabase({ provider: 'local', connectionString: url.toString() });
  try {
    await migrateDatabase(isolated);
    const catalog = createPostgresLibrary(isolated, {});
    const repository = catalog.repository;
    const actor = { userId: 'catalog-admin', groups: ['platform-admin'] };
    await isolated.query('INSERT INTO platform_users(user_id,issuer,subject) VALUES($1,$2,$3)', [
      actor.userId,
      'https://test.invalid',
      'catalog-admin',
    ]);
    const permissions = { decisionMakerRoles: ['developer'], contributorRoles: [] };
    await repository.putBlock({
      tenantId: 'SYSTEM',
      type: 'STAGE',
      blockId: 'baseline-stage',
      version: 1,
      content: {
        id: 'baseline-stage',
        type: 'STAGE',
        tenantId: 'SYSTEM',
        version: 1,
        name: 'Baseline stage',
        permissions,
      },
    });
    await repository.putWorkflowVersion({
      tenantId: 'SYSTEM',
      workflowId: 'aidlc-v2',
      workflowVersion: 1,
      content: {
        workflowId: 'aidlc-v2',
        workflowVersion: 1,
        phases: [],
        ruleRefs: [],
        scopeRefs: [{ scopeId: 'feature', scopeTenant: 'SYSTEM' }],
        placements: [
          {
            stageId: 'baseline-stage',
            stageTenant: 'SYSTEM',
            pinnedVersion: 1,
            scopeMembership: { feature: 'EXECUTE' },
          },
        ],
      },
    });
    await repository.changeWorkflow({
      actor,
      action: 'create',
      input: { id: 'custom-flow', name: 'Custom flow' },
    });
    const added = await repository.changeWorkflow({
      actor,
      workflowId: 'custom-flow',
      action: 'add-placement',
      input: { stageId: 'baseline-stage' },
    });
    expect(added.item).toMatchObject({
      stageTenant: 'SYSTEM',
      scopeMembership: { feature: 'EXECUTE' },
      permissions,
    });
    await repository.changeWorkflow({
      actor,
      workflowId: 'custom-flow',
      action: 'update-placement',
      targetId: 'baseline-stage',
      input: { permissions: null },
    });
    const initialized = await repository.changeWorkflow({
      actor,
      workflowId: 'custom-flow',
      action: 'update',
      input: { applyDefaultPermissions: true },
    });
    expect(initialized.workflow.placements[0].permissions).toBeNull();
    await Promise.all(
      ['feature', 'bugfix'].map((scopeId) =>
        repository.changeWorkflow({
          actor,
          workflowId: 'custom-flow',
          action: 'add-scope',
          input: { scopeId },
        }),
      ),
    );
    expect(
      (
        await repository.getWorkflowDefinition({
          tenantId: 'default',
          workflowId: 'custom-flow',
        })
      ).scopeRefs
        .map((scope) => scope.scopeId)
        .toSorted(),
    ).toEqual(['bugfix', 'feature']);
    const before = await repository.getWorkflowDefinition({
      tenantId: 'default',
      workflowId: 'custom-flow',
    });
    const failingPool = {
      query: (...args) => isolated.query(...args),
      connect: async () => {
        const client = await isolated.connect();
        return {
          query: (sql, params) =>
            sql.startsWith('INSERT INTO library_workflows')
              ? Promise.reject(
                  Object.assign(new Error('Injected publication failure'), { code: '23514' }),
                )
              : client.query(sql, params),
          release: (discard) => client.release(discard),
        };
      },
    };
    await expect(
      createPostgresLibrary(failingPool, {}).repository.changeWorkflow({
        actor,
        workflowId: 'custom-flow',
        action: 'scope-membership',
        targetId: 'new-scope',
        input: { stageIds: [] },
      }),
    ).rejects.toThrow('Injected publication failure');
    expect(
      await repository.getWorkflowDefinition({ tenantId: 'default', workflowId: 'custom-flow' }),
    ).toEqual(before);
    const lostAcknowledgment = {
      query: (...args) => isolated.query(...args),
      connect: async () => {
        const client = await isolated.connect();
        let committed = false;
        return {
          query: async (sql, params) => {
            if (committed && sql === 'ROLLBACK') throw new Error('Connection lost after commit');
            const result = await client.query(sql, params);
            if (sql === 'COMMIT') {
              committed = true;
              throw Object.assign(new Error('Injected lost acknowledgment'), {
                code: 'ECONNRESET',
              });
            }
            return result;
          },
          release: (discard) => client.release(discard),
        };
      },
    };
    const mutation = {
      actor,
      workflowId: 'custom-flow',
      action: 'update',
      input: { name: 'Committed once', ifVersion: before.workflowVersion },
    };
    await expect(
      createPostgresLibrary(lostAcknowledgment, {}).repository.changeWorkflow(mutation),
    ).rejects.toMatchObject({ code: 'ECONNRESET' });
    const committed = await repository.getWorkflowDefinition({
      tenantId: 'default',
      workflowId: 'custom-flow',
    });
    expect(committed).toMatchObject({
      name: 'Committed once',
      workflowVersion: before.workflowVersion + 1,
    });
    await expect(repository.changeWorkflow(mutation)).rejects.toMatchObject({
      code: 'CONDITION_FAILED',
    });
    await isolated.query('UPDATE platform_users SET deletion=$2 WHERE user_id=$1', [
      actor.userId,
      { status: 'pending' },
    ]);
    await expect(
      repository.changeWorkflow({
        actor,
        workflowId: 'custom-flow',
        action: 'update',
        input: { name: 'Forbidden' },
      }),
    ).rejects.toMatchObject({ code: 'USER_DELETING' });
    expect(
      await repository.getWorkflowDefinition({ tenantId: 'default', workflowId: 'custom-flow' }),
    ).toEqual(committed);
  } finally {
    await isolated.end();
    await pool.query(`DROP DATABASE "${database}"`);
  }
});

it('resolves the real immutable release after SYSTEM changes and keeps explicit user versions pinned', async () => {
  const stage = bundle.catalog.blocks.STAGE[0];
  await library.repository.putBlock({
    tenantId: 'SYSTEM',
    type: 'STAGE',
    blockId: stage.id,
    version: 2,
    content: { ...stage, tenantId: 'SYSTEM', version: 2, name: 'A later seed' },
  });
  const agent = bundle.catalog.blocks.AGENT[0];
  for (const version of [2, 3]) {
    await library.repository.putBlock({
      tenantId: 'default',
      type: 'AGENT',
      blockId: agent.id,
      version,
      content: { ...agent, tenantId: 'default', version, name: `User version ${version}` },
    });
  }
  const input = {
    workflowId: bundle.catalog.workflow.id,
    workflowVersion: 1,
    aidlcRepoRef: pin.sourceSha,
    methodologyRelease: pin,
    methodologyPins: { AGENT: { [agent.id]: { tenantId: 'default', version: 2 } } },
  };
  const loaded = await library.loadLibrary(input);
  expect(loaded.library.fromRelease).toBe(true);
  expect(loaded.library.stagesById[stage.id]).toEqual(stage);
  expect(loaded.library.agentsById[agent.id].name).toBe('User version 2');
  const expected = bundle.objects.find((object) => object.key === stage.bodyRef.s3Key).body;
  expect(await library.loadBlockBody(stage, { methodologyRelease: pin })).toBe(expected);
  expect(await createPostgresLibrary(pool, { blobs }).loadLibrary(input)).toEqual(loaded);
  await expect(
    library.repository.putBlock({
      tenantId: 'default',
      type: 'AGENT',
      blockId: agent.id,
      version: 2,
      content: { ...agent, tenantId: 'default', version: 2, name: 'Replacement' },
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
});

it('serves pinned release, user version, body, script and conductor reads through the signed catalog protocol', async () => {
  const { catalog, scope } = await remoteCatalog();
  const stage = bundle.catalog.blocks.STAGE[0];
  const agent = bundle.catalog.blocks.AGENT[0];
  for (const version of [4, 5]) {
    await library.repository.putBlock({
      tenantId: 'default',
      type: 'AGENT',
      blockId: agent.id,
      version,
      content: { ...agent, tenantId: 'default', version, name: `Gateway user version ${version}` },
    });
  }
  const input = {
    workflowId: bundle.catalog.workflow.id,
    workflowVersion: 1,
    methodologyRelease: pin,
    methodologyPins: { AGENT: { [agent.id]: { tenantId: 'default', version: 4 } } },
  };
  const loaded = await catalog.loadLibrary(input);
  expect(loaded.library.fromRelease).toBe(true);
  expect(loaded.library.stagesById[stage.id]).toEqual(stage);
  expect(loaded.library.agentsById[agent.id].name).toBe('Gateway user version 4');
  expect(await platform.execution.getExecution(scope.executionId)).toBeNull();
  expect(await catalog.listReleaseBlocks('STAGE', pin)).toContainEqual(stage);
  expect(await catalog.listMergedBlocks('AGENT')).toContainEqual(
    expect.objectContaining({ id: agent.id, name: 'Gateway user version 5' }),
  );
  expect(await catalog.loadBlockBody(stage, { methodologyRelease: pin })).toBe(
    bundle.objects.find((object) => object.key === stage.bodyRef.s3Key).body,
  );
  const sensor = bundle.catalog.blocks.SENSOR.find((block) => block.scriptRef?.s3Key);
  expect(sensor).toBeDefined();
  const script = await catalog.loadBlockScript(sensor, { methodologyRelease: pin });
  expect(script).toBe(bundle.objects.find((object) => object.key === sensor.scriptRef.s3Key).body);
  const closureInput = {
    sensorId: sensor.id,
    entryContent: script,
    methodologyRelease: pin,
  };
  expect(await catalog.loadScriptClosure(closureInput)).toEqual(
    await library.loadScriptClosure(closureInput),
  );
  const conductor = bundle.manifest.runtimeFiles.find((file) => file.path === CONDUCTOR_REPO_PATH);
  expect(await catalog.loadConductor(pin.sourceSha, { methodologyRelease: pin })).toBe(
    bundle.objects.find((object) => object.key === conductor.key).body,
  );
  const userRef = await library.repository.putBlockContent({
    kind: 'body',
    text: `Gateway-owned body ${randomUUID()}`,
  });
  expect(await catalog.loadBlockBody({ tenantId: 'default', bodyRef: userRef })).toBe(
    await library.repository.readText(userRef.s3Key),
  );
});

it('confines catalog references from stored workflows as well as request input and rechecks grant retirement', async () => {
  const f = await remoteCatalog();
  const call = (name, input) =>
    f.invoke({
      op: `catalog.${name}`,
      args: [input],
      grant: f.token,
    });
  expect(
    (
      await call('loadBlockBody', {
        tenantId: 'private',
        ref: { s3Key: `blocks/bodies/sha256/${'a'.repeat(64)}` },
      })
    ).error,
  ).toMatchObject({ code: 'invalid_arguments' });
  expect(
    (
      await call('loadBlockBody', {
        ref: { s3Key: 'private/credentials.json' },
      })
    ).error,
  ).toMatchObject({ code: 'invalid_arguments' });
  expect(
    (
      await call('listMergedBlocks', {
        type: 'AGENT',
        query: 'SELECT * FROM platform_users',
      })
    ).error,
  ).toMatchObject({ code: 'invalid_arguments' });
  const workflowId = `confined-${randomUUID()}`,
    stageId = `private-${randomUUID()}`;
  await library.repository.putBlock({
    tenantId: 'private',
    type: 'STAGE',
    blockId: stageId,
    version: 1,
    content: {
      id: stageId,
      tenantId: 'private',
      type: 'STAGE',
      version: 1,
      name: 'Must remain private',
    },
  });
  await library.repository.putWorkflowVersion({
    tenantId: 'default',
    workflowId,
    workflowVersion: 1,
    content: {
      workflowId,
      workflowVersion: 1,
      phases: [],
      ruleRefs: [],
      scopeRefs: [],
      placements: [{ stageId, stageTenant: 'private', pinnedVersion: 1 }],
    },
  });
  await expect(f.catalog.loadLibrary({ workflowId, workflowVersion: 1 })).rejects.toMatchObject({
    code: 'catalog_row_not_allowed',
  });
  const discussion = await remoteCatalog({ mode: 'discussion', executionId: null });
  await expect(discussion.catalog.listMergedBlocks('AGENT')).rejects.toMatchObject({
    code: 'grant_mode_not_allowed',
  });
  await platform.grants.retireGrant({
    grantId: f.grantId,
    executionId: f.scope.executionId,
  });
  await expect(f.catalog.listMergedBlocks('AGENT')).rejects.toMatchObject({
    code: 'grant_retired',
  });
});

it('does not downgrade missing or altered release pins in the signed catalog protocol', async () => {
  const { catalog } = await remoteCatalog();
  const input = {
    workflowId: bundle.catalog.workflow.id,
    workflowVersion: 1,
    methodologyRelease: pin,
  };
  await expect(
    catalog.loadLibrary({
      ...input,
      methodologyRelease: { ...pin, sourceSha: 'f'.repeat(40) },
    }),
  ).rejects.toMatchObject({ code: 'release_not_found' });
  await expect(
    catalog.loadLibrary({
      ...input,
      methodologyRelease: { ...pin, closureDigest: '0'.repeat(64) },
    }),
  ).rejects.toMatchObject({ code: 'release_closure_mismatch' });
  const stage = bundle.catalog.blocks.STAGE[0];
  await expect(
    catalog.loadBlockBody(
      {
        ...stage,
        bodyRef: { ...stage.bodyRef, sha256: '0'.repeat(64) },
      },
      { methodologyRelease: pin },
    ),
  ).rejects.toMatchObject({ code: 'release_closure_mismatch' });
  await expect(
    catalog.loadLibrary({
      ...input,
      methodologyPins: { STAGE: { missing: { tenantId: 'default', version: 1 } } },
    }),
  ).rejects.toMatchObject({ code: 'user_block_missing' });
});

it('fails closed on missing or corrupt pins, bodies and catalog registrations', async () => {
  await expect(
    library.resolver.loadReleaseClosure({
      methodologyRelease: { ...pin, closureDigest: '0'.repeat(64) },
    }),
  ).rejects.toMatchObject({ code: 'release_closure_mismatch' });
  const stage = bundle.catalog.blocks.STAGE[0];
  await expect(
    library.loadBlockBody(
      {
        ...stage,
        bodyRef: { ...stage.bodyRef, sha256: '0'.repeat(64) },
      },
      { methodologyRelease: pin },
    ),
  ).rejects.toMatchObject({ code: 'release_closure_mismatch' });
  await expect(
    library.resolver.loadReleaseClosure({
      methodologyRelease: { ...pin, sourceSha: 'f'.repeat(40) },
    }),
  ).rejects.toMatchObject({ code: 'release_not_found' });
  await expect(
    library.loadLibrary({
      workflowId: bundle.catalog.workflow.id,
      workflowVersion: 1,
      methodologyRelease: pin,
      methodologyPins: { STAGE: { missing: { tenantId: 'default', version: 1 } } },
    }),
  ).rejects.toMatchObject({ code: 'user_block_missing' });
  const corrupt = structuredClone(bundle);
  corrupt.objects[0].body += '\nchanged';
  await expect(
    library.repository.publishReleaseBundle({
      bundle: corrupt,
      publishedBy: 'catalog-test-operator',
    }),
  ).rejects.toMatchObject({ code: 'release_closure_mismatch' });
});

it('does not let inspection, an imported runnable flag, or another resolver promote a custom fork', async () => {
  const fork = structuredClone(bundle);
  Object.assign(fork.manifest, {
    custom: true,
    trustTier: 'T0',
    sourceRepository: 'example/catalog-fork',
    releaseId: `fork-${randomUUID()}`,
  });
  fork.manifest.catalog.key = releaseCatalogKey(releaseKeyArgs(fork.manifest));
  const { closureDigest: _digest, ...base } = fork.manifest;
  fork.manifest.closureDigest = sha256(canonicalJson(base));
  await expect(
    library.repository.publishReleaseBundle({
      bundle: fork,
      publishedBy: 'catalog-test-operator',
      runnable: true,
    }),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_FIELD' });
  const registered = await library.repository.publishReleaseBundle({
    bundle: fork,
    publishedBy: 'catalog-test-operator',
  });
  expect(registered.runnable).toBe(false);
  const forkPin = {
    ...methodologyReleasePinFromManifest(fork.manifest),
    custom: true,
    sourceRepository: fork.manifest.sourceRepository,
  };
  expect(
    (await library.resolver.inspectReleaseClosure({ methodologyRelease: forkPin })).releaseId,
  ).toBe(fork.manifest.releaseId);
  for (const resolver of [library.resolver, createPostgresLibrary(pool, { blobs }).resolver]) {
    await expect(
      resolver.loadReleaseClosure({ methodologyRelease: forkPin }),
    ).rejects.toMatchObject({ code: 'release_not_runnable' });
  }
  const { catalog } = await remoteCatalog();
  await expect(
    catalog.loadLibrary({
      workflowId: bundle.catalog.workflow.id,
      workflowVersion: 1,
      methodologyRelease: forkPin,
    }),
  ).rejects.toMatchObject({ code: 'release_not_runnable' });
});

it('keeps forks and workflow compositions immutable without a latest-version fallback', async () => {
  const content = {
    id: 'user-workflow',
    workflowId: 'user-workflow',
    workflowVersion: 4,
    sourceRef: null,
    placements: [],
    ruleRefs: [],
    scopeRefs: [],
    phases: [],
  };
  await library.repository.putWorkflowVersion({
    tenantId: 'default',
    workflowId: content.id,
    workflowVersion: 4,
    content,
  });
  const loaded = await library.loadLibrary({
    workflowId: content.id,
    workflowVersion: 4,
    methodologyRelease: pin,
  });
  expect(loaded.workflow).toEqual(content);
  await expect(
    library.loadLibrary({
      workflowId: content.id,
      workflowVersion: 5,
      methodologyRelease: pin,
    }),
  ).rejects.toMatchObject({ code: 'workflow_not_found' });
  await expect(
    library.repository.putWorkflowVersion({
      tenantId: 'default',
      workflowId: content.id,
      workflowVersion: 4,
      content: { ...content, sourceRef: 'changed' },
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
});

it('refuses an oversized catalog in PostgreSQL before transferring its record bodies', async () => {
  const tenantId = `bounded-${randomUUID()}`;
  try {
    for (const id of ['large-one', 'large-two'])
      await library.repository.putBlock({
        tenantId,
        type: 'RULE',
        blockId: id,
        version: 1,
        content: {
          id,
          tenantId,
          type: 'RULE',
          version: 1,
          name: id,
          data: 'x'.repeat(11 * 1024 * 1024),
        },
      });
    await expect(library.repository.listBlocks({ tenantId, type: 'RULE' })).rejects.toMatchObject({
      code: 'CATALOG_SIZE_LIMIT',
      statusCode: 413,
    });
  } finally {
    await pool.query('DELETE FROM library_blocks WHERE tenant_id=$1', [tenantId]);
  }
});
