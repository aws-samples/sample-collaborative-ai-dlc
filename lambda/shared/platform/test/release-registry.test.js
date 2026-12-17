import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { BlobServiceClient } from '@azure/storage-blob';
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';
import { buildReleaseBundle } from '../../aidlc-release.js';
import { customProfile, filesFromCompatibilityFixture } from '../../aidlc-compatibility.js';
import { profileFor } from '../../aidlc-compatibility-profiles.js';
import { readReleaseFidelityGaps } from '../../aidlc-release-fidelity.js';
import { AIDLC_RELEASE_IMPORTER_REVISION } from '../../aidlc-release-version.js';
import { initialReleaseRecord, releasePinFromRecord } from '../../release-registry-contract.js';
import { legacyReleaseBundle } from '../../test/fixtures/legacy-release.js';
import { createDatabase, migrateDatabase } from '../postgres/database.js';
import { catalogDigest } from '../postgres/catalog-records.js';
import { createPostgresReleaseRegistry } from '../postgres/release-registry.js';
import { createWorkflowCatalog } from '../postgres/workflow-catalog.js';
import {
  exportHistory,
  importHistory,
  validateHistoryBundle,
} from '../postgres/history-transfer.js';
import { createPlatform } from '../index.js';
import { createAzureBlobStore } from '../azure/blob.js';
import { createEntraIdentity } from '../azure/identity.js';
import { createAzureApi } from '../../../azure-api/http.js';

const tenantId = '11111111-2222-3333-4444-555555555555';
const audience = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
const databaseName = `release_test_${randomUUID().replaceAll('-', '')}`;
let root,
  pool,
  container,
  blobs,
  platform,
  handle,
  privateKey,
  admin,
  adminToken,
  readerToken,
  baseline;
const fixtureFiles = async (profileId) =>
  filesFromCompatibilityFixture({
    profileId,
    fixture: JSON.parse(
      await readFile(
        new URL(`../../test/fixtures/aidlc-compatibility/${profileId}.json`, import.meta.url),
        'utf8',
      ),
    ),
  });
const token = (adminRole = false) =>
  new SignJWT({
    tid: tenantId,
    ver: '2.0',
    scp: 'access_as_user',
    ...(adminRole ? { roles: ['Platform.Admin'] } : {}),
  })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(randomUUID())
    .setIssuedAt()
    .setExpirationTime('10m')
    .setProtectedHeader({ alg: 'RS256', kid: 'registry-test' })
    .sign(privateKey);
