import { beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  ScanCommand,
  BatchWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { CORE_FILES } from '../../shared/test/fixtures/repo-files.js';
import { buildFromFiles } from '../../shared/block-mappers.js';
import { filesFromCompatibilityFixture } from '../../shared/aidlc-compatibility.js';
import {
  AIDLC_COMPATIBILITY_PROFILES,
  customProfile,
} from '../../shared/aidlc-compatibility-profiles.js';
import { fetchCoreFiles, fetchRepoFiles } from '../../shared/repo-fetch.js';
import { MAX_DISTRIBUTION_BYTES } from '../../shared/distribution-archive.js';
import { AIDLC_RELEASE_IMPORTER_REVISION } from '../../shared/aidlc-release.js';
import { loadWorkflowComposition } from '../../shared/v2-workflow-plan.js';
import {
  DEFAULT_STAGE_PERMISSIONS,
  previewStageResponsibilities,
  validateStagePolicies,
} from '../../shared/stage-responsibilities.js';

const { registerReleaseMock, getReleaseMock, upgradeReleaseClosureMock } = vi.hoisted(() => ({
  upgradeReleaseClosureMock: vi.fn(),
  registerReleaseMock: vi.fn(),
  getReleaseMock: vi.fn(),
}));

const BLOCKS_TABLE = 'blocks-test';
const ARTIFACTS_BUCKET = 'artifacts-test';
const REF = 'a'.repeat(40);

// Mock the repo fetch so the seed reads the fixture tree, not the network.
// A custom import reads core/ and dist/<harness>/ in one download through
// fetchRepoFiles. The double serves core/ from the fetchCoreFiles mock (called
// with the same source, minus the fetch limits, so a test can configure and
// assert one function) and dist/ from `forkDist.files`.
const forkDist = vi.hoisted(() => ({ files: new Map() }));
vi.mock('../../shared/repo-fetch.js', () => {
  const coreFilesMock = vi.fn(async () => CORE_FILES);
  return {
    MAX_REPO_FILES: 5_000,
    MAX_REPO_RETAINED_BYTES: 50 * 1024 * 1024,
    fetchCoreFiles: coreFilesMock,
    fetchRepoFiles: vi.fn(async (ref, options) => {
      const {
        prefixes: _prefixes,
        maxFiles: _maxFiles,
        maxRetainedBytes: _bytes,
        ...source
      } = options;
      const core = await coreFilesMock(ref, source);
      return new Map([
        ...[...core].map(([path, body]) => [path, Buffer.from(body)]),
        ...forkDist.files,
      ]);
    }),
  };
});
vi.mock('../../shared/release-registry.js', async (importOriginal) => ({
  isAccessDenied: (await importOriginal()).isAccessDenied,
  isReleaseRegistryError: (await importOriginal()).isReleaseRegistryError,
  ReleaseRegistryError: (await importOriginal()).ReleaseRegistryError,
  registerRelease: registerReleaseMock,
  getRelease: getReleaseMock,
  upgradeReleaseClosure: upgradeReleaseClosureMock,
}));

const RELEASE_PROFILE = 'current-stable';
const releaseFiles = (profileId = RELEASE_PROFILE) =>
  filesFromCompatibilityFixture({
    profileId,
    fixture: JSON.parse(
      readFileSync(
        new URL(
          `../../shared/test/fixtures/aidlc-compatibility/${profileId}.json`,
          import.meta.url,
        ),
        'utf8',
      ),
    ),
  });

const ddbMock = mockClient(DynamoDBDocumentClient);
const s3Mock = mockClient(S3Client);

const tableStore = new Map();
const s3Store = new Map();
const keyOf = (pk, sk) => `${pk}|${sk}`;

const condFail = () => {
  const e = new Error('The conditional request failed');
  e.name = 'ConditionalCheckFailedException';
  return e;
};

const installFakes = () => {
  ddbMock.reset();
  s3Mock.reset();
  tableStore.clear();
  s3Store.clear();

  ddbMock.on(PutCommand).callsFake((input) => {
    const item = input.Item;
    const k = keyOf(item.pk, item.sk);
    if (input.ConditionExpression === 'attribute_not_exists(pk)' && tableStore.has(k)) {
      throw condFail();
    }
    tableStore.set(k, { ...item });
    return {};
  });

  ddbMock.on(ScanCommand).callsFake(() => {
    const items = [...tableStore.values()].filter(
      (i) => i.pk.startsWith('BLOCK#SYSTEM#') || i.pk.startsWith('WF#SYSTEM#'),
    );
    return { Items: items.map((i) => ({ pk: i.pk, sk: i.sk })) };
  });

  ddbMock.on(QueryCommand).callsFake(({ ExpressionAttributeValues: values }) => ({
    Items: [...tableStore.values()].filter(
      (item) => item.pk === values[':pk'] && item.sk.startsWith(values[':v']),
    ),
  }));

  ddbMock.on(BatchWriteCommand).callsFake((input) => {
    for (const reqs of Object.values(input.RequestItems)) {
      for (const req of reqs) {
        if (req.DeleteRequest) {
          const { pk, sk } = req.DeleteRequest.Key;
          tableStore.delete(keyOf(pk, sk));
        } else if (req.PutRequest) {
          const item = req.PutRequest.Item;
          tableStore.set(keyOf(item.pk, item.sk), { ...item });
        }
      }
    }
    return {};
  });

  s3Mock.on(PutObjectCommand).callsFake((input) => {
    // Honour IfNoneMatch so immutable-write paths exercise their real
    // already-exists branch instead of silently overwriting.
    if (input.IfNoneMatch === '*' && s3Store.has(input.Key)) {
      const error = new Error('At least one of the pre-conditions you specified did not hold');
      error.name = 'PreconditionFailed';
      error.$metadata = { httpStatusCode: 412 };
      throw error;
    }
    s3Store.set(input.Key, input.Body);
    return {};
  });

  s3Mock.on(GetObjectCommand).callsFake((input) => {
    if (!s3Store.has(input.Key)) {
      const error = new Error('The specified key does not exist.');
      error.name = 'NoSuchKey';
      error.$metadata = { httpStatusCode: 404 };
      throw error;
    }
    return { Body: { transformToString: async () => String(s3Store.get(input.Key)) } };
  });
};

// The blocks + workflow the fixtures compile to (the seed should write these).
const { blocks: FIXTURE_BLOCKS, runtimeFiles: FIXTURE_RUNTIME } = buildFromFiles(CORE_FILES);
const BLOCK_COUNT = FIXTURE_BLOCKS.length;
const TOTAL = BLOCK_COUNT + 1; // + the one workflow

const previewSystemWorkflow = async () => {
  const workflow = await loadWorkflowComposition({
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    tableName: BLOCKS_TABLE,
    workflowId: 'aidlc-v2',
    workflowVersion: 1,
  });
  return previewStageResponsibilities({
    workflow,
    members: [
      { userId: 'po', membershipRole: 'member', effectiveRoles: ['product-owner'] },
      { userId: 'owner', membershipRole: 'owner', effectiveRoles: [] },
    ],
  });
};

let handler;

beforeAll(async () => {
  process.env.BLOCKS_TABLE = BLOCKS_TABLE;
  process.env.ARTIFACTS_BUCKET = ARTIFACTS_BUCKET;
  process.env.AIDLC_REPO_REF = REF;
  ({ handler } = await import('../index.js'));
});

beforeEach(() => {
  getReleaseMock.mockReset().mockResolvedValue(null);
  upgradeReleaseClosureMock.mockReset().mockResolvedValue({ status: 'upgraded' });
  registerReleaseMock.mockReset().mockImplementation(async ({ profileId }) => ({
    status: 'registered',
    release: { profileId },
  }));
  fetchCoreFiles.mockImplementation(async () => CORE_FILES);
  installFakes();
});

describe('seed-blocks handler', () => {
  it('dry-run writes nothing but reports every block + the workflow', async () => {
    const result = await handler({ dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.ref).toBe(REF);
    expect(result.seeded).toHaveLength(TOTAL);
    expect(result.skipped).toHaveLength(0);
    expect(tableStore.size).toBe(0);
    expect(s3Store.size).toBe(0);
  });

  it('seeds each block as a SYSTEM V#latest + V#1 pair', async () => {
    const result = await handler({});
    expect(result.seeded).toHaveLength(TOTAL);
    expect([...tableStore.values()].find((item) => item.blockType === 'STAGE')?.sourceRef).toBe(
      REF,
    );
    expect(result.skipped).toHaveLength(0);
    for (const block of FIXTURE_BLOCKS) {
      const pk = `BLOCK#SYSTEM#${block.type}#${block.id}`;
      expect(tableStore.has(`${pk}|V#latest`)).toBe(true);
      expect(tableStore.has(`${pk}|V#1`)).toBe(true);
      expect(tableStore.get(`${pk}|V#latest`).GSI1PK).toBe(`TENANT#SYSTEM#${block.type}`);
      expect(tableStore.get(`${pk}|V#1`).GSI1PK).toBeUndefined();
    }
  });

  it('externalizes every block body to S3 and stores a pointer, not inline text', async () => {
    await handler({});
    for (const block of FIXTURE_BLOCKS.filter((b) => b.body)) {
      const item = tableStore.get(`BLOCK#SYSTEM#${block.type}#${block.id}|V#latest`);
      expect(item.bodyRef).toBeTruthy();
      expect(item.bodyRef.s3Key).toMatch(/^blocks\/bodies\/sha256\//);
      expect(item.body).toBeUndefined();
      expect(s3Store.get(item.bodyRef.s3Key)).toBe(block.body);
    }
  });

  it('attaches each sensor script as a scriptRef pointing at S3', async () => {
    await handler({});
    const linter = tableStore.get('BLOCK#SYSTEM#SENSOR#linter|V#latest');
    expect(linter.scriptRef).toBeTruthy();
    expect(linter.scriptRef.s3Key).toMatch(/^blocks\/scripts\/sha256\//);
    expect(s3Store.get(linter.scriptRef.s3Key)).toContain('linter sensor script');
    // A block with no script carries no scriptRef.
    const agent = tableStore.get('BLOCK#SYSTEM#AGENT#aidlc-product-agent|V#latest');
    expect(agent.scriptRef).toBeUndefined();
  });

  it('seeds the new editable SKILL and TEMPLATE block types', async () => {
    await handler({});
    const skill = tableStore.get('BLOCK#SYSTEM#SKILL#aidlc-replay|V#latest');
    expect(skill).toBeTruthy();
    expect(skill.userInvocable).toBe(true);
    expect(skill.classification).toBe('read-only');
    const tmpl = tableStore.get('BLOCK#SYSTEM#TEMPLATE#onboarding|V#latest');
    expect(tmpl).toBeTruthy();
    expect(tmpl.bodyRef).toBeTruthy();
  });

  it('seeds the stage authored fields (reviewer, brownfield conditionalOn) — flat', async () => {
    await handler({});
    const stage = tableStore.get('BLOCK#SYSTEM#STAGE#application-design|V#latest');
    expect(stage.reviewer).toBe('aidlc-architecture-reviewer-agent');
    expect(stage.reviewerMaxIterations).toBe(2);
    const archEdge = stage.consumes.find((i) => i.artifact === 'architecture');
    expect(archEdge.conditionalOn).toBe('brownfield');
    const intent = tableStore.get('BLOCK#SYSTEM#STAGE#intent-capture|V#latest');
    expect(intent.reviewer).toBeNull();
  });

  it('writes the internal runtime snapshot under aidlc-runtime/<ref>/ + a manifest', async () => {
    const result = await handler({});
    expect(result.runtimeFiles).toBe(FIXTURE_RUNTIME.size);
    for (const repoPath of FIXTURE_RUNTIME.keys()) {
      expect(s3Store.get(`aidlc-runtime/${REF}/${repoPath}`)).toBeTruthy();
    }
    const manifest = JSON.parse(s3Store.get(`aidlc-runtime/${REF}/manifest.json`));
    expect(manifest.ref).toBe(REF);
    expect(manifest.runtimeFiles).toContain('core/aidlc-common/protocols/stage-protocol.md');
    expect(manifest.sensorScripts).toContain('core/tools/aidlc-sensor-linter.ts');
  });

  it('writes a body-free methodology catalog for historical exports', async () => {
    const result = await handler({});
    const key = `aidlc-catalogs/v1/${REF}.json`;
    expect(result.methodologyCatalog).toBe(key);
    const catalog = JSON.parse(s3Store.get(key));
    expect(catalog.ref).toBe(REF);
    expect(catalog.workflow.id).toBe('aidlc-v2');
    expect(catalog.blocks.STAGE.length).toBeGreaterThan(0);
    expect(catalog.blocks.STAGE[0].body).toBeUndefined();
    expect(catalog.blocks.STAGE[0].bodyRef.s3Key).toMatch(/^blocks\/bodies\/sha256\//);
  });

  it('does not seed runtime files as editable blocks', async () => {
    await handler({});
    expect(tableStore.has('BLOCK#SYSTEM#TOOL#aidlc-orchestrate|V#latest')).toBe(false);
    const blockKeys = [...tableStore.keys()].filter((k) => k.startsWith('BLOCK#'));
    expect(blockKeys.some((k) => k.includes('orchestrate'))).toBe(false);
  });

  it('is idempotent: a second run skips everything already seeded', async () => {
    await handler({});
    const sizeAfterFirst = tableStore.size;
    const result = await handler({});
    expect(result.seeded).toHaveLength(0);
    expect(result.skipped).toHaveLength(TOTAL);
    expect(tableStore.size).toBe(sizeAfterFirst);
  });

  it('uses the ref from the event, overriding the env default', async () => {
    const overrideRef = 'b'.repeat(40);
    const result = await handler({ ref: overrideRef });
    expect(result.ref).toBe(overrideRef);
    expect(s3Store.has(`aidlc-runtime/${overrideRef}/manifest.json`)).toBe(true);
  });

  it('retains the previous commit catalog across a SYSTEM reseed', async () => {
    const nextRef = 'b'.repeat(40);
    await handler({ ref: REF });
    await handler({ ref: nextRef, reseed: true });

    expect(s3Store.has(`aidlc-catalogs/v1/${REF}.json`)).toBe(true);
    expect(s3Store.has(`aidlc-catalogs/v1/${nextRef}.json`)).toBe(true);
  });

  it('seeds the aidlc-v2 workflow partition (META + phases + placements)', async () => {
    await handler({});
    const pk = 'WF#SYSTEM#aidlc-v2';
    const meta = tableStore.get(`${pk}|META`);
    expect(meta).toBeTruthy();
    expect(meta.status).toBe('PUBLISHED');
    expect(meta.GSI1PK).toBe('TENANT#SYSTEM#WORKFLOW');
    expect(tableStore.has(`${pk}|V#1#META`)).toBe(true);
    expect(tableStore.has(`${pk}|PHASE#02#ideation`)).toBe(true);
    expect(tableStore.has(`${pk}|PLACEMENT#intent-capture`)).toBe(true);
    const snapshot = tableStore.get(`${pk}|V#1#PLACEMENT#intent-capture`);
    expect(snapshot.pinnedVersion).toBe(1);
    // SCOPEREF rows — the compiled scopeGrid (create-project scope picker) is
    // empty without them.
    expect(tableStore.has(`${pk}|SCOPEREF#feature`)).toBe(true);
    expect(tableStore.has(`${pk}|SCOPEREF#mvp`)).toBe(true);
    expect(tableStore.has(`${pk}|V#1#SCOPEREF#feature`)).toBe(true);
  });

  it('previews the seeded SYSTEM workflow with saved default responsibilities and no fork', async () => {
    await handler({});
    const pk = 'WF#SYSTEM#aidlc-v2';
    const policy = tableStore.get(`${pk}|META`).cedarPolicies;
    expect(() => validateStagePolicies(policy)).not.toThrow();
    expect(tableStore.get(`${pk}|V#1#META`).cedarPolicies).toBe(policy);
    for (const item of tableStore.values()) {
      if (item.pk === pk && item.type === 'StagePlacement') {
        expect(item.permissions).toEqual(DEFAULT_STAGE_PERMISSIONS[item.stageId] ?? null);
        for (const version of ['V#latest', 'V#1']) {
          const block = tableStore.get(`BLOCK#SYSTEM#STAGE#${item.stageId}|${version}`);
          expect(block.permissions).toEqual(item.permissions);
        }
      }
    }

    const preview = await previewSystemWorkflow();
    expect(preview).toMatchObject({
      previewOnly: true,
      workflowId: 'aidlc-v2',
      workflowVersion: 1,
    });
    expect(preview.stages.find((stage) => stage.stageId === 'intent-capture')).toMatchObject({
      reason: 'decision-makers',
      decisionMakers: [{ userId: 'po' }],
    });
    expect(preview.stages.find((stage) => stage.stageId === 'application-design')).toMatchObject({
      reason: 'owners',
      decisionMakers: [{ userId: 'owner' }],
    });
    expect([...tableStore.keys()].some((key) => key.startsWith('WF#default#'))).toBe(false);
  });

  it('keeps unknown SYSTEM stages unmapped even when their name matches a default stage', async () => {
    fetchCoreFiles.mockResolvedValue(
      new Map(CORE_FILES).set(
        'core/aidlc-common/stages/ideation/custom-intent.md',
        '---\nslug: custom-intent\nname: Intent Capture\nphase: ideation\nexecution: ALWAYS\nscopes: [feature]\n---\n# Intent Capture\n',
      ),
    );
    await handler({});
    const preview = await previewSystemWorkflow();
    expect(preview.stages.find((stage) => stage.stageId === 'custom-intent')).toMatchObject({
      permissions: null,
      reason: 'unmapped',
      decisionMakers: [],
      contributors: [],
    });
  });
});

describe('seed-blocks reseed mode', () => {
  it('adds responsibilities to an installed SYSTEM baseline through the deployment reseed', async () => {
    await handler({});
    // Model the data installed before responsibilities were included in the seed.
    for (const item of tableStore.values()) {
      if (item.pk === 'WF#SYSTEM#aidlc-v2' || item.blockType === 'STAGE') {
        delete item.permissions;
        delete item.cedarPolicies;
      }
    }
    await expect(previewSystemWorkflow()).rejects.toThrow('no saved responsibilities policy');
    const catalogKey = `aidlc-catalogs/v1/${REF}.json`;
    const originalCatalog = s3Store.get(catalogKey);
    const releaseKey = `aidlc-releases/v1/${REF}/i1/catalog.json`;
    s3Store.set(releaseKey, '{"original":"signed release"}');
    const fork = { pk: 'WF#default#custom', sk: 'V#1#META', cedarPolicies: 'original policy' };
    tableStore.set(`${fork.pk}|${fork.sk}`, fork);

    await handler({ reseed: true });

    expect(
      (await previewSystemWorkflow()).stages.find((s) => s.stageId === 'intent-capture'),
    ).toMatchObject({ decisionMakers: [{ userId: 'po' }] });
    for (const version of ['V#latest', 'V#1']) {
      expect(tableStore.get(`BLOCK#SYSTEM#STAGE#intent-capture|${version}`).permissions).toEqual({
        decisionMakerRoles: ['product-owner'],
        contributorRoles: ['business-analyst', 'architect'],
      });
    }
    expect(s3Store.get(catalogKey)).toBe(originalCatalog);
    expect(s3Store.get(releaseKey)).toBe('{"original":"signed release"}');
    expect(tableStore.get(`${fork.pk}|${fork.sk}`)).toEqual(fork);
  });

  const seedStale = () => {
    tableStore.set('BLOCK#SYSTEM#STAGE#application-design|V#latest', {
      pk: 'BLOCK#SYSTEM#STAGE#application-design',
      sk: 'V#latest',
      tenantId: 'SYSTEM',
      blockType: 'STAGE',
      blockId: 'application-design',
      name: 'Application Design',
      reviewer: undefined,
    });
    tableStore.set('WF#SYSTEM#aidlc-v2|GROUPING#01#ideation', {
      pk: 'WF#SYSTEM#aidlc-v2',
      sk: 'GROUPING#01#ideation',
    });
    // A customer fork that must NEVER be touched by a SYSTEM reseed.
    tableStore.set('BLOCK#default#STAGE#my-fork|V#latest', {
      pk: 'BLOCK#default#STAGE#my-fork',
      sk: 'V#latest',
      tenantId: 'default',
      name: 'My Fork',
    });
    tableStore.set('WF#default#my-wf|META', {
      pk: 'WF#default#my-wf',
      sk: 'META',
      tenantId: 'default',
    });
  };

  it('refreshes a stale baseline the insert-only path would skip', async () => {
    seedStale();
    await handler({});
    const afterInsert = tableStore.get('BLOCK#SYSTEM#STAGE#application-design|V#latest');
    expect(afterInsert.reviewer).toBeUndefined(); // insert-only left the stale row

    const result = await handler({ reseed: true });
    expect(result.reseed).toBe(true);
    expect(result.cleared).toBeGreaterThan(0);
    expect(result.skipped).toHaveLength(0);
    const refreshed = tableStore.get('BLOCK#SYSTEM#STAGE#application-design|V#latest');
    expect(refreshed.reviewer).toBe('aidlc-architecture-reviewer-agent');
  });

  it('clears orphaned rows under since-renamed SKs and rebuilds PHASE#', async () => {
    seedStale();
    await handler({ reseed: true });
    expect(tableStore.has('WF#SYSTEM#aidlc-v2|GROUPING#01#ideation')).toBe(false);
    expect(tableStore.has('WF#SYSTEM#aidlc-v2|PHASE#02#ideation')).toBe(true);
  });

  it('never touches non-SYSTEM (customer fork) partitions', async () => {
    seedStale();
    await handler({ reseed: true });
    expect(tableStore.get('BLOCK#default#STAGE#my-fork|V#latest').name).toBe('My Fork');
    expect(tableStore.has('WF#default#my-wf|META')).toBe(true);
  });

  it('dry-run reseed reports the clear count but deletes nothing', async () => {
    seedStale();
    const before = tableStore.size;
    const result = await handler({ reseed: true, dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.cleared).toBeGreaterThan(0);
    expect(tableStore.size).toBe(before);
  });
});

describe('seed-blocks baseline seed of frontmatter the release importer normalizes', () => {
  const V2113 = AIDLC_COMPATIBILITY_PROFILES['v2.11.3'];
  const STAGE_KEY = 'BLOCK#SYSTEM#STAGE#requirements-analysis|V#latest';

  it('seeds 2.11.3, whose requirements-analysis outputs carry an unquoted colon', async () => {
    fetchCoreFiles.mockImplementation(async () => releaseFiles('v2.11.3'));
    await handler({ ref: V2113.upstreamRef, reseed: true });
    expect(tableStore.get(STAGE_KEY)?.phase).toBe('inception');
  });

  it('reads a ref with no compatibility profile in the newest dialect', async () => {
    fetchCoreFiles.mockImplementation(async () => releaseFiles('v2.11.3'));
    await handler({ ref: 'b'.repeat(40), reseed: true });
    expect(tableStore.get(STAGE_KEY)?.phase).toBe('inception');
  });

  it('names a stage whose frontmatter still does not parse, and writes nothing', async () => {
    const broken = 'core/aidlc-common/stages/inception/broken-stage.md';
    fetchCoreFiles.mockImplementation(
      async () => new Map([...CORE_FILES, [broken, '---\nslug: broken\noutputs: a (b: c)\n---\n']]),
    );
    await expect(handler({ reseed: true })).rejects.toThrow(broken);
    expect(tableStore.size).toBe(0);
    expect(s3Store.size).toBe(0);
  });
});

describe('seed-blocks importRelease mode', () => {
  const profile = AIDLC_COMPATIBILITY_PROFILES[RELEASE_PROFILE];
  const releasePrefix = `aidlc-releases/v1/${profile.upstreamRef}/i${AIDLC_RELEASE_IMPORTER_REVISION}`;

  beforeEach(() => {
    fetchCoreFiles.mockImplementation(async () => releaseFiles());
  });

  it('dry-run summarises the release without writing anything', async () => {
    const result = await handler({ importRelease: true, profile: RELEASE_PROFILE, dryRun: true });

    expect(result).toMatchObject({
      mode: 'importRelease',
      status: 'dry-run',
      dryRun: true,
      profile: RELEASE_PROFILE,
      releaseId: profile.releaseId,
      sourceSha: profile.upstreamRef,
      importerRevision: AIDLC_RELEASE_IMPORTER_REVISION,
      manifestKey: `${releasePrefix}/manifest.json`,
      catalogKey: `${releasePrefix}/catalog.json`,
    });
    expect(result.objectCount).toBeGreaterThan(0);
    expect(result.closureDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(s3Store.size).toBe(0);
    expect(tableStore.size).toBe(0);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  it('publishes only immutable release + content-addressed keys, never DynamoDB', async () => {
    const result = await handler({ importRelease: true, profile: RELEASE_PROFILE });

    expect(result.status).toBe('published');
    expect(ddbMock.calls()).toHaveLength(0);
    expect(tableStore.size).toBe(0);
    for (const key of s3Store.keys()) {
      expect(key).toMatch(/^(?:aidlc-releases\/v1\/|blocks\/(?:bodies|scripts)\/sha256\/)/);
    }
    expect([...s3Store.keys()].some((key) => key.startsWith('aidlc-runtime/'))).toBe(false);
    expect([...s3Store.keys()].some((key) => key.startsWith('aidlc-catalogs/'))).toBe(false);
    expect(s3Store.has(`${releasePrefix}/manifest.json`)).toBe(true);
    expect(s3Store.has(`${releasePrefix}/catalog.json`)).toBe(true);

    const manifest = JSON.parse(String(s3Store.get(`${releasePrefix}/manifest.json`)));
    expect(manifest.sourceSha).toBe(profile.upstreamRef);
    expect(manifest.closureDigest).toBe(result.closureDigest);
    expect(manifest.objects).toHaveLength(result.objectCount);
  });

  it('re-importing the same release is idempotent', async () => {
    await handler({ importRelease: true, profile: RELEASE_PROFILE });
    const keys = [...s3Store.keys()].toSorted();

    const again = await handler({ importRelease: true, profile: RELEASE_PROFILE });
    expect(again.status).toBe('already-published');
    expect([...s3Store.keys()].toSorted()).toStrictEqual(keys);
  });

  it('rejects an unknown profile, an explicit ref, and a reseed combination', async () => {
    await expect(handler({ importRelease: true, profile: 'main' })).rejects.toThrow(
      /unknown AI-DLC release profile/,
    );
    await expect(handler({ importRelease: true })).rejects.toThrow(
      /unknown AI-DLC release profile/,
    );
    await expect(
      handler({ importRelease: true, profile: '22f5d1b15a064c9ae80046e5b1761d5877e2f69f' }),
    ).rejects.toThrow(/unknown AI-DLC release profile/);
    await expect(
      handler({ importRelease: true, profile: RELEASE_PROFILE, ref: 'b'.repeat(40) }),
    ).rejects.toThrow(/remove "ref"/);
    await expect(
      handler({ importRelease: true, profile: RELEASE_PROFILE, reseed: true }),
    ).rejects.toThrow(/cannot be combined with reseed/);
    expect(s3Store.size).toBe(0);
    expect(ddbMock.calls()).toHaveLength(0);
  });
});

describe('seed-blocks prepareRelease mode', () => {
  const profiles = Object.values(AIDLC_COMPATIBILITY_PROFILES);
  beforeEach(() => {
    fetchCoreFiles.mockImplementation(async (ref) =>
      releaseFiles(profiles.find((profile) => profile.upstreamRef === ref).id),
    );
  });

  it('prepares all eleven versions through the actual deployment caller contract', async () => {
    const { prepareSupportedReleases } =
      await import('../../../scripts/prepare-aidlc-releases.mjs');
    const results = await prepareSupportedReleases({
      invoke: async (event) => ({
        StatusCode: 200,
        Payload: Buffer.from(JSON.stringify(await handler(event))),
      }),
    });
    expect(results).toHaveLength(11);
    expect(registerReleaseMock.mock.calls.map(([input]) => input.profileId)).toEqual(
      profiles.map((profile) => profile.id),
    );
    expect(results.every((result) => result.registration === 'registered')).toBe(true);
    expect([...s3Store.keys()].some((key) => key.startsWith('aidlc-runtime/'))).toBe(false);
    expect([...s3Store.keys()].some((key) => key.startsWith('aidlc-catalogs/'))).toBe(false);
  });

  it('dry-runs preparation without publishing or accessing registry state', async () => {
    const result = await handler({ prepareRelease: true, profile: RELEASE_PROFILE, dryRun: true });
    expect(result).toMatchObject({
      mode: 'prepareRelease',
      status: 'dry-run',
      registration: 'not-attempted',
    });
    expect(getReleaseMock).not.toHaveBeenCalled();
    expect(registerReleaseMock).not.toHaveBeenCalled();
    expect(s3Store.size).toBe(0);
  });

  const olderRecord = (profile) => ({
    releaseId: profile.releaseId,
    sourceSha: profile.upstreamRef,
    profileId: profile.id,
    importerRevision: 1,
    closureDigest: 'old-closure',
    supportState: 'certified',
    visible: true,
    notes: 'keep',
    revision: 7,
  });

  // A deployment that raises the importer revision moves every official
  // record to the closure it just published, through the same guarded upgrade
  // an admin uses: approval, visibility and notes stay, and intents already
  // pinned keep the closure they started with.
  it('upgrades an older registered closure to the published importer revision', async () => {
    const profile = profiles[0];
    getReleaseMock.mockResolvedValue(olderRecord(profile));
    const result = await handler({ prepareRelease: true, profile: profile.id });
    expect(result.registration).toBe('upgraded');
    expect(registerReleaseMock).not.toHaveBeenCalled();
    expect(upgradeReleaseClosureMock).toHaveBeenCalledTimes(1);
    expect(upgradeReleaseClosureMock.mock.calls[0][0]).toMatchObject({
      releaseId: profile.releaseId,
      expectedRevision: 7,
      importerRevision: result.importerRevision,
      actor: 'deployment',
    });
  });

  it('keeps the older closure and reports why when the upgrade is refused', async () => {
    const profile = profiles[0];
    getReleaseMock.mockResolvedValue(olderRecord(profile));
    const { ReleaseRegistryError } = await import('../../shared/release-registry.js');
    upgradeReleaseClosureMock.mockRejectedValue(
      new ReleaseRegistryError('release_channel_pinned', 'channel would break'),
    );
    const result = await handler({ prepareRelease: true, profile: profile.id });
    expect(result).toMatchObject({
      registration: 'upgrade-refused',
      upgradeRefusal: 'release_channel_pinned',
    });
  });

  it('fails preparation when the upgrade finds an inconsistent closure', async () => {
    const profile = profiles[0];
    getReleaseMock.mockResolvedValue(olderRecord(profile));
    const { ReleaseRegistryError } = await import('../../shared/release-registry.js');
    upgradeReleaseClosureMock.mockRejectedValue(
      new ReleaseRegistryError('release_conflict', 'manifest does not describe the release'),
    );
    await expect(handler({ prepareRelease: true, profile: profile.id })).rejects.toThrow(
      'manifest does not describe the release',
    );
  });

  // A redeploy must not depend on the upstream archive for a catalog it has
  // already published: the closure in object storage is read and verified
  // instead. A catalog that is missing or no longer verifies is still built.
  it('prepares an already-published release without fetching upstream', async () => {
    const first = await handler({ prepareRelease: true, profile: RELEASE_PROFILE });
    expect(first.registration).toBe('registered');
    getReleaseMock.mockResolvedValue({
      releaseId: first.releaseId,
      sourceSha: first.sourceSha,
      profileId: first.profile,
      importerRevision: first.importerRevision,
      closureDigest: first.closureDigest,
    });
    fetchCoreFiles.mockClear();
    fetchCoreFiles.mockRejectedValue(new Error('upstream unavailable'));

    const again = await handler({ prepareRelease: true, profile: RELEASE_PROFILE });

    expect(fetchCoreFiles).not.toHaveBeenCalled();
    expect(again).toMatchObject({
      mode: 'prepareRelease',
      registration: 'already-registered',
      releaseId: first.releaseId,
      sourceSha: first.sourceSha,
      importerRevision: first.importerRevision,
      closureDigest: first.closureDigest,
    });
  });

  // The seed role holds no s3:ListBucket, so S3 answers a GET for an absent
  // manifest with 403 AccessDenied rather than 404. That is "not published yet"
  // for this probe, and the release is built.
  it('builds a release whose manifest read is denied as absent', async () => {
    s3Mock.on(GetObjectCommand).callsFake((input) => {
      if (!s3Store.has(input.Key)) {
        const error = new Error('Access Denied');
        error.name = 'AccessDenied';
        error.$metadata = { httpStatusCode: 403 };
        throw error;
      }
      return { Body: { transformToString: async () => String(s3Store.get(input.Key)) } };
    });
    fetchCoreFiles.mockClear();

    const result = await handler({ prepareRelease: true, profile: RELEASE_PROFILE });

    expect(result.registration).toBe('registered');
    expect(fetchCoreFiles).toHaveBeenCalledTimes(1);
  });

  // The shortcut trusts a published release only when every object its manifest
  // names is present with its recorded bytes. A missing object is restored by
  // building the release again; an object holding different bytes cannot be
  // overwritten, so preparation fails instead of reporting the release ready.
  const publishedObject = (manifestKey, role) => {
    const manifest = JSON.parse(s3Store.get(manifestKey));
    const object = manifest.objects.find((entry) => entry.role === role);
    expect(object, role).toBeDefined();
    return object.key;
  };

  it.each(['body', 'runtime'])(
    'restores a missing %s object before reporting the release prepared',
    async (role) => {
      const first = await handler({ prepareRelease: true, profile: RELEASE_PROFILE });
      const key = publishedObject(first.manifestKey, role);
      const original = s3Store.get(key);
      s3Store.delete(key);
      fetchCoreFiles.mockClear();

      await handler({ prepareRelease: true, profile: RELEASE_PROFILE });

      expect(fetchCoreFiles).toHaveBeenCalledTimes(1);
      expect(s3Store.get(key)).toBe(original);
    },
  );

  // The seed role holds no s3:ListBucket, so a GET for a deleted object is
  // answered with AccessDenied rather than NoSuchKey. That is still a missing
  // object, and the release is built again.
  it('restores an object S3 reports missing as AccessDenied', async () => {
    const first = await handler({ prepareRelease: true, profile: RELEASE_PROFILE });
    const key = publishedObject(first.manifestKey, 'body');
    const original = s3Store.get(key);
    s3Store.delete(key);
    s3Mock.on(GetObjectCommand).callsFake((input) => {
      if (!s3Store.has(input.Key)) {
        const error = new Error('Access Denied');
        error.name = 'AccessDenied';
        error.$metadata = { httpStatusCode: 403 };
        throw error;
      }
      return { Body: { transformToString: async () => String(s3Store.get(input.Key)) } };
    });
    fetchCoreFiles.mockClear();

    await handler({ prepareRelease: true, profile: RELEASE_PROFILE });

    expect(fetchCoreFiles).toHaveBeenCalledTimes(1);
    expect(s3Store.get(key)).toBe(original);
  });

  it('fails instead of reporting prepared a release whose object holds other bytes', async () => {
    const first = await handler({ prepareRelease: true, profile: RELEASE_PROFILE });
    const key = publishedObject(first.manifestKey, 'body');
    s3Store.set(key, 'replaced');

    await expect(handler({ prepareRelease: true, profile: RELEASE_PROFILE })).rejects.toThrow(
      /verification/,
    );
  });

  it('builds a release again when its published manifest is missing', async () => {
    const first = await handler({ prepareRelease: true, profile: RELEASE_PROFILE });
    s3Store.delete(first.manifestKey);
    fetchCoreFiles.mockClear();

    await handler({ prepareRelease: true, profile: RELEASE_PROFILE });

    expect(fetchCoreFiles).toHaveBeenCalledTimes(1);
  });

  it.each(['NoSuchKey', 'AccessDenied'])(
    'restores a missing catalog that S3 reports as %s',
    async (name) => {
      const first = await handler({ prepareRelease: true, profile: RELEASE_PROFILE });
      const original = s3Store.get(first.catalogKey);
      s3Store.delete(first.catalogKey);
      s3Mock.on(GetObjectCommand).callsFake((input) => {
        if (!s3Store.has(input.Key)) {
          const error = new Error(name);
          error.name = name;
          error.$metadata = { httpStatusCode: name === 'NoSuchKey' ? 404 : 403 };
          throw error;
        }
        return { Body: { transformToString: async () => String(s3Store.get(input.Key)) } };
      });
      fetchCoreFiles.mockClear();

      await handler({ prepareRelease: true, profile: RELEASE_PROFILE });

      expect(fetchCoreFiles).toHaveBeenCalledTimes(1);
      expect(s3Store.get(first.catalogKey)).toBe(original);
    },
  );

  it('fails instead of trusting a published catalog that no longer verifies', async () => {
    const first = await handler({ prepareRelease: true, profile: RELEASE_PROFILE });
    s3Store.set(first.catalogKey, '{"tampered":true}');
    fetchCoreFiles.mockClear();

    await expect(handler({ prepareRelease: true, profile: RELEASE_PROFILE })).rejects.toThrow();
    expect(fetchCoreFiles).not.toHaveBeenCalled();
  });

  it('does not swallow registration or upstream failures', async () => {
    registerReleaseMock.mockRejectedValueOnce(new Error('registry unavailable'));
    await expect(handler({ prepareRelease: true, profile: RELEASE_PROFILE })).rejects.toThrow(
      'registry unavailable',
    );
    // The first call published the closure before registration failed; an
    // upstream failure only matters for a release that is not published yet.
    s3Store.clear();
    fetchCoreFiles.mockRejectedValueOnce(new Error('upstream unavailable'));
    await expect(handler({ prepareRelease: true, profile: RELEASE_PROFILE })).rejects.toThrow(
      'upstream unavailable',
    );
  });

  it('rejects an inconsistent existing identity instead of claiming it is prepared', async () => {
    getReleaseMock.mockResolvedValue({ sourceSha: 'wrong' });
    await expect(handler({ prepareRelease: true, profile: RELEASE_PROFILE })).rejects.toThrow(
      'inconsistent',
    );
    expect(registerReleaseMock).not.toHaveBeenCalled();
  });

  it('rejects mixed modes, unknown profiles and revision mismatches before writes', async () => {
    for (const extra of [
      { reseed: true },
      { importRelease: true },
      { ref: 'main' },
      { custom: { repository: 'a/b' } },
    ]) {
      await expect(
        handler({ prepareRelease: true, profile: RELEASE_PROFILE, ...extra }),
      ).rejects.toThrow('cannot be combined');
    }
    await expect(handler({ prepareRelease: true, profile: 'unknown' })).rejects.toThrow('unknown');
    await expect(
      handler({ prepareRelease: true, profile: RELEASE_PROFILE, importerRevision: 0 }),
    ).rejects.toThrow('publishes importer revision');
    expect(registerReleaseMock).not.toHaveBeenCalled();
    expect(s3Store.size).toBe(0);
  });
});

// Custom fork imports (issue #482 follow-up). The property under test: a fork is
// fetched from its own repository at an exact SHA, lands on its own prefix, and
// still cannot touch DynamoDB, aidlc-runtime/, or aidlc-catalogs/.
describe('seed-blocks importRelease custom mode', () => {
  const FORK_SHA = '0123456789abcdef0123456789abcdef01234567';
  const FORK_REPOSITORY = 'acme/aidlc-fork';
  const forkPrefix = `aidlc-releases/v1/custom/${FORK_REPOSITORY}/${FORK_SHA}/i${AIDLC_RELEASE_IMPORTER_REVISION}`;
  const custom = (over = {}) => ({
    repository: FORK_REPOSITORY,
    sha: FORK_SHA,
    baseProfile: RELEASE_PROFILE,
    ...over,
  });

  beforeEach(() => {
    fetchCoreFiles.mockImplementation(async () => releaseFiles());
    forkDist.files = new Map();
  });

  it('dry-run summarises the fork as import-only T0 without writing anything', async () => {
    const result = await handler({ importRelease: true, custom: custom(), dryRun: true });

    expect(result).toMatchObject({
      mode: 'importRelease',
      status: 'dry-run',
      dryRun: true,
      profile: `custom:${FORK_REPOSITORY}@${FORK_SHA}`,
      custom: true,
      sourceRepository: FORK_REPOSITORY,
      trustTier: 'T0',
      releaseId: `aidlc-custom:${FORK_REPOSITORY}@${FORK_SHA}`,
      sourceSha: FORK_SHA,
      importerRevision: AIDLC_RELEASE_IMPORTER_REVISION,
      manifestKey: `${forkPrefix}/manifest.json`,
      catalogKey: `${forkPrefix}/catalog.json`,
    });
    expect(s3Store.size).toBe(0);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  it('fetches the fork repository at the pinned SHA', async () => {
    await handler({ importRelease: true, custom: custom(), dryRun: true });

    expect(fetchCoreFiles).toHaveBeenLastCalledWith(FORK_SHA, {
      owner: 'acme',
      repo: 'aidlc-fork',
    });
  });

  it('publishes only under the custom prefix and never touches DynamoDB', async () => {
    const result = await handler({ importRelease: true, custom: custom() });

    expect(result.status).toBe('published');
    expect(ddbMock.calls()).toHaveLength(0);
    expect(tableStore.size).toBe(0);
    expect(s3Store.has(`${forkPrefix}/manifest.json`)).toBe(true);
    for (const key of s3Store.keys()) {
      expect(key).toMatch(/^(?:aidlc-releases\/v1\/|blocks\/(?:bodies|scripts)\/sha256\/)/);
    }
    expect([...s3Store.keys()].some((key) => key.startsWith('aidlc-runtime/'))).toBe(false);
    expect([...s3Store.keys()].some((key) => key.startsWith('aidlc-catalogs/'))).toBe(false);
    // The official prefix for this SHA must stay empty.
    expect(
      s3Store.has(
        `aidlc-releases/v1/${FORK_SHA}/i${AIDLC_RELEASE_IMPORTER_REVISION}/manifest.json`,
      ),
    ).toBe(false);
  });

  it('reads core/ and the native distributions in one download of the fork', async () => {
    await handler({ importRelease: true, custom: custom(), dryRun: true });
    expect(fetchRepoFiles).toHaveBeenLastCalledWith(
      FORK_SHA,
      expect.objectContaining({
        owner: 'acme',
        repo: 'aidlc-fork',
        prefixes: expect.arrayContaining(['core/', 'dist/kiro-ide/', 'dist/kiro/', 'dist/claude/']),
      }),
    );
  });

  it('stores the native distributions a fork ships beside its closure, outside it', async () => {
    const without = await handler({ importRelease: true, custom: custom(), dryRun: true });
    expect(without.distributions).toEqual([]);
    forkDist.files = new Map([
      ['dist/kiro/.kiro/tools/data/harness.json', Buffer.from('{"name":"kiro"}')],
      ['dist/claude/.claude/tools/data/harness.json', Buffer.from('{"name":"claude"}')],
    ]);
    const dry = await handler({ importRelease: true, custom: custom(), dryRun: true });
    expect(dry.distributions).toEqual([
      { harness: 'claude', status: 'available', files: 1 },
      { harness: 'kiro', status: 'available', files: 1 },
    ]);
    expect(s3Store.size).toBe(0);
    const result = await handler({ importRelease: true, custom: custom() });
    expect(result.status).toBe('published');
    expect(result.distributions).toEqual([
      { harness: 'claude', status: 'published', files: 1 },
      { harness: 'kiro', status: 'published', files: 1 },
    ]);
    for (const harness of ['claude', 'kiro']) {
      expect(s3Store.has(`${forkPrefix}/dist/${harness}.tar.gz`)).toBe(true);
      expect(s3Store.has(`${forkPrefix}/dist/${harness}.manifest.json`)).toBe(true);
    }
    // Not part of the closure: the digest is the one the fork gets without them.
    expect(result.closureDigest).toBe(without.closureDigest);
  });

  it('imports the release without a distribution it cannot store, in dry run and for real', async () => {
    const tooBig = Buffer.alloc(MAX_DISTRIBUTION_BYTES + 1);
    forkDist.files = new Map([
      ['dist/kiro/.kiro/tools/data/harness.json', Buffer.from('{"name":"kiro"}')],
      ['dist/claude/big.bin', tooBig],
    ]);
    const unavailable = {
      harness: 'claude',
      status: 'unavailable',
      files: 1,
      reason: `distribution-archive: exceeds ${MAX_DISTRIBUTION_BYTES} bytes`,
    };
    const dry = await handler({ importRelease: true, custom: custom(), dryRun: true });
    expect(dry.status).toBe('dry-run');
    expect(dry.distributions).toEqual([
      unavailable,
      { harness: 'kiro', status: 'available', files: 1 },
    ]);
    expect(s3Store.size).toBe(0);

    const result = await handler({ importRelease: true, custom: custom() });
    expect(result.status).toBe('published');
    expect(result.distributions).toEqual([
      unavailable,
      { harness: 'kiro', status: 'published', files: 1 },
    ]);
    expect(s3Store.has(`${forkPrefix}/manifest.json`)).toBe(true);
    expect(s3Store.has(`${forkPrefix}/dist/kiro.manifest.json`)).toBe(true);
    expect([...s3Store.keys()].some((key) => key.includes('/dist/claude.'))).toBe(false);
  });

  it('reports already-published distributions on a re-import', async () => {
    forkDist.files = new Map([
      ['dist/kiro/.kiro/tools/data/harness.json', Buffer.from('{"name":"kiro"}')],
    ]);
    await handler({ importRelease: true, custom: custom() });
    const again = await handler({ importRelease: true, custom: custom() });
    expect(again.status).toBe('already-published');
    expect(again.distributions).toEqual([
      { harness: 'kiro', status: 'already-published', files: 1 },
    ]);
  });

  it('refuses a fork commit with no core/ files before writing anything', async () => {
    fetchCoreFiles.mockImplementationOnce(async () => new Map());
    forkDist.files = new Map([
      ['dist/kiro/.kiro/tools/data/harness.json', Buffer.from('{"name":"kiro"}')],
    ]);
    await expect(handler({ importRelease: true, custom: custom() })).rejects.toThrow(
      `${FORK_REPOSITORY} has no core/ files at ${FORK_SHA}`,
    );
    expect(s3Store.size).toBe(0);
  });

  it('is idempotent for the same fork closure', async () => {
    await handler({ importRelease: true, custom: custom() });
    const keys = [...s3Store.keys()].toSorted();

    const again = await handler({ importRelease: true, custom: custom() });
    expect(again.status).toBe('already-published');
    expect([...s3Store.keys()].toSorted()).toStrictEqual(keys);
  });

  it('rejects profile+custom together, a bad custom payload, ref, and reseed', async () => {
    await expect(
      handler({ importRelease: true, profile: RELEASE_PROFILE, custom: custom() }),
    ).rejects.toThrow(/either "profile" or "custom", not both/);
    await expect(handler({ importRelease: true, custom: 'acme/fork' })).rejects.toThrow(
      /"custom" must be an object/,
    );
    await expect(handler({ importRelease: true, custom: [] })).rejects.toThrow(
      /"custom" must be an object/,
    );
    await expect(
      handler({ importRelease: true, custom: custom(), ref: 'b'.repeat(40) }),
    ).rejects.toThrow(/remove "ref"/);
    await expect(handler({ importRelease: true, custom: custom(), reseed: true })).rejects.toThrow(
      /cannot be combined with reseed/,
    );
    expect(s3Store.size).toBe(0);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  it('rejects a mutable ref, the official repository, and an unknown base dialect', async () => {
    await expect(handler({ importRelease: true, custom: custom({ sha: 'main' }) })).rejects.toThrow(
      /40-hex commit SHA/,
    );
    await expect(
      handler({ importRelease: true, custom: custom({ repository: 'awslabs/aidlc-workflows' }) }),
    ).rejects.toThrow(/official repository/);
    await expect(
      handler({ importRelease: true, custom: custom({ baseProfile: 'nope' }) }),
    ).rejects.toThrow(/base dialect profile must be one of/);
    await expect(
      handler({ importRelease: true, custom: custom({ repository: 'acme/..' }) }),
    ).rejects.toThrow(/not a valid GitHub repository name/);
    expect(s3Store.size).toBe(0);
  });

  it('gives the fork a different release identity than the commit it forked', async () => {
    const fork = await handler({ importRelease: true, custom: custom(), dryRun: true });
    const official = await handler({
      importRelease: true,
      profile: RELEASE_PROFILE,
      dryRun: true,
    });

    expect(fork.releaseId).not.toBe(official.releaseId);
    expect(fork.closureDigest).not.toBe(official.closureDigest);
    expect(
      customProfile({ repository: FORK_REPOSITORY, sha: FORK_SHA, baseProfileId: RELEASE_PROFILE })
        .id,
    ).toBe(fork.profile);
  });
});

// Importer revision bump (issue #482): a re-import after the mappers changed
// lands under a NEW i<revision> prefix beside the closure existing intents pin,
// and an operator payload may assert the revision it expects to publish.
describe('seed-blocks importRelease at the current importer revision', () => {
  const profile = AIDLC_COMPATIBILITY_PROFILES[RELEASE_PROFILE];
  const prefixAt = (revision) => `aidlc-releases/v1/${profile.upstreamRef}/i${revision}`;
  const legacyManifestKey = `${prefixAt(1)}/manifest.json`;
  const legacyCatalogKey = `${prefixAt(1)}/catalog.json`;

  beforeEach(() => {
    fetchCoreFiles.mockImplementation(async () => releaseFiles());
  });

  it('publishes at the asserted current revision with the mapper fingerprint recorded', async () => {
    expect(AIDLC_RELEASE_IMPORTER_REVISION).toBe(6);
    const result = await handler({
      importRelease: true,
      profile: RELEASE_PROFILE,
      importerRevision: AIDLC_RELEASE_IMPORTER_REVISION,
    });

    expect(result).toMatchObject({
      status: 'published',
      importerRevision: AIDLC_RELEASE_IMPORTER_REVISION,
      manifestKey: `${prefixAt(AIDLC_RELEASE_IMPORTER_REVISION)}/manifest.json`,
      catalogKey: `${prefixAt(AIDLC_RELEASE_IMPORTER_REVISION)}/catalog.json`,
      mapperFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const manifest = JSON.parse(
      String(s3Store.get(`${prefixAt(AIDLC_RELEASE_IMPORTER_REVISION)}/manifest.json`)),
    );
    expect(manifest.mapperFingerprint).toBe(result.mapperFingerprint);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  it('leaves an already-published revision-1 closure byte-identical and is idempotent at the current revision', async () => {
    s3Store.set(legacyManifestKey, '{"legacy":"manifest"}\n');
    s3Store.set(legacyCatalogKey, '{"legacy":"catalog"}\n');

    const first = await handler({
      importRelease: true,
      profile: RELEASE_PROFILE,
      importerRevision: AIDLC_RELEASE_IMPORTER_REVISION,
    });
    const keys = [...s3Store.keys()].toSorted();
    const again = await handler({
      importRelease: true,
      profile: RELEASE_PROFILE,
      importerRevision: AIDLC_RELEASE_IMPORTER_REVISION,
    });

    expect(first.status).toBe('published');
    expect(again.status).toBe('already-published');
    expect([...s3Store.keys()].toSorted()).toStrictEqual(keys);
    expect(String(s3Store.get(legacyManifestKey))).toBe('{"legacy":"manifest"}\n');
    expect(String(s3Store.get(legacyCatalogKey))).toBe('{"legacy":"catalog"}\n');
  });

  it('refuses a payload asserting any other importer revision, before fetching anything', async () => {
    fetchCoreFiles.mockClear();
    for (const importerRevision of [1, AIDLC_RELEASE_IMPORTER_REVISION + 1, '3']) {
      await expect(
        handler({ importRelease: true, profile: RELEASE_PROFILE, importerRevision }),
      ).rejects.toThrow(
        new RegExp(`publishes importer revision ${AIDLC_RELEASE_IMPORTER_REVISION}`),
      );
    }
    expect(fetchCoreFiles).not.toHaveBeenCalled();
    expect(s3Store.size).toBe(0);
  });
});

// GitLab custom fork imports. The properties under test: the fork is fetched
// from the configured GitLab instance at the pinned SHA, with the token read
// from Secrets Manager only when a secret is configured, and it lands on its
// own encoded custom/gitlab/ prefix.
describe('seed-blocks importRelease GitLab custom mode', () => {
  const FORK_SHA = '0123456789abcdef0123456789abcdef01234567';
  const FORK_REPOSITORY = 'gitlab:acme/platform/aidlc-fork';
  const forkPrefix = `aidlc-releases/v1/custom/gitlab/acme%2Fplatform%2Faidlc-fork/${FORK_SHA}/i${AIDLC_RELEASE_IMPORTER_REVISION}`;
  const SECRET_ARN = 'arn:aws:secretsmanager:eu-west-1:111122223333:secret:gitlab-token-AbCdEf';
  const custom = { repository: FORK_REPOSITORY, sha: FORK_SHA, baseProfile: RELEASE_PROFILE };
  const secretsMock = mockClient(SecretsManagerClient);

  beforeEach(() => {
    fetchCoreFiles.mockImplementation(async () => releaseFiles());
    secretsMock.reset();
    delete process.env.AIDLC_GITLAB_URL;
    delete process.env.AIDLC_GITLAB_TOKEN_SECRET_ARN;
  });

  it('fetches a public project from gitlab.com without reading a secret', async () => {
    const result = await handler({ importRelease: true, custom, dryRun: true });
    expect(fetchCoreFiles).toHaveBeenLastCalledWith(FORK_SHA, {
      provider: 'gitlab',
      path: 'acme/platform/aidlc-fork',
      baseUrl: undefined,
      token: null,
    });
    expect(secretsMock.calls()).toHaveLength(0);
    expect(result).toMatchObject({
      sourceRepository: FORK_REPOSITORY,
      releaseId: `aidlc-custom:${FORK_REPOSITORY}@${FORK_SHA}`,
      trustTier: 'T0',
      manifestKey: `${forkPrefix}/manifest.json`,
    });
  });

  it('reads the token from the configured secret and uses the configured instance', async () => {
    process.env.AIDLC_GITLAB_URL = 'https://gitlab.example.com';
    process.env.AIDLC_GITLAB_TOKEN_SECRET_ARN = SECRET_ARN;
    secretsMock.on(GetSecretValueCommand).resolves({ SecretString: ' glpat-secret\n' });
    await handler({ importRelease: true, custom, dryRun: true });
    expect(secretsMock.commandCalls(GetSecretValueCommand)[0].args[0].input).toEqual({
      SecretId: SECRET_ARN,
    });
    expect(fetchCoreFiles).toHaveBeenLastCalledWith(FORK_SHA, {
      provider: 'gitlab',
      path: 'acme/platform/aidlc-fork',
      baseUrl: 'https://gitlab.example.com',
      token: 'glpat-secret',
    });
  });

  it('takes the token from a JSON secret that keeps it with its id and project', async () => {
    process.env.AIDLC_GITLAB_TOKEN_SECRET_ARN = SECRET_ARN;
    secretsMock.on(GetSecretValueCommand).resolves({
      SecretString: JSON.stringify({
        token: 'glpat-secret',
        tokenId: '42',
        gitlabUrl: 'https://gitlab.com',
        projectId: '7',
        groupId: '9',
      }),
    });
    await handler({ importRelease: true, custom, dryRun: true });
    expect(fetchCoreFiles).toHaveBeenLastCalledWith(FORK_SHA, {
      provider: 'gitlab',
      path: 'acme/platform/aidlc-fork',
      baseUrl: undefined,
      token: 'glpat-secret',
    });
  });

  it('refuses a JSON secret without a token, without echoing its value', async () => {
    process.env.AIDLC_GITLAB_TOKEN_SECRET_ARN = SECRET_ARN;
    fetchCoreFiles.mockClear();
    for (const [SecretString, message] of [
      [JSON.stringify({ value: 'glpat-secret' }), /JSON without a string "token" field/],
      [JSON.stringify({ token: 42 }), /JSON without a string "token" field/],
      ['{glpat-secret', /is not valid JSON/],
      [JSON.stringify({ token: '  ' }), /is empty/],
    ]) {
      secretsMock.on(GetSecretValueCommand).resolves({ SecretString });
      const error = await handler({ importRelease: true, custom, dryRun: true }).catch((e) => e);
      expect(error.message).toMatch(message);
      expect(error.message).not.toContain('glpat-secret');
    }
    expect(fetchCoreFiles).not.toHaveBeenCalled();
  });

  it('refuses an empty token secret before fetching', async () => {
    process.env.AIDLC_GITLAB_TOKEN_SECRET_ARN = SECRET_ARN;
    secretsMock.on(GetSecretValueCommand).resolves({ SecretString: '  ' });
    fetchCoreFiles.mockClear();
    await expect(handler({ importRelease: true, custom, dryRun: true })).rejects.toThrow(
      /GitLab token secret .* is empty/,
    );
    expect(fetchCoreFiles).not.toHaveBeenCalled();
  });

  it('publishes only under the encoded GitLab prefix', async () => {
    const result = await handler({ importRelease: true, custom });
    expect(result.status).toBe('published');
    expect(s3Store.has(`${forkPrefix}/manifest.json`)).toBe(true);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  it('never reads a secret for a GitHub fork', async () => {
    process.env.AIDLC_GITLAB_TOKEN_SECRET_ARN = SECRET_ARN;
    await handler({
      importRelease: true,
      custom: { ...custom, repository: 'acme/aidlc-fork' },
      dryRun: true,
    });
    expect(secretsMock.calls()).toHaveLength(0);
    expect(fetchCoreFiles).toHaveBeenLastCalledWith(FORK_SHA, {
      owner: 'acme',
      repo: 'aidlc-fork',
    });
  });
});