const call = async (path, accessToken = adminToken, method = 'GET', body) => {
  const response = await handle(
    new Request(`https://api.example.invalid/api${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return {
    status: response.status,
    body: response.status === 204 ? null : JSON.parse(response.body),
  };
};
const pathFor = (releaseId) => `/aidlc-releases/${encodeURIComponent(releaseId)}`;
const registerFork = async ({ unsupported = false } = {}) => {
  const custom = {
    repository: 'fixture/registry-fork',
    sha: createHash('sha256').update(randomUUID()).digest('hex').slice(0, 40),
    baseProfile: 'current-stable',
  };
  const files = await fixtureFiles(custom.baseProfile);
  if (unsupported) {
    const path = [...files.keys()].find((name) => name.startsWith('core/aidlc-common/stages/'));
    if (!path) throw new Error('The fixture must contain an authored stage');
    const text = files.get(path);
    files.set(
      path,
      /^mode:/m.test(text)
        ? text.replace(/^mode:.*$/m, 'mode: agent-team')
        : text.replace(/^---\n/, '---\nmode: agent-team\n'),
    );
  }
  const bundle = buildReleaseBundle({
    profile: customProfile({ ...custom, baseProfileId: custom.baseProfile }),
    files,
  });
  await platform.library.repository.publishReleaseBundle({ bundle, publishedBy: admin.userId });
  const result = await call('/aidlc-releases', adminToken, 'POST', { custom });
  expect(result.status).toBe(201);
  return { bundle, record: result.body.release };
};
const promote = async (record) => {
  const response = await call(pathFor(record.releaseId), adminToken, 'PATCH', {
    expectedRevision: record.revision,
    supportState: 'certified',
    visible: true,
  });
  expect(response.status).toBe(200);
  return response.body.release;
};

beforeAll(async () => {
  root = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  await root.query(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.PLATFORM_TEST_DATABASE);
  url.pathname = `/${databaseName}`;
  pool = createDatabase({ provider: 'local', connectionString: url.href });
  await migrateDatabase(pool);
  const service = BlobServiceClient.fromConnectionString(process.env.PLATFORM_TEST_BLOB_CONNECTION);
  container = service.getContainerClient(`registry-test-${randomUUID()}`);
  await container.create();
  blobs = createAzureBlobStore({ service, containerName: container.containerName });
  platform = await createPlatform({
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
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  const identity = createEntraIdentity({
    tenantId,
    audience,
    requiredScope: 'access_as_user',
    adminRole: 'Platform.Admin',
    identities: platform.identities,
    keySet: createLocalJWKSet({
      keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'registry-test' }],
    }),
  });
  handle = createAzureApi({
    platform: { ...platform, identity },
    origin: 'https://app.example.invalid',
  });
  adminToken = await token(true);
  readerToken = await token();
  admin = (await call('/auth/me')).body;
  baseline = buildReleaseBundle({
    profileId: 'current-stable',
    files: await fixtureFiles('current-stable'),
  });
  await platform.library.repository.publishReleaseBundle({
    bundle: baseline,
    publishedBy: admin.userId,
  });
  await platform.library.repository.putWorkflowVersion({
    tenantId: 'SYSTEM',
    workflowId: baseline.catalog.workflow.id,
    workflowVersion: baseline.catalog.workflow.workflowVersion,
    content: baseline.catalog.workflow,
  });
});
afterAll(async () => {
  await container?.delete();
  await pool?.end();
  if (root) {
    await root.query(`DROP DATABASE "${databaseName}"`);
    await root.end();
  }
});

it('uses the existing registry and content routes with admin-only decisions and private operator fields', async () => {
  expect((await call('/aidlc-release-profiles', readerToken)).status).toBe(403);
  expect(
    (await call('/aidlc-releases', readerToken, 'POST', { profileId: 'current-stable' })).status,
  ).toBe(403);
  expect(
    (
      await call('/aidlc-releases', adminToken, 'POST', {
        profileId: 'current-stable',
        runnable: true,
      })
    ).status,
  ).toBe(400);
  const registered = await call('/aidlc-releases', adminToken, 'POST', {
    profileId: 'current-stable',
  });
  expect(registered).toMatchObject({
    status: 201,
    body: { status: 'registered', release: { supportState: 'structurally-valid', visible: false } },
  });
  const record = registered.body.release;
  expect(
    (await call('/aidlc-releases', adminToken, 'POST', { profileId: 'current-stable' })).body,
  ).toEqual({ status: 'already-registered', release: record });
  const hidden = await call(`${pathFor(record.releaseId)}/blocks`, readerToken);
  const unknown = await call(`${pathFor('not-registered')}/blocks`, readerToken);
  expect(hidden.status).toBe(404);
  expect(hidden.body.error).toBe(unknown.body.error);
  expect((await call('/aidlc-releases', readerToken)).body.releases).toEqual([]);
  const contents = await call(`${pathFor(record.releaseId)}/blocks?type=stage`);
  expect(contents.status).toBe(200);
  expect(Object.keys(contents.body.blocks)).toEqual(['stage']);
  expect(contents.body.workflow).toMatchObject({
    id: baseline.catalog.workflow.id,
    readOnly: true,
  });
  expect(contents.body.release).not.toHaveProperty('registeredBy');
  const stage = baseline.catalog.blocks.STAGE[0];
  const detail = await call(`${pathFor(record.releaseId)}/blocks/stage/${stage.id}`);
  expect(detail.status).toBe(200);
  expect(detail.body.block).toMatchObject({
    source: 'release',
    releaseId: record.releaseId,
    readOnly: true,
  });
  expect(detail.body.block).not.toHaveProperty('bodyRef');
  expect(detail.body.body).toBe(
    baseline.objects.find((object) => object.key === stage.bodyRef.s3Key).body,
  );
  await promote(record);
  const selected = (await call('/aidlc-releases', readerToken)).body.releases[0];
  expect(selected.releaseId).toBe(record.releaseId);
  for (const field of [
    'manifestKey',
    'sourceSha',
    'closureDigest',
    'registeredBy',
    'certifiedBy',
    'notes',
  ])
    expect(selected).not.toHaveProperty(field);
  expect((await call('/aidlc-release-channels')).body).toMatchObject({
    pinningEnabled: false,
    executionEnabled: false,
  });
  expect(
    (await call('/aidlc-release-profiles')).body.profiles.find(
      (profile) => profile.profileId === 'current-stable',
    ),
  ).toMatchObject({ registered: true, published: true });
});

it('keeps explicit release previews separate from mutable SYSTEM definitions', async () => {
  const { library } = platform;
  const stage = baseline.catalog.blocks.STAGE[0];
  await library.repository.putBlock({
    tenantId: 'SYSTEM',
    type: 'STAGE',
    blockId: stage.id,
    version: 1,
    content: { ...stage, tenantId: 'SYSTEM', version: 1, name: 'Mutable SYSTEM replacement' },
  });
  const workflowId = baseline.catalog.workflow.id;
  const release = encodeURIComponent(baseline.manifest.releaseId);
  const compiled = await call(`/workflows/${workflowId}/compiled?release=${release}`, readerToken);
  expect(compiled.status).toBe(200);
  expect(JSON.stringify(compiled.body)).not.toContain('Mutable SYSTEM replacement');
  expect(compiled.body.phases).toEqual(baseline.catalog.workflow.phases);
  const preview = await call(
    `/workflows/${workflowId}/execution-preview?release=${release}&scope=${baseline.catalog.workflow.scopeRefs[0].scopeId}`,
    readerToken,
  );
  expect(preview).toMatchObject({ status: 200, body: { executionEnabled: false } });
  const borrowed = await call(`/workflows/${workflowId}/compiled?libraryRelease=${release}`);
  expect(borrowed).toMatchObject({
    status: 200,
    body: { libraryRelease: baseline.manifest.releaseId },
  });
  expect(
    (await call(`/workflows/${workflowId}/compiled?release=${release}&libraryRelease=${release}`))
      .status,
  ).toBe(400);
  expect((await call(`/workflows/${workflowId}/compiled?releaseImporterRevision=1`)).status).toBe(
    400,
  );
  expect(
    (await call(`/workflows/${workflowId}/compiled?release=unregistered`, readerToken)).status,
  ).toBe(404);
});

it('attaches release-backed rules without SYSTEM fallback, preserving user precedence and saved versions', async () => {
  const rule = baseline.catalog.blocks.RULE.find((entry) => entry.layer && entry.layer !== 'stage');
  expect(rule).toBeDefined();
  const workflowId = `release-rules-${randomUUID()}`;
  expect(
    (
      await call('/workflows', adminToken, 'POST', {
        id: workflowId,
        name: 'Release-backed rules',
      })
    ).status,
  ).toBe(201);
  const path = `/workflows/${workflowId}/rules`;
  const query = `?libraryRelease=${encodeURIComponent(baseline.manifest.releaseId)}`;
  const body = { ruleId: rule.id, layer: rule.layer };
  expect((await call(path, adminToken, 'POST', body)).body.code).toBe('rule_not_found');
  const userLayer = rule.layer === 'org' ? 'team' : 'org';
  await platform.library.repository.putBlock({
    tenantId: 'SYSTEM',
    type: 'RULE',
    blockId: rule.id,
    version: 1,
    content: { ...rule, tenantId: 'SYSTEM', version: 1, layer: userLayer },
  });
  expect((await call(`${path}${query}`, readerToken, 'POST', body)).status).toBe(403);
  expect(await call(`${path}${query}`, adminToken, 'POST', body)).toMatchObject({
    status: 201,
    body: { ...body, ruleTenant: 'SYSTEM' },
  });
  expect(
    (
      await platform.library.repository.getWorkflowVersion({
        tenantId: 'default',
        workflowId,
        workflowVersion: 1,
      })
    ).ruleRefs,
  ).toEqual([]);
  expect((await call(`${path}${query}`, adminToken, 'POST', body)).body.code).toBe(
    'rule_already_attached',
  );
  expect((await call(`/workflows/${workflowId}/compiled${query}`)).body.rules.unresolved).toEqual(
    [],
  );
  const pin = releasePinFromRecord(await platform.releases.getRelease(baseline.manifest.releaseId));
  const captured = {
    workflowId,
    workflowVersion: 2,
    methodologyRelease: pin,
    methodologyPins: {},
  };
  expect((await platform.library.loadLibrary(captured)).library.rulesById[rule.id].layer).toBe(
    rule.layer,
  );
  const userWorkflow = `user-rules-${randomUUID()}`;
  await call('/workflows', adminToken, 'POST', { id: userWorkflow, name: 'User rule precedence' });
  expect(
    (
      await call('/blocks/rule', adminToken, 'POST', {
        id: rule.id,
        name: 'User rule override',
        layer: userLayer,
      })
    ).status,
  ).toBe(201);
  try {
    const userPath = `/workflows/${userWorkflow}/rules`;
    expect(
      (
        await call(`${userPath}${query}`, adminToken, 'POST', {
          ...body,
          ruleTenant: 'SYSTEM',
        })
      ).body.code,
    ).toBe('rule_layer_mismatch');
    expect(
      (
        await call(`${userPath}?libraryRelease=unregistered`, adminToken, 'POST', {
          ruleId: rule.id,
          layer: userLayer,
        })
      ).body.code,
    ).toBe('release_not_found');
    expect(
      await call(`${userPath}${query}`, adminToken, 'POST', {
        ruleId: rule.id,
        layer: userLayer,
      }),
    ).toMatchObject({ status: 201, body: { ruleTenant: 'default', layer: userLayer } });
    expect((await platform.library.loadLibrary(captured)).library.rulesById[rule.id].layer).toBe(
      rule.layer,
    );
    const missingId = `only-system-${randomUUID()}`;
    await platform.library.repository.putBlock({
      tenantId: 'SYSTEM',
      type: 'RULE',
      blockId: missingId,
      version: 1,
      content: {
        id: missingId,
        type: 'RULE',
        tenantId: 'SYSTEM',
        version: 1,
        name: 'Not in release',
        layer: 'org',
      },
    });
    expect(
      (
        await call(`${userPath}${query}`, adminToken, 'POST', {
          ruleId: missingId,
          layer: 'org',
        })
      ).body.code,
    ).toBe('rule_not_found');
    const fork = await registerFork();
    expect(
      (
        await call(
          `${userPath}?libraryRelease=${encodeURIComponent(fork.record.releaseId)}`,
          adminToken,
          'POST',
          {
            ruleId: missingId,
            layer: 'org',
          },
        )
      ).body.code,
    ).toBe('release_not_runnable');
  } finally {
    await platform.library.repository.changeBlock({
      actor: admin,
      action: 'delete',
      type: 'RULE',
      blockId: rule.id,
    });
    await platform.library.repository.putBlock({
      tenantId: 'SYSTEM',
      type: 'RULE',
      blockId: rule.id,
      version: 2,
      content: { ...rule, tenantId: 'SYSTEM', version: 2 },
    });
  }
});

it('rechecks the author after a release read before committing a rule-reference mutation', async () => {
  const accessToken = await token(true);
  const actor = (await call('/auth/me', accessToken)).body;
  const workflowId = `rule-owner-${randomUUID()}`;
  await call('/workflows', adminToken, 'POST', { id: workflowId, name: 'Fenced rule write' });
  const rule = baseline.catalog.blocks.RULE.find((entry) => entry.layer && entry.layer !== 'stage');
  const repository = createWorkflowCatalog(pool, {
    resolveReleaseRule: async () => {
      await pool.query('UPDATE platform_users SET deletion=$2 WHERE user_id=$1', [
        actor.userId,
        { state: 'checking', operationId: randomUUID() },
      ]);
      return { ...rule, tenantId: 'SYSTEM' };
    },
  });
  try {
    await expect(
      repository.changeWorkflow({
        actor,
        action: 'add-rule',
        workflowId,
        libraryRelease: baseline.manifest.releaseId,
        input: { ruleId: rule.id, layer: rule.layer, ifVersion: 1 },
      }),
    ).rejects.toMatchObject({ code: 'USER_DELETING' });
    expect(
      (await repository.getWorkflowDefinition({ tenantId: 'default', workflowId })).workflowVersion,
    ).toBe(1);
  } finally {
    await pool.query('UPDATE platform_users SET deletion=NULL WHERE user_id=$1', [actor.userId]);
  }
});

it('refuses forged capability evidence and only promotes a custom fork after inspecting its immutable closure', async () => {
  const blocked = await registerFork({ unsupported: true });
  expect(blocked.record).toMatchObject({ custom: true, runnable: false });
  expect(blocked.record.unhonouredValues).toContainEqual({
    blockType: 'STAGE',
    field: 'mode',
    value: 'agent-team',
  });
  const forged = {
    ...(await platform.releases.getRelease(blocked.record.releaseId)),
    fidelityGaps: [],
  };
  await pool.query(
    'UPDATE release_registry_versions SET data=$3,digest=$4 WHERE release_id=$1 AND revision=$2',
    [forged.releaseId, forged.revision, forged, catalogDigest(forged)],
  );
  const failed = await call(pathFor(forged.releaseId), adminToken, 'PATCH', {
    expectedRevision: forged.revision,
    supportState: 'certified',
    visible: true,
  });
  expect(failed).toMatchObject({ status: 400, body: { code: 'release_capability_unhandled' } });
  expect(await platform.releases.getRelease(forged.releaseId)).toMatchObject({
    revision: 1,
    runnable: false,
  });
  const accepted = await registerFork();
  const pin = releasePinFromRecord(accepted.record);
  expect((await call(`${pathFor(accepted.record.releaseId)}/blocks`)).status).toBe(200);
  await expect(
    platform.library.resolver.loadReleaseClosure({ methodologyRelease: pin }),
  ).rejects.toMatchObject({ code: 'release_not_runnable' });
  const approved = await promote(accepted.record);
  expect(approved.runnable).toBe(true);
  expect(
    (await platform.library.resolver.loadReleaseClosure({ methodologyRelease: pin })).releaseId,
  ).toBe(accepted.record.releaseId);
  const hidden = await platform.releases.updateRelease({
    actor: admin,
    releaseId: approved.releaseId,
    expectedRevision: approved.revision,
    patch: { supportState: 'existing-only', visible: false },
  });
  expect(hidden.runnable).toBe(true);
  expect(
    (await platform.library.resolver.loadReleaseClosure({ methodologyRelease: pin })).releaseId,
  ).toBe(accepted.record.releaseId);
});

it('fences concurrent release decisions, channel moves and clears without reusing old channel revisions', async () => {
  const { record } = await registerFork();
  const selectable = await platform.releases.updateRelease({
    actor: admin,
    releaseId: record.releaseId,
    expectedRevision: record.revision,
    patch: { supportState: 'selectable', visible: true },
  });
  await expect(
    platform.releases.setChannel({
      actor: admin,
      channel: 'stable',
      releaseId: selectable.releaseId,
      expectedRevision: null,
    }),
  ).rejects.toMatchObject({ code: 'release_not_selectable' });
  const ready = await promote(selectable);
  const outcomes = await Promise.allSettled([
    platform.releases.setChannel({
      actor: admin,
      channel: 'candidate',
      releaseId: ready.releaseId,
      expectedRevision: null,
    }),
    platform.releases.updateRelease({
      actor: admin,
      releaseId: ready.releaseId,
      expectedRevision: ready.revision,
      patch: { visible: false },
    }),
  ]);
  expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
  expect(outcomes.find((outcome) => outcome.status === 'rejected').reason.code).toMatch(
    /^release_(channel_pinned|revision_conflict|not_selectable)$/,
  );
  let current = await platform.releases.getRelease(ready.releaseId);
  if (!current.visible) current = await promote(current);
  let channel = (await platform.releases.getChannels()).candidate;
  if (!channel)
    channel = await platform.releases.setChannel({
      actor: admin,
      channel: 'candidate',
      releaseId: current.releaseId,
      expectedRevision: null,
    });
  await expect(
    platform.releases.updateRelease({
      actor: admin,
      releaseId: current.releaseId,
      expectedRevision: current.revision,
      patch: { supportState: 'existing-only' },
    }),
  ).rejects.toMatchObject({ code: 'release_channel_pinned' });
  expect(
    (
      await call('/aidlc-release-channels/candidate', adminToken, 'PUT', {
        releaseId: current.releaseId,
      })
    ).status,
  ).toBe(400);
  await platform.releases.clearChannel({
    actor: admin,
    channel: 'candidate',
    expectedRevision: channel.revision,
  });
  const recreated = await platform.releases.setChannel({
    actor: admin,
    channel: 'candidate',
    releaseId: current.releaseId,
    expectedRevision: null,
  });
  expect(recreated.revision).toBeGreaterThan(channel.revision);
  await expect(
    platform.releases.clearChannel({
      actor: admin,
      channel: 'candidate',
      expectedRevision: channel.revision,
    }),
  ).rejects.toMatchObject({ code: 'release_revision_conflict' });
  const decision = {
    actor: admin,
    releaseId: current.releaseId,
    expectedRevision: current.revision,
  };
  const edits = await Promise.allSettled([
    platform.releases.updateRelease({ ...decision, patch: { notes: 'First reviewer' } }),
    platform.releases.updateRelease({ ...decision, patch: { notes: 'Second reviewer' } }),
  ]);
  expect(edits.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
  expect(edits.find((outcome) => outcome.status === 'rejected').reason.code).toBe(
    'release_revision_conflict',
  );
});

it('rechecks the author after storage reads and refuses corrupt content without publishing a decision', async () => {
  const { record, bundle } = await registerFork();
  const tokenValue = await token(true);
  const actor = (await call('/auth/me', tokenValue)).body;
  const reached = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let first = true;
  const registry = createPostgresReleaseRegistry(pool, {
    repository: {
      ...platform.library.repository,
      readText: async (...args) => {
        if (first) {
          first = false;
          reached.resolve();
          await resume.promise;
        }
        return platform.library.repository.readText(...args);
      },
    },
  });
  const pending = registry.updateRelease({
    actor,
    releaseId: record.releaseId,
    expectedRevision: 1,
    patch: { supportState: 'certified' },
  });
  const rejected = expect(pending).rejects.toMatchObject({ code: 'USER_DELETING' });
  await reached.promise;
  try {
    await pool.query('UPDATE platform_users SET deletion=$2 WHERE user_id=$1', [
      actor.userId,
      { status: 'pending' },
    ]);
    resume.resolve();
    await rejected;
  } finally {
    resume.resolve();
    await pool.query('UPDATE platform_users SET deletion=NULL WHERE user_id=$1', [actor.userId]);
  }
  expect((await platform.releases.getRelease(record.releaseId)).revision).toBe(1);
  const object = bundle.objects[0];
  const original = (
    await pool.query('SELECT digest FROM catalog_objects WHERE object_key=$1', [object.key])
  ).rows[0].digest;
  await pool.query('UPDATE catalog_objects SET digest=$2 WHERE object_key=$1', [
    object.key,
    '0'.repeat(64),
  ]);
  try {
    await expect(
      platform.releases.updateRelease({
        actor: admin,
        releaseId: record.releaseId,
        expectedRevision: 1,
        patch: { supportState: 'certified' },
      }),
    ).rejects.toMatchObject({ code: 'release_conflict' });
  } finally {
    await pool.query('UPDATE catalog_objects SET digest=$2 WHERE object_key=$1', [
      object.key,
      original,
    ]);
  }
  expect((await platform.releases.getRelease(record.releaseId)).revision).toBe(1);
});

it('upgrades only the selection pointer and retains the previous immutable closure and audit history', async () => {
  const profileId = 'v2.9.0';
  const bundle = buildReleaseBundle({ profileId, files: await fixtureFiles(profileId) });
  const legacy = legacyReleaseBundle(bundle);
  for (const publication of [bundle, legacy])
    await platform.library.repository.publishReleaseBundle({
      bundle: publication,
      publishedBy: admin.userId,
    });
  const old = initialReleaseRecord({
    manifest: legacy.manifest,
    profile: profileFor(profileId),
    actor: admin.userId,
    now: new Date().toISOString(),
    fidelityGaps: await readReleaseFidelityGaps({
      manifest: legacy.manifest,
      readText: platform.library.repository.readText,
    }),
  });
  await pool.query(
    'INSERT INTO release_registry_versions(release_id,revision,manifest_key,data,digest) VALUES($1,$2,$3,$4,$5)',
    [old.releaseId, old.revision, old.manifestKey, old, catalogDigest(old)],
  );
  const capturedPin = releasePinFromRecord(old);
  const upgraded = await call(pathFor(old.releaseId), adminToken, 'PATCH', {
    expectedRevision: 1,
    importerRevision: AIDLC_RELEASE_IMPORTER_REVISION,
  });
  expect(upgraded).toMatchObject({
    status: 200,
    body: {
      status: 'upgraded',
      release: { importerRevision: AIDLC_RELEASE_IMPORTER_REVISION, revision: 2 },
    },
  });
  expect(upgraded.body.release.importerHistory[0].from.closureDigest).toBe(
    legacy.manifest.closureDigest,
  );
  expect(
    (await platform.library.resolver.loadReleaseClosure({ methodologyRelease: capturedPin }))
      .closureDigest,
  ).toBe(legacy.manifest.closureDigest);
  expect(
    await platform.releases.readableRelease({
      releaseId: old.releaseId,
      importerRevision: 1,
      isAdmin: true,
    }),
  ).toMatchObject({ closureDigest: legacy.manifest.closureDigest });
  const project = (await call('/projects', adminToken, 'POST', { name: 'Historical release pin' }))
    .body;
  const intentId = randomUUID();
  await platform.execution.createExecution({
    executionId: intentId,
    intentId,
    projectId: project.id,
    status: 'SUCCEEDED',
    workflowId: bundle.catalog.workflow.id,
    workflowVersion: 1,
    methodologyRelease: capturedPin,
    aidlcRepoRef: capturedPin.sourceSha,
  });
  await platform.knowledge.ensureIntent({
    projectId: project.id,
    intentId,
    title: 'Historical release pin',
    revision: 0,
  });
  const context = new URLSearchParams({
    projectId: project.id,
    intentId,
    releaseImporterRevision: '1',
    scope: bundle.catalog.workflow.scopeRefs[0].scopeId,
  });
  const previewPath = `/workflows/${bundle.catalog.workflow.id}/execution-preview`;
  expect(await call(`${previewPath}?${context}`)).toMatchObject({
    status: 200,
    body: { executionEnabled: false },
  });
  context.set('releaseImporterRevision', String(AIDLC_RELEASE_IMPORTER_REVISION));
  expect((await call(`${previewPath}?${context}`)).status).toBe(409);
  expect((await call(`${previewPath}?${context}`, readerToken)).status).toBe(403);
  expect((await platform.execution.getExecution(intentId)).methodologyRelease).toEqual(capturedPin);
  expect(
    (
      await call(pathFor(old.releaseId), adminToken, 'PATCH', {
        expectedRevision: 1,
        importerRevision: AIDLC_RELEASE_IMPORTER_REVISION,
      })
    ).body.status,
  ).toBe('already-current');
  expect(
    (
      await call(pathFor(old.releaseId), adminToken, 'PATCH', {
        expectedRevision: 2,
        importerRevision: 1,
      })
    ).status,
  ).toBe(400);
});

it('transfers immutable decision history without activating source channels or fork promotions', async () => {
  const bundle = await exportHistory(pool, blobs, { provider: 'local' });
  expect(bundle.datasets.releaseRegistryVersions.length).toBeGreaterThan(1);
  expect(bundle.datasets.releaseChannelVersions.length).toBeGreaterThan(1);
  expect(bundle.datasets.releaseRegistryVersions.every((row) => row.historical_only)).toBe(true);
  const forged = structuredClone(bundle);
  forged.datasets.releaseRegistryVersions[0].historical_only = false;
  expect(() => validateHistoryBundle(forged)).toThrow('Invalid historical release decision');
  const name = `release_import_${randomUUID().replaceAll('-', '')}`;
  await root.query(`CREATE DATABASE "${name}"`);
  const url = new URL(process.env.PLATFORM_TEST_DATABASE);
  url.pathname = `/${name}`;
  const targetPool = createDatabase({ provider: 'local', connectionString: url.href });
  const targetContainer = BlobServiceClient.fromConnectionString(
    process.env.PLATFORM_TEST_BLOB_CONNECTION,
  ).getContainerClient(`registry-import-${randomUUID()}`);
  try {
    await targetContainer.create();
    await migrateDatabase(targetPool);
    const targetBlobs = createAzureBlobStore({
      service: BlobServiceClient.fromConnectionString(process.env.PLATFORM_TEST_BLOB_CONNECTION),
      containerName: targetContainer.containerName,
    });
    const target = await createPlatform({
      provider: 'local',
      pool: targetPool,
      blobs: targetBlobs,
      binding: platform.binding,
    });
    const identities = Object.fromEntries(
      bundle.datasets.users.map((user) => [
        user.user_id,
        { issuer: 'https://target.example.invalid', subject: user.user_id },
      ]),
    );
    expect(
      await importHistory(targetPool, targetBlobs, bundle, {
        identities,
        expectedIssuer: 'https://target.example.invalid',
        apply: true,
      }),
    ).toMatchObject({ applied: true, historicalOnly: true, requiresReauthorization: true });
    expect(await target.releases.listReleases()).toEqual([]);
    expect(await target.releases.getChannels()).toEqual({
      stable: null,
      candidate: null,
      preview: null,
    });
    const promoted = bundle.datasets.releaseRegistryVersions.find(
      (row) => row.data.custom && row.data.runnable,
    ).data;
    await expect(
      target.library.resolver.loadReleaseClosure({
        methodologyRelease: releasePinFromRecord(promoted),
      }),
    ).rejects.toMatchObject({ code: 'release_not_runnable' });
    expect(
      (await targetPool.query('SELECT count(*) FROM release_registry_versions')).rows[0].count,
    ).toBe(String(bundle.datasets.releaseRegistryVersions.length));
    const registered = await target.releases.registerRelease({
      actor: admin,
      profileId: 'current-stable',
    });
    expect(registered.release).toMatchObject({
      visible: false,
      supportState: 'structurally-valid',
    });
    expect(registered.release.revision).toBeGreaterThan(1);
  } finally {
    await targetContainer.delete();
    await targetPool.end();
    await root.query(`DROP DATABASE "${name}"`);
  }
});
