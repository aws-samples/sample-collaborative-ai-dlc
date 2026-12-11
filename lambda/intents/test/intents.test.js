import { generateStagePolicies } from '../../shared/stage-responsibilities.js';
import { membershipStore } from '../../shared/space-membership.js';
import { seedMembership } from '../../../test/seed-membership.js';
import { loadMetaBeforeDelivery } from '../../v2-orchestrator/test/fixtures/load-meta-before-delivery.js';
import { __durableHandler as runOrchestrator } from '../../v2-orchestrator/index.js';
import { createProcessStore } from '../../shared/v2-process-store.js';
import { serializePriceTable } from '../../shared/model-pricing.js';
import { unitPlanIdentity } from '../../shared/unit-completion.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, randomUUID, sign as cryptoSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import gremlin from 'gremlin';
import { PartitionStrategy } from 'gremlin/lib/process/traversal-strategy.js';
import { mockClient } from 'aws-sdk-client-mock';
import {
  BatchWriteCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  LambdaClient,
  GetDurableExecutionCommand,
  InvokeCommand,
  ListDurableExecutionsByFunctionCommand,
  SendDurableExecutionCallbackSuccessCommand,
  StopDurableExecutionCommand,
} from '@aws-sdk/client-lambda';
import { SSMClient, GetParameterCommand, GetParametersCommand } from '@aws-sdk/client-ssm';
import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommand,
  StopRuntimeSessionCommand,
} from '@aws-sdk/client-bedrock-agentcore';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { KMSClient, SignCommand } from '@aws-sdk/client-kms';
import { COMPOSE_GRANT_TTL_SECONDS, verifyGatewayGrant } from '../../shared/gateway-grant.js';
// Used to compute the deterministic stage-instance ids the rewind flow resets/supersedes.
import { stageInstanceId as planStageInstanceId } from '../../shared/v2-execution-plan.js';
import { buildFromFiles } from '../../shared/block-mappers.js';
import {
  buildMethodologyCatalog,
  methodologyCatalogKey,
} from '../../shared/methodology-catalog.js';
import { CORE_FILES } from '../../shared/test/fixtures/repo-files.js';
import { filesFromCompatibilityFixture } from '../../shared/aidlc-compatibility.js';
import { AIDLC_RELEASE_IMPORTER_REVISION, buildReleaseBundle } from '../../shared/aidlc-release.js';
import { legacyReleaseBundle } from '../../shared/test/fixtures/legacy-release.js';
import {
  __test as releaseResolverTest,
  methodologyReleasePinFromManifest,
} from '../../shared/release-resolver.js';
import { conditionCheckPasses } from '../../shared/test/ddb-condition-eval.js';
import { createGraphWriter } from '../../shared/mcp/graph-writer.js';
import { archiveArtifactsForStages, artifactLogicalKey } from '../../shared/artifact-versioning.js';
import { intentSessionIdFor } from '../../shared/runtime-session-ids.js';

const RELEASE_PROFILE = 'current-stable';

const { archiveArtifactsSpy, createNativeExportSpy, readCheckpointArtifactVersionsSpy } =
  vi.hoisted(() => ({
    archiveArtifactsSpy: vi.fn(),
    createNativeExportSpy: vi.fn(),
    readCheckpointArtifactVersionsSpy: vi.fn(),
  }));
vi.mock('../../shared/artifact-versioning.js', async (importOriginal) => {
  const actual = await importOriginal();
  archiveArtifactsSpy.mockImplementation(actual.archiveArtifactsForStages);
  readCheckpointArtifactVersionsSpy.mockImplementation(actual.readCheckpointArtifactVersions);
  return {
    ...actual,
    archiveArtifactsForStages: archiveArtifactsSpy,
    readCheckpointArtifactVersions: readCheckpointArtifactVersionsSpy,
  };
});
// Passthrough by default; a test may narrow one resolution to a canned result
// to reach a branch real fixtures cannot produce on their own.
const planSpy = vi.hoisted(() => ({ loadExecutionPlan: vi.fn(), actual: null }));
vi.mock('../../shared/v2-workflow-plan.js', async (importOriginal) => {
  const actual = await importOriginal();
  planSpy.actual = actual.loadExecutionPlan;
  planSpy.loadExecutionPlan.mockImplementation(actual.loadExecutionPlan);
  return { ...actual, loadExecutionPlan: planSpy.loadExecutionPlan };
});
vi.mock('../native-export.js', () => ({
  createNativeExport: createNativeExportSpy,
  EXPORT_SOURCE_UNAVAILABLE: 'export_source_unavailable',
  EXPORT_MISCONFIGURED: 'export_misconfigured',
  loadReleaseDistribution: vi.fn(async () => null),
}));

const PARTITION = `t-${randomUUID()}`;

let handler;
let conn;
let g;
const ddbMock = mockClient(DynamoDBDocumentClient);
const lambdaMock = mockClient(LambdaClient);
const ssmMock = mockClient(SSMClient);
const agentcoreMock = mockClient(BedrockAgentCoreClient);
// The Gateway is enabled for this suite: runtime dispatches carry a grant the
// real issuer signs through a mocked KMS with a local P-256 key.
const GATEWAY_GRANT_KEY_ID = 'arn:aws:kms:eu-west-1:111111111111:key/gateway-test';
const gatewayKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const kmsMock = mockClient(KMSClient);
kmsMock.on(SignCommand).callsFake(({ Message }) => ({
  Signature: cryptoSign('sha256', Buffer.from(Message), gatewayKey.privateKey),
}));
const verifiedGatewayGrant = (token) =>
  verifyGatewayGrant(token, {
    publicKeyFor: async (kid) => (kid === GATEWAY_GRANT_KEY_ID ? gatewayKey.publicKey : null),
  });
let sourceControlReviewComments = [];
let sourceControlValidationResponse = { ready: true, repositories: [] };
const s3Mock = mockClient(S3Client);
let attachmentUpdateConflict = null;
let transactWriteBarrier = null;
let sourceControlOperationHandler = null;
// Answers the source-control service's `methodology-status` (the connections
// of a methodology setting); a test of a native start sets it.
let methodologyStatusHandler = null;
let credentialMetadataHandler = null;
let failResumeMarkerWrites = 0;
// The process-table TransactWriteCommand fake, kept so a test that routes the
// retirement table's transactions can delegate every other transaction to it.
let procTransact = null;
// Called with the UpdateCommand input before a META update is evaluated — lets
// a test land a concurrent write between the handler's read and its CAS.
let beforeMetaUpdate = null;
// Same, for every process-table UpdateCommand (e.g. to fail a UNIT# write).
let beforeUpdate = null;

const MANAGED_ENVIRONMENT_SNAPSHOT = {
  environmentId: 'polyglot',
  revisionId: 'r-7',
  runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/managed',
  runtimeEndpoint: 'revision_r_7',
  imageDigest: `sha256:${'a'.repeat(64)}`,
  runtimeVersion: '7',
  compatibilityVersion: '1',
  verification: { status: 'PASSED' },
  tools: [{ toolId: 'node', versionId: '22', name: 'Node.js', version: '22.17.0' }],
};

// In-memory single-table fake for the v2 process table + blocks table.
const procStore = new Map();
// Separate fake for the yjs-documents table (hash key `documentId` only).
const yjsStore = new Map();
const keyOf = (pk, sk) => `${pk}|${sk}`;

const installDdbFakes = () => {
  ddbMock.reset();
  procStore.clear();
  yjsStore.clear();
  transactWriteBarrier = null;
  failResumeMarkerWrites = 0;
  beforeMetaUpdate = null;
  beforeUpdate = null;
  ddbMock.on(GetCommand).callsFake((input) => {
    if (input.Key.documentId) return { Item: yjsStore.get(input.Key.documentId) };
    const key =
      input.Key.pk !== undefined
        ? keyOf(input.Key.pk, input.Key.sk)
        : input.Key.providerInstance !== undefined
          ? `CONN#${input.Key.userId}#${input.Key.providerInstance}`
          : `CONN#${input.Key.userId}`;
    const item = procStore.get(key);
    return { Item: item ? { ...item } : undefined };
  });
  ddbMock.on(PutCommand).callsFake((input) => {
    const item = input.Item;
    if (item.documentId !== undefined) {
      yjsStore.set(item.documentId, { ...item });
      return {};
    }
    const k = keyOf(item.pk, item.sk);
    if (input.ConditionExpression?.includes('attribute_not_exists') && procStore.has(k)) {
      const e = new Error('cond');
      e.name = 'ConditionalCheckFailedException';
      throw e;
    }
    procStore.set(k, { ...item });
    return {};
  });
  procTransact = async (input) => {
    await transactWriteBarrier;
    const puts = (input.TransactItems ?? []).map((item) => item.Put).filter(Boolean);
    const updates = (input.TransactItems ?? []).map((item) => item.Update).filter(Boolean);
    const refusedPut = (put) =>
      Boolean(put) &&
      put.ConditionExpression?.includes('attribute_not_exists') &&
      procStore.has(keyOf(put.Item.pk, put.Item.sk));
    const refusedUpdate = (update) => {
      if (!update) return false;
      const cond = update.ConditionExpression ?? '';
      const values = update.ExpressionAttributeValues ?? {};
      const row = procStore.get(keyOf(update.Key.pk, update.Key.sk));
      return (
        (cond.includes('#status = :pending') && row?.status !== values[':pending']) ||
        // The status that a write of META starts from (fromStatus) and the
        // launch that the row names (ifDurableExecutionName), as the
        // UpdateCommand fake below evaluates them: a write of META that
        // brings a credential binding is a transaction.
        (cond.includes('#status = :fromStatus') && row?.status !== values[':fromStatus']) ||
        (cond.includes('durableExecutionName = :ifDen') &&
          row?.durableExecutionName !== values[':ifDen'])
      );
    };
    if (puts.some(refusedPut) || updates.some(refusedUpdate)) {
      const error = new Error('transaction cancelled');
      error.name = 'TransactionCanceledException';
      // One reason for each item, in their order, as DynamoDB reports them:
      // the store reads from it that a condition refused the transaction.
      error.CancellationReasons = (input.TransactItems ?? []).map((item) => ({
        Code:
          refusedPut(item.Put) || refusedUpdate(item.Update) ? 'ConditionalCheckFailed' : 'None',
      }));
      throw error;
    }
    for (const update of updates) {
      const k = keyOf(update.Key.pk, update.Key.sk);
      const values = update.ExpressionAttributeValues || {};
      const names = update.ExpressionAttributeNames || {};
      const next = { ...procStore.get(k) };
      const setMatch = /SET (.*?)(?: REMOVE |$)/.exec(update.UpdateExpression || '');
      for (const clause of setMatch?.[1].split(',') ?? []) {
        const [lhs, rhs] = clause.split('=').map((part) => part.trim());
        const field = names[lhs] ?? lhs;
        if (field && rhs in values) next[field] = values[rhs];
      }
      const removeMatch = / REMOVE (.+)$/.exec(update.UpdateExpression || '');
      for (const raw of removeMatch?.[1].split(',') ?? []) {
        delete next[names[raw.trim()] ?? raw.trim()];
      }
      procStore.set(k, next);
    }
    for (const put of puts) procStore.set(keyOf(put.Item.pk, put.Item.sk), { ...put.Item });
    for (const { Delete } of input.TransactItems ?? []) {
      if (Delete) procStore.delete(keyOf(Delete.Key.pk, Delete.Key.sk));
    }
    return {};
  };
  ddbMock.on(TransactWriteCommand).callsFake(procTransact);
  ddbMock.on(QueryCommand).callsFake((input) => {
    const values = input.ExpressionAttributeValues || {};
    let items = [...procStore.values()];
    if (input.IndexName === 'GSI1') {
      items = items.filter((i) => i.GSI1PK === values[':pk']);
      if (values[':sk']) items = items.filter((i) => (i.GSI1SK || '').startsWith(values[':sk']));
      // Index order, Limit and ExclusiveStartKey, as DynamoDB pages a project's list.
      items.sort((a, b) => (a.GSI1SK || '').localeCompare(b.GSI1SK || ''));
      if (input.ScanIndexForward === false) items.reverse();
      const start = input.ExclusiveStartKey
        ? items.findIndex((i) => i.GSI1SK === input.ExclusiveStartKey.GSI1SK) + 1
        : 0;
      const page = items.slice(start, input.Limit ? start + input.Limit : undefined);
      const last = page.at(-1);
      return {
        Items: page.map((i) => ({ ...i })),
        ...(last && start + page.length < items.length
          ? {
              LastEvaluatedKey: {
                pk: last.pk,
                sk: last.sk,
                GSI1PK: last.GSI1PK,
                GSI1SK: last.GSI1SK,
              },
            }
          : {}),
      };
    } else if (input.IndexName === 'GSI3') {
      items = items.filter((i) => i.GSI3PK === values[':pk']);
      items.sort((a, b) => (a.GSI3SK || '').localeCompare(b.GSI3SK || ''));
    } else {
      items = items.filter((i) => i.pk === values[':pk']);
      // SK conditions the store actually issues: begins_with prefix reads and
      // the OUTPUT#-excluding range pair (getExecutionRecords includeOutputs:false).
      const cond = input.KeyConditionExpression || '';
      const prefix = /begins_with\(sk,\s*(:\w+)\)/.exec(cond);
      if (prefix) {
        items = items.filter((i) => (i.sk || '').startsWith(values[prefix[1]]));
      }
      if (cond.includes('sk BETWEEN :from AND :to')) {
        items = items.filter((i) => i.sk >= values[':from'] && i.sk <= values[':to']);
      }
      if (cond.includes('sk < :lo')) items = items.filter((i) => i.sk < values[':lo']);
      if (cond.includes('sk >= :hi')) items = items.filter((i) => i.sk >= values[':hi']);
      items.sort((a, b) => (a.sk || '').localeCompare(b.sk || ''));
    }
    // FilterExpression subset used by getOutputs (stage attribution + seq cursor).
    const filter = input.FilterExpression || '';
    if (filter.includes('stageInstanceId = :sid')) {
      items = items.filter((i) => i.stageInstanceId === values[':sid']);
    }
    if (filter.includes('attribute_not_exists(stageInstanceId)')) {
      items = items.filter((i) => i.stageInstanceId == null);
    }
    if (filter.includes('seq > :after')) {
      items = items.filter((i) => Number(i.seq) > values[':after']);
    }
    if (input.ScanIndexForward === false) items.reverse();
    return { Items: items.map((i) => ({ ...i })) };
  });
  ddbMock.on(ScanCommand).callsFake((input) => {
    if (input.ProjectionExpression === 'documentId')
      return {
        Items: [...yjsStore.entries()].map(([documentId, row]) => ({ documentId, ...row })),
      };
    const values = input.ExpressionAttributeValues || {};
    let items = [...procStore.values()];
    if ((input.FilterExpression || '').includes('sk = :meta')) {
      items = items.filter((i) => i.sk === values[':meta']);
    }
    return { Items: items.map((i) => ({ ...i })) };
  });
  ddbMock.on(UpdateCommand).callsFake(async (input) => {
    if (input.Key.documentId) {
      const row = { documentId: input.Key.documentId, ...yjsStore.get(input.Key.documentId) };
      if (input.ExpressionAttributeValues[':deleted']) {
        row.deletedAt = input.ExpressionAttributeValues[':deleted'];
        for (const key of ['ownerId', 'ownerAddress', 'leaseToken', 'leaseUntil']) delete row[key];
      }
      if (input.ExpressionAttributeValues[':state'])
        row.cleanupState = input.ExpressionAttributeValues[':state'];
      yjsStore.set(row.documentId, row);
      return {};
    }
    if (
      failResumeMarkerWrites > 0 &&
      input.Key.sk === 'META' &&
      input.UpdateExpression?.includes('resumeRequired')
    ) {
      failResumeMarkerWrites -= 1;
      throw new Error('resume marker write failed');
    }
    beforeUpdate?.(input);
    if (input.Key.sk === 'META') beforeMetaUpdate?.(input);
    const k = keyOf(input.Key.pk, input.Key.sk);
    const existing = procStore.get(k);
    const values = input.ExpressionAttributeValues || {};
    const names = input.ExpressionAttributeNames || {};
    const cond = input.ConditionExpression || '';
    const casFail = () => {
      const e = new Error('cas');
      e.name = 'ConditionalCheckFailedException';
      throw e;
    };
    if (cond.includes(':fromStatus') && (!existing || existing.status !== values[':fromStatus'])) {
      casFail();
    }
    if (cond.includes('#status = :pending') && (!existing || existing.status !== 'pending')) {
      casFail();
    }
    if (cond.includes('callbackId = :cb') && (!existing || existing.callbackId !== values[':cb'])) {
      casFail();
    }
    if (cond.includes('attribute_not_exists(callbackConsumedAt)') && existing?.callbackConsumedAt) {
      casFail();
    }
    if (cond.includes('#status <> :pending') && (!existing || existing.status === 'pending')) {
      casFail();
    }
    if (cond.includes('attribute_exists(pk)') && !existing) casFail();
    if (
      cond.includes('attribute_not_exists(pendingGrantRetirements)') &&
      existing?.pendingGrantRetirements !== undefined
    ) {
      casFail();
    }
    // The methodology of a launch that starts a native intent again lands only
    // on a row that records no install.
    if (
      cond.includes('attribute_not_exists(nativeInstall)') &&
      existing?.nativeInstall !== undefined
    ) {
      casFail();
    }
    if (cond.includes('#state = :ready') && (!existing || existing.state !== values[':ready'])) {
      casFail();
    }
    if (
      cond.includes('prWaitCallbackId = :callbackId') &&
      (!existing || existing.prWaitCallbackId !== values[':callbackId'])
    ) {
      casFail();
    }
    if (
      cond.includes('prWaitRunId = :runId') &&
      (!existing || existing.prWaitRunId !== values[':runId'])
    ) {
      casFail();
    }
    if (
      cond.includes('prWaitWakeClaimId = :claimId') &&
      (!existing || existing.prWaitWakeClaimId !== values[':claimId'])
    ) {
      casFail();
    }
    if (
      cond.includes('attribute_not_exists(prWaitWakeClaimId)') &&
      existing?.prWaitWakeClaimId &&
      !(existing.prWaitWakeClaimExpiresAt < values[':ts'])
    ) {
      casFail();
    }
    // Lifecycle CAS used by updateUnitState / updateQuorumEdit: `#state IN (:from0, …)`.
    const inMatch = /#state IN \(([^)]+)\)/.exec(cond);
    if (inMatch) {
      const allowed = inMatch[1].split(',').map((ref) => values[ref.trim()]);
      if (!existing || !allowed.includes(existing.state)) casFail();
    }
    if (
      cond.includes(':ifOrid') &&
      (!existing || existing.orchestratorRunId !== values[':ifOrid'])
    ) {
      casFail();
    }
    // A launch that no run has claimed (ifOrchestratorUnclaimed), evaluated as
    // DynamoDB does: a time of a claim that a launch set to null is an
    // attribute of the type NULL, and one a claim wrote is a string.
    const unclaimed =
      /\(attribute_not_exists\(orchestratorStartedAt\) OR attribute_type\(orchestratorStartedAt, (:\w+)\)\)/.exec(
        cond,
      );
    if (
      unclaimed &&
      !conditionCheckPasses(
        {
          ConditionExpression: unclaimed[0],
          ExpressionAttributeValues: { [unclaimed[1]]: values[unclaimed[1]] },
        },
        existing ?? null,
      )
    ) {
      casFail();
    }
    // The launch that the row names (ifDurableExecutionName): what the loop of
    // a native intent claims on.
    if (
      cond.includes('durableExecutionName = :ifDen') &&
      (!existing || existing.durableExecutionName !== values[':ifDen'])
    ) {
      casFail();
    }
    if (cond.includes(':ifRrh') && existing?.resumeRequired?.humanTaskId !== values[':ifRrh']) {
      casFail();
    }
    if (
      cond.includes(':ifAttachmentRevision') &&
      existing?.attachmentRevision !== undefined &&
      existing.attachmentRevision !== values[':ifAttachmentRevision']
    ) {
      casFail();
    }
    if (
      cond.includes(':ifDraftRevision') &&
      (existing?.draftRevision ?? 0) !== values[':ifDraftRevision']
    )
      casFail();
    if (attachmentUpdateConflict && cond.includes(':ifAttachmentRevision')) {
      const conflict = attachmentUpdateConflict;
      attachmentUpdateConflict = null;
      procStore.set(k, {
        ...existing,
        attachmentRevision: Number(existing.attachmentRevision ?? 0) + 1,
        attachments: [...(existing.attachments ?? []), conflict.concurrentAttachment],
      });
      casFail();
    }
    const next = { ...(existing || { pk: input.Key.pk, sk: input.Key.sk }) };
    // Generic SET applier: "SET a = :x, b = :y, #n = :z" (names resolved).
    const setMatch = /SET (.*?)(?: REMOVE |$)/.exec(input.UpdateExpression || '');
    if (setMatch) {
      for (const clause of setMatch[1].split(',')) {
        const [lhs, rhs] = clause.split('=').map((s) => s.trim());
        if (!lhs || !rhs) continue;
        const field = names[lhs] ?? lhs;
        if (rhs in values) next[field] = values[rhs];
      }
    }
    const removeMatch = / REMOVE (.+)$/.exec(input.UpdateExpression || '');
    if (removeMatch) {
      for (const raw of removeMatch[1].split(',')) {
        const field = names[raw.trim()] ?? raw.trim();
        delete next[field];
      }
    }
    if (input.UpdateExpression?.includes('draftRevision = if_not_exists'))
      next.draftRevision = (existing?.draftRevision ?? 0) + 1;
    // String-set ADD / DELETE (pendingGrantRetirements).
    const setOp = /^(ADD|DELETE) (\w+) (:\w+)/.exec(input.UpdateExpression || '');
    if (setOp) {
      const [, op, field, ref] = setOp;
      const current = new Set(next[field] ?? []);
      for (const id of values[ref]) {
        if (op === 'ADD') current.add(id);
        else current.delete(id);
      }
      if (current.size) next[field] = current;
      else delete next[field];
    }
    procStore.set(k, next);
    return { Attributes: { ...next } };
  });
  ddbMock.on(DeleteCommand).callsFake(async (input) => {
    // Yjs docs are keyed by documentId alone; everything else is pk|sk.
    if (input.Key.documentId !== undefined) yjsStore.delete(input.Key.documentId);
    else procStore.delete(keyOf(input.Key.pk, input.Key.sk));
    return {};
  });
  ddbMock.on(BatchWriteCommand).callsFake((input) => {
    for (const requests of Object.values(input.RequestItems || {})) {
      for (const req of requests) {
        const key = req.DeleteRequest?.Key;
        if (key) procStore.delete(keyOf(key.pk, key.sk));
      }
    }
    return { UnprocessedItems: {} };
  });
  lambdaMock.reset();
  lambdaMock.on(InvokeCommand).callsFake((input) => {
    if (input.FunctionName === 'credential-metadata-test') {
      const request = JSON.parse(Buffer.from(input.Payload).toString());
      const response = credentialMetadataHandler?.(request) ?? {
        ok: true,
        bindings: {
          bedrock: { provider: 'bedrock', source: 'platform' },
          kiro: { provider: 'kiro', source: 'platform' },
        },
      };
      return { StatusCode: 200, Payload: Buffer.from(JSON.stringify(response)) };
    }
    if (input.FunctionName === 'source-control-test') {
      const request = JSON.parse(Buffer.from(input.Payload).toString());
      if (request.action === 'methodology-status' && methodologyStatusHandler) {
        return methodologyStatusHandler(request);
      }
      const response =
        request.action === 'validate-project'
          ? sourceControlValidationResponse
          : request.operation === 'list-review-comments'
            ? { ok: true, result: sourceControlReviewComments }
            : { ok: true, result: sourceControlOperationHandler?.(request) ?? null };
      return { StatusCode: 200, Payload: Buffer.from(JSON.stringify(response)) };
    }
    return { StatusCode: 202 };
  });
  lambdaMock.on(SendDurableExecutionCallbackSuccessCommand).resolves({});
  lambdaMock.on(GetDurableExecutionCommand).resolves({ Status: 'TIMED_OUT' });
  lambdaMock.on(ListDurableExecutionsByFunctionCommand).resolves({ DurableExecutions: [] });
  lambdaMock.on(StopDurableExecutionCommand).resolves({
    StopTimestamp: new Date('2026-07-17T00:00:00.000Z'),
  });
  s3Mock.reset();
  // Deletion purges each attachment/export prefix; default to an empty listing
  // so the cascade is a safe no-op unless a test opts into seeded versions.
  s3Mock.on(ListObjectVersionsCommand).resolves({});
};

// Seed a HUMAN# gate row straight into the fake table (the runtime writes these;
// the intents lambda only reads/answers them).
const seedLegacyWorkflowSnapshot = () => {
  const key = keyOf('WF#default#aidlc-v2', 'V#4#META');
  if (!procStore.has(key))
    procStore.set(key, { pk: 'WF#default#aidlc-v2', sk: 'V#4#META', version: 4 });
};

const seedStagePolicies = (stages) => {
  const pk = 'WF#default#aidlc-v2';
  for (const item of [
    { sk: 'V#4#META', cedarPolicies: generateStagePolicies(stages) },
    ...stages.map((stage) => ({ sk: `V#4#PLACEMENT#${stage.stageId}`, ...stage })),
  ]) {
    const key = keyOf(pk, item.sk);
    procStore.set(key, { ...procStore.get(key), pk, ...item });
  }
};

// Both roles are filled so the Contributor can edit drafts but cannot decide.
const seedStageContributor = async (projectId, owner, stageId) => {
  const contributor = randomUUID();
  await seedMembership(projectId, contributor, 'member');
  for (const [userId, role] of [
    [owner, 'product-owner'],
    [contributor, 'business-analyst'],
  ]) {
    await membershipStore.changeLocalRoles({
      spaceId: projectId,
      userId,
      actorId: owner,
      localRoles: [role],
    });
  }
  seedStagePolicies([
    {
      stageId,
      permissions: {
        decisionMakerRoles: ['product-owner'],
        contributorRoles: ['business-analyst'],
      },
    },
  ]);
  return contributor;
};

const expectStageDenied = (result) => {
  expect(result.statusCode).toBe(403);
  expect(JSON.parse(result.body).code).toBe('STAGE_PERMISSION_DENIED');
};

const seedGate = (
  intentId,
  humanTaskId,
  { status = 'pending', callbackId = null, stageInstanceId = 'si-req' } = {},
) => {
  seedLegacyWorkflowSnapshot();
  procStore.set(keyOf(`EXEC#${intentId}`, `HUMAN#${humanTaskId}`), {
    pk: `EXEC#${intentId}`,
    sk: `HUMAN#${humanTaskId}`,
    type: 'HumanTask',
    executionId: intentId,
    humanTaskId,
    stageInstanceId,
    kind: 'question',
    status,
    questions: '[{"text":"?","type":"single","options":[{"label":"Yes"}]}]',
    answer: null,
    callbackId,
  });
};

const answerGate = (sub, projectId, intentId, humanTaskId, bodyObj = { answer: { ok: 1 } }) =>
  handler({
    httpMethod: 'POST',
    path: `/projects/${projectId}/intents/${intentId}/gates/${humanTaskId}/answer`,
    pathParameters: { projectId, intentId, humanTaskId },
    body: JSON.stringify(bodyObj),
    ...claims(sub),
  });

beforeAll(async () => {
  vi.stubEnv('GREMLIN_PARTITION', PARTITION);
  vi.stubEnv('AWS_PROFILE', undefined);
  vi.stubEnv('V2_PROCESS_TABLE', 'v2-proc-test');
  vi.stubEnv('BLOCKS_TABLE', 'blocks-test');
  vi.stubEnv('V2_ORCHESTRATOR_FUNCTION', 'orchestrator-test');
  vi.stubEnv('SOURCE_CONTROL_FUNCTION', 'source-control-test');
  vi.stubEnv('AGENT_CREDENTIAL_METADATA_FUNCTION', 'credential-metadata-test');
  vi.stubEnv('REALTIME_DOC_SECRET', 'test-secret');
  vi.stubEnv('AGENT_CREDENTIAL_GRANT_SECRET', 'g'.repeat(48));
  vi.stubEnv('YJS_DOCUMENTS_TABLE', 'yjs-test');
  vi.stubEnv('ARTIFACTS_BUCKET', 'artifacts-test');
  vi.stubEnv('GATEWAY_GRANT_KEY_ID', GATEWAY_GRANT_KEY_ID);
  const imported = await import('../index.js');
  handler = imported.handler;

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

beforeEach(() => {
  installDdbFakes();
  sourceControlReviewComments = [];
  sourceControlValidationResponse = { ready: true, repositories: [] };
  sourceControlOperationHandler = null;
  methodologyStatusHandler = null;
  credentialMetadataHandler = null;
  ssmMock.reset();
  ssmMock
    .on(GetParameterCommand)
    .rejects(Object.assign(new Error('Parameter not found'), { name: 'ParameterNotFound' }));
  vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', '/collab/dev');
  ssmMock.on(GetParametersCommand).callsFake((input) => ({
    Parameters: (input.Names ?? [])
      .filter((name) =>
        ['/collab/dev/bedrock-bearer-token', '/collab/dev/kiro-api-key'].includes(name),
      )
      .map((Name) => ({ Name, Value: `${Name}-value` })),
  }));
  agentcoreMock.reset();
  attachmentUpdateConflict = null;
  archiveArtifactsSpy.mockClear();
  readCheckpointArtifactVersionsSpy.mockClear();
  planSpy.loadExecutionPlan.mockImplementation(planSpy.actual);
  createNativeExportSpy.mockReset();
  createNativeExportSpy.mockResolvedValue({
    downloadUrl: 'https://example.test/export.zip',
    expiresAt: '2026-08-14T16:00:00.000Z',
  });
});

const claims = (sub) => ({
  requestContext: { authorizer: { claims: { sub, email: `${sub}@x` } } },
});

const orchestratorInvokes = () =>
  lambdaMock
    .commandCalls(InvokeCommand)
    .filter((call) => call.args[0].input.FunctionName === 'orchestrator-test');

// Seed a v2 project with an owner member + a primary repo + a workflow META row.
const seedV2Project = async (sub) => {
  const projectId = randomUUID();
  await g
    .addV('Project')
    .property('id', projectId)
    .property('name', 'V2 P')
    .property('kind', 'v2')
    .property('workflow_id', 'aidlc-v2')
    .property('workflow_version', '')
    .property('park_release_seconds', '120')
    .property('max_parallel_units', '3')
    .property('agent_cli', 'kiro')
    .property('cli_models', JSON.stringify({ claude: 'us.anthropic.claude-opus-4-8' }))
    .property('git_provider', 'github')
    .next();
  const repoId = `repo-${randomUUID()}`;
  await g
    .addV('Repository')
    .property('id', repoId)
    .property('url', 'owner/repo')
    .property('role', 'primary')
    .property('added_at', '2026-01-01')
    .as('r')
    .V()
    .has('Project', 'id', projectId)
    .addE('HAS_REPO')
    .to('r')
    .next();
  await g.addV('User').property('id', sub).property('email', `${sub}@x`).next();

  await seedMembership(projectId, sub, 'owner');
  // Workflow META row (latest version) so create can pin it, plus a version-4
  // snapshot with a single 'feature' scope ref so scope validation passes.
  procStore.set(keyOf('WF#default#aidlc-v2', 'META'), {
    pk: 'WF#default#aidlc-v2',
    sk: 'META',
    version: 4,
  });
  procStore.set(keyOf('WF#default#aidlc-v2', 'V#4#SCOPEREF#feature'), {
    pk: 'WF#default#aidlc-v2',
    sk: 'V#4#SCOPEREF#feature',
    scopeId: 'feature',
  });
  return projectId;
};

// Attach an additional Repository vertex to an existing v2 project (secondary
// repo, e.g. to exercise per-repo baseBranches validation/resolution).
const addRepo = async (projectId, url, role = 'secondary') => {
  const repoId = `repo-${randomUUID()}`;
  await g
    .addV('Repository')
    .property('id', repoId)
    .property('url', url)
    .property('role', role)
    .property('added_at', '2026-01-02')
    .as('r')
    .V()
    .has('Project', 'id', projectId)
    .addE('HAS_REPO')
    .to('r')
    .next();
};

// Attach a TrackerBinding vertex to a project via HAS_TRACKER (mirrors the
// tracker abstraction's projection shape). Returns the binding id.
const seedTrackerBinding = async (projectId, { provider = 'github-issues' } = {}) => {
  const bindingId = `tb-${randomUUID()}`;
  await g
    .addV('TrackerBinding')
    .property('id', bindingId)
    .property('provider', provider)
    .property('instance', 'public')
    .property('external_project_key', 'owner/repo')
    .property('display_name', 'owner/repo')
    .as('t')
    .V()
    .has('Project', 'id', projectId)
    .addE('HAS_TRACKER')
    .to('t')
    .next();
  return bindingId;
};

const createIntent = async (
  sub,
  projectId,
  body = { title: 'I', prompt: 'Build X', scope: 'feature' },
) => {
  const res = await handler({
    httpMethod: 'POST',
    path: `/projects/${projectId}/intents`,
    pathParameters: { projectId },
    body: JSON.stringify(body),
    ...claims(sub),
  });
  return res;
};

describe('tracker attachment import API', () => {
  const request = (sub, projectId, intentId, overrides = {}) =>
    handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intentId}/attachments/import`,
      pathParameters: { projectId, intentId },
      ...claims(sub),
      ...overrides,
    });

  it('uses stored issue provenance and does not accept a client-supplied download URL', async () => {
    vi.stubEnv('TRACKERS_FUNCTION', 'trackers-test');
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { id } = JSON.parse((await createIntent(sub, projectId)).body);
    const meta = procStore.get(keyOf(`EXEC#${id}`, 'META'));
    meta.source = { bindingId: 'stored-binding', resourceId: '42', provider: 'github-issues' };
    lambdaMock.on(InvokeCommand, { FunctionName: 'trackers-test' }).resolves({
      Payload: Buffer.from(JSON.stringify({ attachments: [] })),
    });
    const result = await request(sub, projectId, id, {
      body: JSON.stringify({ bindingId: 'other-binding', url: 'https://example.com/private.pdf' }),
    });
    expect(result.statusCode).toBe(200);
    const calls = lambdaMock
      .commandCalls(InvokeCommand)
      .filter((call) => call.args[0].input.FunctionName === 'trackers-test');
    expect(JSON.parse(Buffer.from(calls.at(-1).args[0].input.Payload).toString())).toEqual({
      action: 'issue-attachments',
      projectId,
      userId: sub,
      bindingId: 'stored-binding',
      resourceId: '42',
    });
  });

  it('rejects non-members, foreign intents, and non-drafts before contacting a tracker', async () => {
    vi.stubEnv('TRACKERS_FUNCTION', 'trackers-test');
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const otherProjectId = await seedV2Project(sub);
    const { id } = JSON.parse((await createIntent(sub, projectId)).body);
    const before = lambdaMock.commandCalls(InvokeCommand).length;
    expect((await request('not-a-member', projectId, id)).statusCode).toBe(403);
    expect((await request(sub, otherProjectId, id)).statusCode).toBe(404);
    procStore.get(keyOf(`EXEC#${id}`, 'META')).status = 'RUNNING';
    expect((await request(sub, projectId, id)).statusCode).toBe(409);
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(before);
  });

  it.each(['start', 'retry'])(
    'releases concurrent failed imports without blocking %s or changing draft content',
    async (nextAction) => {
      vi.stubEnv('TRACKERS_FUNCTION', 'trackers-test');
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const { id } = JSON.parse((await createIntent(sub, projectId)).body);
      const key = { pk: `EXEC#${id}`, sk: 'META' };
      const metaKey = keyOf(key.pk, key.sk);
      const meta = procStore.get(metaKey);
      const committed = {
        attachmentId: 'existing',
        filename: 'notes.md',
        mimeType: 'text/markdown',
        size: 42,
        s3Key: `intent-attachments/committed/${id}/existing.md`,
        s3VersionId: 'existing-version',
      };
      meta.attachments = [committed];
      meta.source = { bindingId: 'stored-binding', resourceId: '42', provider: 'github-issues' };
      const prompt = meta.prompt;
      lambdaMock.on(InvokeCommand, { FunctionName: 'trackers-test' }).resolves({
        Payload: Buffer.from(
          JSON.stringify({
            status: 'downloaded',
            filename: 'design.pdf',
            mimeType: 'application/pdf',
            size: 100,
            versionId: 'download-version',
            source: { url: 'https://github.com/user-attachments/files/123/design.pdf' },
          }),
        ),
      });
      const copiesReady = Promise.withResolvers();
      const cleanupsReady = Promise.withResolvers();
      let copyCount = 0;
      const cleanupReads = [];
      s3Mock.on(DeleteObjectCommand).resolves({});
      s3Mock.on(CopyObjectCommand).callsFake(async () => {
        copyCount += 1;
        if (copyCount === 2) copiesReady.resolve();
        await copiesReady.promise;
        throw new Error('promotion copy failed');
      });
      ddbMock.on(GetCommand, { Key: key }).callsFake(async () => {
        const snapshot = structuredClone(procStore.get(metaKey));
        // Hold both cleanup reads at the same revision after both reservations exist.
        if (copyCount === 2) {
          cleanupReads.push(snapshot.attachmentRevision);
          if (cleanupReads.length === 2) cleanupsReady.resolve();
          await cleanupsReady.promise;
        }
        return { Item: snapshot };
      });
      const importFile = (attachmentId) =>
        request(sub, projectId, id, {
          httpMethod: 'POST',
          body: JSON.stringify({ attachmentId }),
        });

      const results = await Promise.all(['asset-a', 'asset-b'].map(importFile));
      expect(results.map((result) => result.statusCode)).toEqual([200, 200]);
      expect(results.map((result) => JSON.parse(result.body).status)).toEqual(['failed', 'failed']);
      expect(procStore.get(metaKey)).toMatchObject({
        status: 'DRAFT',
        attachmentRevision: 4,
        pendingAttachmentUploads: [],
        attachments: [committed],
        prompt,
      });
      // The first cleanup invalidates the competing revision-2 write;
      // the loser must reread revision 3 before removing its own reservation.
      expect(cleanupReads).toEqual([2, 2, 3]);

      if (nextAction === 'start') {
        const started = await handler({
          httpMethod: 'POST',
          path: `/projects/${projectId}/intents/${id}/start`,
          pathParameters: { projectId, intentId: id },
          body: JSON.stringify({ agentCli: 'kiro' }),
          ...claims(sub),
        });
        expect(started.statusCode).toBe(202);
      } else {
        s3Mock.on(CopyObjectCommand).resolves({ VersionId: 'copy-version' });
        s3Mock.on(HeadObjectCommand).resolves({
          ContentType: 'application/pdf',
          ContentLength: 100,
          VersionId: 'copy-version',
        });
        for (const attachmentId of ['asset-a', 'asset-b']) {
          const retried = await importFile(attachmentId);
          expect(retried.statusCode).toBe(200);
          expect(JSON.parse(retried.body).status).toBe('imported');
        }
        expect(procStore.get(metaKey).attachments).toHaveLength(3);
        expect(procStore.get(metaKey).attachments[0]).toEqual(committed);
        expect(procStore.get(metaKey).pendingAttachmentUploads).toEqual([]);
        expect(procStore.get(metaKey).prompt).toBe(prompt);
      }
    },
  );
});

describe('DELETE /projects/{id}/intents/{intentId}/attachments/{attachmentId}', () => {
  const file = (intentId, attachmentId) => ({
    attachmentId,
    filename: `${attachmentId}.md`,
    mimeType: 'text/markdown',
    size: 4,
    s3Key: `intent-attachments/committed/${intentId}/${attachmentId}.md`,
    s3VersionId: `${attachmentId}-version`,
  });
  const remove = (sub, projectId, intentId, attachmentId, attachmentRevision) =>
    handler({
      httpMethod: 'DELETE',
      path: `/projects/${projectId}/intents/${intentId}/attachments/${attachmentId}`,
      pathParameters: { projectId, intentId },
      queryStringParameters: { attachmentRevision: String(attachmentRevision) },
      ...claims(sub),
    });
  const seedDraft = async (attachments, attachmentRevision) => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { id } = JSON.parse((await createIntent(sub, projectId)).body);
    const metaKey = keyOf(`EXEC#${id}`, 'META');
    procStore.set(metaKey, {
      ...procStore.get(metaKey),
      attachments: attachments.map((name) => file(id, name)),
      attachmentRevision,
    });
    s3Mock.on(DeleteObjectCommand).resolves({});
    return { sub, projectId, id, metaKey };
  };

  it('works from the latest list, not from a stale replica read, when the caller names the next revision', async () => {
    const { sub, projectId, id, metaKey } = await seedDraft(['keep', 'gone'], 5);
    // Another collaborator already removed "gone" (revision 6). A replica
    // that has not caught up still serves revision 5 with both files.
    const stale = structuredClone(procStore.get(metaKey));
    procStore.set(metaKey, {
      ...procStore.get(metaKey),
      attachments: [file(id, 'keep')],
      attachmentRevision: 6,
    });
    ddbMock.on(GetCommand, { Key: { pk: `EXEC#${id}`, sk: 'META' } }).callsFake(async (input) => ({
      Item: input.ConsistentRead ? structuredClone(procStore.get(metaKey)) : stale,
    }));
    const res = await remove(sub, projectId, id, 'keep', 6);
    expect(res.statusCode).toBe(200);
    // The earlier removal of "gone" is not undone.
    expect(JSON.parse(res.body).attachments).toEqual([]);
    expect(procStore.get(metaKey).attachments).toEqual([]);
    expect(procStore.get(metaKey).attachmentRevision).toBe(7);
  });

  it('409s when another removal lands between the read and the write', async () => {
    const { sub, projectId, id, metaKey } = await seedDraft(['keep', 'gone'], 5);
    // The route's access check and then the handler read revision 5 (two
    // consistent reads); right after the handler's read, another collaborator
    // removes "gone" and the stored revision becomes 6, the one this caller named.
    let consistentReads = 0;
    ddbMock.on(GetCommand, { Key: { pk: `EXEC#${id}`, sk: 'META' } }).callsFake(async (input) => {
      const read = structuredClone(procStore.get(metaKey));
      if (input.ConsistentRead) consistentReads += 1;
      if (consistentReads === 2) {
        procStore.set(metaKey, { ...read, attachments: [file(id, 'keep')], attachmentRevision: 6 });
      }
      return { Item: read };
    });
    const res = await remove(sub, projectId, id, 'keep', 6);
    expect(consistentReads).toBeGreaterThanOrEqual(2);
    expect(res.statusCode).toBe(409);
    // The other removal is not undone.
    expect(procStore.get(metaKey).attachments.map((a) => a.attachmentId)).toEqual(['keep']);
    expect(procStore.get(metaKey).attachmentRevision).toBe(6);
  });

  it('409s a revision that does not exist yet and leaves the list alone', async () => {
    const { sub, projectId, id, metaKey } = await seedDraft(['keep', 'other'], 5);
    const res = await remove(sub, projectId, id, 'keep', 6);
    expect(res.statusCode).toBe(409);
    expect(procStore.get(metaKey).attachments.map((a) => a.attachmentId)).toEqual([
      'keep',
      'other',
    ]);
    expect(procStore.get(metaKey).attachmentRevision).toBe(5);
  });

  it('409s a stale revision, and removes with the current one', async () => {
    const { sub, projectId, id, metaKey } = await seedDraft(['keep', 'other'], 5);
    expect((await remove(sub, projectId, id, 'keep', 4)).statusCode).toBe(409);
    const res = await remove(sub, projectId, id, 'keep', 5);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).attachmentRevision).toBe(6);
    expect(procStore.get(metaKey).attachments.map((a) => a.attachmentId)).toEqual(['other']);
  });

  it('removes from an intent that predates the revision counter', async () => {
    const { sub, projectId, id, metaKey } = await seedDraft(['keep'], undefined);
    delete procStore.get(metaKey).attachmentRevision;
    const res = await remove(sub, projectId, id, 'keep', 0);
    expect(res.statusCode).toBe(200);
    expect(procStore.get(metaKey).attachments).toEqual([]);
  });

  it('rejects a missing or negative revision', async () => {
    const { sub, projectId, id } = await seedDraft(['keep'], 0);
    expect((await remove(sub, projectId, id, 'keep', -1)).statusCode).toBe(400);
    expect((await remove(sub, projectId, id, 'keep', 'x')).statusCode).toBe(400);
  });
});

describe('POST /projects/{id}/intents/{intentId}/attachments/upload', () => {
  const documentTypes = [
    ['pdf', 'application/pdf'],
    ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ];
  const documents = (sizes) =>
    sizes.map((size, index) => {
      const [extension, mimeType] = documentTypes[index % documentTypes.length];
      return { filename: `reference-${index}.${extension}`, mimeType, size };
    });
  const upload = (sub, projectId, intentId, attachments) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/attachments/upload`,
      pathParameters: { projectId, intentId },
      body: JSON.stringify({ attachments }),
      ...claims(sub),
    });

  it('accepts 50 documents totaling exactly 25 MiB and counts pending uploads against the cap', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { id: intentId } = JSON.parse((await createIntent(sub, projectId)).body);
    const descriptors = documents(Array(50).fill(512 * 1024));
    const result = await upload(sub, projectId, intentId, descriptors);
    expect(result.statusCode).toBe(200);
    const { uploads } = JSON.parse(result.body);
    expect(uploads).toHaveLength(50);
    for (const [index, descriptor] of descriptors.entries()) {
      expect(uploads[index]).toMatchObject({
        ...descriptor,
        fields: { 'Content-Type': descriptor.mimeType },
      });
    }
    const meta = procStore.get(keyOf(`EXEC#${intentId}`, 'META'));
    expect(meta.pendingAttachmentUploads).toHaveLength(50);

    const overflow = await upload(sub, projectId, intentId, documents([1]));
    expect(overflow.statusCode).toBe(400);
    expect(JSON.parse(overflow.body).error).toBe('Maximum 50 attachments per intent');
  });

  it.each([
    {
      name: '51 new files',
      committed: [],
      pending: [],
      incoming: Array(51).fill(1),
      error: 'Maximum 50 attachments per intent',
    },
    {
      name: 'six 5 MiB documents',
      committed: [],
      pending: [],
      incoming: Array(6).fill(5 * 1024 * 1024),
      error: 'Attachments cannot exceed 25 MB in total',
    },
    {
      name: 'one byte over the total including committed and pending files',
      committed: Array(4).fill(5 * 1024 * 1024),
      pending: [5 * 1024 * 1024],
      incoming: [1],
      error: 'Attachments cannot exceed 25 MB in total',
    },
  ])('rejects $name', async ({ committed, pending, incoming, error }) => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { id: intentId } = JSON.parse((await createIntent(sub, projectId)).body);
    const meta = procStore.get(keyOf(`EXEC#${intentId}`, 'META'));
    meta.attachments = documents(committed);
    meta.pendingAttachmentUploads = documents(pending).map((document) => ({
      ...document,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }));

    const result = await upload(sub, projectId, intentId, documents(incoming));
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toBe(error);
    expect(meta.pendingAttachmentUploads).toHaveLength(pending.length);
  });

  it('releases the reservation of a failed upload so it no longer blocks Start', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { id: intentId } = JSON.parse((await createIntent(sub, projectId)).body);
    const reserved = await upload(sub, projectId, intentId, documents([100, 200]));
    const [failed, kept] = JSON.parse(reserved.body).uploads;
    const start = () =>
      handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intentId}/start`,
        pathParameters: { projectId, intentId },
        body: JSON.stringify({ agentCli: 'kiro' }),
        ...claims(sub),
      });
    const release = (attachmentId) =>
      handler({
        httpMethod: 'DELETE',
        path: `/projects/${projectId}/intents/${intentId}/attachments/${attachmentId}`,
        pathParameters: { projectId, intentId },
        // The browser's revision predates the reservation; release ignores it.
        queryStringParameters: { attachmentRevision: '0' },
        ...claims(sub),
      });
    expect((await start()).statusCode).toBe(409);

    const released = await release(failed.attachmentId);
    expect(released.statusCode).toBe(200);
    const meta = procStore.get(keyOf(`EXEC#${intentId}`, 'META'));
    expect(meta.pendingAttachmentUploads.map((entry) => entry.attachmentId)).toEqual([
      kept.attachmentId,
    ]);
    expect((await release(failed.attachmentId)).statusCode).toBe(404);

    expect((await release(kept.attachmentId)).statusCode).toBe(200);
    expect(procStore.get(keyOf(`EXEC#${intentId}`, 'META')).pendingAttachmentUploads).toEqual([]);
    expect((await start()).statusCode).toBe(202);
  });

  it('releases five failed uploads in turn, then Start succeeds', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { id: intentId } = JSON.parse((await createIntent(sub, projectId)).body);
    const reserved = await upload(sub, projectId, intentId, documents([1, 2, 3, 4, 5]));
    const { uploads } = JSON.parse(reserved.body);
    expect(uploads).toHaveLength(5);

    // The compose page releases them one at a time, as here.
    for (const { attachmentId } of uploads) {
      const released = await handler({
        httpMethod: 'DELETE',
        path: `/projects/${projectId}/intents/${intentId}/attachments/${attachmentId}`,
        pathParameters: { projectId, intentId },
        queryStringParameters: { attachmentRevision: '0' },
        ...claims(sub),
      });
      expect(released.statusCode).toBe(200);
    }
    expect(procStore.get(keyOf(`EXEC#${intentId}`, 'META')).pendingAttachmentUploads).toEqual([]);
    const started = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/start`,
      pathParameters: { projectId, intentId },
      body: JSON.stringify({ agentCli: 'kiro' }),
      ...claims(sub),
    });
    expect(started.statusCode).toBe(202);
  });
});

describe('S3 attachment ingestion', () => {
  it('retries a conflicting attachment revision, deleting the losing copied version', async () => {
    const intentId = `intent-${randomUUID()}`;
    const attachmentId = `attachment-${randomUUID()}`;
    const key = `intent-attachments/staging/${intentId}/${attachmentId}.md`;
    const concurrentAttachment = {
      attachmentId: 'concurrent',
      filename: 'concurrent.md',
      mimeType: 'text/markdown',
      size: 4,
      s3Key: `intent-attachments/committed/${intentId}/concurrent.md`,
      s3VersionId: 'concurrent-version',
    };
    procStore.set(keyOf(`EXEC#${intentId}`, 'META'), {
      pk: `EXEC#${intentId}`,
      sk: 'META',
      status: 'DRAFT',
      projectId: 'p1',
      attachmentRevision: 0,
      attachments: [],
      pendingAttachmentUploads: [
        {
          attachmentId,
          filename: 'notes.md',
          mimeType: 'text/markdown',
          size: 42,
          s3Key: key,
          uploadedBy: 'u1',
          expiresAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    attachmentUpdateConflict = { concurrentAttachment };
    s3Mock.on(HeadObjectCommand).resolves({
      ContentType: 'text/markdown',
      ContentLength: 42,
      VersionId: 'staging-version',
    });
    s3Mock
      .on(CopyObjectCommand)
      .resolvesOnce({ VersionId: 'losing-copy-version' })
      .resolvesOnce({ VersionId: 'committed-version' });
    s3Mock.on(DeleteObjectCommand).resolves({});

    await expect(
      handler({
        source: 'aws.s3',
        detail: {
          bucket: { name: 'artifacts-test' },
          object: { key, 'version-id': 'staging-version' },
        },
      }),
    ).resolves.toEqual({ ok: true });

    expect(s3Mock.commandCalls(DeleteObjectCommand).map((call) => call.args[0].input)).toEqual([
      {
        Bucket: 'artifacts-test',
        Key: `intent-attachments/committed/${intentId}/${attachmentId}.md`,
        VersionId: 'losing-copy-version',
      },
      {
        Bucket: 'artifacts-test',
        Key: key,
        VersionId: 'staging-version',
      },
    ]);
    const meta = procStore.get(keyOf(`EXEC#${intentId}`, 'META'));
    expect(meta.attachmentRevision).toBe(2);
    expect(meta.pendingAttachmentUploads).toEqual([]);
    expect(meta.attachments).toEqual([
      concurrentAttachment,
      expect.objectContaining({
        attachmentId,
        s3Key: `intent-attachments/committed/${intentId}/${attachmentId}.md`,
        s3VersionId: 'committed-version',
      }),
    ]);
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(1);
    expect(
      s3Mock.commandCalls(CopyObjectCommand).map((call) => call.args[0].input.CopySource),
    ).toEqual(Array(2).fill(`artifacts-test/${key}?versionId=staging-version`));
  });

  const stagedUpload = ({ gate = false } = {}) => {
    const intentId = `intent-${randomUUID()}`;
    const key = `intent-attachments/staging/${intentId}/file.md`;
    const metaKey = keyOf(`EXEC#${intentId}`, 'META');
    const allocation = {
      attachmentId: 'file',
      filename: 'notes.md',
      mimeType: 'text/markdown',
      size: 42,
      s3Key: key,
      expiresAt: '2000-01-01T00:00:00Z',
      ...(gate ? { humanTaskId: 'h1', orchestratorRunId: 'run-1' } : {}),
    };
    procStore.set(metaKey, {
      executionId: intentId,
      pk: `EXEC#${intentId}`,
      sk: 'META',
      projectId: 'p1',
      status: gate ? 'WAITING' : 'DRAFT',
      orchestratorRunId: 'run-1',
      attachmentRevision: 0,
      attachments: [],
      pendingAttachmentUploads: [allocation],
    });
    if (gate) {
      seedGate(intentId, 'h1');
      procStore.get(keyOf(`EXEC#${intentId}`, 'HUMAN#h1')).orchestratorRunId = 'run-1';
    }
    s3Mock.on(HeadObjectCommand).resolves({
      ContentType: 'text/markdown',
      ContentLength: 42,
      VersionId: 'staged/+version',
    });
    s3Mock.on(CopyObjectCommand).resolves({ VersionId: 'copied-version' });
    s3Mock.on(DeleteObjectCommand).resolves({});
    const ingest = () =>
      handler({
        source: 'aws.s3',
        detail: {
          bucket: { name: 'artifacts-test' },
          object: { key, 'version-id': 'staged/+version' },
        },
      });
    return { intentId, key, metaKey, allocation, ingest };
  };

  it.each([
    { status: 'answered', orchestratorRunId: 'run-1' },
    { status: 'superseded', orchestratorRunId: 'run-1' },
    { status: 'pending', orchestratorRunId: 'run-2' },
  ])('ignores an upload for a stale gate: %j', async (gate) => {
    const { intentId, metaKey, ingest } = stagedUpload({ gate: true });
    Object.assign(procStore.get(keyOf(`EXEC#${intentId}`, 'HUMAN#h1')), gate);
    const before = structuredClone(procStore.get(metaKey));

    await expect(ingest()).resolves.toEqual({ ok: true });

    if (gate.status === 'superseded') {
      expect(procStore.get(metaKey)).toMatchObject({
        ...before,
        attachmentRevision: 1,
        pendingAttachmentUploads: [],
      });
    } else {
      expect(procStore.get(metaKey)).toEqual(before);
    }
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(0);
  });

  it.each([
    { ContentType: 'text/html', ContentLength: 42, VersionId: 'staged/+version' },
    { ContentType: 'text/markdown', ContentLength: 43, VersionId: 'staged/+version' },
    { ContentType: 'text/markdown', ContentLength: 42 },
  ])('refuses bytes that do not match a versioned reservation: %j', async (head) => {
    const { key, metaKey, allocation, ingest } = stagedUpload();
    s3Mock.on(HeadObjectCommand).resolves(head);

    await expect(ingest()).rejects.toThrow('Attachment upload did not match reservation');

    expect(s3Mock.commandCalls(HeadObjectCommand)[0].args[0].input).toEqual({
      Bucket: 'artifacts-test',
      Key: key,
      VersionId: 'staged/+version',
    });
    expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(0);
    expect(procStore.get(metaKey).pendingAttachmentUploads).toEqual([allocation]);
  });

  it('rolls back the copy and stops retrying when the gate closes during promotion', async () => {
    const { intentId, key, metaKey, allocation, ingest } = stagedUpload({ gate: true });
    // Simulate DynamoDB rejecting the pending-gate condition atomically. The
    // general process-store fake above does not evaluate ConditionCheck items.
    ddbMock.on(TransactWriteCommand).callsFake((input) => {
      const update = input.TransactItems.find((item) => item.Update).Update;
      expect(update.ConditionExpression).toContain(':ifOrid');
      expect(update.ExpressionAttributeValues[':ifOrid']).toBe('run-1');
      expect(update.ExpressionAttributeValues[':ifAttachmentRevision']).toBe(0);
      expect(input.TransactItems).toContainEqual({
        ConditionCheck: {
          TableName: 'v2-proc-test',
          Key: { pk: `EXEC#${intentId}`, sk: 'HUMAN#h1' },
          ConditionExpression: '#status = :pending',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':pending': 'pending' },
        },
      });
      procStore.get(keyOf(`EXEC#${intentId}`, 'HUMAN#h1')).status = 'answered';
      throw Object.assign(new Error('Gate closed'), { name: 'ConditionalCheckFailedException' });
    });

    await expect(ingest()).resolves.toEqual({ ok: true });

    expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(1);
    expect(s3Mock.commandCalls(CopyObjectCommand)[0].args[0].input.CopySource).toBe(
      `artifacts-test/${key}?versionId=staged%2F%2Bversion`,
    );
    expect(s3Mock.commandCalls(DeleteObjectCommand).map((call) => call.args[0].input)).toEqual([
      {
        Bucket: 'artifacts-test',
        Key: `intent-attachments/committed/${intentId}/file.md`,
        VersionId: 'copied-version',
      },
    ]);
    expect(procStore.get(metaKey).pendingAttachmentUploads).toEqual([allocation]);
    expect(procStore.get(metaKey).attachments).toEqual([]);
    expect(procStore.get(metaKey).pendingGateAttachments).toBeUndefined();
  });

  it('cleans every losing copy and preserves the staging version when retries are exhausted', async () => {
    const { intentId, metaKey, allocation, ingest } = stagedUpload();
    let copies = 0;
    s3Mock.on(CopyObjectCommand).callsFake(() => ({ VersionId: `copy-${++copies}` }));
    beforeMetaUpdate = () => {
      procStore.get(metaKey).attachmentRevision++;
    };

    await expect(ingest()).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });

    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(1);
    expect(copies).toBe(4);
    expect(s3Mock.commandCalls(DeleteObjectCommand).map((call) => call.args[0].input)).toEqual(
      [1, 2, 3, 4].map((attempt) => ({
        Bucket: 'artifacts-test',
        Key: `intent-attachments/committed/${intentId}/file.md`,
        VersionId: `copy-${attempt}`,
      })),
    );
    expect(procStore.get(metaKey).pendingAttachmentUploads).toEqual([allocation]);
    expect(procStore.get(metaKey).attachments).toEqual([]);
  });
});

describe('business draft wizard', () => {
  const request = (sub, projectId, intentId, method, body, suffix = '') =>
    handler({
      httpMethod: method,
      path: `/projects/${projectId}/intents/${intentId}${suffix}`,
      pathParameters: { projectId, intentId },
      body: JSON.stringify(body),
      ...claims(sub),
    });
  const draft = async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId, {
      draftOnly: true,
      title: 'Business request',
      prompt: 'Build X',
    });
    expect(res.statusCode).toBe(201);
    return { sub, projectId, intent: JSON.parse(res.body) };
  };
  it('creates title and prompt without resolving or capturing execution configuration', async () => {
    const { sub, intent } = await draft();
    expect(intent.draftCreatorId).toBe(sub);
    const meta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
    expect(meta).toMatchObject({
      title: 'Business request',
      prompt: 'Build X',
      status: 'DRAFT',
      configurationPending: true,
    });
    for (const field of [
      'workflowId',
      'workflowVersion',
      'scope',
      'repos',
      'branch',
      'environment',
      'cliModels',
      'methodologyRelease',
    ])
      expect(meta).not.toHaveProperty(field);
    expect(orchestratorInvokes()).toHaveLength(0);
  });
  it('keeps release-test entry choices when reopening an unconfigured draft', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const draftSetup = {
      requestedReleaseId: 'aidlc:test-release',
      testReleaseMode: true,
      fromIntentId: 'source-intent',
    };
    const created = await createIntent(sub, projectId, {
      draftOnly: true,
      title: 'Version test',
      draftSetup,
    });
    expect(created.statusCode).toBe(201);
    const intent = JSON.parse(created.body);
    expect(intent.draftSetup).toEqual(draftSetup);
    const reopened = await request(sub, projectId, intent.id, 'GET');
    expect(JSON.parse(reopened.body).intent.draftSetup).toEqual(draftSetup);
    const meta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
    expect(meta).not.toHaveProperty('methodologyRelease');
    expect(meta).not.toHaveProperty('methodologyReleaseTest');
    const configure = await request(sub, projectId, intent.id, 'PATCH', {
      ifDraftRevision: 0,
      configuration: {
        kind: 'aidlc',
        initial: true,
        methodologyReleaseId: draftSetup.requestedReleaseId,
        methodologyReleaseTest: true,
      },
    });
    expect(configure.statusCode).toBe(403);
    expect(meta.configurationPending).toBe(true);
  });
  it.each([
    [],
    { testReleaseMode: 'true' },
    { requestedReleaseId: '' },
    { fromIntentId: 42 },
    { constructionGateAutonomy: 'autonomous' },
  ])('rejects invalid draft setup metadata %j', async (draftSetup) => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const created = await createIntent(sub, projectId, {
      draftOnly: true,
      title: 'Version test',
      draftSetup,
    });
    expect(created.statusCode).toBe(400);
  });
  it('returns the persisted draft creator on a later read and omits it after the intent starts', async () => {
    const { sub, projectId, intent } = await draft();
    const getIntent = async () => {
      const res = await request(sub, projectId, intent.id, 'GET');
      expect(res.statusCode).toBe(200);
      return JSON.parse(res.body).intent;
    };
    expect((await getIntent()).draftCreatorId).toBe(sub);
    const meta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
    // Start updates startedBy to the starter, which may be another member.
    Object.assign(meta, { status: 'CREATED', startedBy: 'another-member' });
    expect(await getIntent()).not.toHaveProperty('draftCreatorId');
  });
  it('returns no creator for an old draft whose creator was not recorded', async () => {
    const { sub, projectId, intent } = await draft();
    delete procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).startedBy;
    const res = await request(sub, projectId, intent.id, 'GET');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).intent.draftCreatorId).toBeNull();
  });
  it('saves the business text but refuses Start and Compose before configuration', async () => {
    const { sub, projectId, intent } = await draft();
    expect(
      (await request(sub, projectId, intent.id, 'PATCH', { ifDraftRevision: 0, title: 'Changed' }))
        .statusCode,
    ).toBe(200);
    for (const suffix of ['/start', '/compose']) {
      const res = await request(sub, projectId, intent.id, 'POST', {}, suffix);
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body).code).toBe('intent_configuration_required');
    }
  });
  it.each(['github-issues', 'gitlab-issues', 'jira-cloud', 'azure-boards'])(
    'changes the source and brief of a business draft from %s',
    async (provider) => {
      const { sub, projectId, intent } = await draft();
      const bindingId = await seedTrackerBinding(projectId, { provider });
      const res = await request(sub, projectId, intent.id, 'PATCH', {
        ifDraftRevision: 0,
        title: 'New issue',
        prompt: 'New brief',
        source: { bindingId, resourceId: '42', resourceType: 'issue', provider: 'spoofed' },
      });
      expect(res.statusCode).toBe(200);
      const saved = JSON.parse(res.body);
      expect(saved).toMatchObject({
        id: intent.id,
        title: 'New issue',
        prompt: 'New brief',
        configurationPending: true,
        source: { bindingId, provider, resourceId: '42' },
        draftRevision: 1,
      });
      expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).source).toEqual(saved.source);
    },
  );
  it('preserves configured runtime and Git choices when replacing the source', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const bindingId = await seedTrackerBinding(projectId);
    const created = await createIntent(sub, projectId, {
      title: 'Original',
      prompt: 'Build X',
      scope: 'feature',
    });
    expect(created.statusCode).toBe(201);
    const intent = JSON.parse(created.body);
    const before = { ...procStore.get(keyOf(`EXEC#${intent.id}`, 'META')) };
    const res = await request(sub, projectId, intent.id, 'PATCH', {
      ifDraftRevision: before.draftRevision ?? 0,
      source: { bindingId, resourceId: '42' },
      title: 'New issue',
      prompt: 'New brief',
    });
    expect(res.statusCode).toBe(200);
    const after = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
    for (const field of [
      'scope',
      'workflowId',
      'workflowVersion',
      'repos',
      'branch',
      'baseBranch',
      'environment',
    ])
      expect(after[field]).toEqual(before[field]);
  });
  it.each(['foreign binding', 'not a member', 'stale revision', 'started'])(
    'refuses changing the source with %s and preserves the brief',
    async (scenario) => {
      const { sub, projectId, intent } = await draft();
      const bindingId = await seedTrackerBinding(projectId);
      const meta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
      if (scenario === 'started') meta.status = 'RUNNING';
      const res = await request(
        scenario === 'not a member' ? `u-${randomUUID()}` : sub,
        projectId,
        intent.id,
        'PATCH',
        {
          ifDraftRevision: scenario === 'stale revision' ? 1 : 0,
          source: {
            bindingId: scenario === 'foreign binding' ? 'foreign' : bindingId,
            resourceId: '42',
          },
          title: 'Do not save',
          prompt: 'Do not save',
        },
      );
      expect(res.statusCode).toBe(
        scenario === 'foreign binding' ? 400 : scenario === 'not a member' ? 403 : 409,
      );
      const after = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
      expect(after.title).toBe('Business request');
      expect(after.prompt).toBe('Build X');
      expect(after.source).toBeUndefined();
    },
  );
  it('configures the same draft, preserves its attachments, then accepts optional Git choices', async () => {
    const { sub, projectId, intent } = await draft();
    const meta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
    meta.attachments = [{ attachmentId: 'kept-file', filename: 'brief.md' }];
    const configure = await request(sub, projectId, intent.id, 'PATCH', {
      ifDraftRevision: 0,
      configuration: { kind: 'aidlc' },
    });
    expect(configure.statusCode).toBe(200);
    const configured = JSON.parse(configure.body);
    expect(configured).toMatchObject({
      id: intent.id,
      status: 'DRAFT',
      workflowId: 'aidlc-v2',
      workflowVersion: 4,
      scope: 'feature',
      repos: ['owner/repo'],
    });
    expect(configured.configurationPending).not.toBe(true);
    expect(configured.attachments).toEqual(meta.attachments);
    const git = await request(sub, projectId, intent.id, 'PATCH', {
      ifDraftRevision: configured.draftRevision,
      configuration: {
        kind: 'git',
        baseBranches: { 'owner/repo': 'develop' },
        sparseCheckout: { 'owner/repo': ['services/api'] },
      },
    });
    expect(git.statusCode).toBe(200);
    expect(JSON.parse(git.body)).toMatchObject({
      baseBranches: { 'owner/repo': 'develop' },
      sparseCheckout: { 'owner/repo': ['services/api'] },
    });
    expect(
      (
        await request(sub, projectId, intent.id, 'PATCH', {
          ifDraftRevision: 0,
          configuration: { kind: 'git' },
        })
      ).statusCode,
    ).toBe(409);
  });
  it('refuses a stale initial configuration even when it carries the latest revision', async () => {
    const { sub, projectId, intent } = await draft();
    const configured = await request(sub, projectId, intent.id, 'PATCH', {
      ifDraftRevision: 0,
      configuration: { kind: 'aidlc', initial: true },
    });
    expect(configured.statusCode).toBe(200);
    const before = structuredClone(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')));
    const staleForm = await request(sub, projectId, intent.id, 'PATCH', {
      ifDraftRevision: before.draftRevision,
      configuration: { kind: 'aidlc', initial: true },
    });
    expect(staleForm.statusCode).toBe(409);
    expect(JSON.parse(staleForm.body).code).toBe('edit_conflict');
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META'))).toEqual(before);
  });
  it.each(['platform', 'native'])(
    'captures the same %s settings through the wizard as direct creation',
    async (engine) => {
      const { sub, projectId, intent } = await draft();
      if (engine === 'native') {
        ssmMock
          .on(GetParameterCommand, { Name: '/collab/dev/native-execution' })
          .resolves({ Parameter: { Value: 'enabled' } });
      }
      const configuration = engine === 'native' ? { engine: 'native' } : {};
      const direct = await createIntent(sub, projectId, {
        title: intent.title,
        prompt: intent.prompt,
        ...configuration,
      });
      expect(direct.statusCode).toBe(201);
      const configured = await request(sub, projectId, intent.id, 'PATCH', {
        ifDraftRevision: 0,
        configuration: { kind: 'aidlc', initial: true, ...configuration },
      });
      expect(configured.statusCode).toBe(200);
      const directMeta = procStore.get(keyOf(`EXEC#${JSON.parse(direct.body).id}`, 'META'));
      const configuredMeta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
      // Derived identifiers, timestamps and generated branch names vary per intent.
      // Attachment state belongs to the business draft and is tested separately.
      // Every other captured field must survive the configure field allowlist;
      // absent lifecycle fields have the same meaning as their null defaults.
      const identity =
        /^(pk|sk|GSI\d(PK|SK)|executionId|intentId|startedAt|updatedAt|branch|draftRevision|attachments|attachmentRevision|pendingAttachmentUploads|pendingAttachmentDeletions)$/;
      for (const [field, value] of Object.entries(directMeta)) {
        if (identity.test(field)) continue;
        expect(configuredMeta[field] ?? null, field).toEqual(value ?? null);
      }
    },
  );
  it('starts a configured business draft and preserves the selected configuration', async () => {
    const { sub, projectId, intent } = await draft();
    const configure = await request(sub, projectId, intent.id, 'PATCH', {
      ifDraftRevision: 0,
      configuration: { kind: 'aidlc', initial: true },
    });
    expect(configure.statusCode).toBe(200);
    const start = await request(sub, projectId, intent.id, 'POST', { agentCli: 'kiro' }, '/start');
    expect(start.statusCode).toBe(202);
    expect(JSON.parse(start.body)).toMatchObject({
      id: intent.id,
      status: 'CREATED',
      workflowId: 'aidlc-v2',
      workflowVersion: 4,
      scope: 'feature',
    });
    expect(orchestratorInvokes()).toHaveLength(1);
  });
  it('refuses Start if a teammate changes the draft while launch is being prepared', async () => {
    const { sub, projectId, intent } = await draft();
    const configure = await request(sub, projectId, intent.id, 'PATCH', {
      ifDraftRevision: 0,
      configuration: { kind: 'aidlc', initial: true },
    });
    expect(configure.statusCode).toBe(200);
    ddbMock.on(TransactWriteCommand).callsFake(async (input) => {
      const update = input.TransactItems.find(
        (item) =>
          item.Update?.Key.sk === 'META' &&
          item.Update.ExpressionAttributeValues?.[':status'] === 'CREATED',
      )?.Update;
      if (!update) return procTransact(input);
      expect(update.ConditionExpression).toContain('draftRevision = :ifDraftRevision');
      expect(update.ExpressionAttributeValues[':ifDraftRevision']).toBe(
        JSON.parse(configure.body).draftRevision,
      );
      const meta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
      meta.draftRevision += 1;
      meta.prompt = 'New brief from teammate';
      throw Object.assign(new Error('draft changed'), {
        name: 'TransactionCanceledException',
        CancellationReasons: input.TransactItems.map((item) => ({
          Code: item.Update === update ? 'ConditionalCheckFailed' : 'None',
        })),
      });
    });
    const start = await request(sub, projectId, intent.id, 'POST', { agentCli: 'kiro' }, '/start');
    expect(start.statusCode).toBe(409);
    const meta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
    expect(meta.status).toBe('DRAFT');
    expect(meta.prompt).toBe('New brief from teammate');
    expect(orchestratorInvokes()).toHaveLength(0);
  });
  it('rejects another member without access, foreign repositories, and configuration after Start', async () => {
    const { sub, projectId, intent } = await draft();
    expect(
      (
        await request('outsider', projectId, intent.id, 'PATCH', {
          ifDraftRevision: 0,
          configuration: { kind: 'aidlc' },
        })
      ).statusCode,
    ).toBe(403);
    const configured = JSON.parse(
      (
        await request(sub, projectId, intent.id, 'PATCH', {
          ifDraftRevision: 0,
          configuration: { kind: 'aidlc' },
        })
      ).body,
    );
    expect(
      (
        await request(sub, projectId, intent.id, 'PATCH', {
          ifDraftRevision: configured.draftRevision,
          configuration: { kind: 'git', baseBranches: { 'foreign/repo': 'main' } },
        })
      ).statusCode,
    ).toBe(400);
    procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).status = 'RUNNING';
    expect(
      (
        await request(sub, projectId, intent.id, 'PATCH', {
          ifDraftRevision: configured.draftRevision,
          configuration: { kind: 'git' },
        })
      ).statusCode,
    ).toBe(409);
  });
});

describe('POST /projects/{id}/intents', () => {
  it('creates a DRAFT intent, pinning the workflow latest version', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId);
    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.status).toBe('DRAFT');
    expect(intent.workflowId).toBe('aidlc-v2');
    expect(intent.workflowVersion).toBe(4);
    expect(intent.scope).toBe('feature');
    expect(intent.prompt).toBe('Build X');
    expect(intent.repos).toEqual(['owner/repo']);
    expect(intent.branch).toBe('aidlc/i'); // slug of the title 'I'
    // CLI selection is deferred until Start; model config is still pinned at create.
    expect(intent.agentCli).toBeNull();
    expect(intent.credentialSource).toBeNull();
    expect(intent.cliModels).toEqual({ claude: 'us.anthropic.claude-opus-4-8' });
    expect(intent.parkReleaseSeconds).toBe(120);
    // WP5: lane concurrency cap snapshotted; the ladder decision starts unset.
    expect(intent.maxParallelUnits).toBe(3);
    expect(intent.constructionAutonomyMode).toBeNull();
    // WP6: PR strategy snapshotted (project default = intent-pr).
    expect(intent.prStrategy).toBe('intent-pr');
  });

  it.each([
    ['a number', 7],
    ['an unknown string', 'yolo'],
    ['the upstream unset literal', 'unset'],
    ['a boolean', true],
    ['an object', { mode: 'autonomous' }],
  ])(
    '400s a malformed constructionGateAutonomy (%s) instead of ignoring it',
    async (_label, value) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);

      const res = await createIntent(sub, projectId, {
        title: 'I',
        prompt: 'Build X',
        scope: 'feature',
        constructionGateAutonomy: value,
      });

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).code).toBe('construction_autonomy_mode_invalid');
    },
  );

  it('400s an autonomy grant on an unpinned intent, whose methodology authors none', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: 'feature',
      constructionGateAutonomy: 'autonomous',
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).code).toBe('construction_autonomy_unavailable');
  });

  it.each([
    ['absent', {}],
    ['explicitly null', { constructionGateAutonomy: null }],
    ['explicitly gated', { constructionGateAutonomy: 'gated' }],
  ])('leaves the intent gated when the field is %s', async (_label, over) => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: 'feature',
      ...over,
    });

    expect(res.statusCode).toBe(201);
    const created = JSON.parse(res.body);
    expect(created.constructionGateAutonomy).toBeNull();
    const meta = procStore.get(keyOf(`EXEC#${created.executionId}`, 'META'));
    expect(meta).not.toHaveProperty('constructionGateAutonomy');
    expect(meta).not.toHaveProperty('constructionGateAutonomyGrant');
  });

  it('snapshots the resolved tools from a published managed environment', async () => {
    vi.stubEnv('ENVIRONMENT_REGISTRY_TABLE', 'environment-registry-test');
    vi.stubEnv('RUNTIME_COMPATIBILITY_VERSION', '1');
    try {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      await g
        .V()
        .has('Project', 'id', projectId)
        .property(gremlin.process.cardinality.single, 'environment_id', 'polyglot')
        .next();
      procStore.set(keyOf('ENV#polyglot', 'META'), {
        pk: 'ENV#polyglot',
        sk: 'META',
        environmentId: 'polyglot',
        name: 'Polyglot',
        status: 'PUBLISHED',
        publishedRevisionId: 'r-7',
      });
      procStore.set(keyOf('ENV#polyglot', 'REV#r-7'), {
        pk: 'ENV#polyglot',
        sk: 'REV#r-7',
        ...MANAGED_ENVIRONMENT_SNAPSHOT,
        status: 'PUBLISHED',
        runtimeCompatibilityVersion: '1',
        flattenedRecipe: { resolvedTools: MANAGED_ENVIRONMENT_SNAPSHOT.tools },
      });

      const res = await createIntent(sub, projectId);
      expect(res.statusCode).toBe(201);
      const intent = JSON.parse(res.body);
      expect(intent.environment.tools).toEqual(MANAGED_ENVIRONMENT_SNAPSHOT.tools);
      expect(procStore.get(keyOf(`EXEC#${intent.executionId}`, 'META')).environment.tools).toEqual(
        MANAGED_ENVIRONMENT_SNAPSHOT.tools,
      );
    } finally {
      vi.stubEnv('ENVIRONMENT_REGISTRY_TABLE', undefined);
      vi.stubEnv('RUNTIME_COMPATIBILITY_VERSION', undefined);
    }
  });

  it.each([
    {
      label: 'not published',
      code: 'ENVIRONMENT_NOT_PUBLISHED',
      seedEnvironment: false,
      revisionPatch: {},
    },
    {
      label: 'incomplete',
      code: 'ENVIRONMENT_REVISION_INCOMPLETE',
      seedEnvironment: true,
      revisionPatch: { runtimeArn: null },
    },
    {
      label: 'unverified',
      code: 'ENVIRONMENT_REVISION_UNVERIFIED',
      seedEnvironment: true,
      revisionPatch: { verification: { status: 'FAILED' } },
    },
    {
      label: 'incompatible',
      code: 'ENVIRONMENT_COMPATIBILITY_UNSUPPORTED',
      seedEnvironment: true,
      revisionPatch: { runtimeCompatibilityVersion: '0' },
    },
  ])(
    '409s when the assigned environment is $label',
    async ({ code, seedEnvironment, revisionPatch }) => {
      vi.stubEnv('ENVIRONMENT_REGISTRY_TABLE', 'environment-registry-test');
      vi.stubEnv('RUNTIME_COMPATIBILITY_VERSION', '2');
      try {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        await g
          .V()
          .has('Project', 'id', projectId)
          .property(gremlin.process.cardinality.single, 'environment_id', 'polyglot')
          .next();
        if (seedEnvironment) {
          procStore.set(keyOf('ENV#polyglot', 'META'), {
            pk: 'ENV#polyglot',
            sk: 'META',
            environmentId: 'polyglot',
            name: 'Polyglot',
            status: 'PUBLISHED',
            publishedRevisionId: 'r-7',
          });
          procStore.set(keyOf('ENV#polyglot', 'REV#r-7'), {
            pk: 'ENV#polyglot',
            sk: 'REV#r-7',
            ...MANAGED_ENVIRONMENT_SNAPSHOT,
            status: 'PUBLISHED',
            runtimeCompatibilityVersion: '2',
            flattenedRecipe: { resolvedTools: MANAGED_ENVIRONMENT_SNAPSHOT.tools },
            ...revisionPatch,
          });
        }

        const res = await createIntent(sub, projectId);

        expect(res.statusCode).toBe(409);
        expect(JSON.parse(res.body)).toMatchObject({
          code,
          error: expect.any(String),
        });
      } finally {
        vi.stubEnv('ENVIRONMENT_REGISTRY_TABLE', undefined);
        vi.stubEnv('RUNTIME_COMPATIBILITY_VERSION', undefined);
      }
    },
  );

  it('derives the branch from the title slug (single hyphens, no `--`)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId, {
      title: 'Add User Login — OAuth & SSO!',
      prompt: 'Build the login flow',
      scope: 'feature',
    });
    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    // Punctuation/em-dash runs collapse to a single hyphen: the `--` separator
    // is reserved for unit-lane branches (`<branch>--s<k>-unit-<slug>`).
    expect(intent.branch).toBe('aidlc/add-user-login-oauth-sso');
  });

  it('resolves project PR strategy precedence and snapshots it on the intent', async () => {
    vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', '/collab/dev');
    ssmMock
      .on(GetParameterCommand, { Name: '/collab/dev/pr-strategy' })
      .resolves({ Parameter: { Value: 'pr-per-unit' } });
    try {
      const sub = `u-${randomUUID()}`;
      const inheritedProject = await seedV2Project(sub);
      await g
        .V()
        .has('Project', 'id', inheritedProject)
        .property(gremlin.process.cardinality.single, 'pr_strategy', 'default')
        .next();
      const inherited = JSON.parse((await createIntent(sub, inheritedProject)).body);
      expect(inherited.prStrategy).toBe('pr-per-unit');

      const explicitProject = await seedV2Project(sub);
      await g
        .V()
        .has('Project', 'id', explicitProject)
        .property(gremlin.process.cardinality.single, 'pr_strategy', 'intent-pr')
        .next();
      const explicit = JSON.parse((await createIntent(sub, explicitProject)).body);
      expect(explicit.prStrategy).toBe('intent-pr');
    } finally {
      vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', undefined);
    }
  });

  it('resolves lane sync precedence and snapshots it on the intent', async () => {
    vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', '/collab/dev');
    ssmMock
      .on(GetParameterCommand, { Name: '/collab/dev/lane-sync-policy' })
      .resolves({ Parameter: { Value: 'before-stage' } });
    try {
      const sub = `u-${randomUUID()}`;
      const setPolicy = (projectId, value) =>
        g
          .V()
          .has('Project', 'id', projectId)
          .property(gremlin.process.cardinality.single, 'lane_sync_policy', value)
          .next();
      // A project without the property inherits the platform value.
      const legacyProject = await seedV2Project(sub);
      const legacy = JSON.parse((await createIntent(sub, legacyProject)).body);
      expect(legacy.laneSyncPolicy).toBe('before-stage');
      expect(procStore.get(keyOf(`EXEC#${legacy.id}`, 'META')).laneSyncPolicy).toBe('before-stage');

      const explicitProject = await seedV2Project(sub);
      await setPolicy(explicitProject, 'none');
      const explicit = JSON.parse((await createIntent(sub, explicitProject)).body);
      expect(explicit.laneSyncPolicy).toBe('none');
    } finally {
      vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', undefined);
    }
  });

  it('snapshots no lane sync when the platform setting is unavailable', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    expect(intent.laneSyncPolicy).toBe('none');
  });

  it('snapshots no lane sync when the platform setting cannot be read', async () => {
    vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', '/collab/dev');
    ssmMock
      .on(GetParameterCommand, { Name: '/collab/dev/lane-sync-policy' })
      .rejects(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
    try {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const res = await createIntent(sub, projectId);
      expect(res.statusCode).toBe(201);
      expect(JSON.parse(res.body).laneSyncPolicy).toBe('none');
    } finally {
      vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', undefined);
    }
  });

  it('refuses PR per unit for a CodeCommit space before creating the intent', async () => {
    vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', '/collab/dev');
    ssmMock
      .on(GetParameterCommand, { Name: '/collab/dev/pr-strategy' })
      .resolves({ Parameter: { Value: 'pr-per-unit' } });
    try {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      // Inherit the platform strategy, with a CodeCommit repository.
      await g
        .V()
        .has('Project', 'id', projectId)
        .property(gremlin.process.cardinality.single, 'pr_strategy', 'default')
        .out('HAS_REPO')
        .property(gremlin.process.cardinality.single, 'provider', 'codecommit')
        .next();
      const refused = await createIntent(sub, projectId);
      expect(refused.statusCode).toBe(409);
      expect(JSON.parse(refused.body)).toMatchObject({ code: 'PR_STRATEGY_UNSUPPORTED' });
      const executionsOf = () =>
        [...procStore.values()].filter((row) => row?.sk === 'META' && row.projectId === projectId);
      expect(executionsOf()).toHaveLength(0);

      // One PR per intent stays available for the same space.
      await g
        .V()
        .has('Project', 'id', projectId)
        .property(gremlin.process.cardinality.single, 'pr_strategy', 'intent-pr')
        .next();
      expect((await createIntent(sub, projectId)).statusCode).toBe(201);
    } finally {
      vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', undefined);
    }
  });

  it('falls back to the prompt slug when there is no title', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId, {
      prompt: 'Fix the checkout crash',
      scope: 'feature',
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body).branch).toBe('aidlc/fix-the-checkout-crash');
  });

  it('appends a short id suffix only when the slug collides within the project', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const body = { title: 'Same Title', prompt: 'Build X', scope: 'feature' };
    const first = JSON.parse((await createIntent(sub, projectId, body)).body);
    const second = JSON.parse((await createIntent(sub, projectId, body)).body);
    expect(first.branch).toBe('aidlc/same-title');
    const shortId = second.id.replace(/-/g, '').slice(0, 8);
    expect(second.branch).toBe(`aidlc/same-title-${shortId}`);
  });

  it('falls back to a short id when the title yields no slug', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId, {
      title: '🚀🚀🚀',
      prompt: '🔥',
      scope: 'feature',
    });
    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.branch).toBe(`aidlc/${intent.id.replace(/-/g, '').slice(0, 8)}`);
  });

  it('honors a caller-supplied branch verbatim', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId, {
      title: 'Whatever',
      prompt: 'Build X',
      scope: 'feature',
      branch: 'custom/my-branch',
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body).branch).toBe('custom/my-branch');
  });

  it.each([
    ['an option-shaped name', { branch: '--detach' }],
    ['a short option', { branch: '-f' }],
    ['an option with a value', { branch: '--pathspec-from-file=/dev/./null' }],
    ['revision syntax', { branch: 'main@{upstream}' }],
    ['a range', { branch: 'main..dev' }],
    ['HEAD', { branch: 'HEAD' }],
    ['a full ref spelling', { branch: 'refs/heads/main' }],
    ['a unit-lane separator', { branch: 'feature--s1-unit-auth' }],
    ['a trailing separator', { branch: 'feature-' }],
    ['a trailing dot', { branch: 'feature.' }],
    ['a hash outside the charset', { branch: 'feature/#42' }],
    ['a plus outside the charset', { branch: 'fix+1' }],
    ['a lock suffix', { branch: 'feature.lock' }],
    ['a leading slash', { branch: '/feature' }],
    ['an empty path component', { branch: 'team//feature' }],
    ['a leading dot', { branch: '.feature' }],
    ['a component with a leading dot', { branch: 'team/.feature' }],
    ['a component with a lock suffix', { branch: 'team/feature.lock/x' }],
    ['whitespace', { branch: 'my branch' }],
    ['a non-ASCII name', { branch: 'feature/ação' }],
    ['an over-long name', { branch: `b${'x'.repeat(200)}` }],
    ['a non-string', { branch: 42 }],
    ['an option-shaped base', { baseBranch: '--detach' }],
    ['a non-string base', { baseBranch: ['main'] }],
    ['a blank base', { baseBranch: '   ' }],
    ['an option-shaped per-repo base', { baseBranches: { 'owner/repo': '-f' } }],
    ['revision syntax as per-repo base', { baseBranches: { 'owner/repo': 'main@{1}' } }],
    ['a range as base', { baseBranch: 'main..dev' }],
    ['an ancestry suffix as base', { baseBranch: 'main~1' }],
    ['whitespace in a per-repo base', { baseBranches: { 'owner/repo': 'my base' } }],
    ['an empty component in a per-repo base', { baseBranches: { 'owner/repo': 'team//x' } }],
    ['a lock suffix in a per-repo base', { baseBranches: { 'owner/repo': 'x.lock' } }],
    ['HEAD as per-repo base', { baseBranches: { 'owner/repo': 'HEAD' } }],
    ['@ alone as base', { baseBranch: '@' }],
    ['a trailing dot in a base', { baseBranch: 'release.' }],
    ['a newline in a base', { baseBranch: 'main\nx' }],
    ['a non-ASCII space in a base', { baseBranch: 'main\u00a0x' }],
    ['a caret in a per-repo base', { baseBranches: { 'owner/repo': 'a^b' } }],
    ['a colon in a per-repo base', { baseBranches: { 'owner/repo': 'a:b' } }],
    ['a question mark in a per-repo base', { baseBranches: { 'owner/repo': 'a?b' } }],
    ['an asterisk in a per-repo base', { baseBranches: { 'owner/repo': 'a*b' } }],
    ['a bracket in a per-repo base', { baseBranches: { 'owner/repo': 'a[b' } }],
    ['a backslash in a per-repo base', { baseBranches: { 'owner/repo': 'a\\b' } }],
  ])('rejects %s before writing the intent', async (_label, override) => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId, {
      title: 'Whatever',
      prompt: 'Build X',
      scope: 'feature',
      ...override,
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/not a valid branch name/);
    const written = [...procStore.values()].filter(
      (row) => row?.sk === 'META' && row.projectId === projectId,
    );
    expect(written).toHaveLength(0);
  });

  it('defaults baseBranch/baseBranches to null (never hardcodes "main") when the caller omits them', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId);
    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.baseBranch).toBeNull();
    expect(intent.baseBranches).toBeNull();
  });

  it('persists validated per-repository sparse checkout selections', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId, {
      title: 'Scoped work',
      prompt: 'Update API',
      // A trailing slash names the same directory and is stored normalized.
      sparseCheckout: { 'owner/repo': ['services/api/', 'packages/shared'] },
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body).sparseCheckout).toEqual({
      'owner/repo': ['services/api', 'packages/shared'],
    });
  });

  it.each([
    { 'other/repo': ['src'] },
    { 'owner/repo': ['../escape'] },
    { 'owner/repo': 'src' },
    { 'owner/repo': [' services/api'] },
    { 'owner/repo': ['services/api '] },
    { 'owner/repo': ['./services/api'] },
  ])('rejects an invalid sparse checkout selection', async (sparseCheckout) => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId, {
      title: 'Scoped work',
      prompt: 'Update API',
      sparseCheckout,
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain('sparseCheckout');
  });

  it('honors a caller-supplied per-repo baseBranches map', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    await addRepo(projectId, 'owner/web');
    const res = await createIntent(sub, projectId, {
      title: 'Whatever',
      prompt: 'Build X',
      scope: 'feature',
      baseBranches: { 'owner/repo': 'develop', 'owner/web': 'release' },
    });
    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.baseBranches).toEqual({ 'owner/repo': 'develop', 'owner/web': 'release' });
  });

  // The New Intent picker lists the code host's branches, so a base git
  // accepts must be accepted even outside the working-branch charset.
  it.each(['feature/#42-login', 'release+1.2', 'user@feature', 'feat/ação'])(
    'accepts the git-valid base %s',
    async (base) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const res = await createIntent(sub, projectId, {
        title: 'Whatever',
        prompt: 'Build X',
        scope: 'feature',
        baseBranch: base,
        baseBranches: { 'owner/repo': base },
      });
      expect(res.statusCode).toBe(201);
      const intent = JSON.parse(res.body);
      expect(intent.baseBranch).toBe(base);
      expect(intent.baseBranches).toEqual({ 'owner/repo': base });
    },
  );

  it('honors the legacy single baseBranch alongside a partial baseBranches override', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId, {
      title: 'Whatever',
      prompt: 'Build X',
      scope: 'feature',
      baseBranch: 'main',
      baseBranches: { 'owner/repo': 'develop' },
    });
    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.baseBranch).toBe('main');
    expect(intent.baseBranches).toEqual({ 'owner/repo': 'develop' });
  });

  it('trims the single baseBranch like the per-repo baseBranches map', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId, {
      title: 'Whatever',
      prompt: 'Build X',
      scope: 'feature',
      baseBranch: ' main ',
      baseBranches: { 'owner/repo': ' develop ' },
    });
    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.baseBranch).toBe('main');
    expect(intent.baseBranches).toEqual({ 'owner/repo': 'develop' });
  });

  it('rejects a baseBranches map that references a repo not on the project', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId, {
      title: 'Whatever',
      prompt: 'Build X',
      scope: 'feature',
      baseBranches: { 'owner/not-a-project-repo': 'develop' },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain('owner/not-a-project-repo');
  });

  it('rejects a malformed baseBranches (not an object of repoUrl -> branchName)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId, {
      title: 'Whatever',
      prompt: 'Build X',
      scope: 'feature',
      baseBranches: ['owner/repo'],
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain('baseBranches');
  });

  it('rejects a baseBranches entry with a blank branch name', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId, {
      title: 'Whatever',
      prompt: 'Build X',
      scope: 'feature',
      baseBranches: { 'owner/repo': '   ' },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain('owner/repo');
  });

  it('merges the Admin global model under the project selection at create', async () => {
    // Global default sets kiro (which the project leaves unset) and claude (which
    // the project overrides). Effective snapshot = project wins for claude, global
    // fills kiro — i.e. project > global.
    vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', '/collab/dev');
    ssmMock.on(GetParameterCommand, { Name: '/collab/dev/cli-models' }).resolves({
      Parameter: {
        Value: JSON.stringify({
          kiro: 'claude-sonnet-4.6',
          claude: 'us.anthropic.claude-sonnet-4-6',
        }),
      },
    });
    try {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const res = await createIntent(sub, projectId);
      expect(res.statusCode).toBe(201);
      const intent = JSON.parse(res.body);
      expect(intent.cliModels).toEqual({
        claude: 'us.anthropic.claude-opus-4-8', // project override wins
        kiro: 'claude-sonnet-4.6', // global fills the gap
      });
    } finally {
      vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', undefined);
    }
  });

  it('snapshots MCP servers as two SEPARATE tiers on META (not pre-merged), values-free', async () => {
    // Global tier: a server referencing a `${VAR}` (no value inline). Project
    // tier: a distinct server. The META row must carry both tiers apart, so the
    // runtime can resolve each tier's refs against its own SSM prefix.
    vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', '/collab/dev');
    ssmMock.on(GetParameterCommand, { Name: '/collab/dev/custom-mcp-servers' }).resolves({
      Parameter: {
        Value: JSON.stringify({
          globalCtx: { type: 'http', url: 'https://g.example/mcp', headers: { A: 'Bearer ${GK}' } },
        }),
      },
    });
    try {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      await g
        .V()
        .has('Project', 'id', projectId)
        .property(
          gremlin.process.cardinality.single,
          'custom_mcp_servers',
          JSON.stringify({ projTool: { command: 'npx', env: { K: '${PK}' } } }),
        )
        .next();
      const res = await createIntent(sub, projectId);
      expect(res.statusCode).toBe(201);
      const executionId = JSON.parse(res.body).executionId;
      const meta = procStore.get(keyOf(`EXEC#${executionId}`, 'META'));
      expect(meta.mcpServersByTier).toEqual({
        global: {
          globalCtx: {
            type: 'http',
            url: 'https://g.example/mcp',
            headers: { A: 'Bearer ${GK}' },
          },
        },
        project: { projTool: { command: 'npx', env: { K: '${PK}' } } },
      });
      // Old single merged field is no longer written.
      expect(meta.customMcpServers ?? null).toBeNull();
    } finally {
      vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', undefined);
    }
  });

  it('records a tracker source when seeded from a bound issue', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const bindingId = await seedTrackerBinding(projectId);
    const res = await createIntent(sub, projectId, {
      title: 'From issue #42',
      prompt: '# Bug\n\nFix the thing',
      scope: 'feature',
      source: {
        bindingId,
        resourceType: 'issue',
        resourceId: '42',
        resourceUrl: 'https://github.com/owner/repo/issues/42',
      },
    });
    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.source).toEqual({
      bindingId,
      provider: 'github-issues',
      instance: 'public',
      resourceType: 'issue',
      resourceId: '42',
      resourceUrl: 'https://github.com/owner/repo/issues/42',
    });
  });

  it('drops a source whose binding is not on the project', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: 'feature',
      source: { bindingId: 'tb-fabricated', resourceId: '7' },
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body).source).toBeNull();
  });

  it('rejects a non-member', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(`other-${randomUUID()}`, projectId);
    expect(res.statusCode).toBe(403);
  });

  it('defaults the scope when absent (DRAFT-first flow) — "feature" when offered', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId, { title: 'I', prompt: 'Build X' });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body).scope).toBe('feature');
  });

  it('resolves and persists an immutable AI-DLC commit when creating an intent', async () => {
    const sha = 'a'.repeat(40);
    process.env.AIDLC_REPO_REF = 'release/v2';
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue({ ok: true, json: async () => ({ sha }) });
    try {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const res = await createIntent(sub, projectId, {
        title: 'I',
        prompt: 'Build X',
        scope: 'feature',
      });
      expect(res.statusCode).toBe(201);
      const intent = JSON.parse(res.body);
      const meta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
      expect(meta.aidlcRepoRef).toBe(sha);
      expect(meta.methodologyPins).toBeTruthy();
      expect(fetchSpy.mock.calls[0][0]).toContain('/commits/release%2Fv2');
    } finally {
      fetchSpy.mockRestore();
      delete process.env.AIDLC_REPO_REF;
    }
  });

  it('rejects a scope not offered by the workflow', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: 'nonsense',
    });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error).toMatch(/Unknown scope/);
    expect(body.scopes).toEqual(['feature']);
  });

  // ── Create-time plan validation ("required when in scope") ──
  // Seed a workflow snapshot with real placements + STAGE catalog blocks so
  // loadExecutionPlan resolves an actual plan at create.
  const seedPlanFixtures = (projectId, { scopes, placements, stages }) => {
    void projectId;
    for (const scopeId of scopes) {
      procStore.set(keyOf('WF#default#aidlc-v2', `V#4#SCOPEREF#${scopeId}`), {
        pk: 'WF#default#aidlc-v2',
        sk: `V#4#SCOPEREF#${scopeId}`,
        scopeId,
      });
    }
    for (const p of placements) {
      procStore.set(keyOf('WF#default#aidlc-v2', `V#4#PLACEMENT#${p.stageId}`), {
        pk: 'WF#default#aidlc-v2',
        sk: `V#4#PLACEMENT#${p.stageId}`,
        stageId: p.stageId,
        order: p.order ?? 0,
        scopeMembership: p.scopeMembership,
      });
    }
    for (const s of stages) {
      procStore.set(keyOf(`BLOCK#SYSTEM#STAGE#${s.id}`, 'V#latest'), {
        pk: `BLOCK#SYSTEM#STAGE#${s.id}`,
        sk: 'V#latest',
        GSI1PK: 'TENANT#SYSTEM#STAGE',
        GSI1SK: s.id,
        blockId: s.id,
        id: s.id,
        version: 1,
        phase: 'construction',
        mode: 'inline',
        leadAgent: 'orchestrator', // reserved ref — no AGENT block needed
        produces: s.produces ?? [],
        consumes: s.consumes ?? [],
        sensors: [],
        humanValidation: 'none',
      });
    }
  };

  it('rejects a scope whose plan cannot resolve (genuinely dangling consume) with a 400', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedPlanFixtures(projectId, {
      scopes: ['broken'],
      placements: [{ stageId: 'consumer', scopeMembership: { broken: 'EXECUTE' } }],
      stages: [{ id: 'consumer', consumes: [{ artifact: 'ghost', required: true }] }],
    });
    const res = await createIntent(sub, projectId, { title: 'I', prompt: 'X', scope: 'broken' });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error).toMatch(/not runnable/);
    expect(body.errors.map((e) => e.code)).toContain('dangling_consume');
    // Nothing was written — the DRAFT row must not exist.
    const metas = [...procStore.values()].filter(
      (i) => i.type === 'Execution' && i.projectId === projectId,
    );
    expect(metas).toEqual([]);
  });

  it('persists non-fatal plan warnings on the intent and returns them in the 201 (lean scope)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedPlanFixtures(projectId, {
      scopes: ['lean'],
      placements: [
        // Producer exists in the workflow but is SKIP for the lean scope
        // (EXECUTE elsewhere — a designed scope shortcut, not an un-wired stage).
        { stageId: 'producer', scopeMembership: { lean: 'SKIP', full: 'EXECUTE' } },
        { stageId: 'consumer', order: 1, scopeMembership: { lean: 'EXECUTE' } },
      ],
      stages: [
        { id: 'producer', produces: ['unit-of-work'] },
        { id: 'consumer', consumes: [{ artifact: 'unit-of-work', required: true }] },
      ],
    });
    const res = await createIntent(sub, projectId, { title: 'I', prompt: 'X', scope: 'lean' });
    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.planWarnings).toHaveLength(1);
    expect(intent.planWarnings[0]).toMatchObject({
      code: 'scope_absent_consume',
      stageId: 'consumer',
      ref: 'unit-of-work',
    });
    // Persisted on META (not just echoed) so GETs carry it after navigation.
    const meta = [...procStore.values()].find(
      (i) => i.type === 'Execution' && i.intentId === intent.id,
    );
    expect(meta.planWarnings).toHaveLength(1);
  });

  it('leaves planWarnings null for a clean scope', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const res = await createIntent(sub, projectId);
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body).planWarnings).toBeNull();
  });

  it('rejects a v1 project', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = randomUUID();
    await g
      .addV('Project')
      .property('id', projectId)
      .property('name', 'v1')
      .property('kind', 'v1')
      .next();
    await g.addV('User').property('id', sub).property('email', `${sub}@x`).next();

    await seedMembership(projectId, sub, 'owner');
    const res = await createIntent(sub, projectId);
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /projects/{id}/intents/{intentId}/export', () => {
  const exportRef = 'a'.repeat(40);

  const seedExportPlan = () => {
    procStore.set(keyOf('WF#default#aidlc-v2', 'V#4#META'), {
      pk: 'WF#default#aidlc-v2',
      sk: 'V#4#META',
      sourceRef: exportRef,
    });
    procStore.set(keyOf('WF#default#aidlc-v2', 'V#4#PLACEMENT#requirements-analysis'), {
      pk: 'WF#default#aidlc-v2',
      sk: 'V#4#PLACEMENT#requirements-analysis',
      stageId: 'requirements-analysis',
      order: 1,
      scopeMembership: { feature: 'EXECUTE' },
    });
    procStore.set(keyOf('BLOCK#requirements-analysis', 'META'), {
      pk: 'BLOCK#requirements-analysis',
      sk: 'META',
      GSI1PK: 'TENANT#default#STAGE',
      GSI1SK: 'NAME#requirements-analysis',
      id: 'requirements-analysis',
      blockId: 'requirements-analysis',
      type: 'STAGE',
      version: 1,
      phase: 'inception',
      mode: 'inline',
      leadAgent: 'orchestrator',
      produces: [],
      consumes: [],
      sensors: [],
      humanValidation: 'none',
      sourceRef: exportRef,
    });
  };

  const exportIntent = (sub, projectId, intentId) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/export`,
      pathParameters: { projectId, intentId },
      body: JSON.stringify({ harness: 'codex' }),
      ...claims(sub),
    });

  const createExportableIntent = async (sub, status) => {
    const projectId = await seedV2Project(sub);
    seedExportPlan();
    const configuredRef = process.env.AIDLC_REPO_REF;
    process.env.AIDLC_REPO_REF = exportRef;
    let intent;
    try {
      intent = JSON.parse((await createIntent(sub, projectId)).body);
    } finally {
      if (configuredRef === undefined) delete process.env.AIDLC_REPO_REF;
      else process.env.AIDLC_REPO_REF = configuredRef;
    }
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    const meta = {
      ...procStore.get(metaKey),
      status,
      title: 'Live title',
      startedAt: '2026-08-14T10:00:00.000Z',
    };
    procStore.set(metaKey, meta);
    return { projectId, intent, meta };
  };

  const seedCheckpoint = (intentId, meta) => {
    const checkpoint = {
      pk: `EXEC#${intentId}`,
      sk: 'CHECKPOINT',
      type: 'WorkflowCheckpoint',
      executionId: intentId,
      checkpointId: 'checkpoint-1',
      createdAt: '2026-08-14T10:05:00.000Z',
      sourceStageInstanceId: 'requirements-analysis@1',
      process: {
        meta: { ...meta, title: 'Checkpoint title' },
        stages: [],
        humanTasks: [],
        unitPlan: null,
        units: [],
      },
      artifactRefs: [
        {
          artifactId: 'requirements',
          versionId: 'requirements:sha256:abc',
          snapshotHash: 'abc',
        },
      ],
      customRuleRefs: [],
    };
    procStore.set(keyOf(`EXEC#${intentId}`, 'CHECKPOINT'), checkpoint);
    return checkpoint;
  };

  it.each(['DRAFT', 'CREATED'])('blocks %s intents before archive construction', async (status) => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await createExportableIntent(sub, status);

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).error).toBe('The intent is not in an exportable state');
    expect(createNativeExportSpy).not.toHaveBeenCalled();
  });

  it('keeps refusing a library block on an intent not pinned to a release, even unchanged', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await createExportableIntent(sub, 'WAITING');
    // The same id as a SYSTEM block, with no edit: without a pinned release
    // there is no immutable block to prove the copy unchanged against.
    procStore.set(keyOf('BLOCK#default#KNOWLEDGE#shared-glossary', 'V#latest'), {
      pk: 'BLOCK#default#KNOWLEDGE#shared-glossary',
      sk: 'V#latest',
      GSI1PK: 'TENANT#default#KNOWLEDGE',
      GSI1SK: 'shared-glossary',
      id: 'shared-glossary',
      blockId: 'shared-glossary',
      tenantId: 'default',
      version: 1,
      agentRef: 'shared',
    });

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).incompatibleBlocks).toEqual(['KNOWLEDGE:shared-glossary']);
    expect(createNativeExportSpy).not.toHaveBeenCalled();
  });

  it('requires a completed checkpoint while RUNNING', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await createExportableIntent(sub, 'RUNNING');

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toEqual({
      error: 'No completed workflow checkpoint is available yet',
      code: 'export_checkpoint_unavailable',
    });
    expect(createNativeExportSpy).not.toHaveBeenCalled();
  });

  it('exports live state when a RUNNING parallel lane is globally parked', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await createExportableIntent(sub, 'RUNNING');
    procStore.set(keyOf(`EXEC#${intent.id}`, 'STAGE#si-code'), {
      pk: `EXEC#${intent.id}`,
      sk: 'STAGE#si-code',
      type: 'Stage',
      executionId: intent.id,
      stageInstanceId: 'si-code',
      stageId: 'code-generation',
      sectionIndex: 1,
      unitSlug: 'identification',
      state: 'WAITING_FOR_HUMAN',
      aidlcRepoRef: exportRef,
    });
    procStore.set(keyOf(`EXEC#${intent.id}`, 'HUMAN#q-code-plan'), {
      pk: `EXEC#${intent.id}`,
      sk: 'HUMAN#q-code-plan',
      type: 'HumanTask',
      executionId: intent.id,
      humanTaskId: 'q-code-plan',
      stageInstanceId: 'si-code',
      sectionIndex: 1,
      unitSlug: 'identification',
      status: 'pending',
    });
    procStore.set(keyOf(`EXEC#${intent.id}`, 'UNIT#S1#identification'), {
      pk: `EXEC#${intent.id}`,
      sk: 'UNIT#S1#identification',
      type: 'Unit',
      executionId: intent.id,
      sectionIndex: 1,
      slug: 'identification',
      state: 'RUNNING',
    });
    createNativeExportSpy.mockImplementationOnce(async ({ validateSnapshot }) => {
      await expect(validateSnapshot()).resolves.toBe(true);
      return {
        downloadUrl: 'https://example.test/export.zip',
        expiresAt: '2026-08-14T16:00:00.000Z',
      };
    });

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(201);
    expect(createNativeExportSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceCheckpoint: null,
        validateSnapshot: expect.any(Function),
      }),
    );
  });

  it('requires a checkpoint when a sibling lane is still running', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await createExportableIntent(sub, 'RUNNING');
    for (const [slug, state, stageState] of [
      ['identification', 'RUNNING', 'WAITING_FOR_HUMAN'],
      ['display-results', 'RUNNING', 'RUNNING'],
    ]) {
      const stageInstanceId = `si-${slug}`;
      procStore.set(keyOf(`EXEC#${intent.id}`, `STAGE#${stageInstanceId}`), {
        pk: `EXEC#${intent.id}`,
        sk: `STAGE#${stageInstanceId}`,
        type: 'Stage',
        executionId: intent.id,
        stageInstanceId,
        stageId: 'code-generation',
        sectionIndex: 1,
        unitSlug: slug,
        state: stageState,
      });
      procStore.set(keyOf(`EXEC#${intent.id}`, `UNIT#S1#${slug}`), {
        pk: `EXEC#${intent.id}`,
        sk: `UNIT#S1#${slug}`,
        type: 'Unit',
        executionId: intent.id,
        sectionIndex: 1,
        slug,
        state,
      });
    }
    procStore.set(keyOf(`EXEC#${intent.id}`, 'HUMAN#q-code-plan'), {
      pk: `EXEC#${intent.id}`,
      sk: 'HUMAN#q-code-plan',
      type: 'HumanTask',
      executionId: intent.id,
      humanTaskId: 'q-code-plan',
      stageInstanceId: 'si-identification',
      sectionIndex: 1,
      unitSlug: 'identification',
      status: 'pending',
    });

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('export_checkpoint_unavailable');
    expect(createNativeExportSpy).not.toHaveBeenCalled();
  });

  it('exports the immutable checkpoint while RUNNING', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent, meta } = await createExportableIntent(sub, 'RUNNING');
    seedCheckpoint(intent.id, meta);
    readCheckpointArtifactVersionsSpy.mockResolvedValueOnce([
      {
        artifact_id: 'requirements',
        artifact_type: 'requirements',
        content: '# Checkpoint requirements',
        created_by_stage_instance_id: 'requirements-analysis@1',
        snapshot_hash: 'abc',
      },
    ]);

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(201);
    expect(createNativeExportSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        projection: expect.objectContaining({
          intent: expect.objectContaining({ title: 'Checkpoint title' }),
          artifacts: [
            expect.objectContaining({
              id: 'requirements',
              content: '# Checkpoint requirements',
            }),
          ],
        }),
        sourceCheckpoint: {
          checkpointId: 'checkpoint-1',
          createdAt: '2026-08-14T10:05:00.000Z',
          sourceStageInstanceId: 'requirements-analysis@1',
        },
        validateSnapshot: null,
      }),
    );
  });

  it('exports and revalidates live state for stable statuses', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent, meta } = await createExportableIntent(sub, 'WAITING');
    seedCheckpoint(intent.id, meta);
    createNativeExportSpy.mockImplementationOnce(async ({ projection, validateSnapshot }) => {
      expect(projection.intent.title).toBe('Live title');
      await expect(validateSnapshot()).resolves.toBe(true);
      return {
        downloadUrl: 'https://example.test/export.zip',
        expiresAt: '2026-08-14T16:00:00.000Z',
      };
    });

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(201);
    expect(readCheckpointArtifactVersionsSpy).not.toHaveBeenCalled();
    expect(createNativeExportSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceCheckpoint: null,
        validateSnapshot: expect.any(Function),
      }),
    );
  });

  it('uses the intent SHA catalog when SYSTEM workflow versions were reseeded', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent, meta } = await createExportableIntent(sub, 'WAITING');
    const oldRef = 'a'.repeat(40);
    const catalog = buildMethodologyCatalog({
      ref: oldRef,
      ...buildFromFiles(CORE_FILES),
    });
    const updatedMeta = {
      ...meta,
      workflowVersion: 1,
      aidlcRepoRef: oldRef,
      methodologyPins: null,
      scope: 'mvp',
    };
    procStore.set(keyOf(`EXEC#${intent.id}`, 'META'), updatedMeta);
    s3Mock.on(GetObjectCommand).callsFake((input) => {
      if (input.Key === methodologyCatalogKey(oldRef)) {
        return { Body: Buffer.from(JSON.stringify(catalog)) };
      }
      const error = new Error('missing');
      error.name = 'NoSuchKey';
      throw error;
    });

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(201);
    expect(s3Mock.commandCalls(GetObjectCommand)[0].args[0].input.Key).toBe(
      methodologyCatalogKey(oldRef),
    );
    expect(createNativeExportSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        upstreamRef: oldRef,
        projection: expect.objectContaining({
          stages: expect.arrayContaining([expect.objectContaining({ stageId: 'intent-capture' })]),
        }),
      }),
    );
  });

  it('resolves the configured tag before exporting a legacy intent', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent, meta } = await createExportableIntent(sub, 'WAITING');
    const sha = 'c'.repeat(40);
    meta.aidlcRepoRef = null;
    procStore.set(keyOf(`EXEC#${intent.id}`, 'META'), meta);
    process.env.AIDLC_REPO_REF = 'release/v2';
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue({ ok: true, json: async () => ({ sha }) });
    try {
      const res = await exportIntent(sub, projectId, intent.id);

      expect(res.statusCode).toBe(201);
      expect(fetchSpy.mock.calls[0][0]).toContain('/commits/release%2Fv2');
      expect(createNativeExportSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          upstreamRef: sha,
          warnings: [
            'This legacy intent did not pin a native upstream ref; the current deployment ref was used.',
          ],
        }),
      );
    } finally {
      fetchSpy.mockRestore();
      delete process.env.AIDLC_REPO_REF;
    }
  });

  it('names a configured legacy ref that cannot be resolved', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent, meta } = await createExportableIntent(sub, 'WAITING');
    meta.aidlcRepoRef = null;
    procStore.set(keyOf(`EXEC#${intent.id}`, 'META'), meta);
    process.env.AIDLC_REPO_REF = 'missing-tag';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status: 404 });
    try {
      const res = await exportIntent(sub, projectId, intent.id);

      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body).detail).toBe(
        'Unable to resolve AI-DLC repository ref "missing-tag" (404)',
      );
      expect(createNativeExportSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      delete process.env.AIDLC_REPO_REF;
    }
  });

  it('returns 500 when the export fails for an unexpected reason', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await createExportableIntent(sub, 'WAITING');
    createNativeExportSpy.mockRejectedValueOnce(new Error('S3 ServiceUnavailable'));

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body).detail).toBe('S3 ServiceUnavailable');
  });

  it('returns 409 when the workflow snapshot is not natively exportable', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await createExportableIntent(sub, 'WAITING');
    createNativeExportSpy.mockRejectedValueOnce(
      new Error('native-export: projected plan is missing native stage foo'),
    );

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({
      code: 'export_snapshot_incompatible',
      detail: 'native-export: projected plan is missing native stage foo',
    });
  });

  it('refuses an export whose workflow uses edited methodology blocks, naming them', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await createExportableIntent(sub, 'WAITING');
    procStore.set(keyOf('BLOCK#team-conventions', 'META'), {
      pk: 'BLOCK#team-conventions',
      sk: 'META',
      GSI1PK: 'TENANT#default#KNOWLEDGE',
      GSI1SK: 'NAME#team-conventions',
      id: 'team-conventions',
      blockId: 'team-conventions',
      type: 'KNOWLEDGE',
      tenantId: 'default',
      agentRef: 'shared',
      version: 1,
    });

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({
      code: 'export_edited_blocks',
      incompatibleBlocks: ['KNOWLEDGE:team-conventions'],
    });
    expect(createNativeExportSpy).not.toHaveBeenCalled();
  });

  it('returns 502 when the distribution source is unavailable', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await createExportableIntent(sub, 'WAITING');
    createNativeExportSpy.mockRejectedValueOnce(
      Object.assign(
        new Error('native-export: codex distribution is unavailable for abc: timeout'),
        {
          code: 'export_source_unavailable',
        },
      ),
    );

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(502);
    expect(JSON.parse(res.body).code).toBe('export_source_unavailable');
  });

  it('returns 500 when the export is misconfigured', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await createExportableIntent(sub, 'WAITING');
    createNativeExportSpy.mockRejectedValueOnce(
      Object.assign(new Error('native-export: artifacts bucket is not configured'), {
        code: 'export_misconfigured',
      }),
    );

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body).code).toBe('export_misconfigured');
  });

  it('records an audit event for a successful export', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await createExportableIntent(sub, 'WAITING');
    createNativeExportSpy.mockResolvedValueOnce({
      exportId: 'export-xyz',
      downloadUrl: 'https://example.test/export.zip',
      expiresAt: '2026-08-14T16:00:00.000Z',
    });

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(201);
    const events = [...procStore.values()].filter((i) => (i.sk || '').startsWith('EVENT#'));
    const exported = events.find((e) => e.eventType === 'v2.execution.exported');
    expect(exported).toBeDefined();
    expect(exported.summary).toContain('export-xyz');
    expect(exported.actor).toBe(`${sub}@x`);
  });

  it('preserves repository identities and assigns collision-safe export directories', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent, meta } = await createExportableIntent(sub, 'WAITING');
    meta.repos = ['org-a/api', 'org-b/api'];
    meta.repoProviders = { 'org-a/api': 'github', 'org-b/api': 'github' };
    procStore.set(keyOf(`EXEC#${intent.id}`, 'META'), meta);
    createNativeExportSpy.mockImplementationOnce(async ({ projection }) => {
      expect(projection.repositories.map((repository) => repository.id)).toEqual([
        'org-a/api',
        'org-b/api',
      ]);
      expect(projection.repositories.map((repository) => repository.directory)).toEqual([
        'org-a_api',
        'org-b_api',
      ]);
      return {
        downloadUrl: 'https://example.test/export.zip',
        expiresAt: '2026-08-14T16:00:00.000Z',
      };
    });

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(201);
  });

  it('rejects an export whose stages record a different AI-DLC revision', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent, meta } = await createExportableIntent(sub, 'WAITING');
    meta.aidlcRepoRef = 'a'.repeat(40);
    procStore.set(keyOf(`EXEC#${intent.id}`, 'META'), meta);
    procStore.set(keyOf(`EXEC#${intent.id}`, 'STAGE#si-requirements'), {
      pk: `EXEC#${intent.id}`,
      sk: 'STAGE#si-requirements',
      type: 'Stage',
      executionId: intent.id,
      stageInstanceId: 'si-requirements',
      stageId: 'requirements-analysis',
      state: 'SUCCEEDED',
      aidlcRepoRef: 'b'.repeat(40),
    });

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('export_mixed_aidlc_refs');
    expect(createNativeExportSpy).not.toHaveBeenCalled();
  });

  it.each(['SUCCEEDED', 'FAILED', 'RUNNING', 'WAITING_FOR_HUMAN'])(
    'rejects a pinned export when a %s stage has no AI-DLC revision',
    async (state) => {
      const sub = `u-${randomUUID()}`;
      const { projectId, intent, meta } = await createExportableIntent(sub, 'WAITING');
      meta.aidlcRepoRef = exportRef;
      procStore.set(keyOf(`EXEC#${intent.id}`, 'META'), meta);
      procStore.set(keyOf(`EXEC#${intent.id}`, `STAGE#si-${state}`), {
        pk: `EXEC#${intent.id}`,
        sk: `STAGE#si-${state}`,
        type: 'Stage',
        executionId: intent.id,
        stageInstanceId: `si-${state}`,
        stageId: 'requirements-analysis',
        state,
      });

      const res = await exportIntent(sub, projectId, intent.id);

      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body).code).toBe('export_mixed_aidlc_refs');
      expect(createNativeExportSpy).not.toHaveBeenCalled();
    },
  );

  it('ignores PENDING and SKIPPED stage revision attribution', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent, meta } = await createExportableIntent(sub, 'WAITING');
    meta.aidlcRepoRef = exportRef;
    procStore.set(keyOf(`EXEC#${intent.id}`, 'META'), meta);
    for (const [state, aidlcRepoRef] of [
      ['PENDING', null],
      ['SKIPPED', 'b'.repeat(40)],
    ]) {
      procStore.set(keyOf(`EXEC#${intent.id}`, `STAGE#si-${state}`), {
        pk: `EXEC#${intent.id}`,
        sk: `STAGE#si-${state}`,
        type: 'Stage',
        executionId: intent.id,
        stageInstanceId: `si-${state}`,
        stageId: 'requirements-analysis',
        state,
        aidlcRepoRef,
      });
    }

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(201);
    expect(createNativeExportSpy).toHaveBeenCalled();
  });

  it('maps checkpoint artifact integrity failures to a specific response', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent, meta } = await createExportableIntent(sub, 'RUNNING');
    seedCheckpoint(intent.id, meta);
    readCheckpointArtifactVersionsSpy.mockRejectedValueOnce(
      Object.assign(new Error('checkpoint version missing'), {
        code: 'export_checkpoint_unavailable',
      }),
    );

    const res = await exportIntent(sub, projectId, intent.id);

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toEqual({
      error: 'The latest completed checkpoint is incomplete or unavailable',
      code: 'export_checkpoint_unavailable',
    });
    expect(createNativeExportSpy).not.toHaveBeenCalled();
  });
});

describe('stage decisions and collaborative drafts', () => {
  it('uses the space override or the platform default for a pending gate and its collaborative draft', async () => {
    const owner = randomUUID();
    const member = randomUUID();
    const viewer = randomUUID();
    const projectId = await seedV2Project(owner);
    const intent = JSON.parse((await createIntent(owner, projectId)).body);
    await seedMembership(projectId, member, 'member');
    await seedMembership(projectId, viewer, 'viewer');
    seedGate(intent.id, 'requirements');
    await seedStageContributor(projectId, owner, 'requirements');
    const pk = `EXEC#${intent.id}`;
    procStore.set(keyOf(pk, 'STAGE#si-req'), { stageId: 'requirements' });
    const room = {
      action: 'realtime-permissions',
      scope: `intent:${intent.id}`,
      docName: `intent-sq-${intent.id}-requirements`,
    };
    const setEnforcement = (enabled) =>
      procStore.set(keyOf('SETTINGS#STAGE_ROLES', 'CURRENT'), { enabled });
    const spaceSetting = keyOf(`SPACE#${projectId}`, 'SETTINGS#STAGE_ROLES');

    setEnforcement(false);
    expect(await handler({ ...room, sub: member })).toMatchObject({ read: true, write: true });
    expect(await handler({ ...room, sub: viewer })).toMatchObject({ read: true, write: false });
    expect(await handler({ ...room, sub: randomUUID() })).toMatchObject({
      read: false,
      write: false,
    });
    expect((await answerGate(viewer, projectId, intent.id, 'requirements')).statusCode).toBe(403);
    seedGate(intent.id, 'section', { stageInstanceId: null });
    Object.assign(procStore.get(keyOf(pk, 'HUMAN#section')), {
      kind: 'approval',
      sectionIndex: 1,
      options: ['autonomous', 'gated'],
    });
    expectStageDenied(
      await answerGate(member, projectId, intent.id, 'section', {
        answer: { mode: 'autonomous' },
      }),
    );

    procStore.set(spaceSetting, { enabled: true });
    expect(await handler({ ...room, sub: member })).toMatchObject({ read: true, write: false });
    expectStageDenied(await answerGate(member, projectId, intent.id, 'requirements'));
    setEnforcement(true);
    procStore.delete(spaceSetting);
    procStore.set(keyOf('SPACE#other', 'SETTINGS#STAGE_ROLES'), { enabled: false });
    expectStageDenied(await answerGate(member, projectId, intent.id, 'requirements'));
    procStore.set(spaceSetting, { enabled: false });
    expect(await handler({ ...room, sub: member })).toMatchObject({ write: true });
    expect(await handler({ ...room, sub: viewer })).toMatchObject({ write: false });
    expect((await answerGate(member, projectId, intent.id, 'requirements')).statusCode).toBe(200);
    expect(procStore.get(keyOf(pk, 'HUMAN#requirements')).answeredBy).toBe(member);
    expect(await handler({ ...room, sub: member })).toMatchObject({ read: true, write: false });
  });

  it('requires an Owner or decision rights on every affected stage for a section decision', async () => {
    const owner = randomUUID();
    const member = randomUUID();
    const projectId = await seedV2Project(owner);
    await seedMembership(projectId, member, 'member');
    const intent = JSON.parse((await createIntent(owner, projectId)).body);
    seedGate(intent.id, 'section', { stageInstanceId: null });
    const gate = procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#section'));
    Object.assign(gate, { kind: 'approval', sectionIndex: 1, options: ['autonomous', 'gated'] });
    const stages = ['product-owner', 'business-analyst'].map((role) => ({
      stageId: role,
      parallelSection: 1,
      permissions: { decisionMakerRoles: [role], contributorRoles: [] },
    }));
    planSpy.loadExecutionPlan.mockResolvedValue({ valid: true, plan: { stages } });
    seedStagePolicies(stages);
    const roles = (localRoles) =>
      membershipStore.changeLocalRoles({
        spaceId: projectId,
        userId: member,
        actorId: owner,
        localRoles,
      });
    await roles(['product-owner']);
    const room = {
      action: 'realtime-permissions',
      scope: `intent:${intent.id}`,
      docName: `intent-review-${intent.id}-section`,
    };
    expect(await handler({ ...room, sub: owner })).toMatchObject({ write: true });
    expect(await handler({ ...room, sub: member })).toMatchObject({ write: false });
    expect((await answerGate(member, projectId, intent.id, 'section')).statusCode).toBe(403);
    await roles(['product-owner', 'business-analyst']);
    expect(
      (
        await answerGate(member, projectId, intent.id, 'section', {
          answer: { mode: 'autonomous' },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await answerGate(member, projectId, intent.id, 'section', { answer: { mode: 'gated' } }))
        .statusCode,
    ).toBe(200);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#section')).answeredBy).toBe(member);
  });
  it('enforces the pinned roles for a gate and applies contributor fallback after reassignment', async () => {
    const owner = randomUUID();
    const projectId = await seedV2Project(owner);
    const intent = JSON.parse((await createIntent(owner, projectId)).body);
    const analyst = await seedStageContributor(projectId, owner, 'requirements');
    seedGate(intent.id, 'requirements');
    const instance = { pk: `EXEC#${intent.id}`, sk: 'STAGE#si-req', stageId: 'requirements' };
    procStore.set(keyOf(instance.pk, instance.sk), instance);
    const room = {
      action: 'realtime-permissions',
      scope: `intent:${intent.id}`,
      docName: `intent-sq-${intent.id}-requirements`,
    };
    expect(await handler({ ...room, sub: analyst })).toMatchObject({ write: true });
    expect((await answerGate(analyst, projectId, intent.id, 'requirements')).statusCode).toBe(403);
    await membershipStore.changeLocalRoles({
      spaceId: projectId,
      userId: owner,
      actorId: owner,
      localRoles: [],
    });
    expect(await handler({ ...room, sub: owner })).toMatchObject({ read: true, write: false });
    expect((await answerGate(analyst, projectId, intent.id, 'requirements')).statusCode).toBe(200);
    expect(procStore.get(keyOf(instance.pk, 'HUMAN#requirements'))).toMatchObject({
      answeredBy: analyst,
    });
    expect(await handler({ ...room, sub: analyst })).toMatchObject({ write: false });
    await membershipStore.changeLocalRoles({
      spaceId: projectId,
      userId: owner,
      actorId: owner,
      localRoles: ['product-owner'],
    });
    setStatus(intent.id, { status: 'RUNNING' });
    const revise = (sub) =>
      handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intent.id}/gates/requirements/revise`,
        pathParameters: { projectId, intentId: intent.id, humanTaskId: 'requirements' },
        body: JSON.stringify({ message: 'A correction' }),
        ...claims(sub),
      });
    expect((await revise(analyst)).statusCode).toBe(403);
    const revised = await revise(owner);
    expect(revised.statusCode).toBe(201);
    expect(JSON.parse(revised.body)).toMatchObject({ createdBy: owner });
    expect(procStore.get(keyOf(instance.pk, 'HUMAN#requirements'))).toMatchObject({
      answeredBy: analyst,
    });
  });
});

describe('unit PR review feedback', () => {
  const seedActiveReview = async (sub) => {
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    procStore.set(metaKey, {
      ...procStore.get(metaKey),
      status: 'RUNNING',
      prStrategy: 'pr-per-unit',
      startedBy: sub,
      gitProvider: 'github',
    });
    procStore.set(keyOf(`EXEC#${intent.id}`, 'UNIT#S1#auth'), {
      pk: `EXEC#${intent.id}`,
      sk: 'UNIT#S1#auth',
      type: 'Unit',
      executionId: intent.id,
      sectionIndex: 1,
      slug: 'auth',
      state: 'PR_DRAFT',
    });
    procStore.set(keyOf(`EXEC#${intent.id}`, 'UNITPR#S1#auth#owner%2Frepo'), {
      pk: `EXEC#${intent.id}`,
      sk: 'UNITPR#S1#auth#owner%2Frepo',
      type: 'UnitPullRequest',
      executionId: intent.id,
      sectionIndex: 1,
      unitSlug: 'auth',
      repository: 'owner/repo',
      provider: 'github',
      number: 7,
      state: 'DRAFT',
      sourceBranch: 'unit',
      targetBranch: 'intent',
    });
    seedLegacyWorkflowSnapshot();
    planSpy.loadExecutionPlan.mockResolvedValue({
      valid: true,
      plan: { stages: [{ stageId: 'code', parallelSection: 1 }] },
    });
    const id = planStageInstanceId('aidlc-v2@4', 'code', 'auth', 1);
    procStore.set(keyOf(`EXEC#${intent.id}`, `STAGE#${id}`), {
      stageId: 'code',
      state: 'SUCCEEDED',
    });
    return { projectId, intent };
  };

  it('refuses a feedback revision on a provider without drafts before any provider call', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedActiveReview(sub);
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    procStore.set(metaKey, {
      ...procStore.get(metaKey),
      repoProviders: { 'owner/repo': 'codecommit' },
    });
    lambdaMock.resetHistory();
    const path = `/projects/${projectId}/intents/${intent.id}/units/1/auth/feedback`;
    for (const httpMethod of ['GET', 'POST']) {
      const res = await handler({
        httpMethod,
        path,
        pathParameters: { projectId, intentId: intent.id, sectionIndex: '1', unitSlug: 'auth' },
        ...(httpMethod === 'POST' ? { body: JSON.stringify({ commentIds: ['101'] }) } : {}),
        ...claims(sub),
      });
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body)).toMatchObject({ code: 'PR_STRATEGY_UNSUPPORTED' });
    }
    const sourceControlCalls = lambdaMock
      .commandCalls(InvokeCommand)
      .filter((call) => call.args[0].input.FunctionName === 'source-control-test');
    expect(sourceControlCalls).toHaveLength(0);
  });

  it('denies a stage contributor before fetching comments or queuing unit feedback', async () => {
    const owner = randomUUID();
    const { projectId, intent } = await seedActiveReview(owner);
    const contributor = await seedStageContributor(projectId, owner, 'code');
    sourceControlReviewComments = [{ id: 101, body: 'Handle the empty state', version: 'v1' }];
    lambdaMock.resetHistory();
    const result = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/units/1/auth/feedback`,
      pathParameters: { projectId, intentId: intent.id, sectionIndex: '1', unitSlug: 'auth' },
      body: JSON.stringify({ comments: [{ repository: 'owner/repo', commentId: '101' }] }),
      ...claims(contributor),
    });
    expectStageDenied(result);
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0);
    expect([...procStore.values()].some((row) => row.sk?.startsWith('FEEDBACK#'))).toBe(false);
    expect(
      procStore.get(keyOf(`EXEC#${intent.id}`, 'UNITPR#S1#auth#owner%2Frepo')),
    ).not.toHaveProperty('commentCount');
  });

  it.each(['unavailable plan', 'no completed stage', 'completed stage in another section'])(
    'rejects feedback with %s before fetching comments or updating review state',
    async (scenario) => {
      const owner = randomUUID();
      const { projectId, intent } = await seedActiveReview(owner);
      await seedStageContributor(projectId, owner, 'code');
      if (scenario === 'unavailable plan') {
        planSpy.loadExecutionPlan.mockResolvedValue({ valid: false });
      } else {
        const id = planStageInstanceId('aidlc-v2@4', 'code', 'auth', 1);
        procStore.set(keyOf(`EXEC#${intent.id}`, `STAGE#${id}`), {
          stageId: 'code',
          state: 'FAILED',
        });
        if (scenario === 'completed stage in another section') {
          planSpy.loadExecutionPlan.mockResolvedValue({
            valid: true,
            plan: {
              stages: [
                { stageId: 'code', parallelSection: 1 },
                { stageId: 'review', parallelSection: 2 },
              ],
            },
          });
          const otherId = planStageInstanceId('aidlc-v2@4', 'review', 'auth', 2);
          procStore.set(keyOf(`EXEC#${intent.id}`, `STAGE#${otherId}`), {
            stageId: 'review',
            state: 'SUCCEEDED',
          });
        }
      }
      lambdaMock.resetHistory();
      const result = await handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intent.id}/units/1/auth/feedback`,
        pathParameters: { projectId, intentId: intent.id, sectionIndex: '1', unitSlug: 'auth' },
        body: JSON.stringify({ comments: [{ repository: 'owner/repo', commentId: '101' }] }),
        ...claims(owner),
      });
      expect(result.statusCode).toBe(409);
      expect(JSON.parse(result.body).error).toBe(
        scenario === 'unavailable plan'
          ? 'The pinned workflow plan is unavailable'
          : 'No completed stage can address this feedback',
      );
      expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0);
      expect([...procStore.values()].some((row) => row.sk?.startsWith('FEEDBACK#'))).toBe(false);
      expect(
        procStore.get(keyOf(`EXEC#${intent.id}`, 'UNITPR#S1#auth#owner%2Frepo')),
      ).not.toHaveProperty('commentCount');
    },
  );

  it('refetches selectable comments and queues an idempotent versioned batch', async () => {
    sourceControlReviewComments = [
      {
        id: 101,
        type: 'review',
        body: 'Handle the empty state',
        user: { login: 'reviewer' },
        bot: false,
        system: false,
        path: 'src/view.tsx',
        line: 42,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:01:00Z',
        version: '2026-01-01T00:01:00Z',
      },
      {
        id: 102,
        type: 'issue',
        body: 'Automated note',
        user: { login: 'ci[bot]' },
        bot: true,
        system: false,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        version: '2026-01-01T00:00:00Z',
      },
    ];
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedActiveReview(sub);
    const path = `/projects/${projectId}/intents/${intent.id}/units/1/auth/feedback`;
    const get = await handler({
      httpMethod: 'GET',
      path,
      pathParameters: { projectId, intentId: intent.id, sectionIndex: '1', unitSlug: 'auth' },
      ...claims(sub),
    });
    expect(get.statusCode).toBe(200);
    expect(JSON.parse(get.body).comments).toHaveLength(1);
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    procStore.set(metaKey, {
      ...procStore.get(metaKey),
      orchestratorRunId: 'run-feedback',
    });
    const unitKey = keyOf(`EXEC#${intent.id}`, 'UNIT#S1#auth');
    procStore.set(unitKey, {
      ...procStore.get(unitKey),
      state: 'PR_READY',
      prWaitCallbackId: 'callback-feedback',
      prWaitRunId: 'run-feedback',
      prWaitSnapshot: [],
      GSI3PK: 'PR_WAITS',
      GSI3SK: `EXEC#${intent.id}#UNIT#S1#auth`,
    });

    const post = await handler({
      httpMethod: 'POST',
      path,
      pathParameters: { projectId, intentId: intent.id, sectionIndex: '1', unitSlug: 'auth' },
      body: JSON.stringify({
        comments: [{ repository: 'owner/repo', commentId: '101' }],
      }),
      ...claims(sub),
    });
    expect(post.statusCode).toBe(202);
    const batch = JSON.parse(post.body);
    expect(batch).toMatchObject({
      sectionIndex: 1,
      unitSlug: 'auth',
      state: 'QUEUED',
      requestedBy: sub,
    });
    expect(batch.comments[0]).toMatchObject({
      id: '101',
      repository: 'owner/repo',
      version: '2026-01-01T00:01:00Z',
    });
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(1);
    const wake = JSON.parse(
      Buffer.from(
        lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)[0].args[0].input.Result,
      ).toString(),
    );
    expect(wake.answer.reason).toBe('queued_feedback');
  });

  it('atomically rejects concurrent feedback batches that overlap on a comment version', async () => {
    sourceControlReviewComments = [
      {
        id: 101,
        type: 'review',
        body: 'Handle the empty state',
        user: { login: 'reviewer' },
        bot: false,
        system: false,
        path: 'src/view.tsx',
        line: 42,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:01:00Z',
        version: '2026-01-01T00:01:00Z',
      },
      {
        id: 103,
        type: 'review',
        body: 'Cover the loading state',
        user: { login: 'reviewer' },
        bot: false,
        system: false,
        path: 'src/view.tsx',
        line: 51,
        createdAt: '2026-01-01T00:02:00Z',
        updatedAt: '2026-01-01T00:03:00Z',
        version: '2026-01-01T00:03:00Z',
      },
    ];
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedActiveReview(sub);
    const path = `/projects/${projectId}/intents/${intent.id}/units/1/auth/feedback`;
    const request = (comments) =>
      handler({
        httpMethod: 'POST',
        path,
        pathParameters: {
          projectId,
          intentId: intent.id,
          sectionIndex: '1',
          unitSlug: 'auth',
        },
        body: JSON.stringify({ comments }),
        ...claims(sub),
      });
    const responses = await Promise.all([
      request([{ repository: 'owner/repo', commentId: '101' }]),
      request([
        { repository: 'owner/repo', commentId: '101' },
        { repository: 'owner/repo', commentId: '103' },
      ]),
    ]);
    expect(responses.map((response) => response.statusCode).toSorted()).toEqual([202, 409]);
    const batches = [...procStore.values()].filter((row) => row.type === 'FeedbackBatch');
    expect(batches).toHaveLength(1);
    const claimsFor101 = [...procStore.values()].filter(
      (row) => row.type === 'FeedbackCommentClaim' && row.commentId === '101',
    );
    expect(claimsFor101).toHaveLength(1);
  });
});

describe('composed grids + DRAFT PATCH', () => {
  // Two construction stages: analyze produces what build requires — the
  // starvation fixture for grid validation.
  const seedGridFixtures = (projectId) => {
    void projectId;
    for (const p of [
      { stageId: 'analyze', order: 0, scopeMembership: { feature: 'EXECUTE' } },
      { stageId: 'build', order: 1, scopeMembership: { feature: 'EXECUTE' } },
    ]) {
      procStore.set(keyOf('WF#default#aidlc-v2', `V#4#PLACEMENT#${p.stageId}`), {
        pk: 'WF#default#aidlc-v2',
        sk: `V#4#PLACEMENT#${p.stageId}`,
        stageId: p.stageId,
        order: p.order,
        scopeMembership: p.scopeMembership,
      });
    }
    for (const s of [
      { id: 'analyze', produces: ['spec'], consumes: [] },
      { id: 'build', produces: [], consumes: [{ artifact: 'spec', required: true }] },
    ]) {
      procStore.set(keyOf(`BLOCK#SYSTEM#STAGE#${s.id}`, 'V#latest'), {
        pk: `BLOCK#SYSTEM#STAGE#${s.id}`,
        sk: 'V#latest',
        GSI1PK: 'TENANT#SYSTEM#STAGE',
        GSI1SK: s.id,
        blockId: s.id,
        id: s.id,
        version: 1,
        phase: 'construction',
        mode: 'inline',
        leadAgent: 'orchestrator', // reserved ref — no AGENT block needed
        produces: s.produces,
        consumes: s.consumes,
        sensors: [],
        humanValidation: 'none',
      });
    }
  };

  // Flip a persisted META row's status directly (simulating a run outcome).
  const procStoreSetStatus = (intentId, status) => {
    const k = keyOf(`EXEC#${intentId}`, 'META');
    procStore.set(k, { ...procStore.get(k), status });
  };

  const patchIntent = (sub, projectId, intentId, body) =>
    handler({
      httpMethod: 'PATCH',
      path: `/projects/${projectId}/intents/${intentId}`,
      pathParameters: { projectId, intentId },
      body: JSON.stringify({
        ifDraftRevision: procStore.get(keyOf(`EXEC#${intentId}`, 'META'))?.draftRevision ?? 0,
        ...body,
      }),
      ...claims(sub),
    });

  it('rejects a delayed draft save, preserves the newer value, and requires preconditions', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    procStoreSetStatus(intent.id, 'DRAFT');
    const first = await patchIntent(sub, projectId, intent.id, {
      prompt: 'AB',
      ifDraftRevision: 0,
    });
    expect(first.statusCode).toBe(200);
    const stale = await patchIntent(sub, projectId, intent.id, { prompt: 'A', ifDraftRevision: 0 });
    expect(stale.statusCode).toBe(409);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).prompt).toBe('AB');
    const missing = await patchIntent(sub, projectId, intent.id, {
      prompt: 'A',
      ifDraftRevision: undefined,
    });
    expect(missing.statusCode).toBe(428);
    const retry = await patchIntent(sub, projectId, intent.id, {
      prompt: 'ABC',
      ifDraftRevision: 1,
    });
    expect(retry.statusCode).toBe(200);
    expect(JSON.parse(retry.body).draftRevision).toBe(2);
  });

  it('creates an intent from a composed grid with a custom scope label', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedGridFixtures(projectId);
    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'X',
      scope: 'my-custom-fix',
      composedGrid: { analyze: 'EXECUTE', build: 'EXECUTE' },
    });
    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.scope).toBe('my-custom-fix');
    expect(intent.composedGrid).toEqual({ analyze: 'EXECUTE', build: 'EXECUTE' });
  });

  it('defaults the scope label to "composed" when a grid arrives without one', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedGridFixtures(projectId);
    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'X',
      composedGrid: { analyze: 'EXECUTE', build: 'EXECUTE' },
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body).scope).toBe('composed');
  });

  it('rejects a grid naming an unknown stage at create', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedGridFixtures(projectId);
    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'X',
      composedGrid: { analyze: 'EXECUTE', ghost: 'EXECUTE' },
    });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error).toMatch(/not runnable/);
    expect(body.errors.map((e) => e.code)).toContain('composed_grid_unknown_stage');
  });

  it('a grid that starves a required input stays creatable (lenient) with the warning persisted', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedGridFixtures(projectId);
    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'X',
      composedGrid: { analyze: 'SKIP', build: 'EXECUTE' },
    });
    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.planWarnings.map((w) => w.code)).toContain('scope_absent_consume');
  });

  it('PATCH updates title/prompt on a DRAFT', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const res = await patchIntent(sub, projectId, intent.id, {
      title: 'New title',
      prompt: 'Refined prompt',
    });
    expect(res.statusCode).toBe(200);
    const updated = JSON.parse(res.body);
    expect(updated.title).toBe('New title');
    expect(updated.prompt).toBe('Refined prompt');
  });

  it('PATCH sets and clears the composed grid with plan re-validation', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedGridFixtures(projectId);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const set = await patchIntent(sub, projectId, intent.id, {
      composedGrid: { analyze: 'EXECUTE', build: 'SKIP' },
      scope: 'composed-lean',
    });
    expect(set.statusCode).toBe(200);
    const afterSet = JSON.parse(set.body);
    expect(afterSet.composedGrid).toEqual({ analyze: 'EXECUTE', build: 'SKIP' });
    expect(afterSet.scope).toBe('composed-lean');

    const clear = await patchIntent(sub, projectId, intent.id, {
      composedGrid: null,
      scope: 'feature',
    });
    expect(clear.statusCode).toBe(200);
    expect(JSON.parse(clear.body).composedGrid).toBeNull();
  });

  it('PATCH rejects an invalid grid with the resolver errors', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedGridFixtures(projectId);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const res = await patchIntent(sub, projectId, intent.id, {
      composedGrid: { ghost: 'EXECUTE' },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).errors.map((e) => e.code)).toContain('composed_grid_unknown_stage');
  });

  it('PATCH rejects a scope the workflow does not offer (no grid in play)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const res = await patchIntent(sub, projectId, intent.id, { scope: 'nonsense' });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/Unknown scope/);
  });

  it('PATCH 409s on a non-DRAFT intent', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ agentCli: 'kiro' }),
      ...claims(sub),
    });
    const res = await patchIntent(sub, projectId, intent.id, { title: 'Too late' });
    expect(res.statusCode).toBe(409);
  });

  it('PATCH 404s across projects and 400s an empty patch', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const otherProject = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const cross = await patchIntent(sub, otherProject, intent.id, { title: 'X' });
    expect(cross.statusCode).toBe(404);
    const empty = await patchIntent(sub, projectId, intent.id, {});
    expect(empty.statusCode).toBe(400);
  });

  it('snapshots the space conversation language onto the intent at create (#784)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const ko = { tag: 'ko', englishName: 'Korean', nativeName: '한국어' };
    await g
      .V()
      .has('Project', 'id', projectId)
      .property('conversation_language', JSON.stringify(ko))
      .next();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    expect(intent.conversationLanguage).toEqual(ko);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).conversationLanguage).toEqual(ko);

    // Later space edits do not retarget the snapshot.
    await g
      .V()
      .has('Project', 'id', projectId)
      .property('conversation_language', JSON.stringify({ ...ko, tag: 'ja' }))
      .next();
    const fetched = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });
    expect(JSON.parse(fetched.body).intent.conversationLanguage).toEqual(ko);
  });

  it('omits conversationLanguage entirely when the space has none (#784)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    expect(intent).not.toHaveProperty('conversationLanguage');
    expect(
      Object.hasOwn(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')), 'conversationLanguage'),
    ).toBe(false);
  });

  it('PATCH sets, re-resolves and clears the conversation language while DRAFT (#784)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);

    // Set from a raw tag: stored resolved, timeline line appended.
    const set = await patchIntent(sub, projectId, intent.id, { conversationLanguage: 'ko' });
    expect(set.statusCode).toBe(200);
    expect(JSON.parse(set.body).conversationLanguage).toEqual({
      tag: 'ko',
      englishName: 'Korean',
      nativeName: '한국어',
    });
    // An object from a reopened draft is accepted by its tag and re-resolved.
    const reSet = await patchIntent(sub, projectId, intent.id, {
      conversationLanguage: { tag: 'ja', englishName: 'stale', nativeName: 'stale' },
    });
    expect(reSet.statusCode).toBe(200);
    expect(JSON.parse(reSet.body).conversationLanguage).toEqual({
      tag: 'ja',
      englishName: 'Japanese',
      nativeName: '日本語',
    });
    // null clears the attribute entirely.
    const cleared = await patchIntent(sub, projectId, intent.id, { conversationLanguage: null });
    expect(cleared.statusCode).toBe(200);
    expect(JSON.parse(cleared.body)).not.toHaveProperty('conversationLanguage');
    expect(
      Object.hasOwn(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')), 'conversationLanguage'),
    ).toBe(false);
    const languageEvents = [...procStore.values()]
      .filter(
        (row) =>
          row.eventType === 'v2.intent.settings.changed' &&
          String(row.summary).startsWith('Conversation language'),
      )
      .map((row) => row.summary);
    expect(languageEvents).toEqual([
      'Conversation language set to "Korean — 한국어" for this intent',
      'Conversation language set to "Japanese — 日本語" for this intent',
      'Conversation language override removed (was "Japanese — 日本語")',
    ]);
  });

  it('PATCH rejects an invalid conversation language and locks it after start (#784)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const invalid = await patchIntent(sub, projectId, intent.id, { conversationLanguage: 'xx' });
    expect(invalid.statusCode).toBe(400);
    expect(JSON.parse(invalid.body).code).toBe('conversation_language_invalid');
    // A malformed object cannot masquerade as an explicit clear.
    const malformed = await patchIntent(sub, projectId, intent.id, { conversationLanguage: {} });
    expect(malformed.statusCode).toBe(400);
    expect(JSON.parse(malformed.body).code).toBe('conversation_language_invalid');

    await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ agentCli: 'kiro' }),
      ...claims(sub),
    });
    const late = await patchIntent(sub, projectId, intent.id, { conversationLanguage: 'ko' });
    expect(late.statusCode).toBe(409);
  });

  it('PATCH drops an invalid language from an autosave body instead of refusing it (#784)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const ko = { tag: 'ko', englishName: 'Korean', nativeName: '한국어' };
    await g
      .V()
      .has('Project', 'id', projectId)
      .property('conversation_language', JSON.stringify(ko))
      .next();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);

    // The collaborative autosave sends the language beside the other fields; a
    // tag this runtime's ICU cannot name must not stop the whole draft save.
    const res = await patchIntent(sub, projectId, intent.id, {
      title: 'Still saved',
      conversationLanguage: 'xx',
    });
    expect(res.statusCode).toBe(200);
    const saved = JSON.parse(res.body);
    expect(saved.title).toBe('Still saved');
    expect(saved.conversationLanguageDropped).toContain('does not name a known language');
    // The stored snapshot is kept, not cleared.
    expect(saved.conversationLanguage).toEqual(ko);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).conversationLanguage).toEqual(ko);
  });

  // A replica that still shows the tag a save asks for must not decide that the
  // save changes nothing: the draft revision the CAS checks is read
  // consistently, so it would not catch the stale language (#784).
  it('writes a language change that a lagging read already shows (#784)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const ko = { tag: 'ko', englishName: 'Korean', nativeName: '한국어' };
    await g
      .V()
      .has('Project', 'id', projectId)
      .property('conversation_language', JSON.stringify(ko))
      .next();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    const lagging = structuredClone(procStore.get(metaKey));
    expect(
      (await patchIntent(sub, projectId, intent.id, { conversationLanguage: 'ja' })).statusCode,
    ).toBe(200);
    ddbMock.on(GetCommand, { Key: { pk: `EXEC#${intent.id}`, sk: 'META' } }).callsFake((input) => {
      const current = procStore.get(metaKey);
      if (input.ConsistentRead) return { Item: { ...current } };
      // The replica has not seen the switch to ja: it still shows ko.
      return { Item: { ...lagging, draftRevision: current.draftRevision } };
    });

    const res = await patchIntent(sub, projectId, intent.id, {
      title: 'Back to Korean',
      conversationLanguage: 'ko',
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).conversationLanguage).toEqual(ko);
    expect(procStore.get(metaKey).conversationLanguage).toEqual(ko);
  });

  it('start accepts a composedGrid override on a DRAFT and pins it', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedGridFixtures(projectId);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({
        agentCli: 'kiro',
        composedGrid: { analyze: 'EXECUTE', build: 'EXECUTE' },
      }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).composedGrid).toEqual({
      analyze: 'EXECUTE',
      build: 'EXECUTE',
    });
  });

  it('start rejects a composedGrid override on a restart (non-DRAFT)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedGridFixtures(projectId);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ agentCli: 'kiro' }),
      ...claims(sub),
    });
    // Flip to FAILED so it is startable again, then try to smuggle a grid in.
    procStoreSetStatus(intent.id, 'FAILED');
    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ composedGrid: { analyze: 'EXECUTE', build: 'EXECUTE' } }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(409);
  });

  // ── Skip overlay × composed grid coexistence ──
  // The two mechanisms deliberately compose: the grid is the pinned
  // projection, the overlay deselects stages the projection WOULD run. A
  // redundant overlay entry (a stage the grid already excludes) is ABSORBED
  // by the grid at every write path — without the prune the resolver's
  // skip_stage_not_in_scope guard would poison the pinned combination.

  const seedSkippableGridFixtures = (projectId) => {
    seedGridFixtures(projectId);
    // Make analyze CONDITIONAL so the skip overlay may target it, and add a
    // third CONDITIONAL stage so something remains to absorb.
    const k = keyOf('BLOCK#SYSTEM#STAGE#analyze', 'V#latest');
    procStore.set(k, { ...procStore.get(k), execution: 'CONDITIONAL' });
    procStore.set(keyOf('WF#default#aidlc-v2', 'V#4#PLACEMENT#extra'), {
      pk: 'WF#default#aidlc-v2',
      sk: 'V#4#PLACEMENT#extra',
      stageId: 'extra',
      order: 2,
      scopeMembership: { feature: 'EXECUTE' },
    });
    procStore.set(keyOf('BLOCK#SYSTEM#STAGE#extra', 'V#latest'), {
      pk: 'BLOCK#SYSTEM#STAGE#extra',
      sk: 'V#latest',
      GSI1PK: 'TENANT#SYSTEM#STAGE',
      GSI1SK: 'extra',
      blockId: 'extra',
      id: 'extra',
      version: 1,
      phase: 'construction',
      mode: 'inline',
      leadAgent: 'orchestrator',
      produces: [],
      consumes: [],
      execution: 'CONDITIONAL',
      sensors: [],
      humanValidation: 'none',
    });
  };

  it('create: the grid absorbs an overlay skip of a stage it already excludes', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    await g
      .V()
      .has('Project', 'id', projectId)
      .property(gremlin.process.cardinality.single, 'stage_skipping', 'enabled')
      .next();
    seedSkippableGridFixtures(projectId);
    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'X',
      scope: 'lean',
      // analyze is grid-SKIPped AND overlay-skipped; extra is a real overlay
      // skip of a grid-EXECUTE stage.
      composedGrid: { analyze: 'SKIP', extra: 'EXECUTE', build: 'SKIP' },
      skipStageIds: ['analyze', 'extra'],
    });
    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.skipStageIds).toEqual(['extra']); // analyze absorbed
  });

  it('PATCH: applying a grid prunes now-redundant overlay skips from the draft', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    await g
      .V()
      .has('Project', 'id', projectId)
      .property(gremlin.process.cardinality.single, 'stage_skipping', 'enabled')
      .next();
    seedSkippableGridFixtures(projectId);
    const intent = JSON.parse(
      (
        await createIntent(sub, projectId, {
          title: 'I',
          prompt: 'X',
          scope: 'feature',
          skipStageIds: ['analyze'],
        })
      ).body,
    );
    expect(intent.skipStageIds).toEqual(['analyze']);
    // A grid arrives (e.g. an applied composer proposal) that SKIPs analyze.
    const res = await patchIntent(sub, projectId, intent.id, {
      composedGrid: { analyze: 'SKIP', extra: 'EXECUTE', build: 'SKIP' },
      scope: 'composed-lean',
    });
    expect(res.statusCode).toBe(200);
    const updated = JSON.parse(res.body);
    expect(updated.composedGrid).toEqual({ analyze: 'SKIP', extra: 'EXECUTE', build: 'SKIP' });
    expect(updated.skipStageIds).toBeNull(); // absorbed, combination resolves
  });

  it('start: a launch grid override prunes the pinned overlay before validation', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    await g
      .V()
      .has('Project', 'id', projectId)
      .property(gremlin.process.cardinality.single, 'stage_skipping', 'enabled')
      .next();
    seedSkippableGridFixtures(projectId);
    const intent = JSON.parse(
      (
        await createIntent(sub, projectId, {
          title: 'I',
          prompt: 'X',
          scope: 'feature',
          skipStageIds: ['analyze', 'extra'],
        })
      ).body,
    );
    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({
        agentCli: 'kiro',
        composedGrid: { analyze: 'SKIP', extra: 'EXECUTE', build: 'EXECUTE' },
      }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(202);
    const updated = JSON.parse(res.body);
    expect(updated.skipStageIds).toEqual(['extra']);
    expect(updated.composedGrid).toEqual({
      analyze: 'SKIP',
      extra: 'EXECUTE',
      build: 'EXECUTE',
    });
  });
});

describe('POST /compose — composer sessions', () => {
  // Workflow: bugfix scope EXECUTEs both stages; SCOPE block carries the
  // keyword that the deterministic bypass matches.
  const seedComposeFixtures = () => {
    procStore.set(keyOf('WF#default#aidlc-v2', 'V#4#SCOPEREF#bugfix'), {
      pk: 'WF#default#aidlc-v2',
      sk: 'V#4#SCOPEREF#bugfix',
      scopeId: 'bugfix',
    });
    for (const p of [
      { stageId: 'analyze', order: 0 },
      { stageId: 'build', order: 1 },
    ]) {
      procStore.set(keyOf('WF#default#aidlc-v2', `V#4#PLACEMENT#${p.stageId}`), {
        pk: 'WF#default#aidlc-v2',
        sk: `V#4#PLACEMENT#${p.stageId}`,
        stageId: p.stageId,
        order: p.order,
        scopeMembership: { feature: 'EXECUTE', bugfix: 'EXECUTE' },
      });
    }
    for (const s of [
      { id: 'analyze', produces: ['spec'], consumes: [] },
      { id: 'build', produces: [], consumes: [{ artifact: 'spec', required: true }] },
    ]) {
      procStore.set(keyOf(`BLOCK#SYSTEM#STAGE#${s.id}`, 'V#latest'), {
        pk: `BLOCK#SYSTEM#STAGE#${s.id}`,
        sk: 'V#latest',
        GSI1PK: 'TENANT#SYSTEM#STAGE',
        GSI1SK: s.id,
        blockId: s.id,
        id: s.id,
        version: 1,
        phase: 'construction',
        mode: 'inline',
        leadAgent: 'orchestrator',
        produces: s.produces,
        consumes: s.consumes,
        sensors: [],
        humanValidation: 'none',
      });
    }
    procStore.set(keyOf('BLOCK#SYSTEM#SCOPE#bugfix', 'V#latest'), {
      pk: 'BLOCK#SYSTEM#SCOPE#bugfix',
      sk: 'V#latest',
      GSI1PK: 'TENANT#SYSTEM#SCOPE',
      GSI1SK: 'bugfix',
      blockId: 'bugfix',
      id: 'bugfix',
      keywords: ['hotfix'],
      description: 'Fix and ship.',
    });
  };

  const composeReq = (sub, projectId, intentId, body = {}) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/compose`,
      pathParameters: { projectId, intentId },
      body: JSON.stringify({ agentCli: 'kiro', ...body }),
      ...claims(sub),
    });

  it('a clean keyword match completes deterministically without the composer runtime', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedComposeFixtures();
    const intent = JSON.parse(
      (await createIntent(sub, projectId, { title: 'I', prompt: 'Ship a hotfix for login' })).body,
    );
    const res = await composeReq(sub, projectId, intent.id);
    expect(res.statusCode).toBe(201);
    const compose = JSON.parse(res.body);
    expect(compose.state).toBe('COMPLETED');
    expect(compose.source).toBe('match');
    expect(compose.proposal).toMatchObject({ mode: 'matched', scope: 'bugfix' });
    expect(compose.validation.valid).toBe(true);
    expect(compose.validation.summary.executedStages).toBe(2);
    // No LLM dispatch happened.
    expect(agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)).toHaveLength(0);
  });

  it('dispatches the composer agent when no clean keyword match exists', async () => {
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    try {
      agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
        response: { transformToString: async () => JSON.stringify({ ok: true, accepted: true }) },
      });
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedComposeFixtures();
      const intent = JSON.parse(
        (await createIntent(sub, projectId, { title: 'I', prompt: 'Do something ambiguous' })).body,
      );
      const methodologyRelease = {
        releaseId: 'aidlc:release-sha',
        sourceSha: 'release-sha',
        importerRevision: AIDLC_RELEASE_IMPORTER_REVISION,
        closureDigest: 'closure-digest',
        catalogKey: 'catalog.json',
        manifestKey: 'manifest.json',
      };
      const methodologyPins = {
        AGENT: { 'aidlc-composer-agent': { tenantId: 'default', version: 7 } },
      };
      const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
      procStore.set(metaKey, {
        ...procStore.get(metaKey),
        methodologyRelease,
        methodologyPins,
      });
      const res = await composeReq(sub, projectId, intent.id, { instructions: 'be lean' });
      expect(res.statusCode).toBe(202);
      const compose = JSON.parse(res.body);
      expect(compose.state).toBe('PENDING');
      expect(compose.source).toBe('llm');
      const call = agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)[0].args[0].input;
      // A FRESH throwaway session per compose — never the intent's session
      // (an existing intent microVM would serve a stale image after a
      // redeploy, and spawning the intent session early would pin the future
      // run to compose-time code).
      expect(call.runtimeSessionId).toBe(`aidlc-compose-${compose.composeId}`.padEnd(33, '0'));
      expect(call.runtimeSessionId).not.toContain(intent.id);
      const payload = JSON.parse(Buffer.from(call.payload).toString());
      expect(payload).toMatchObject({
        command: 'compose-plan-start',
        intentId: intent.id,
        mode: 'front',
        workflowId: 'aidlc-v2',
        instructions: 'be lean',
        requestedCli: 'kiro',
        credentialBinding: { provider: 'kiro', source: 'platform' },
        methodologyRelease,
        methodologyPins,
      });
      expect(typeof payload.agentCredentialGrant).toBe('string');
      // A DRAFT has no captured policy and the runtime may be unable to read one.
      expect(payload.agentSandbox).toMatchObject({ enabled: false });
      expect(payload.prompt).toContain('Do something ambiguous');
      // A DRAFT compose is execution-scoped on the intent's own execution id.
      await expect(verifiedGatewayGrant(payload.gatewayGrant)).resolves.toMatchObject({
        mode: 'execution',
        projectId,
        intentId: intent.id,
        executionId: intent.id,
        stageId: null,
      });
    } finally {
      delete process.env.AGENTCORE_RUNTIME_ARN;
    }
  });

  it('does not forward methodology pins for an intent with no release pin', async () => {
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    try {
      agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
        response: { transformToString: async () => JSON.stringify({ ok: true, accepted: true }) },
      });
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedComposeFixtures();
      const intent = JSON.parse(
        (await createIntent(sub, projectId, { title: 'I', prompt: 'Do something ambiguous' })).body,
      );
      const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
      procStore.set(metaKey, {
        ...procStore.get(metaKey),
        methodologyPins: {
          AGENT: { 'aidlc-composer-agent': { tenantId: 'default', version: 7 } },
        },
      });

      const res = await composeReq(sub, projectId, intent.id);

      expect(res.statusCode).toBe(202);
      const call = agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)[0].args[0].input;
      const payload = JSON.parse(Buffer.from(call.payload).toString());
      expect(payload).not.toHaveProperty('methodologyRelease');
      expect(payload).not.toHaveProperty('methodologyPins');
    } finally {
      delete process.env.AGENTCORE_RUNTIME_ARN;
    }
  });

  it('the Admin bypass switch forces the LLM path even on a clean match', async () => {
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', '/collab/dev');
    try {
      ssmMock
        .on(GetParameterCommand, { Name: '/collab/dev/compose-llm-bypass' })
        .resolves({ Parameter: { Value: 'disabled' } });
      agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
        response: { transformToString: async () => JSON.stringify({ ok: true }) },
      });
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedComposeFixtures();
      const intent = JSON.parse(
        (await createIntent(sub, projectId, { title: 'I', prompt: 'Ship a hotfix' })).body,
      );
      const res = await composeReq(sub, projectId, intent.id);
      expect(res.statusCode).toBe(202);
      expect(JSON.parse(res.body).source).toBe('llm');
    } finally {
      vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', undefined);
      delete process.env.AGENTCORE_RUNTIME_ARN;
    }
  });

  it('marks the row FAILED when the dispatch is refused', async () => {
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    try {
      agentcoreMock.on(InvokeAgentRuntimeCommand).rejects(new Error('runtime down'));
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intent = JSON.parse(
        (await createIntent(sub, projectId, { title: 'I', prompt: 'Ambiguous ask' })).body,
      );
      const res = await composeReq(sub, projectId, intent.id);
      expect(res.statusCode).toBe(503);
      const rows = [...procStore.values()].filter((i) => (i.sk || '').startsWith('COMPOSE#'));
      expect(rows).toHaveLength(1);
      expect(rows[0].state).toBe('FAILED');
      expect(rows[0].failureReason).toMatch(/dispatch failed/);
    } finally {
      delete process.env.AGENTCORE_RUNTIME_ARN;
    }
  });

  it('bounds a compose grant by the job, and retires it when the dispatch is refused', async () => {
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    const recorder = recordGrantRetirement();
    try {
      agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
        response: {
          transformToString: async () => JSON.stringify({ ok: false, reason: 'busy' }),
        },
      });
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intent = JSON.parse(
        (await createIntent(sub, projectId, { title: 'I', prompt: 'Ambiguous ask' })).body,
      );
      const res = await composeReq(sub, projectId, intent.id);
      expect(res.statusCode).toBe(503);
      const call = agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)[0].args[0].input;
      const { gatewayGrant } = JSON.parse(Buffer.from(call.payload).toString('utf8'));
      const verified = await verifiedGatewayGrant(gatewayGrant);
      expect(verified.expiresAt - verified.issuedAt).toBe(COMPOSE_GRANT_TTL_SECONDS);
      expect(recorder.grantRetirements).toEqual([
        expect.objectContaining({
          pk: `GRANT#${verified.grantId}`,
          executionId: intent.id,
          outcome: 'compose-plan-start',
        }),
      ]);
    } finally {
      recorder.restore();
      delete process.env.AGENTCORE_RUNTIME_ARN;
    }
  });

  it('leaves an accepted compose grant live for its background job', async () => {
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    const recorder = recordGrantRetirement();
    try {
      agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
        response: { transformToString: async () => JSON.stringify({ ok: true, accepted: true }) },
      });
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intent = JSON.parse(
        (await createIntent(sub, projectId, { title: 'I', prompt: 'Ambiguous ask' })).body,
      );
      expect((await composeReq(sub, projectId, intent.id)).statusCode).toBe(202);
      expect(recorder.grantRetirements).toEqual([]);
    } finally {
      recorder.restore();
      delete process.env.AGENTCORE_RUNTIME_ARN;
    }
  });

  it('409s compose on a non-DRAFT intent and 400s an empty draft', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ agentCli: 'kiro' }),
      ...claims(sub),
    });
    const res = await composeReq(sub, projectId, intent.id);
    expect(res.statusCode).toBe(409);
  });

  it('GET /composes lists the intent sessions; detail DTO carries them too', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedComposeFixtures();
    const intent = JSON.parse(
      (await createIntent(sub, projectId, { title: 'I', prompt: 'hotfix the crash' })).body,
    );
    await composeReq(sub, projectId, intent.id);
    const list = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}/composes`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });
    expect(list.statusCode).toBe(200);
    const { composes } = JSON.parse(list.body);
    expect(composes).toHaveLength(1);
    expect(composes[0].state).toBe('COMPLETED');
    const detail = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });
    expect(JSON.parse(detail.body).composes).toHaveLength(1);
  });

  // Apply normalises the accepted values against the defaults the proposal was
  // validated against, so the row's settings scope and those defaults reach the
  // wire together.
  it('GET /composes carries the settings scope and defaults a proposal was validated against', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedComposeFixtures();
    const intent = JSON.parse(
      (await createIntent(sub, projectId, { title: 'I', prompt: 'hotfix the crash' })).body,
    );
    await composeReq(sub, projectId, intent.id);
    const row = [...procStore.values()].find((i) => (i.sk || '').startsWith('COMPOSE#'));
    row.settingsScope = 'bugfix';
    row.settingsAuthored = { guardPolicy: 'strict', collaborators: 'off' };

    const list = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}/composes`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });

    const [compose] = JSON.parse(list.body).composes;
    expect(compose.settingsScope).toBe('bugfix');
    expect(compose.settingsAuthored).toEqual({ guardPolicy: 'strict', collaborators: 'off' });
  });

  it('presigns a namespaced report upload for a DRAFT', async () => {
    vi.stubEnv('ARTIFACTS_BUCKET', 'artifacts-test');
    try {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      const res = await handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intent.id}/compose-report-upload`,
        pathParameters: { projectId, intentId: intent.id },
        ...claims(sub),
      });
      expect(res.statusCode).toBe(200);
      const { uploadUrl, key } = JSON.parse(res.body);
      expect(key).toMatch(new RegExp(`^compose-reports/${intent.id}/`));
      expect(uploadUrl).toContain('artifacts-test');
    } finally {
      // Restore the beforeAll default; leaving it undefined leaks an unset
      // bucket into every later test (e.g. the deletion S3 purge).
      vi.stubEnv('ARTIFACTS_BUCKET', 'artifacts-test');
    }
  });

  it('rejects a reportKey outside this intent namespace', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const res = await composeReq(sub, projectId, intent.id, {
      reportKey: 'compose-reports/other-intent/x.json',
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/does not belong/);
  });
});

describe('POST /recompose — in-flight reshape', () => {
  // analyze (produces spec) → optional (CONDITIONAL, produces extra) →
  // build (requires spec; optionally consumes extra) — all EXECUTE in feature.
  const seedRecomposeFixtures = ({ buildRequiresExtra = false } = {}) => {
    for (const p of [
      { stageId: 'analyze', order: 0 },
      { stageId: 'optional', order: 1 },
      { stageId: 'build', order: 2 },
    ]) {
      procStore.set(keyOf('WF#default#aidlc-v2', `V#4#PLACEMENT#${p.stageId}`), {
        pk: 'WF#default#aidlc-v2',
        sk: `V#4#PLACEMENT#${p.stageId}`,
        stageId: p.stageId,
        order: p.order,
        scopeMembership: { feature: 'EXECUTE' },
      });
    }
    const stages = [
      { id: 'analyze', produces: ['spec'], consumes: [], execution: 'ALWAYS' },
      { id: 'optional', produces: ['extra'], consumes: [], execution: 'CONDITIONAL' },
      {
        id: 'build',
        produces: [],
        consumes: [
          { artifact: 'spec', required: true },
          { artifact: 'extra', required: buildRequiresExtra },
        ],
        execution: 'ALWAYS',
      },
    ];
    for (const s of stages) {
      procStore.set(keyOf(`BLOCK#SYSTEM#STAGE#${s.id}`, 'V#latest'), {
        pk: `BLOCK#SYSTEM#STAGE#${s.id}`,
        sk: 'V#latest',
        GSI1PK: 'TENANT#SYSTEM#STAGE',
        GSI1SK: s.id,
        blockId: s.id,
        id: s.id,
        version: 1,
        phase: 'construction',
        mode: 'inline',
        leadAgent: 'orchestrator',
        produces: s.produces,
        consumes: s.consumes,
        execution: s.execution,
        sensors: [],
        humanValidation: 'none',
      });
    }
  };

  const seedRun = async (sub, projectId, { status = 'WAITING', rows = [], metaOver = {} }) => {
    const intent = JSON.parse(
      (await createIntent(sub, projectId, { title: 'I', prompt: 'X', scope: 'feature' })).body,
    );
    const k = keyOf(`EXEC#${intent.id}`, 'META');
    procStore.set(k, {
      ...procStore.get(k),
      status,
      agentCli: 'kiro',
      credentialBinding: { provider: 'kiro', source: 'platform' },
      // Dropping a required stage needs the run's stage-skipping snapshot; the
      // tests of the disabled policy override it.
      stageSkipping: 'enabled',
      ...metaOver,
    });
    for (const row of rows) {
      procStore.set(keyOf(`EXEC#${intent.id}`, `STAGE#${row.stageInstanceId}`), {
        pk: `EXEC#${intent.id}`,
        sk: `STAGE#${row.stageInstanceId}`,
        type: 'Stage',
        executionId: intent.id,
        attempt: 0,
        ...row,
      });
    }
    return intent;
  };

  const recomposeReq = (sub, projectId, intentId, body) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/recompose`,
      pathParameters: { projectId, intentId },
      body: JSON.stringify(body),
      ...claims(sub),
    });

  it('denies a contributor on the first unfinished stage before replacing the grid', async () => {
    const owner = randomUUID();
    const projectId = await seedV2Project(owner);
    seedRecomposeFixtures();
    const intent = await seedRun(owner, projectId, {
      rows: [{ stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' }],
    });
    const contributor = await seedStageContributor(projectId, owner, 'optional');
    const key = keyOf(`EXEC#${intent.id}`, 'META');
    const before = structuredClone(procStore.get(key));
    expectStageDenied(
      await recomposeReq(contributor, projectId, intent.id, {
        composedGrid: { analyze: 'EXECUTE', optional: 'EXECUTE', build: 'SKIP' },
        scope: 'feature-lean',
      }),
    );
    expect(procStore.get(key)).toEqual(before);
    expect(orchestratorInvokes()).toHaveLength(0);
  });

  describe('stage skipping policy', () => {
    const park = async (metaOver) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedRecomposeFixtures();
      const intent = await seedRun(sub, projectId, {
        rows: [{ stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' }],
        metaOver,
      });
      return { sub, projectId, intent };
    };
    const dropBuild = { analyze: 'EXECUTE', optional: 'EXECUTE', build: 'SKIP' };

    it.each([
      ['disabled', { stageSkipping: 'disabled' }],
      ['not recorded (a run created before the setting)', { stageSkipping: undefined }],
    ])('refuses to drop a required stage when stage skipping is %s', async (_label, metaOver) => {
      const { sub, projectId, intent } = await park(metaOver);
      const key = keyOf(`EXEC#${intent.id}`, 'META');
      const before = structuredClone(procStore.get(key));
      const res = await recomposeReq(sub, projectId, intent.id, { composedGrid: dropBuild });
      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.code).toBe('stage_skipping_disabled');
      expect(body.error).toMatch(/build/);
      expect(procStore.get(key)).toEqual(before);
      expect(archiveArtifactsSpy).not.toHaveBeenCalled();
      expect(orchestratorInvokes()).toHaveLength(0);
    });

    it('still lets a disabled run reshape without dropping a required stage', async () => {
      const { sub, projectId, intent } = await park({ stageSkipping: 'disabled' });
      const res = await recomposeReq(sub, projectId, intent.id, {
        composedGrid: { analyze: 'EXECUTE', optional: 'SKIP', build: 'EXECUTE' },
      });
      expect(res.statusCode).toBe(202);
    });

    // Intended: with skipping on, recompose edits the grid like creation does
    // (v2-execution-plan validateComposedGrid). The gate-time delta still refuses
    // the same stage (v2-orchestrator/test/stage-skip.test.js).
    it('lets a run with stage skipping enabled drop a required stage, as the grid at creation can', async () => {
      const { sub, projectId, intent } = await park({ stageSkipping: 'enabled' });
      expect(
        (await recomposeReq(sub, projectId, intent.id, { composedGrid: dropBuild })).statusCode,
      ).toBe(202);
    });
  });

  describe('edit lock', () => {
    const grid = { analyze: 'EXECUTE', optional: 'EXECUTE', build: 'EXECUTE' };
    const park = async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedRecomposeFixtures();
      const intent = await seedRun(sub, projectId, {
        rows: [
          { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
          { stageInstanceId: 'si-optional', stageId: 'optional', state: 'WAITING_FOR_HUMAN' },
        ],
      });
      return { sub, projectId, intent };
    };

    it('409s a recompose while a Quorum edit is open, before touching the run', async () => {
      const { sub, projectId, intent } = await park();
      seedQuorumEdit(intent.id);
      const key = keyOf(`EXEC#${intent.id}`, 'META');
      const before = structuredClone(procStore.get(key));
      const res = await recomposeReq(sub, projectId, intent.id, { composedGrid: grid });
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body).code).toBe('quorum_edit_active');
      expect(procStore.get(key)).toEqual(before);
      expect(archiveArtifactsSpy).not.toHaveBeenCalled();
      expect(orchestratorInvokes()).toHaveLength(0);
    });

    it('recomposes past a Quorum edit that already ended (older records)', async () => {
      const { sub, projectId, intent } = await park();
      seedQuorumEdit(intent.id, { state: 'SUCCEEDED' });
      expect(
        (await recomposeReq(sub, projectId, intent.id, { composedGrid: grid })).statusCode,
      ).toBe(202);
    });
  });

  describe('stage fences', () => {
    // analyze and build are decided by the product owner, optional by the
    // member's business role.
    const seedFenced = async () => {
      const owner = randomUUID();
      const member = randomUUID();
      const projectId = await seedV2Project(owner);
      seedRecomposeFixtures();
      await seedMembership(projectId, member, 'member');
      for (const [userId, role] of [
        [owner, 'product-owner'],
        [member, 'business-analyst'],
      ])
        await membershipStore.changeLocalRoles({
          spaceId: projectId,
          userId,
          actorId: owner,
          localRoles: [role],
        });
      const decidedBy = (role) => ({ decisionMakerRoles: [role], contributorRoles: [] });
      seedStagePolicies([
        { stageId: 'analyze', permissions: decidedBy('product-owner') },
        { stageId: 'optional', permissions: decidedBy('business-analyst') },
        { stageId: 'build', permissions: decidedBy('product-owner') },
      ]);
      return { owner, member, projectId };
    };
    const allExecute = { analyze: 'EXECUTE', optional: 'EXECUTE', build: 'EXECUTE' };

    it('denies a member who decides only the relaunch stage while the run is parked elsewhere', async () => {
      const { member, projectId } = await seedFenced();
      const intent = await seedRun(member, projectId, {
        rows: [
          { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
          { stageInstanceId: 'si-build', stageId: 'build', state: 'WAITING_FOR_HUMAN' },
        ],
      });
      const key = keyOf(`EXEC#${intent.id}`, 'META');
      seedGate(intent.id, 'h1', { callbackId: 'cb-h1', stageInstanceId: 'si-build' });
      setStatus(intent.id, { currentStage: 'build', pendingHumanTaskId: 'h1' });
      const before = structuredClone(procStore.get(key));
      expectStageDenied(
        await recomposeReq(member, projectId, intent.id, { composedGrid: allExecute }),
      );
      expect(procStore.get(key)).toEqual(before);
      expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h1')).status).toBe('pending');
      expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'STAGE#si-build')).state).toBe(
        'WAITING_FOR_HUMAN',
      );
      expect(archiveArtifactsSpy).not.toHaveBeenCalled();
      expect(orchestratorInvokes()).toHaveLength(0);
    });

    it('denies a member who does not decide a stage the new grid drops', async () => {
      const { member, projectId } = await seedFenced();
      const intent = await seedRun(member, projectId, {
        rows: [
          { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
          { stageInstanceId: 'si-optional', stageId: 'optional', state: 'WAITING_FOR_HUMAN' },
        ],
        metaOver: { currentStage: 'optional', stageSkipping: 'enabled' },
      });
      const key = keyOf(`EXEC#${intent.id}`, 'META');
      const before = structuredClone(procStore.get(key));
      expectStageDenied(
        await recomposeReq(member, projectId, intent.id, {
          composedGrid: { ...allExecute, build: 'SKIP' },
        }),
      );
      expect(procStore.get(key)).toEqual(before);
      expect(orchestratorInvokes()).toHaveLength(0);
    });

    it('denies before the skipping policy when the member does not decide a dropped required stage', async () => {
      const { member, projectId } = await seedFenced();
      const intent = await seedRun(member, projectId, {
        rows: [
          { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
          { stageInstanceId: 'si-optional', stageId: 'optional', state: 'WAITING_FOR_HUMAN' },
        ],
        metaOver: { currentStage: 'optional', stageSkipping: 'disabled' },
      });
      const key = keyOf(`EXEC#${intent.id}`, 'META');
      const before = structuredClone(procStore.get(key));
      const res = await recomposeReq(member, projectId, intent.id, {
        composedGrid: { ...allExecute, build: 'SKIP' },
      });
      expectStageDenied(res);
      expect(res.body).not.toMatch(/build/);
      expect(procStore.get(key)).toEqual(before);
      expect(orchestratorInvokes()).toHaveLength(0);
    });

    it('denies before the frozen-state check, without naming the stage that ran', async () => {
      // analyze ran and is decided by the product owner: dropping it is a
      // frozen violation, but the business analyst gets the 403 first.
      const { member, projectId } = await seedFenced();
      const intent = await seedRun(member, projectId, {
        rows: [
          { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
          { stageInstanceId: 'si-optional', stageId: 'optional', state: 'WAITING_FOR_HUMAN' },
        ],
        metaOver: { currentStage: 'optional', stageSkipping: 'enabled' },
      });
      const res = await recomposeReq(member, projectId, intent.id, {
        composedGrid: { ...allExecute, analyze: 'SKIP' },
      });
      expectStageDenied(res);
      expect(res.body).not.toMatch(/analyze/);
      expect(orchestratorInvokes()).toHaveLength(0);
    });

    it('denies a grid with a stage outside the workflow before the plan errors', async () => {
      const { member, projectId } = await seedFenced();
      const intent = await seedRun(member, projectId, {
        rows: [
          { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
          { stageInstanceId: 'si-optional', stageId: 'optional', state: 'WAITING_FOR_HUMAN' },
        ],
        metaOver: { currentStage: 'optional' },
      });
      const res = await recomposeReq(member, projectId, intent.id, {
        composedGrid: { ...allExecute, ghost: 'EXECUTE' },
      });
      expectStageDenied(res);
      expect(res.body).not.toMatch(/ghost/);
    });

    it('lets a member who decides the first stage retry a run that failed before any stage started', async () => {
      const { owner, projectId } = await seedFenced();
      const decider = randomUUID();
      await seedMembership(projectId, decider, 'member');
      await membershipStore.changeLocalRoles({
        spaceId: projectId,
        userId: decider,
        actorId: owner,
        localRoles: ['product-owner', 'business-analyst'],
      });
      const intent = await seedRun(decider, projectId, {
        status: 'FAILED',
        metaOver: { currentStage: undefined },
      });
      const res = await recomposeReq(decider, projectId, intent.id, { composedGrid: allExecute });
      expect(res.statusCode).toBe(202);
    });

    it('still reports the frozen state to a member who decides every stage', async () => {
      const { owner, projectId } = await seedFenced();
      const decider = randomUUID();
      await seedMembership(projectId, decider, 'member');
      await membershipStore.changeLocalRoles({
        spaceId: projectId,
        userId: decider,
        actorId: owner,
        localRoles: ['product-owner', 'business-analyst'],
      });
      const intent = await seedRun(decider, projectId, {
        rows: [
          { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
          { stageInstanceId: 'si-optional', stageId: 'optional', state: 'WAITING_FOR_HUMAN' },
        ],
        metaOver: { currentStage: 'optional', stageSkipping: 'enabled' },
      });
      const res = await recomposeReq(decider, projectId, intent.id, {
        composedGrid: { ...allExecute, analyze: 'SKIP' },
      });
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body).violations.join(' ')).toMatch(/analyze/);
    });

    it('still refuses a member who decides every stage when the grid drops a required one', async () => {
      const { owner, projectId } = await seedFenced();
      const decider = randomUUID();
      await seedMembership(projectId, decider, 'member');
      await membershipStore.changeLocalRoles({
        spaceId: projectId,
        userId: decider,
        actorId: owner,
        localRoles: ['product-owner', 'business-analyst'],
      });
      const intent = await seedRun(decider, projectId, {
        rows: [
          { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
          { stageInstanceId: 'si-optional', stageId: 'optional', state: 'WAITING_FOR_HUMAN' },
        ],
        metaOver: { currentStage: 'optional', stageSkipping: 'disabled' },
      });
      const res = await recomposeReq(decider, projectId, intent.id, {
        composedGrid: { ...allExecute, build: 'SKIP' },
      });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).code).toBe('stage_skipping_disabled');
      expect(orchestratorInvokes()).toHaveLength(0);
    });

    it('lets the member reshape a stage they decide while the run is parked on it', async () => {
      const { member, projectId } = await seedFenced();
      const intent = await seedRun(member, projectId, {
        rows: [
          { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
          { stageInstanceId: 'si-optional', stageId: 'optional', state: 'WAITING_FOR_HUMAN' },
        ],
        metaOver: { currentStage: 'optional' },
      });
      const res = await recomposeReq(member, projectId, intent.id, { composedGrid: allExecute });
      expect(res.statusCode).toBe(202);
    });

    it('lets the space owner reshape a run parked on a stage another role decides', async () => {
      const { owner, projectId } = await seedFenced();
      const intent = await seedRun(owner, projectId, {
        rows: [
          { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
          { stageInstanceId: 'si-build', stageId: 'build', state: 'WAITING_FOR_HUMAN' },
        ],
      });
      const res = await recomposeReq(owner, projectId, intent.id, { composedGrid: allExecute });
      expect(res.statusCode).toBe(202);
    });
  });

  it('replaces the projection, relaunches at the first not-yet-done stage, pins the grid', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedRecomposeFixtures();
    const intent = await seedRun(sub, projectId, {
      rows: [
        { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
        { stageInstanceId: 'si-optional', stageId: 'optional', state: 'WAITING_FOR_HUMAN' },
      ],
    });
    procStore.set(keyOf(`EXEC#${intent.id}`, 'CHECKPOINT'), {
      pk: `EXEC#${intent.id}`,
      sk: 'CHECKPOINT',
      checkpointId: 'stale-checkpoint',
    });
    const res = await recomposeReq(sub, projectId, intent.id, {
      composedGrid: { analyze: 'EXECUTE', optional: 'EXECUTE', build: 'SKIP' },
      scope: 'feature-lean',
    });
    expect(res.statusCode).toBe(202);
    const updated = JSON.parse(res.body);
    expect(updated.status).toBe('CREATED');
    expect(updated.scope).toBe('feature-lean');
    expect(updated.composedGrid).toEqual({
      analyze: 'EXECUTE',
      optional: 'EXECUTE',
      build: 'SKIP',
    });
    // Relaunched at the parked stage (the first not-yet-done one).
    const calls = orchestratorInvokes();
    const payload = JSON.parse(Buffer.from(calls.at(-1).args[0].input.Payload).toString());
    expect(payload).toMatchObject({ action: 'start', startAtStageId: 'optional' });
    // The parked instance was reset for its fresh attempt.
    const row = procStore.get(keyOf(`EXEC#${intent.id}`, 'STAGE#si-optional'));
    expect(row.state).toBe('PENDING');
    expect(procStore.has(keyOf(`EXEC#${intent.id}`, 'CHECKPOINT'))).toBe(false);
    // Audit trail carries the reshape.
    const events = [...procStore.values()].filter((i) => (i.sk || '').startsWith('EVENT#'));
    expect(events.map((e) => e.eventType)).toContain('v2.execution.recomposed');
  });

  it.each(['ownership race', 'storage failure'])(
    'stops recompose after a retirement %s',
    async (failure) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedRecomposeFixtures();
      const intent = await seedRun(sub, projectId, {
        metaOver: { orchestratorRunId: 'original-run' },
        rows: [
          { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
          { stageInstanceId: 'si-optional', stageId: 'optional', state: 'WAITING_FOR_HUMAN' },
        ],
      });
      const pk = `EXEC#${intent.id}`;
      seedGate(intent.id, 'keep-pending', { status: 'pending' });
      if (failure === 'ownership race') {
        archiveArtifactsSpy.mockImplementationOnce(async () => {
          procStore.get(keyOf(pk, 'META')).orchestratorRunId = 'concurrent-run';
          return [];
        });
      } else {
        ddbMock
          .on(UpdateCommand, {
            Key: { pk, sk: 'META' },
            ExpressionAttributeValues: { ':ifOrid': 'original-run' },
          })
          .rejects(new Error('storage unavailable'));
      }
      const result = await recomposeReq(sub, projectId, intent.id, {
        composedGrid: { analyze: 'EXECUTE', optional: 'EXECUTE', build: 'SKIP' },
      });
      expect(result.statusCode).toBe(failure === 'ownership race' ? 409 : 500);
      if (failure === 'ownership race')
        expect(JSON.parse(result.body).code).toBe('execution_changed');
      expect(procStore.get(keyOf(pk, 'HUMAN#keep-pending')).status).toBe('pending');
      expect(procStore.get(keyOf(pk, 'STAGE#si-optional'))).toMatchObject({
        state: 'WAITING_FOR_HUMAN',
        attempt: 0,
      });
      expect(procStore.get(keyOf(pk, 'META')).composedGrid).toBeFalsy();
      expect(agentcoreMock.commandCalls(StopRuntimeSessionCommand)).toHaveLength(0);
      expect(orchestratorInvokes()).toHaveLength(0);
    },
  );

  it('retires before archiving: a failed retirement leaves every artifact current', async () => {
    const log = vi
      .spyOn((await import('@aws-lambda-powertools/logger')).Logger.prototype, 'error')
      .mockImplementation(() => {});
    const recorder = recordGrantRetirement({ failWith: new Error('down') });
    try {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedRecomposeFixtures();
      const intent = await seedRun(sub, projectId, {
        rows: [
          { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
          { stageInstanceId: 'si-optional', stageId: 'optional', state: 'WAITING_FOR_HUMAN' },
        ],
        metaOver: { orchestratorRunId: 'run-1' },
      });
      const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
      const before = { ...procStore.get(metaKey) };
      const res = await recomposeReq(sub, projectId, intent.id, {
        composedGrid: { analyze: 'EXECUTE', optional: 'EXECUTE', build: 'SKIP' },
        scope: 'feature-lean',
      });
      expect(res.statusCode).toBe(503);
      expect(recorder.events).toEqual(['retire:recomposed']);
      expect(archiveArtifactsSpy).not.toHaveBeenCalled();
      expect(procStore.get(metaKey)).toEqual(before);
      expect(orchestratorInvokes()).toHaveLength(0);
    } finally {
      recorder.restore();
      log.mockRestore();
    }
  });

  it('retires again after stopping the old run, and stays recomposable if that write fails', async () => {
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    const log = vi
      .spyOn((await import('@aws-lambda-powertools/logger')).Logger.prototype, 'error')
      .mockImplementation(() => {});
    const recorder = recordGrantRetirement({ failWith: new Error('down'), failAt: [2] });
    try {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedRecomposeFixtures();
      const intent = await seedRun(sub, projectId, {
        rows: [
          { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
          { stageInstanceId: 'si-optional', stageId: 'optional', state: 'WAITING_FOR_HUMAN' },
        ],
        metaOver: { orchestratorRunId: 'run-1', environment: MANAGED_ENVIRONMENT_SNAPSHOT },
      });
      const grid = { analyze: 'EXECUTE', optional: 'EXECUTE', build: 'SKIP' };
      const res = await recomposeReq(sub, projectId, intent.id, {
        composedGrid: grid,
        scope: 'feature-lean',
      });
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body).code).toBe('grant_retirement_unavailable');
      expect(recorder.events.filter((e) => e === 'retire:recomposed')).toHaveLength(2);
      const stop = firstStopIndex(recorder.events);
      expect(stop).toBeGreaterThan(recorder.events.indexOf('retire:recomposed'));
      expect(recorder.events.lastIndexOf('retire:recomposed')).toBeGreaterThan(stop);
      const meta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
      expect(meta.status).toBe('WAITING');
      expect(meta.orchestratorRunId).toMatch(/^retired-/);
      expect(meta.composedGrid).toBeFalsy();
      expect(orchestratorInvokes()).toHaveLength(0);

      const retried = await recomposeReq(sub, projectId, intent.id, {
        composedGrid: grid,
        scope: 'feature-lean',
      });
      expect(retried.statusCode).toBe(202);
      expect(orchestratorInvokes()).toHaveLength(1);
    } finally {
      recorder.restore();
      log.mockRestore();
      delete process.env.AGENTCORE_RUNTIME_ARN;
    }
  });

  it('freezes the past: a stage that ran cannot flip to SKIP', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedRecomposeFixtures();
    const intent = await seedRun(sub, projectId, {
      rows: [{ stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' }],
    });
    const res = await recomposeReq(sub, projectId, intent.id, {
      composedGrid: { analyze: 'SKIP', optional: 'EXECUTE', build: 'EXECUTE' },
    });
    expect(res.statusCode).toBe(409);
    const body = JSON.parse(res.body);
    expect(body.violations.join(' ')).toMatch(/"analyze" already ran/);
  });

  it('freezes an already-skipped stage: un-skipping is rewind territory', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedRecomposeFixtures();
    const intent = await seedRun(sub, projectId, {
      status: 'FAILED',
      rows: [
        { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
        { stageInstanceId: 'si-optional', stageId: 'optional', state: 'SKIPPED' },
        { stageInstanceId: 'si-build', stageId: 'build', state: 'FAILED' },
      ],
    });
    const res = await recomposeReq(sub, projectId, intent.id, {
      composedGrid: { analyze: 'EXECUTE', optional: 'EXECUTE', build: 'EXECUTE' },
    });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).violations.join(' ')).toMatch(/rewind to it to un-skip/);
  });

  it('rejects a grid that STRICTLY starves a pending required input', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedRecomposeFixtures({ buildRequiresExtra: true });
    const intent = await seedRun(sub, projectId, {
      rows: [{ stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' }],
    });
    const res = await recomposeReq(sub, projectId, intent.id, {
      composedGrid: { analyze: 'EXECUTE', optional: 'SKIP', build: 'EXECUTE' },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).errors.map((e) => e.code)).toContain('starved_consume');
  });

  it('refuses recompose under autonomous construction and mid-RUN', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedRecomposeFixtures();
    const autonomous = await seedRun(sub, projectId, {
      metaOver: { constructionAutonomyMode: 'autonomous' },
    });
    const guard = await recomposeReq(sub, projectId, autonomous.id, {
      composedGrid: { analyze: 'EXECUTE', optional: 'SKIP', build: 'EXECUTE' },
    });
    expect(guard.statusCode).toBe(409);
    expect(JSON.parse(guard.body).code).toBe('autonomous_construction');

    const running = await seedRun(sub, projectId, { status: 'RUNNING' });
    const mid = await recomposeReq(sub, projectId, running.id, {
      composedGrid: { analyze: 'EXECUTE', optional: 'SKIP', build: 'EXECUTE' },
    });
    expect(mid.statusCode).toBe(409);
  });

  it('409s when the recomposed grid leaves nothing to run', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedRecomposeFixtures();
    const intent = await seedRun(sub, projectId, {
      status: 'FAILED',
      rows: [
        { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
        { stageInstanceId: 'si-optional', stageId: 'optional', state: 'SUCCEEDED' },
      ],
    });
    const res = await recomposeReq(sub, projectId, intent.id, {
      composedGrid: { analyze: 'EXECUTE', optional: 'EXECUTE', build: 'SKIP' },
    });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).error).toMatch(/Nothing left to run/);
  });

  it('the new grid absorbs a standing create-time skip of the same stage (overlay pruned on META)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedRecomposeFixtures();
    // The run was created with optional deselected (overlay) — its SKIPPED
    // row exists; the recomposed grid now expresses the same exclusion.
    const intent = await seedRun(sub, projectId, {
      rows: [
        { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
        { stageInstanceId: 'si-optional', stageId: 'optional', state: 'SKIPPED' },
        { stageInstanceId: 'si-build', stageId: 'build', state: 'WAITING_FOR_HUMAN' },
      ],
      metaOver: { skipStageIds: ['optional'], stageSkipping: 'enabled' },
    });
    const res = await recomposeReq(sub, projectId, intent.id, {
      composedGrid: { analyze: 'EXECUTE', optional: 'SKIP', build: 'EXECUTE' },
    });
    expect(res.statusCode).toBe(202);
    const updated = JSON.parse(res.body);
    // The overlay entry is absorbed by the grid — META never pins a skip the
    // grid already excludes (the resolver would reject the combination).
    expect(updated.skipStageIds).toBeNull();
    expect(updated.composedGrid).toEqual({
      analyze: 'EXECUTE',
      optional: 'SKIP',
      build: 'EXECUTE',
    });
    // Relaunched at the parked stage.
    const calls = orchestratorInvokes();
    const payload = JSON.parse(Buffer.from(calls.at(-1).args[0].input.Payload).toString());
    expect(payload).toMatchObject({ action: 'start', startAtStageId: 'build' });
  });

  it('in-flight compose dispatches with the frozen grid + live progress', async () => {
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    try {
      agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
        response: { transformToString: async () => JSON.stringify({ ok: true }) },
      });
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedRecomposeFixtures();
      const intent = await seedRun(sub, projectId, {
        rows: [
          { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' },
          { stageInstanceId: 'si-optional', stageId: 'optional', state: 'SKIPPED' },
        ],
      });
      const res = await handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intent.id}/compose`,
        pathParameters: { projectId, intentId: intent.id },
        body: JSON.stringify({ mode: 'inflight', instructions: 'trim the tail' }),
        ...claims(sub),
      });
      expect(res.statusCode).toBe(202);
      expect(JSON.parse(res.body).mode).toBe('inflight');
      const call = agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)[0].args[0].input;
      const payload = JSON.parse(Buffer.from(call.payload).toString());
      expect(payload).toMatchObject({
        command: 'compose-plan-start',
        mode: 'inflight',
        frozenGrid: { analyze: 'EXECUTE', optional: 'SKIP' },
      });
      expect(payload.progressContext).toContain('analyze: SUCCEEDED');
    } finally {
      delete process.env.AGENTCORE_RUNTIME_ARN;
    }
  });

  describe('in-flight compose frozen grid', () => {
    const inflightCompose = async ({ rows, metaOver }) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedRecomposeFixtures();
      const intent = await seedRun(sub, projectId, { rows, metaOver });
      const res = await handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intent.id}/compose`,
        pathParameters: { projectId, intentId: intent.id },
        body: JSON.stringify({ mode: 'inflight' }),
        ...claims(sub),
      });
      const calls = agentcoreMock.commandCalls(InvokeAgentRuntimeCommand);
      const payload = calls.length
        ? JSON.parse(Buffer.from(calls[0].args[0].input.payload).toString())
        : null;
      return { res, payload, intent };
    };
    const analyzeRan = { stageInstanceId: 'si-analyze', stageId: 'analyze', state: 'SUCCEEDED' };

    beforeEach(() => {
      process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
      agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
        response: { transformToString: async () => JSON.stringify({ ok: true }) },
      });
    });
    afterEach(() => {
      delete process.env.AGENTCORE_RUNTIME_ARN;
    });

    it('leaves a stage whose row has not run yet free to flip', async () => {
      // A reset leaves a PENDING row behind; POST /recompose lets the grid
      // drop that stage, so the composer must not see it pinned SKIP.
      const { res, payload } = await inflightCompose({
        rows: [
          analyzeRan,
          { stageInstanceId: 'si-optional', stageId: 'optional', state: 'PENDING' },
        ],
      });
      expect(res.statusCode).toBe(202);
      expect(payload.frozenGrid).toEqual({ analyze: 'EXECUTE' });
      expect(payload.progressContext).toContain('optional: PENDING');
    });

    it.each([
      ['has no row yet', []],
      [
        'has a PENDING row (a reset)',
        [{ stageInstanceId: 'si-build', stageId: 'build', state: 'PENDING' }],
      ],
    ])(
      'pins a pending required stage that %s when stage skipping is off',
      async (_label, buildRows) => {
        const { res, payload } = await inflightCompose({
          rows: [analyzeRan, ...buildRows],
          metaOver: { stageSkipping: 'disabled' },
        });
        expect(res.statusCode).toBe(202);
        // build is required: pinned. optional is CONDITIONAL: left to the
        // composer, as POST /recompose allows dropping it.
        expect(payload.frozenGrid).toEqual({ analyze: 'EXECUTE', build: 'EXECUTE' });
        expect(payload.requiredStageIds).toEqual(['build']);
        expect(payload.progressContext).toContain('build: required, keep EXECUTE');
        expect(payload.progressContext).toContain('Stage skipping is off for this intent');
      },
    );

    it('does not pin required stages when stage skipping is enabled', async () => {
      const { res, payload } = await inflightCompose({
        rows: [analyzeRan],
        metaOver: { stageSkipping: 'enabled' },
      });
      expect(res.statusCode).toBe(202);
      expect(payload.frozenGrid).toEqual({ analyze: 'EXECUTE' });
      expect(payload).not.toHaveProperty('requiredStageIds');
      expect(payload.progressContext).not.toContain('required');
    });

    it('answers 409 without composing when the plan cannot be resolved', async () => {
      const { res, payload, intent } = await inflightCompose({
        rows: [analyzeRan],
        metaOver: { stageSkipping: 'disabled', workflowVersion: 999 },
      });
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body).error).toBe('Execution plan cannot be resolved');
      expect(payload).toBeNull();
      const composes = [...procStore.keys()].filter(
        (k) => k.includes(`EXEC#${intent.id}`) && k.includes('COMPOSE#'),
      );
      expect(composes).toEqual([]);
    });
  });

  it('in-flight compose refuses a DRAFT and an autonomous run', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedRecomposeFixtures();
    const draft = JSON.parse(
      (await createIntent(sub, projectId, { title: 'I', prompt: 'X', scope: 'feature' })).body,
    );
    const onDraft = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${draft.id}/compose`,
      pathParameters: { projectId, intentId: draft.id },
      body: JSON.stringify({ mode: 'inflight' }),
      ...claims(sub),
    });
    expect(onDraft.statusCode).toBe(409);

    const autonomous = await seedRun(sub, projectId, {
      metaOver: { constructionAutonomyMode: 'autonomous' },
    });
    const guarded = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${autonomous.id}/compose`,
      pathParameters: { projectId, intentId: autonomous.id },
      body: JSON.stringify({ mode: 'inflight' }),
      ...claims(sub),
    });
    expect(guarded.statusCode).toBe(409);
    expect(JSON.parse(guarded.body).code).toBe('autonomous_construction');
  });
});

describe('POST /start', () => {
  const start = (sub, projectId, intentId) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/start`,
      pathParameters: { projectId, intentId },
      body: JSON.stringify({ agentCli: 'kiro' }),
      ...claims(sub),
    });

  const setProjectMcp = (projectId, servers) =>
    g
      .V()
      .has('Project', 'id', projectId)
      .property(gremlin.process.cardinality.single, 'custom_mcp_servers', JSON.stringify(servers))
      .next();

  it.each([
    ['DRAFT', 'global'],
    ['DRAFT', 'project'],
    ['FAILED', 'global'],
    ['FAILED', 'project'],
  ])('blocks %s launch with %s HTTP settings before any runtime starts', async (status, tier) => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const servers = { tool: { type: 'http', url: 'http://legacy.example/mcp?token=private' } };
    if (tier === 'global') {
      ssmMock.on(GetParameterCommand, { Name: '/collab/dev/custom-mcp-servers' }).resolves({
        Parameter: { Value: JSON.stringify(servers) },
      });
    } else {
      await setProjectMcp(projectId, servers);
    }
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, status);
    const key = keyOf(`EXEC#${intent.id}`, 'META');
    const before = { ...procStore.get(key) };

    const res = await start(sub, projectId, intent.id);

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'mcp_config_error' });
    expect(JSON.parse(res.body).error).toContain(`${tier} MCP`);
    expect(JSON.parse(res.body).error).toContain('https://');
    expect(JSON.parse(res.body).error).toContain(
      tier === 'global' ? 'Platform Admin settings' : 'Space Settings',
    );
    expect(res.body).not.toContain('private');
    expect(procStore.get(key)).toEqual(before);
    expect(orchestratorInvokes()).toHaveLength(0);
    expect(agentcoreMock.calls()).toHaveLength(0);
  });

  it.each(['DRAFT', 'FAILED'])(
    'saves corrected settings and starts the same %s intent with a repaired snapshot',
    async (status) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      await setProjectMcp(projectId, { tool: { type: 'http', url: 'http://legacy.example/mcp' } });
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      setStatus(intent.id, status);
      expect((await start(sub, projectId, intent.id)).statusCode).toBe(400);

      const corrected = { tool: { type: 'http', url: 'https://legacy.example/mcp' } };
      const { handler: projectsHandler } = await import('../../projects/index.js');
      const saved = await projectsHandler({
        httpMethod: 'PUT',
        path: `/projects/${projectId}/custom-mcp-servers`,
        pathParameters: { projectId },
        body: JSON.stringify({ customMcpServers: JSON.stringify(corrected) }),
        ...claims(sub),
      });
      expect(saved.statusCode).toBe(200);
      // The settings save alone has not rewritten the snapshot.
      expect(
        procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).mcpServersByTier.project.tool.url,
      ).toBe('http://legacy.example/mcp');
      expect((await start(sub, projectId, intent.id)).statusCode).toBe(202);
      expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).mcpServersByTier).toEqual({
        global: {},
        project: corrected,
      });
      expect(orchestratorInvokes()).toHaveLength(1);
    },
  );

  it('repairs legacy snapshots after all servers are removed without reviving the old map', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    Object.assign(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')), {
      status: 'FAILED',
      mcpServersByTier: null,
      customMcpServers: { tool: { type: 'http', url: 'http://legacy.example/mcp' } },
    });

    expect((await start(sub, projectId, intent.id)).statusCode).toBe(202);
    const meta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
    expect(meta.mcpServersByTier).toEqual({ global: {}, project: {} });
    expect(meta.customMcpServers).toBeUndefined();
  });

  describe('with runtime_mcp_credentials = gateway_only', () => {
    beforeEach(() => vi.stubEnv('RUNTIME_MCP_CREDENTIALS', 'gateway_only'));
    afterEach(() => vi.stubEnv('RUNTIME_MCP_CREDENTIALS', ''));

    it.each(['DRAFT', 'FAILED'])(
      'refuses a %s launch whose servers are still configured, before any runtime starts',
      async (status) => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        await setProjectMcp(projectId, {
          wiki: { type: 'http', url: 'https://wiki.example/mcp', headers: { A: '${WIKI_KEY}' } },
        });
        const intent = JSON.parse((await createIntent(sub, projectId)).body);
        setStatus(intent.id, status);
        const key = keyOf(`EXEC#${intent.id}`, 'META');
        const before = { ...procStore.get(key) };

        const res = await start(sub, projectId, intent.id);

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body)).toMatchObject({ code: 'runtime_mcp_gateway_only' });
        expect(JSON.parse(res.body).error).toContain('mcp_gateway_custom_targets');
        expect(procStore.get(key)).toEqual(before);
        expect(orchestratorInvokes()).toHaveLength(0);
        expect(agentcoreMock.calls()).toHaveLength(0);
      },
    );

    it('re-reads a valid pinned snapshot and starts once the servers are removed', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      await setProjectMcp(projectId, { tool: { command: 'npx' } });
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      setStatus(intent.id, 'FAILED');
      expect((await start(sub, projectId, intent.id)).statusCode).toBe(400);

      await setProjectMcp(projectId, {});
      expect((await start(sub, projectId, intent.id)).statusCode).toBe(202);
      expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).mcpServersByTier).toEqual({
        global: {},
        project: {},
      });
      expect(orchestratorInvokes()).toHaveLength(1);
    });

    it('starts an intent without custom MCP servers unchanged', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      expect((await start(sub, projectId, intent.id)).statusCode).toBe(202);
    });
  });

  it('keeps a valid snapshot on retry even if settings have since changed', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const pinned = { tool: { type: 'http', url: 'https://original.example/mcp' } };
    await setProjectMcp(projectId, pinned);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, 'FAILED');
    await setProjectMcp(projectId, { other: { type: 'http', url: 'https://new.example/mcp' } });

    expect((await start(sub, projectId, intent.id)).statusCode).toBe(202);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).mcpServersByTier.project).toEqual(
      pinned,
    );
  });

  it.each(['unavailable', 'malformed'])(
    'does not erase a snapshot when global settings are %s',
    async (failure) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      const key = keyOf(`EXEC#${intent.id}`, 'META');
      const before = { ...procStore.get(key) };
      const read = ssmMock.on(GetParameterCommand, { Name: '/collab/dev/custom-mcp-servers' });
      if (failure === 'unavailable') read.rejects(new Error('AccessDenied'));
      else read.resolves({ Parameter: { Value: '{invalid-secret' } });

      const res = await start(sub, projectId, intent.id);
      expect(res.statusCode).toBe(failure === 'unavailable' ? 503 : 400);
      expect(res.body).not.toContain('invalid-secret');
      expect(res.body).not.toContain('https://');
      expect(procStore.get(key)).toEqual(before);
      expect(orchestratorInvokes()).toHaveLength(0);
      expect(agentcoreMock.calls()).toHaveLength(0);
    },
  );

  it('requires an explicit CLI for a fresh DRAFT', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: '{}',
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).code).toBe('agent_cli_required');
  });

  it('rejects a CLI the platform admin disabled without mutating the DRAFT', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const key = keyOf(`EXEC#${intent.id}`, 'META');
    const before = { ...procStore.get(key) };
    ssmMock
      .on(GetParameterCommand, { Name: '/collab/dev/disabled-clis' })
      .resolves({ Parameter: { Value: '["kiro"]' } });

    const res = await start(sub, projectId, intent.id);

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).code).toBe('agent_cli_disabled');
    expect(procStore.get(key)).toEqual(before);
    expect(orchestratorInvokes()).toHaveLength(0);
  });

  it('returns typed SOURCE_CONTROL_NOT_READY before mutating intent state', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    sourceControlValidationResponse = {
      ready: false,
      repositories: [
        {
          provider: 'github',
          repo: 'owner/repo',
          authType: null,
          ready: false,
          code: 'UNBOUND',
          reason: 'Source control setup is required',
        },
      ],
    };
    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ agentCli: 'kiro' }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({
      code: 'SOURCE_CONTROL_NOT_READY',
      repositories: [expect.objectContaining({ repo: 'owner/repo', code: 'UNBOUND' })],
    });
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).status).toBe('DRAFT');
    expect(orchestratorInvokes()).toHaveLength(0);
  });

  it('starts repository-free projects without source-control validation', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    await g.V().has('Project', 'id', projectId).outE('HAS_REPO').drop().next();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    expect(intent.repos).toEqual([]);
    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ agentCli: 'kiro' }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(202);
    expect(orchestratorInvokes()).toHaveLength(1);
  });

  it('flips DRAFT → CREATED and invokes the orchestrator', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ agentCli: 'kiro' }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body)).toMatchObject({
      status: 'CREATED',
      agentCli: 'kiro',
      credentialSource: 'platform',
    });
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).credentialBinding).toEqual({
      provider: 'kiro',
      source: 'platform',
    });
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).agentSandbox.enabled).toBe(false);
    const calls = orchestratorInvokes();
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(Buffer.from(calls[0].args[0].input.Payload).toString());
    expect(payload).toMatchObject({ action: 'start', intentId: intent.id });
    // The durable execution name must satisfy the service's 64-char cap
    // (field incident: intent-<uuid>-<uuid> was 80 chars and every Start
    // failed API validation) while staying unique per launch.
    const durableName = calls[0].args[0].input.DurableExecutionName;
    expect(durableName).toMatch(new RegExp(`^intent-${intent.id}-[0-9a-f]{16}$`));
    expect(durableName.length).toBeLessThanOrEqual(64);
  });

  it('captures the platform sandbox at first start and retains it across restart', async () => {
    agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
      response: {
        transformToString: async () => JSON.stringify({ ok: true, sandboxEnforcement: true }),
      },
    });
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    procStore.get(metaKey).environment = {
      runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/managed',
      runtimeEndpoint: 'revision_r_1',
    };
    const settingsKey = keyOf('SETTINGS#SANDBOX', 'CURRENT');
    const settings = {
      network: { strictAllowlist: true, allowedDomains: ['example.com'], deniedDomains: [] },
      filesystem: { disabled: true, allowWrite: [], denyRead: [], denyWrite: [] },
    };
    procStore.set(settingsKey, { enabled: true, applied: { version: 9, settings } });
    const request = {
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ agentCli: 'kiro', agentSandbox: { enabled: false } }),
      ...claims(sub),
    };
    expect((await handler(request)).statusCode).toBe(202);
    const pinned = { enabled: true, version: 9, settings };
    expect(procStore.get(metaKey).agentSandbox).toEqual(pinned);
    procStore.set(settingsKey, { enabled: false, applied: null });
    procStore.set(metaKey, { ...procStore.get(metaKey), status: 'FAILED' });
    expect((await handler(request)).statusCode).toBe(202);
    expect(procStore.get(metaKey).agentSandbox).toEqual(pinned);
  });

  it('rejects an enabled-policy start on an older published runtime before changing the intent', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).environment = {
      runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/managed',
      runtimeEndpoint: 'revision_r_1',
    };
    procStore.set(keyOf('SETTINGS#SANDBOX', 'CURRENT'), {
      enabled: true,
      applied: { version: 1, settings: {} },
    });
    agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
      response: {
        transformToString: async () =>
          JSON.stringify({ ok: true, agentAuthProtocol: 2, agentAuthModes: ['keys'] }),
      },
    });
    const result = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ agentCli: 'kiro' }),
      ...claims(sub),
    });
    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body)).toMatchObject({ code: 'AGENT_SANDBOX_RUNTIME_UNSUPPORTED' });
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).status).toBe('DRAFT');
    expect(orchestratorInvokes()).toHaveLength(0);
    expect(agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)).toHaveLength(1);
    expect(agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)[0].args[0].input).toMatchObject({
      agentRuntimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/managed',
      qualifier: 'revision_r_1',
    });
  });

  it('rolls back to DRAFT when the orchestrator invoke fails, so start can be retried', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const member = `u-${randomUUID()}`;
    await seedMembership(projectId, member, 'member');
    // Hand-off throws (e.g. unqualified-ARN / transient invoke error).
    lambdaMock
      .on(InvokeCommand, { FunctionName: 'orchestrator-test' })
      .rejectsOnce(new Error('invoke failed'));
    const failed = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ agentCli: 'kiro' }),
      ...claims(member),
    });
    expect(failed.statusCode).toBe(500);
    // Intent must be back to DRAFT, not stranded in CREATED.
    const after = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/${intent.id}`,
          pathParameters: { projectId, intentId: intent.id },
          ...claims(sub),
        })
      ).body,
    );
    expect(after.intent.status).toBe('DRAFT');
    expect(after.intent.agentCli).toBeNull();
    expect(after.intent.credentialSource).toBeNull();
    expect(after.intent.draftCreatorId).toBe(sub);
    // Retry now succeeds (invoke mock is back to resolving).
    const retry = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ agentCli: 'kiro' }),
      ...claims(sub),
    });
    expect(retry.statusCode).toBe(202);
    expect(JSON.parse(retry.body).status).toBe('CREATED');
  });

  it('outer catch logs the exception and request context, not a static string', async () => {
    // Regression test for the diagnostic contract of the top-level handler
    // catch. The 500 body must stay generic (public contract), but the logged
    // payload must carry the actual Error's message/name/code/stack plus
    // API-Gateway request context so operators can trace which path failed.
    // Powertools serializes the Error into a structured `error` field and
    // merges extra attributes at the top level. A later refactor that drops
    // this shape must fail here.
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);

    // Force the outer catch by making the orchestrator invoke throw with a
    // distinctive error we can assert on.
    class OrchestratorInvokeError extends Error {
      constructor() {
        super('invoke failed — orchestrator handoff blew up');
        this.name = 'OrchestratorInvokeError';
        this.code = 'ORCHESTRATOR_HANDOFF_FAILED';
      }
    }
    lambdaMock
      .on(InvokeCommand, { FunctionName: 'orchestrator-test' })
      .rejectsOnce(new OrchestratorInvokeError());

    // Powertools Logger writes to process.stdout — capture it.
    const stdoutLines = [];
    const captureStream = (chunk) => {
      stdoutLines.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    };
    // Powertools routes INFO to stdout and WARN/ERROR to stderr — capture both.
    vi.spyOn(process.stdout, 'write').mockImplementation(captureStream);
    vi.spyOn(process.stderr, 'write').mockImplementation(captureStream);
    try {
      const res = await handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intent.id}/start`,
        resource: '/projects/{projectId}/intents/{intentId}/start',
        pathParameters: { projectId, intentId: intent.id },
        body: JSON.stringify({ agentCli: 'kiro' }),
        ...claims(sub),
      });
      // Public 500 contract is unchanged.
      expect(res.statusCode).toBe(500);
      expect(JSON.parse(res.body)).toEqual({ error: 'Internal server error' });

      // Diagnostic payload must reach the structured logger.
      const logged = stdoutLines
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .find((o) => o && o.level === 'ERROR' && o.message === 'intents handler error');
      expect(logged, 'expected logger.error with the diagnostic tag').toBeDefined();
      // Request context is merged at the top level.
      expect(logged).toEqual(
        expect.objectContaining({
          code: 'ORCHESTRATOR_HANDOFF_FAILED',
          resource: '/projects/{projectId}/intents/{intentId}/start',
          httpMethod: 'POST',
          projectId,
          intentId: intent.id,
        }),
      );
      // The Error is serialized under the structured `error` field.
      expect(logged.error).toEqual(
        expect.objectContaining({
          message: 'invoke failed — orchestrator handoff blew up',
          name: 'OrchestratorInvokeError',
        }),
      );
      expect(typeof logged.error.stack).toBe('string');
      expect(logged.error.stack).toContain('OrchestratorInvokeError');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('pins the starter personal credential over space and platform', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    credentialMetadataHandler = () => ({
      ok: true,
      bindings: {
        bedrock: { provider: 'bedrock', source: 'platform' },
        kiro: { provider: 'kiro', source: 'user', userId: sub },
      },
    });
    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ agentCli: 'kiro' }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).credentialSource).toBe('user');
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).credentialBinding).toEqual({
      provider: 'kiro',
      source: 'user',
      userId: sub,
    });
  });

  it('falls back to a space credential when the personal credential was cleared before start', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    credentialMetadataHandler = () => ({
      ok: true,
      bindings: {
        bedrock: { provider: 'bedrock', source: 'platform' },
        kiro: { provider: 'kiro', source: 'space' },
      },
    });

    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ agentCli: 'kiro' }),
      ...claims(sub),
    });

    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).credentialSource).toBe('space');
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).credentialBinding).toEqual({
      provider: 'kiro',
      source: 'space',
    });
  });

  it('blocks a draft start after its only credential was cleared', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    credentialMetadataHandler = () => ({
      ok: true,
      bindings: { bedrock: null, kiro: null },
    });

    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ agentCli: 'kiro' }),
      ...claims(sub),
    });

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({
      code: 'agent_credential_required',
      provider: 'kiro',
    });
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).status).toBe('DRAFT');
    expect(orchestratorInvokes()).toHaveLength(0);
  });

  const setStatus = (intentId, status) => {
    const k = keyOf(`EXEC#${intentId}`, 'META');
    procStore.set(k, { ...procStore.get(k), status });
  };

  it.each(['RUNNING', 'WAITING', 'SUCCEEDED', 'CANCELLED'])(
    'refuses to start an intent that is %s',
    async (status) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      setStatus(intent.id, status);
      const res = await handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intent.id}/start`,
        pathParameters: { projectId, intentId: intent.id },
        ...claims(sub),
      });
      expect(res.statusCode).toBe(409);
    },
  );

  it.each(['FAILED', 'CREATED'])(
    'restarts a %s intent (re-enters the pipeline, clears its failure)',
    async (status) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      // Simulate a stranded/failed prior run.
      const k = keyOf(`EXEC#${intent.id}`, 'META');
      procStore.set(k, {
        ...procStore.get(k),
        status,
        failureReason: 'boom',
        failure: { code: 'credential_unavailable', message: 'Old failure.' },
      });
      const res = await handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intent.id}/start`,
        pathParameters: { projectId, intentId: intent.id },
        ...claims(sub),
      });
      expect(res.statusCode).toBe(202);
      expect(JSON.parse(res.body).status).toBe('CREATED');
      // Orchestrator was (re-)invoked.
      expect(orchestratorInvokes()).toHaveLength(1);
      expect(procStore.get(k)).toMatchObject({
        failureReason: null,
        failure: null,
      });
    },
  );
});

describe('realtime-token', () => {
  it('does not log the configured SSM parameter path when the realtime secret is empty', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const paramName = '/private-deployment/realtime-signing-secret';
    vi.stubEnv('REALTIME_DOC_SECRET', '');
    vi.stubEnv('REALTIME_SECRET_PARAM', paramName);
    ssmMock.on(GetParameterCommand, { Name: paramName }).resolves({ Parameter: { Value: '' } });
    // Powertools Logger writes to process.stdout — capture it instead of console.error.
    const stdoutLines = [];
    const captureStream = (chunk) => {
      stdoutLines.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    };
    // Powertools routes INFO to stdout and WARN/ERROR to stderr — capture both.
    vi.spyOn(process.stdout, 'write').mockImplementation(captureStream);
    vi.spyOn(process.stderr, 'write').mockImplementation(captureStream);
    try {
      const res = await handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intent.id}/realtime-token`,
        pathParameters: { projectId, intentId: intent.id },
        ...claims(sub),
      });
      expect(res.statusCode).toBe(500);
      expect(JSON.parse(res.body)).toEqual({ error: 'Internal server error' });
      const errorLine = stdoutLines
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .find((o) => o && o.level === 'ERROR' && o.message === 'intents handler error');
      expect(errorLine).toBeDefined();
      expect(errorLine.error?.message).toBe('Realtime secret SSM parameter is empty');
      // Security contract: the secret SSM parameter path must never reach the logs.
      expect(stdoutLines.join('')).not.toContain(paramName);
    } finally {
      vi.restoreAllMocks();
      vi.stubEnv('REALTIME_DOC_SECRET', 'test-secret');
      vi.stubEnv('REALTIME_SECRET_PARAM', undefined);
    }
  });

  it('mints an intent + project scope token for a member', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/realtime-token`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    const { scopes, token } = JSON.parse(res.body);
    expect(scopes).toContain(`intent:${intent.id}`);
    expect(scopes).toContain(`project:${projectId}`);
    expect(typeof token).toBe('string');
  });
});

describe('route dispatch and request lifetime', () => {
  it.each(['resolve', 'reject'])(
    'keeps the graph connection open until the route read settles (%s)',
    async (outcome) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      const readStarted = Promise.withResolvers();
      const readResult = Promise.withResolvers();
      const close = vi.spyOn(gremlin.driver.DriverRemoteConnection.prototype, 'close');
      ddbMock.on(GetCommand, { Key: { pk: `EXEC#${intent.id}`, sk: 'META' } }).callsFake(() => {
        readStarted.resolve();
        return readResult.promise;
      });
      const pending = handler({
        httpMethod: 'GET',
        path: `/projects/${projectId}/intents/${intent.id}/graph`,
        pathParameters: { projectId, intentId: intent.id },
        ...claims(sub),
      });
      try {
        await readStarted.promise;
        expect(close).not.toHaveBeenCalled();
        if (outcome === 'reject') {
          readResult.reject(new Error('route read failed'));
        } else {
          readResult.resolve({ Item: procStore.get(keyOf(`EXEC#${intent.id}`, 'META')) });
        }
        const res = await pending;
        expect(res.statusCode).toBe(outcome === 'reject' ? 500 : 200);
        if (outcome === 'reject') {
          expect(JSON.parse(res.body)).toEqual({ error: 'Internal server error' });
        }
        expect(close).toHaveBeenCalledTimes(1);
      } finally {
        readResult.resolve({});
        await pending.catch(() => {});
        close.mockRestore();
      }
    },
  );

  it.each(['graph', 'audit', 'outputs'])(
    'keeps edit-state preflight ahead of the %s read',
    async (route) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      const res = await handler({
        httpMethod: 'GET',
        path: `/projects/${projectId}/intents/${intent.id}/${route}`,
        pathParameters: { projectId, intentId: intent.id },
        queryStringParameters: { editState: 'draft' },
        ...claims(sub),
      });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ draftRevision: 0, status: 'DRAFT' });
    },
  );
});

describe('GET list + detail', () => {
  it('lists project intents and returns assembled detail', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);

    const list = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents`,
      pathParameters: { projectId },
      ...claims(sub),
    });
    expect(list.statusCode).toBe(200);
    expect(JSON.parse(list.body)).toHaveLength(1);

    const detail = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });
    expect(detail.statusCode).toBe(200);
    const dto = JSON.parse(detail.body);
    expect(dto.intent.id).toBe(intent.id);
    expect(dto.stages).toEqual([]);
    expect(dto.artifacts).toEqual([]);
  });

  describe('paged list (paged=1)', () => {
    // META rows as the store indexes them. Every row shares one startedAt so
    // page boundaries fall between equal timestamps (ties break on the id).
    const seedMetas = (projectId, count, status = 'SUCCEEDED') => {
      const ids = [];
      for (let i = 0; i < count; i++) {
        const id = `${status.toLowerCase()}-${String(i).padStart(3, '0')}-${randomUUID()}`;
        ids.push(id);
        procStore.set(keyOf(`EXEC#${id}`, 'META'), {
          pk: `EXEC#${id}`,
          sk: 'META',
          executionId: id,
          intentId: id,
          projectId,
          status,
          title: `Intent ${i}`,
          startedAt: '2026-11-01T00:00:00.000Z',
          GSI1PK: `PROJECT#${projectId}`,
          GSI1SK: `STATUS#${status}#STARTED#2026-11-01T00:00:00.000Z#EXEC#${id}`,
        });
      }
      return ids;
    };
    const listPage = (sub, projectId, query) =>
      handler({
        httpMethod: 'GET',
        path: `/projects/${projectId}/intents`,
        pathParameters: { projectId },
        queryStringParameters: query,
        ...claims(sub),
      });
    const readAllPages = async (sub, projectId, query = {}) => {
      const pages = [];
      let nextToken;
      do {
        const res = await listPage(sub, projectId, {
          ...query,
          paged: '1',
          ...(nextToken ? { nextToken } : {}),
        });
        expect(res.statusCode).toBe(200);
        const body = JSON.parse(res.body);
        pages.push(body.items);
        nextToken = body.nextToken;
      } while (nextToken && pages.length < 10);
      return pages;
    };

    it('filters source matches within the latest 200 across statuses and returns compact summaries', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const source = { bindingId: 'b1', resourceType: 'issue', resourceId: 'PROJ-1' };
      // Old SUCCEEDED rows sort before DRAFT in GSI1, but must not consume
      // the recent window. The first 193 new rows do not match this issue.
      const old = seedMetas(projectId, 205);
      for (const id of old) procStore.get(keyOf(`EXEC#${id}`, 'META')).source = source;
      const drafts = seedMetas(projectId, 193, 'DRAFT');
      for (const id of drafts) {
        const meta = procStore.get(keyOf(`EXEC#${id}`, 'META'));
        meta.startedAt = '2026-12-09T00:00:00.000Z';
        meta.GSI1SK = `STATUS#DRAFT#STARTED#${meta.startedAt}#EXEC#${id}`;
      }
      const matches = [];
      for (const status of [
        'DRAFT',
        'CREATED',
        'RUNNING',
        'WAITING',
        'SUCCEEDED',
        'FAILED',
        'CANCELLED',
      ]) {
        const [id] = seedMetas(projectId, 1, status);
        const meta = procStore.get(keyOf(`EXEC#${id}`, 'META'));
        Object.assign(meta, {
          source,
          startedAt: '2026-12-10T00:00:00.000Z',
          GSI1SK: `STATUS#${status}#STARTED#2026-12-10T00:00:00.000Z#EXEC#${id}`,
          prompt: 'A large private prompt',
          resumeRequired: { humanTaskId: 'h1', answeredAt: 'T', callbackId: 'private-callback' },
        });
        if (!['FAILED', 'CANCELLED'].includes(status)) matches.push(id);
      }
      // Differently bound issues, other resource types and other issue IDs
      // inside the window must also be excluded.
      for (const [i, changed] of [
        { bindingId: 'other' },
        { resourceType: 'pull-request' },
        { resourceId: 'PROJ-2' },
      ].entries()) {
        procStore.get(keyOf(`EXEC#${drafts[i]}`, 'META')).source = { ...source, ...changed };
      }
      const query = {
        sourceBindingId: 'b1',
        sourceResourceType: 'issue',
        sourceResourceId: 'PROJ-1',
      };
      const res = await listPage(sub, projectId, query);
      expect(res.statusCode).toBe(200);
      const result = JSON.parse(res.body);
      expect(result.complete).toBe(true);
      expect(result.items.map((item) => item.id).toSorted()).toEqual(matches.toSorted());
      for (const item of result.items) {
        expect(item).not.toHaveProperty('prompt');
        expect(item).not.toHaveProperty('attachments');
        expect(item.resumeRequired).toEqual({ humanTaskId: 'h1', answeredAt: 'T' });
      }
      const outsider = await listPage(`outsider-${randomUUID()}`, projectId, query);
      expect(outsider.statusCode).toBe(403);
      for (const invalid of [
        { sourceBindingId: 'b1' },
        { ...query, sourceResourceId: '' },
        { ...query, sourceResourceType: ' ' },
      ]) {
        expect((await listPage(sub, projectId, invalid)).statusCode).toBe(400);
      }
    });

    it('returns known source matches when a later database page fails', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const source = { bindingId: 'b1', resourceType: 'issue', resourceId: 'PROJ-1' };
      ddbMock.on(QueryCommand, { IndexName: 'GSI1' }).callsFake((input) => {
        if (input.ExpressionAttributeValues[':sk'] !== 'STATUS#RUNNING#') return { Items: [] };
        if (input.ExclusiveStartKey) throw new Error('Second page unavailable');
        return {
          Items: [{ intentId: 'known', executionId: 'known', status: 'RUNNING', source }],
          LastEvaluatedKey: { pk: 'EXEC#known', sk: 'META' },
        };
      });
      const res = await listPage(sub, projectId, {
        sourceBindingId: 'b1',
        sourceResourceType: 'issue',
        sourceResourceId: 'PROJ-1',
      });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({
        items: [{ id: 'known', status: 'RUNNING' }],
        complete: false,
      });
    });

    it('reaches every intent past the first 100, a bounded page at a time', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const ids = [...seedMetas(projectId, 61), ...seedMetas(projectId, 40, 'FAILED')];

      const pages = await readAllPages(sub, projectId);
      expect(pages.map((p) => p.length)).toEqual([50, 50, 1]);
      const listed = pages.flat().map((i) => i.id);
      expect(new Set(listed).size).toBe(101);
      expect(listed.toSorted()).toEqual(ids.toSorted());

      // A client deployed before the paged contract still gets the bare array.
      const legacy = await listPage(sub, projectId, undefined);
      expect(JSON.parse(legacy.body)).toHaveLength(100);
    });

    it('pages within a status filter', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedMetas(projectId, 3);
      const failed = seedMetas(projectId, 51, 'FAILED');
      const pages = await readAllPages(sub, projectId, { status: 'FAILED' });
      expect(pages.map((p) => p.length)).toEqual([50, 1]);
      expect(
        pages
          .flat()
          .map((i) => i.id)
          .toSorted(),
      ).toEqual(failed.toSorted());
    });

    it('returns an empty page with no token for a Space without intents', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const res = await listPage(sub, projectId, { paged: '1' });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ items: [], nextToken: null });
    });

    it('refuses a malformed token or one from another Space or status', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const otherProjectId = await seedV2Project(sub);
      seedMetas(projectId, 51);
      seedMetas(otherProjectId, 51);
      const firstPage = async (pid, query = {}) =>
        JSON.parse((await listPage(sub, pid, { ...query, paged: '1' })).body).nextToken;
      const foreign = await firstPage(otherProjectId);
      const succeededOnly = await firstPage(projectId, { status: 'SUCCEEDED' });
      expect(foreign).toEqual(expect.any(String));

      for (const [nextToken, query] of [
        ['not-base64-json', {}],
        [Buffer.from('[1]').toString('base64url'), {}],
        [Buffer.from('{"pk":"EXEC#x"}').toString('base64url'), {}],
        [foreign, {}],
        [succeededOnly, { status: 'FAILED' }],
      ]) {
        const res = await listPage(sub, projectId, { ...query, paged: '1', nextToken });
        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body).error).toBe('Invalid continuation token');
      }
    });

    it('403s a non-member, with or without a token', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedMetas(projectId, 51);
      const { nextToken } = JSON.parse((await listPage(sub, projectId, { paged: '1' })).body);
      const outsider = `outsider-${randomUUID()}`;
      for (const query of [{ paged: '1' }, { paged: '1', nextToken }]) {
        const res = await listPage(outsider, projectId, query);
        expect(res.statusCode).toBe(403);
      }
    });
  });

  it('returns the full assembled DTO shape with cliModels/parkReleaseSeconds', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const detail = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/${intent.id}`,
          pathParameters: { projectId, intentId: intent.id },
          ...claims(sub),
        })
      ).body,
    );
    // The DTO carries every record bucket the IntentView consumes.
    for (const key of [
      'stages',
      'gates',
      'metrics',
      'outputs',
      'sensorRuns',
      'artifacts',
      'pullRequests',
    ]) {
      expect(Array.isArray(detail[key])).toBe(true);
    }
    expect(detail.intent.cliModels).toEqual({ claude: 'us.anthropic.claude-opus-4-8' });
    expect(detail.intent.parkReleaseSeconds).toBe(120);
  });

  it('returns the structured execution failure independently of legacy wording', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const k = keyOf(`EXEC#${intent.id}`, 'META');
    procStore.set(k, {
      ...procStore.get(k),
      status: 'FAILED',
      failureReason: 'stage_failed: backend wording may change independently',
      failure: {
        code: 'credential_unavailable',
        message: 'Restore or rotate the Space credential.',
      },
    });

    const detail = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/${intent.id}`,
          pathParameters: { projectId, intentId: intent.id },
          ...claims(sub),
        })
      ).body,
    );
    expect(detail.intent.failure).toEqual({
      code: 'credential_unavailable',
      message: 'Restore or rotate the Space credential.',
    });
  });

  it.each(['credential_invalid', 'credential_quota_exhausted'])(
    'normalizes legacy %s failures once at the API boundary',
    async (code) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      const k = keyOf(`EXEC#${intent.id}`, 'META');
      procStore.set(k, {
        ...procStore.get(k),
        status: 'FAILED',
        failureReason: `stage_failed: requirements-analysis: ${code}: The credential needs attention.`,
        failure: null,
      });

      const list = JSON.parse(
        (
          await handler({
            httpMethod: 'GET',
            path: `/projects/${projectId}/intents`,
            pathParameters: { projectId },
            ...claims(sub),
          })
        ).body,
      );
      expect(list[0].failure).toEqual({
        code,
        message: 'The credential needs attention.',
      });
    },
  );

  const seedOutput = (
    intentId,
    seq,
    { stageInstanceId = null, content = '', display = undefined, timestamp = undefined } = {},
  ) => {
    const sk = `OUTPUT#${String(seq).padStart(12, '0')}`;
    procStore.set(keyOf(`EXEC#${intentId}`, sk), {
      pk: `EXEC#${intentId}`,
      sk,
      type: 'Output',
      executionId: intentId,
      stageInstanceId,
      unitSlug: null,
      seq,
      kind: 'stdout',
      content,
      timestamp: timestamp ?? `2026-01-01T00:00:0${seq}Z`,
      ...(display ? { display } : {}),
    });
  };

  it('detail DTO excludes OUTPUT rows (the transcript is served by /outputs)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedOutput(intent.id, 1, { stageInstanceId: 'si-req', content: 'hello ' });
    seedOutput(intent.id, 2, { stageInstanceId: 'si-req', content: 'world' });
    const dto = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/${intent.id}`,
          pathParameters: { projectId, intentId: intent.id },
          ...claims(sub),
        })
      ).body,
    );
    expect(dto.outputs).toEqual([]);
    // The rest of the DTO is unaffected by transcript volume.
    expect(dto.intent.id).toBe(intent.id);
  });

  const getOutputs = (sub, projectId, intentId, qs = null) =>
    handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intentId}/outputs`,
      pathParameters: { projectId, intentId },
      queryStringParameters: qs,
      ...claims(sub),
    });

  it('GET /outputs returns the transcript, filterable by stage and afterSeq', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedOutput(intent.id, 1, { stageInstanceId: null, content: 'init-ws ' });
    seedOutput(intent.id, 2, {
      stageInstanceId: 'si-req',
      content: 'req-a ',
      display: { type: 'message', title: 'Req A' },
    });
    seedOutput(intent.id, 3, { stageInstanceId: 'si-req', content: 'req-b' });

    // Unfiltered: everything in seq order.
    const all = JSON.parse((await getOutputs(sub, projectId, intent.id)).body);
    expect(all.outputs.map((o) => o.seq)).toEqual([1, 2, 3]);

    // Per-stage pane.
    const stage = JSON.parse(
      (await getOutputs(sub, projectId, intent.id, { stageInstanceId: 'si-req' })).body,
    );
    expect(stage.outputs.map((o) => o.content)).toEqual(['req-a ', 'req-b']);
    expect(stage.outputs[0].display).toEqual({ type: 'message', title: 'Req A' });
    expect(stage.outputs[1].display).toBeUndefined();

    // "intent" selects the stage-less workspace/init bucket.
    const ws = JSON.parse(
      (await getOutputs(sub, projectId, intent.id, { stageInstanceId: 'intent' })).body,
    );
    expect(ws.outputs.map((o) => o.seq)).toEqual([1]);
    expect(ws.outputs[0].stageInstanceId).toBeNull();

    // afterSeq cursor (incremental catch-up).
    const tail = JSON.parse(
      (await getOutputs(sub, projectId, intent.id, { stageInstanceId: 'si-req', afterSeq: '2' }))
        .body,
    );
    expect(tail.outputs.map((o) => o.seq)).toEqual([3]);
    expect(tail.cursor).toBe(3);

    // Only catch-up reads carry a cursor.
    expect(stage.cursor).toBeUndefined();

    // Malformed cursor is a 400, not a scan.
    const bad = await getOutputs(sub, projectId, intent.id, { afterSeq: 'x' });
    expect(bad.statusCode).toBe(400);
  });

  it('GET /outputs catch-up reads an SK range and returns a cursor past other stages', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const fresh = new Date().toISOString();
    seedOutput(intent.id, 1, { stageInstanceId: 'si-done', content: 'old' });
    seedOutput(intent.id, 2, { stageInstanceId: 'si-live', content: 'a', timestamp: fresh });
    seedOutput(intent.id, 3, { stageInstanceId: 'si-live', content: 'b', timestamp: fresh });
    ddbMock.resetHistory();

    // A finished stage's pane: nothing new for it, but the cursor moves past
    // the other stage's chunks so the next poll does not re-read them.
    const done = JSON.parse(
      (await getOutputs(sub, projectId, intent.id, { stageInstanceId: 'si-done', afterSeq: '1' }))
        .body,
    );
    expect(done.outputs).toEqual([]);
    expect(done.cursor).toBe(3);
    const query = ddbMock
      .commandCalls(QueryCommand)
      .map((c) => c.args[0].input)
      .find((input) => input.KeyConditionExpression?.includes('BETWEEN'));
    expect(query.ExpressionAttributeValues[':from']).toBe('OUTPUT#000000000002');
    expect(query.FilterExpression).toBeUndefined();

    // A fresh gap (seq 4 allocated, not yet written) holds the cursor; the
    // pane still gets its chunk after the gap.
    seedOutput(intent.id, 5, { stageInstanceId: 'si-live', content: 'c', timestamp: fresh });
    const gap = JSON.parse(
      (await getOutputs(sub, projectId, intent.id, { stageInstanceId: 'si-live', afterSeq: '3' }))
        .body,
    );
    expect(gap.outputs.map((o) => o.seq)).toEqual([5]);
    expect(gap.cursor).toBe(3);

    // Once the chunk after the gap is past the grace period, the gap is skipped.
    seedOutput(intent.id, 5, {
      stageInstanceId: 'si-live',
      content: 'c',
      timestamp: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    });
    const stale = JSON.parse(
      (await getOutputs(sub, projectId, intent.id, { stageInstanceId: 'si-live', afterSeq: '3' }))
        .body,
    );
    expect(stale.cursor).toBe(5);
  });

  it('GET /outputs pages a transcript too large for one response', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const big = 'x'.repeat(1000);
    for (let seq = 1; seq <= 9; seq += 1) {
      seedOutput(intent.id, seq, {
        stageInstanceId: seq % 3 === 0 ? 'si-other' : 'si-big',
        content: `${seq}${big}`,
      });
    }
    const budget = 2500;
    vi.stubEnv('OUTPUTS_PAGE_BYTES', String(budget));
    try {
      const seen = [];
      let res = JSON.parse(
        (await getOutputs(sub, projectId, intent.id, { stageInstanceId: 'si-big' })).body,
      );
      const pages = [res];
      while (res.more) {
        res = JSON.parse(
          (
            await getOutputs(sub, projectId, intent.id, {
              stageInstanceId: 'si-big',
              afterSeq: String(res.cursor),
            })
          ).body,
        );
        pages.push(res);
        if (pages.length > 20) throw new Error('paging did not finish');
      }
      for (const page of pages) {
        seen.push(...page.outputs.map((o) => o.seq));
        expect(Buffer.byteLength(JSON.stringify(JSON.stringify(page.outputs)))).toBeLessThan(
          budget + 200,
        );
      }
      expect(pages.length).toBeGreaterThan(2);
      expect(pages[0].cursor).toBe(pages[0].outputs.at(-1).seq);
      expect([...new Set(seen)]).toEqual([1, 2, 4, 5, 7, 8]);
      expect(pages.at(-1).more).toBeUndefined();
    } finally {
      vi.stubEnv('OUTPUTS_PAGE_BYTES', undefined);
    }
  });

  it('GET /outputs 404s across projects (membership enforced)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const otherProject = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const res = await getOutputs(sub, otherProject, intent.id);
    expect(res.statusCode).toBe(404);
  });

  // The table the agents lambda stores in SSM from the AWS Price List API.
  const storePriceTable = () =>
    ssmMock.on(GetParameterCommand, { Name: '/collab/dev/model-pricing' }).resolves({
      Parameter: {
        Value: serializePriceTable({
          version: 2,
          region: 'us-east-1',
          refreshedAt: '2026-11-11T00:00:00.000Z',
          prices: {
            'claude-sonnet-4-6': {
              regional: { input: 3.3, output: 16.5, cacheRead: 0.33, cacheWrite: 4.125 },
            },
          },
        }),
      },
    });

  // Runs before any test stores a table: a table that was read is cached for the
  // life of the module, a missing one is not.
  it('reports cost as unavailable until a price table exists, then prices on the next read', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    procStore.set(keyOf(`EXEC#${intent.id}`, `METRIC#2026-01-01T00:00:00Z#m1`), {
      pk: `EXEC#${intent.id}`,
      sk: `METRIC#2026-01-01T00:00:00Z#m1`,
      type: 'Metric',
      executionId: intent.id,
      stageInstanceId: 'si-unpriced',
      metricId: 'm1',
      resolvedModel: 'us.anthropic.claude-sonnet-4-6',
      metrics: { tokensInput: 1_000_000, tokensOutput: 1_000_000 },
      timestamp: '2026-01-01T00:00:00Z',
    });
    const read = async () => {
      const res = await handler({
        httpMethod: 'GET',
        path: `/projects/${projectId}/intents/${intent.id}`,
        pathParameters: { projectId, intentId: intent.id },
        ...claims(sub),
      });
      expect(res.statusCode).toBe(200);
      return JSON.parse(res.body).metrics[0];
    };

    // No parameter yet (first deployment, or the Price List refresh has not run).
    expect((await read()).cost).toMatchObject({ priced: false, totalCost: 0 });

    // A table from an earlier version carried static prices; it is not used.
    ssmMock.on(GetParameterCommand, { Name: '/collab/dev/model-pricing' }).resolves({
      Parameter: { Value: JSON.stringify({ 'claude-sonnet-4-6': { input: 3, output: 15 } }) },
    });
    expect((await read()).cost).toMatchObject({ priced: false, totalCost: 0 });

    storePriceTable();
    const priced = await read();
    expect(priced.cost.priced).toBe(true);
    expect(priced.cost.totalCost).toBeCloseTo(3.3 + 16.5);
    expect(priced.metrics.tokensInput).toBe(1_000_000);
  });

  it('keeps pricing with the table it read when a later SSM read fails', async () => {
    storePriceTable();
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    procStore.set(keyOf(`EXEC#${intent.id}`, `METRIC#2026-01-01T00:00:00Z#m1`), {
      pk: `EXEC#${intent.id}`,
      sk: `METRIC#2026-01-01T00:00:00Z#m1`,
      type: 'Metric',
      executionId: intent.id,
      stageInstanceId: 'si-warm',
      metricId: 'm1',
      resolvedModel: 'us.anthropic.claude-sonnet-4-6',
      metrics: { tokensInput: 1_000_000, tokensOutput: 1_000_000 },
      timestamp: '2026-01-01T00:00:00Z',
    });
    const read = async () => {
      const res = await handler({
        httpMethod: 'GET',
        path: `/projects/${projectId}/intents/${intent.id}`,
        pathParameters: { projectId, intentId: intent.id },
        ...claims(sub),
      });
      expect(res.statusCode).toBe(200);
      return JSON.parse(res.body).metrics[0].cost;
    };
    const pricingReads = () =>
      ssmMock
        .commandCalls(GetParameterCommand)
        .filter((call) => call.args[0].input.Name === '/collab/dev/model-pricing').length;
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now');
    try {
      // Warm cache: the table is read and prices the sample.
      clock.mockReturnValue(start + 60 * 60 * 1000);
      expect(await read()).toMatchObject({ priced: true });

      // Past the 15-minute time to live, SSM fails with a transient error.
      ssmMock
        .on(GetParameterCommand, { Name: '/collab/dev/model-pricing' })
        .rejects(Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }));
      clock.mockReturnValue(start + 60 * 60 * 1000 + 15 * 60 * 1000);
      const before = pricingReads();
      const kept = await read();
      expect(pricingReads()).toBe(before + 1);
      expect(kept.priced).toBe(true);
      expect(kept.totalCost).toBeCloseTo(3.3 + 16.5);

      // The failing parameter is not read again within the retry interval.
      clock.mockReturnValue(start + 60 * 60 * 1000 + 15 * 60 * 1000 + 59 * 1000);
      expect(await read()).toMatchObject({ priced: true });
      expect(pricingReads()).toBe(before + 1);

      // After it, the read is retried; a parameter that was deleted is an answer.
      ssmMock
        .on(GetParameterCommand, { Name: '/collab/dev/model-pricing' })
        .rejects(Object.assign(new Error('not found'), { name: 'ParameterNotFound' }));
      clock.mockReturnValue(start + 60 * 60 * 1000 + 16 * 60 * 1000);
      expect(await read()).toMatchObject({ priced: false, totalCost: 0 });
      expect(pricingReads()).toBe(before + 2);
    } finally {
      clock.mockRestore();
    }
  });

  it('attaches per-sample cost to metrics, joining the stage-row model', async () => {
    storePriceTable();
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const si = 'si-cost';
    // A stage row carrying the resolved model, and two metric samples: one with
    // its own model stamp (preferred), one relying on the stage-row join.
    procStore.set(keyOf(`EXEC#${intent.id}`, `STAGE#${si}`), {
      pk: `EXEC#${intent.id}`,
      sk: `STAGE#${si}`,
      type: 'Stage',
      executionId: intent.id,
      stageInstanceId: si,
      state: 'SUCCEEDED',
      resolvedModel: 'us.anthropic.claude-sonnet-4-6',
    });
    procStore.set(keyOf(`EXEC#${intent.id}`, `METRIC#2026-01-01T00:00:00Z#m1`), {
      pk: `EXEC#${intent.id}`,
      sk: `METRIC#2026-01-01T00:00:00Z#m1`,
      type: 'Metric',
      executionId: intent.id,
      stageInstanceId: si,
      metricId: 'm1',
      resolvedModel: 'us.anthropic.claude-sonnet-4-6',
      measured: true,
      metrics: {
        tokensInput: 1_000_000,
        tokensOutput: 1_000_000,
        contextWindowPct: 40,
        tokensCacheRead: 2_000_000,
        tokensCacheWrite: 100_000,
      },
      timestamp: '2026-01-01T00:00:00Z',
    });
    procStore.set(keyOf(`EXEC#${intent.id}`, `METRIC#2026-01-01T00:00:01Z#m2`), {
      pk: `EXEC#${intent.id}`,
      sk: `METRIC#2026-01-01T00:00:01Z#m2`,
      type: 'Metric',
      executionId: intent.id,
      stageInstanceId: si,
      metricId: 'm2',
      // No own stamp — model must be joined from the stage row.
      // The CLI ended without its usage report: a lower bound.
      measured: true,
      incomplete: true,
      metrics: { tokensInput: 500_000 },
      timestamp: '2026-01-01T00:00:01Z',
    });
    const dto = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/${intent.id}`,
          pathParameters: { projectId, intentId: intent.id },
          ...claims(sub),
        })
      ).body,
    );
    const byId = Object.fromEntries(dto.metrics.map((m) => [m.metricId, m]));
    // Display includes cache input, while billing applies separate rates.
    expect(byId.m1.model).toBe('us.anthropic.claude-sonnet-4-6');
    expect(byId.m1.cost.priced).toBe(true);
    expect(byId.m1.metrics.tokensInput).toBe(3_100_000);
    expect(byId.m1.metrics.tokensCacheRead).toBe(2_000_000);
    expect(byId.m1.cost.totalCost).toBeCloseTo(3.3 + 16.5 + 2 * 0.33 + 0.1 * 4.125);
    // m2 joined the stage-row model and priced 0.5M input tokens at $3.30/1M.
    expect(byId.m2.model).toBe('us.anthropic.claude-sonnet-4-6');
    expect(byId.m2.cost.totalCost).toBeCloseTo(1.65);
    expect(byId.m2.metrics.tokensInput).toBe(500_000);
    // Measured and incomplete samples say so; complete ones carry no flag.
    expect(byId.m1).toMatchObject({ measured: true });
    expect(byId.m1.incomplete).toBeUndefined();
    expect(byId.m2).toMatchObject({ measured: true, incomplete: true });
  });

  it('rolls project metrics up across intents (tokens sum, context peaks)', async () => {
    storePriceTable();
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const a = JSON.parse((await createIntent(sub, projectId)).body).id;
    const b = JSON.parse((await createIntent(sub, projectId)).body).id;
    const seedMetric = (intentId, id, metrics, model = 'us.anthropic.claude-sonnet-4-6') =>
      procStore.set(keyOf(`EXEC#${intentId}`, `METRIC#2026-01-01T00:00:0${id}Z#${id}`), {
        pk: `EXEC#${intentId}`,
        sk: `METRIC#2026-01-01T00:00:0${id}Z#${id}`,
        type: 'Metric',
        executionId: intentId,
        stageInstanceId: 'si',
        metricId: id,
        resolvedModel: model,
        metrics,
        timestamp: `2026-01-01T00:00:0${id}Z`,
      });
    seedMetric(a, '1', { tokensInput: 1_000_000, tokensOutput: 0, contextWindowPct: 40 });
    seedMetric(b, '2', { tokensInput: 1_000_000, tokensOutput: 0, contextWindowPct: 80 });
    seedMetric(a, '3', { tokensCacheRead: 1_000_000 });

    const res = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/metrics`,
      pathParameters: { projectId },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    const dto = JSON.parse(res.body);
    expect(dto.perIntent).toHaveLength(2);
    // Tokens sum across intents; context window is peaked (NOT summed to 120%).
    expect(dto.project.metrics.tokensInput).toBe(3_000_000);
    expect(dto.project.metrics.contextWindowPct).toBe(80);
    // 2M uncached input plus 1M cache reads.
    expect(dto.project.cost.totalCost).toBeCloseTo(2 * 3.3 + 0.33);
    expect(dto.project.cost.anyUnpriced).toBe(false);
  });

  it.each([
    ['claude-opus-4.6', { tokensInput: 500_000 }],
    ['unknown-model', { tokensCacheRead: 500_000 }],
  ])('flags anyUnpriced when an intent ran on %s', async (model, metrics) => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const a = JSON.parse((await createIntent(sub, projectId)).body).id;
    // Kiro credit-based model — not token-priceable.
    procStore.set(keyOf(`EXEC#${a}`, `METRIC#2026-01-01T00:00:01Z#k1`), {
      pk: `EXEC#${a}`,
      sk: `METRIC#2026-01-01T00:00:01Z#k1`,
      type: 'Metric',
      executionId: a,
      stageInstanceId: 'si',
      metricId: 'k1',
      resolvedModel: model,
      metrics,
      timestamp: '2026-01-01T00:00:01Z',
    });
    const dto = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/metrics`,
          pathParameters: { projectId },
          ...claims(sub),
        })
      ).body,
    );
    expect(dto.project.cost.anyUnpriced).toBe(true);
  });

  it('prices a Kiro credits sample at its stamped rate and covers the token sample', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const si = 'si-kiro';
    // The agent's self-reported token sample (Kiro id — not token-priceable) …
    procStore.set(keyOf(`EXEC#${intent.id}`, `METRIC#2026-01-01T00:00:01Z#t1`), {
      pk: `EXEC#${intent.id}`,
      sk: `METRIC#2026-01-01T00:00:01Z#t1`,
      type: 'Metric',
      executionId: intent.id,
      stageInstanceId: si,
      metricId: 't1',
      resolvedModel: 'claude-opus-4.6',
      metrics: { tokensInput: 500_000, tokensOutput: 20_000 },
      timestamp: '2026-01-01T00:00:01Z',
    });
    // … plus the runner's credits sample, stamped with the $/credit rate.
    procStore.set(keyOf(`EXEC#${intent.id}`, `METRIC#2026-01-01T00:00:02Z#c1`), {
      pk: `EXEC#${intent.id}`,
      sk: `METRIC#2026-01-01T00:00:02Z#c1`,
      type: 'Metric',
      executionId: intent.id,
      stageInstanceId: si,
      metricId: 'c1',
      resolvedModel: 'claude-opus-4.6',
      creditRate: 0.04,
      metrics: { credits: 12.5 },
      timestamp: '2026-01-01T00:00:02Z',
    });
    const detail = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/${intent.id}`,
          pathParameters: { projectId, intentId: intent.id },
          ...claims(sub),
        })
      ).body,
    );
    const byId = Object.fromEntries(detail.metrics.map((m) => [m.metricId, m]));
    // Credits price as an estimate: 12.5 × $0.04 = $0.50.
    expect(byId.c1.cost.priced).toBe(true);
    expect(byId.c1.cost.estimated).toBe(true);
    expect(byId.c1.cost.totalCost).toBeCloseTo(0.5);
    // The Kiro token sample itself is still unpriced (credits are the spend).
    expect(byId.t1.cost.priced).toBe(false);

    // Rollup: the credit-priced sample covers the same stage's token sample, so
    // the intent is priced (estimated) — not flagged anyUnpriced.
    const dto = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/metrics`,
          pathParameters: { projectId },
          ...claims(sub),
        })
      ).body,
    );
    const mine = dto.perIntent.find((p) => p.intentId === intent.id);
    expect(mine.cost.priced).toBe(true);
    expect(mine.cost.estimated).toBe(true);
    expect(mine.cost.totalCost).toBeCloseTo(0.5);
    expect(mine.metrics.credits).toBeCloseTo(12.5);
    expect(dto.project.cost.anyUnpriced).toBe(false);
    expect(dto.project.cost.anyEstimated).toBe(true);
  });

  it('leaves a rate-less credits sample unpriced (anyUnpriced stays true)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    procStore.set(keyOf(`EXEC#${intent.id}`, `METRIC#2026-01-01T00:00:01Z#c1`), {
      pk: `EXEC#${intent.id}`,
      sk: `METRIC#2026-01-01T00:00:01Z#c1`,
      type: 'Metric',
      executionId: intent.id,
      stageInstanceId: 'si',
      metricId: 'c1',
      resolvedModel: 'claude-opus-4.6',
      // No creditRate — /usage rate could not be captured.
      metrics: { credits: 3 },
      timestamp: '2026-01-01T00:00:01Z',
    });
    const dto = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/metrics`,
          pathParameters: { projectId },
          ...claims(sub),
        })
      ).body,
    );
    expect(dto.project.cost.anyUnpriced).toBe(true);
    expect(dto.project.cost.anyEstimated).toBe(false);
  });

  it('404s a cross-project intent on GET detail', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const otherProjectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    // Same member, but the intent does not belong to otherProjectId.
    const res = await handler({
      httpMethod: 'GET',
      path: `/projects/${otherProjectId}/intents/${intent.id}`,
      pathParameters: { projectId: otherProjectId, intentId: intent.id },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(404);
  });

  it('GET /graph returns the knowledge subgraph (empty pre-start, populated after)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);

    // Before init-ws there is no Intent vertex — an empty graph, not an error.
    const pre = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}/graph`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });
    expect(pre.statusCode).toBe(200);
    expect(JSON.parse(pre.body)).toEqual({ nodes: [], edges: [] });

    // Seed the anchor + one artifact (what init-ws + a stage would write).
    await g.addV('Intent').property('id', intent.id).property('title', 'T').next();
    await g
      .addV('Artifact')
      .property('id', 'a1')
      .property('intent_id', intent.id)
      .property('artifact_type', 'requirements-analysis')
      .property('title', 'Reqs')
      .property('content', '# hi')
      .next();
    await g
      .V()
      .has('Intent', 'id', intent.id)
      .addE('CONTAINS')
      .to(gremlin.process.statics.V().has('Artifact', 'id', 'a1'))
      .next();

    const res = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}/graph`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    const graph = JSON.parse(res.body);
    expect(graph.nodes.map((n) => n.type).toSorted()).toEqual(['Artifact', 'Intent']);
    expect(graph.edges).toContainEqual({ source: intent.id, target: 'a1', label: 'CONTAINS' });
  });

  it('404s GET /graph for a cross-project intent', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const otherProjectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const res = await handler({
      httpMethod: 'GET',
      path: `/projects/${otherProjectId}/intents/${intent.id}/graph`,
      pathParameters: { projectId: otherProjectId, intentId: intent.id },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(404);
  });

  it('list filters by status and returns newest-first', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    await createIntent(sub, projectId);
    await createIntent(sub, projectId);
    // All are DRAFT at create.
    const drafts = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents`,
      pathParameters: { projectId },
      queryStringParameters: { status: 'DRAFT' },
      ...claims(sub),
    });
    expect(drafts.statusCode).toBe(200);
    expect(JSON.parse(drafts.body)).toHaveLength(2);
    // A status nothing matches yields an empty list (proves the filter applies).
    const running = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents`,
      pathParameters: { projectId },
      queryStringParameters: { status: 'RUNNING' },
      ...claims(sub),
    });
    expect(JSON.parse(running.body)).toEqual([]);
  });
});

describe('POST /start — preconditions', () => {
  it('400s when the intent has no prompt', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId, { title: 'No prompt' })).body);
    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(orchestratorInvokes()).toHaveLength(0);
  });

  it('404s starting an intent that does not belong to the project', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const otherProjectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${otherProjectId}/intents/${intent.id}/start`,
      pathParameters: { projectId: otherProjectId, intentId: intent.id },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(404);
  });

  it('403s a non-member', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(`outsider-${randomUUID()}`),
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('PUT /gates/{humanTaskId}/draft', () => {
  const saveDraft = (sub, projectId, intentId, humanTaskId, bodyObj) =>
    handler({
      httpMethod: 'PUT',
      path: `/projects/${projectId}/intents/${intentId}/gates/${humanTaskId}/draft`,
      pathParameters: { projectId, intentId, humanTaskId },
      body: JSON.stringify(bodyObj),
      ...claims(sub),
    });
  const draft = {
    answers: [{ selectedOptions: [0], freeText: 'half typed' }],
    agentNote: 'Use the existing event bus',
  };

  it('saves the unsubmitted answer and note on a pending question, then hides it once answered', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h-draft', { status: 'pending', callbackId: 'cb-h-draft' });
    const humanKey = keyOf(`EXEC#${intent.id}`, 'HUMAN#h-draft');

    const saved = await saveDraft(sub, projectId, intent.id, 'h-draft', draft);
    expect(saved.statusCode).toBe(200);
    expect(JSON.parse(saved.body).draftAnswer).toEqual(draft);
    expect(procStore.get(humanKey)).toMatchObject({
      status: 'pending',
      draftAnswer: draft,
      draftSavedBy: sub,
    });

    // Saving again replaces the draft; an empty note and free text are dropped.
    const replaced = await saveDraft(sub, projectId, intent.id, 'h-draft', {
      answers: [{ selectedOptions: [], freeText: '' }],
      agentNote: '',
    });
    expect(JSON.parse(replaced.body).draftAnswer).toEqual({ answers: [{ selectedOptions: [] }] });

    const answered = await answerGate(sub, projectId, intent.id, 'h-draft');
    expect(answered.statusCode).toBe(200);
    expect(JSON.parse(answered.body).draftAnswer).toBeNull();
    // A late autosave cannot write over the submitted answer.
    expect((await saveDraft(sub, projectId, intent.id, 'h-draft', draft)).statusCode).toBe(409);
    expect(procStore.get(humanKey).status).toBe('answered');
  });

  it.each([
    ['no answers', { agentNote: 'x' }],
    ['the wrong number of answers', { answers: [] }],
    ['a non-index option', { answers: [{ selectedOptions: ['0'] }] }],
    [
      'an oversized free text',
      { answers: [{ selectedOptions: [], freeText: 'x'.repeat(20_001) }] },
    ],
    ['an oversized note', { answers: [{ selectedOptions: [] }], agentNote: 'x'.repeat(20_001) }],
    ['a non-text answer field', { answers: [{ selectedOptions: [], freeText: 7 }] }],
  ])('rejects a draft with %s', async (_label, body) => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h-invalid');
    const result = await saveDraft(sub, projectId, intent.id, 'h-invalid', body);
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).code).toBe('invalid_gate_draft');
    expect(
      procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h-invalid')).draftAnswer,
    ).toBeUndefined();
  });

  it('keeps other text fields on an answer, and bounds the whole draft', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h-fields');
    const humanKey = keyOf(`EXEC#${intent.id}`, 'HUMAN#h-fields');
    procStore.get(humanKey).questions = JSON.stringify(
      Array.from({ length: 6 }, () => ({ text: '?', type: 'single', options: [{ label: 'Yes' }] })),
    );
    const entry = { selectedOptions: [0], freeText: 'why', comment: 'only if X' };
    const kept = await saveDraft(sub, projectId, intent.id, 'h-fields', {
      answers: Array(6).fill(entry),
    });
    expect(kept.statusCode).toBe(200);
    expect(procStore.get(humanKey).draftAnswer.answers[0]).toEqual(entry);

    const long = { selectedOptions: [], freeText: 'x'.repeat(20_000) };
    const oversized = await saveDraft(sub, projectId, intent.id, 'h-fields', {
      answers: Array(6).fill(long),
    });
    expect(oversized.statusCode).toBe(400);
    expect(JSON.parse(oversized.body).code).toBe('invalid_gate_draft');
    expect(procStore.get(humanKey).draftAnswer.answers[0]).toEqual(entry);
  });

  it('accepts drafts only on questions, from people who may edit the answer', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h-approval');
    procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h-approval')).kind = 'approval';
    const approval = await saveDraft(sub, projectId, intent.id, 'h-approval', draft);
    expect(approval.statusCode).toBe(400);
    expect(JSON.parse(approval.body).code).toBe('gate_not_question');

    seedGate(intent.id, 'h-viewer');
    const viewer = randomUUID();
    await seedMembership(projectId, viewer, 'viewer');
    expect((await saveDraft(viewer, projectId, intent.id, 'h-viewer', draft)).statusCode).toBe(403);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h-viewer')).draftAnswer).toBeUndefined();
  });
});

describe('POST /gates/{humanTaskId}/answer', () => {
  it('rejects an unknown status without consuming the pending gate', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });

    const invalid = await answerGate(sub, projectId, intent.id, 'h1', {
      status: 'banana',
      answer: { ok: 1 },
    });
    expect(invalid.statusCode).toBe(400);
    expect(JSON.parse(invalid.body)).toMatchObject({ code: 'invalid_gate_status' });

    // Validation happens before the answer CAS, so the same gate remains usable.
    expect((await answerGate(sub, projectId, intent.id, 'h1')).statusCode).toBe(200);
  });

  // The orchestrator checkpoints the gate row, answer included, and a step
  // result above 1 MiB fails the execution.
  it('refuses an oversized answer without consuming the pending gate', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const humanKey = keyOf(`EXEC#${intent.id}`, 'HUMAN#h-large');
    seedGate(intent.id, 'h-large');

    const tooLarge = await answerGate(sub, projectId, intent.id, 'h-large', {
      answer: { decision: 'approve', note: 'A'.repeat(330_000) },
    });

    expect(tooLarge.statusCode).toBe(400);
    expect(JSON.parse(tooLarge.body)).toMatchObject({ code: 'gate_answer_too_large' });
    expect(procStore.get(humanKey).status).toBe('pending');
    expect(procStore.get(humanKey).answer).toBeNull();
  });

  it('measures the answer limit in UTF-8 bytes, not characters', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h-multibyte');

    const tooLarge = await answerGate(sub, projectId, intent.id, 'h-multibyte', {
      answer: { note: 'é'.repeat(40_000) },
    });

    expect(tooLarge.statusCode).toBe(400);
    expect(JSON.parse(tooLarge.body)).toMatchObject({ code: 'gate_answer_too_large' });
  });

  // A control character takes 1 byte in DynamoDB and 6 in the JSON checkpoint.
  it('measures the answer limit on the serialized JSON, escapes included', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h-escaped');

    const tooLarge = await answerGate(sub, projectId, intent.id, 'h-escaped', {
      answer: { note: '\u0001'.repeat(12_000) },
    });

    expect(tooLarge.statusCode).toBe(400);
    expect(JSON.parse(tooLarge.body)).toMatchObject({ code: 'gate_answer_too_large' });
  });

  // `{"note":""}` is 11 bytes, so these notes make the answer exactly 64 KiB
  // and one byte more.
  it('records an answer of exactly 64 KiB', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const humanKey = keyOf(`EXEC#${intent.id}`, 'HUMAN#h-at-limit');
    seedGate(intent.id, 'h-at-limit');
    const note = 'n'.repeat(65_536 - 11);

    const accepted = await answerGate(sub, projectId, intent.id, 'h-at-limit', {
      answer: { note },
    });

    expect(accepted.statusCode).toBe(200);
    expect(procStore.get(humanKey).answer.note).toBe(note);
  });

  it('refuses an answer one byte over 64 KiB', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h-over-limit');

    const tooLarge = await answerGate(sub, projectId, intent.id, 'h-over-limit', {
      answer: { note: 'n'.repeat(65_536 - 10) },
    });

    expect(tooLarge.statusCode).toBe(400);
    expect(JSON.parse(tooLarge.body)).toMatchObject({ code: 'gate_answer_too_large' });
  });

  it('requires a bounded non-blank reason before recording override-and-approve', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const humanTaskId = 'h-override-reason';
    const humanKey = keyOf(`EXEC#${intent.id}`, `HUMAN#${humanTaskId}`);
    seedGate(intent.id, humanTaskId);

    procStore.get(humanKey).options = ['override-and-approve', 'request-changes'];
    for (const answer of [
      { decision: 'override-and-approve' },
      { decision: 'override-and-approve', reason: ' \t ' },
      { decision: 'override-and-approve', reason: 'r'.repeat(2001) },
      'override-and-approve',
    ]) {
      const invalid = await answerGate(sub, projectId, intent.id, humanTaskId, { answer });
      expect(invalid.statusCode).toBe(400);
      expect(JSON.parse(invalid.body).code).toMatch(/^override_reason_/);
      expect(procStore.get(humanKey).status).toBe('pending');
    }

    const accepted = await answerGate(sub, projectId, intent.id, humanTaskId, {
      answer: { decision: 'override-and-approve', reason: '  Accepted on the record.  ' },
    });
    expect(accepted.statusCode).toBe(200);
    expect(procStore.get(humanKey).answer.reason).toBe('Accepted on the record.');
  });

  it('reads the override choice and its reason limit exactly as the orchestrator does', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const humanTaskId = 'h-override-parser';
    const humanKey = keyOf(`EXEC#${intent.id}`, `HUMAN#${humanTaskId}`);
    seedGate(intent.id, humanTaskId);

    for (const answer of [
      { freeText: 'override-and-approve' },
      { decision: 'override-and-approve', reason: 'r'.repeat(301) },
    ]) {
      const invalid = await answerGate(sub, projectId, intent.id, humanTaskId, { answer });
      expect(invalid.statusCode).toBe(400);
      expect(JSON.parse(invalid.body).code).toMatch(/^override_reason_/);
      expect(procStore.get(humanKey).status).toBe('pending');
    }
  });

  it('rejects a validation-gate choice the gate did not offer', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const humanTaskId = 'h-blocked-validation';
    const humanKey = keyOf(`EXEC#${intent.id}`, `HUMAN#${humanTaskId}`);
    seedGate(intent.id, humanTaskId);
    procStore.set(humanKey, {
      ...procStore.get(humanKey),
      kind: 'validation',
      options: ['request-changes', 'override-and-approve'],
    });

    for (const body of [
      { answer: { decision: 'approve' } },
      { status: 'approved', answer: { ok: 1 } },
      // The autonomy escalation is a real gate choice, so it must be REJECTED on a
      // gate that never offered it rather than parsing as null and slipping past
      // this check.
      { answer: { decision: 'grant-autonomy' } },
    ]) {
      const invalid = await answerGate(sub, projectId, intent.id, humanTaskId, body);
      expect(invalid.statusCode).toBe(400);
      expect(JSON.parse(invalid.body).code).toBe('gate_choice_not_offered');
      expect(procStore.get(humanKey).status).toBe('pending');
    }

    const accepted = await answerGate(sub, projectId, intent.id, humanTaskId, {
      status: 'rejected',
      answer: { decision: 'request-changes', feedback: 'fix it' },
    });
    expect(accepted.statusCode).toBe(200);
  });

  it('records grant-autonomy only with status "approved"', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const humanTaskId = 'h-grant-autonomy';
    const humanKey = keyOf(`EXEC#${intent.id}`, `HUMAN#${humanTaskId}`);
    seedGate(intent.id, humanTaskId);
    procStore.set(humanKey, {
      ...procStore.get(humanKey),
      kind: 'validation',
      options: ['approve', 'request-changes', 'grant-autonomy'],
    });
    const grant = { decision: 'grant-autonomy' };

    // The engine applies the grant on the parsed decision, so a rejected or
    // plain-answered row would carry a grant its status says was not given.
    for (const status of ['rejected', 'answered']) {
      const invalid = await answerGate(sub, projectId, intent.id, humanTaskId, {
        status,
        answer: grant,
      });
      expect(invalid.statusCode).toBe(400);
      expect(JSON.parse(invalid.body).code).toBe('grant_autonomy_status_invalid');
      expect(procStore.get(humanKey).status).toBe('pending');
    }

    const accepted = await answerGate(sub, projectId, intent.id, humanTaskId, {
      status: 'approved',
      answer: grant,
    });
    expect(accepted.statusCode).toBe(200);
    expect(procStore.get(humanKey).answer).toEqual(grant);
  });

  // The reason, the outcome and its explanation are only on the gate row; the stage
  // row's recommendation is cleared as soon as the gate opens. A DTO that drops
  // them leaves the reviewer with a generic sentence when the option is offered and
  // with nothing at all when it is not.
  it('maps the loop-back reason, status and note onto the gate DTO', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const seed = (humanTaskId, fields) => {
      const humanKey = keyOf(`EXEC#${intent.id}`, `HUMAN#${humanTaskId}`);
      seedGate(intent.id, humanTaskId);
      procStore.set(humanKey, {
        ...procStore.get(humanKey),
        kind: 'validation',
        options: ['approve', 'request-changes'],
        ...fields,
      });
    };
    seed('h-offered', {
      options: ['approve', 'request-changes', 'loop-back'],
      loopBackTarget: 'code-generation',
      loopBackReason: 'integration tests fail',
      loopBackStatus: 'offered',
      loopBackNote: 'Choose loop-back to send this work back to code-generation.',
    });
    seed('h-at-cap', {
      loopBackReason: 'integration tests fail',
      loopBackStatus: 'at-cap',
      loopBackNote: 'This intent has already used all 3 loop-backs.',
    });
    seed('h-none', {});

    const res = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });

    const gates = JSON.parse(res.body).gates;
    const byId = (id) => gates.find((row) => row.humanTaskId === id);
    expect(byId('h-offered')).toMatchObject({
      loopBackTarget: 'code-generation',
      loopBackReason: 'integration tests fail',
      loopBackStatus: 'offered',
      loopBackNote: 'Choose loop-back to send this work back to code-generation.',
    });
    expect(byId('h-at-cap')).toMatchObject({
      loopBackReason: 'integration tests fail',
      loopBackStatus: 'at-cap',
      loopBackNote: 'This intent has already used all 3 loop-backs.',
    });
    expect(byId('h-at-cap')).not.toHaveProperty('loopBackTarget');
    // Absent, not null: a gate with no recommendation says nothing about one.
    expect(byId('h-none')).not.toHaveProperty('loopBackReason');
    expect(byId('h-none')).not.toHaveProperty('loopBackStatus');
    expect(byId('h-none')).not.toHaveProperty('loopBackNote');
  });

  it('accepts loop-back only where offered, and only recorded as rejected', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    // `awaitEngineGate` writes `loopBackTarget` in the SAME call that puts
    // `loop-back` in the options, so a gate offering the option always names the
    // target it would rewind to.
    const seedValidation = (humanTaskId, options) => {
      const humanKey = keyOf(`EXEC#${intent.id}`, `HUMAN#${humanTaskId}`);
      seedGate(intent.id, humanTaskId);
      procStore.set(humanKey, {
        ...procStore.get(humanKey),
        kind: 'validation',
        options,
        ...(options.includes('loop-back') ? { loopBackTarget: 'code-generation' } : {}),
      });
      return humanKey;
    };
    const loopBack = { decision: 'loop-back', feedback: 'check the refund path' };

    const plainKey = seedValidation('h-no-loop-back', ['approve', 'request-changes']);
    const notOffered = await answerGate(sub, projectId, intent.id, 'h-no-loop-back', {
      status: 'rejected',
      answer: loopBack,
    });
    expect(notOffered.statusCode).toBe(400);
    expect(JSON.parse(notOffered.body).code).toBe('gate_choice_not_offered');
    expect(procStore.get(plainKey).status).toBe('pending');

    // Code that predates the loop-back reads a rejected answer as request-changes,
    // so any other status would be misread by it.
    const offeredKey = seedValidation('h-loop-back', ['approve', 'request-changes', 'loop-back']);
    const approved = await answerGate(sub, projectId, intent.id, 'h-loop-back', {
      status: 'approved',
      answer: loopBack,
    });
    expect(approved.statusCode).toBe(400);
    expect(JSON.parse(approved.body).code).toBe('loop_back_status_invalid');
    expect(procStore.get(offeredKey).status).toBe('pending');

    const accepted = await answerGate(sub, projectId, intent.id, 'h-loop-back', {
      status: 'rejected',
      answer: loopBack,
    });
    expect(accepted.statusCode).toBe(200);
    expect(procStore.get(offeredKey).answer).toEqual(loopBack);
  });

  // The engine's offer, not the human's text, is what makes an answer a loop-back:
  // `parseChoice` reads `freeText` too, and the stage runner uses the same parser to
  // decide a stage may re-enter with no parked session. A gate that never offered
  // the jump carries no `loopBackTarget`, and the answer is refused whatever its
  // kind and whatever option list it stored.
  it('refuses a loop-back on any gate the engine never offered it on', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);

    const refusals = [];
    for (const [humanTaskId, row, answer] of [
      // A `question` gate: no `kind: 'validation'`, no options, so the guarded
      // branch above never ran. `freeText` is the field the agent's own questions
      // are answered in.
      ['h-question-freetext', { kind: 'question' }, { freeText: 'loop-back' }],
      ['h-question-decision', { kind: 'question' }, { decision: 'loop-back' }],
      // A validation gate whose option list was never stored.
      ['h-validation-no-options', { kind: 'validation' }, { decision: 'loop-back' }],
      // And one that stored an empty list.
      ['h-validation-empty-options', { kind: 'validation', options: [] }, { mode: 'loop-back' }],
    ]) {
      const humanKey = keyOf(`EXEC#${intent.id}`, `HUMAN#${humanTaskId}`);
      seedGate(intent.id, humanTaskId);
      procStore.set(humanKey, { ...procStore.get(humanKey), ...row });
      const refused = await answerGate(sub, projectId, intent.id, humanTaskId, {
        status: 'rejected',
        answer,
      });
      refusals.push([humanTaskId, refused.statusCode, JSON.parse(refused.body).code]);
      // Nothing was recorded, so no orchestrator or stage runner ever reads it.
      expect(procStore.get(humanKey).status).toBe('pending');
      expect(procStore.get(humanKey).answer ?? null).toBeNull();
    }

    expect(refusals).toEqual([
      ['h-question-freetext', 400, 'loop_back_not_offered'],
      ['h-question-decision', 400, 'loop_back_not_offered'],
      ['h-validation-no-options', 400, 'loop_back_not_offered'],
      ['h-validation-empty-options', 400, 'loop_back_not_offered'],
    ]);
  });

  it.each([false, true])(
    'answers a pending gate (CAS) and links only its stage (superseded=%s)',
    async (superseded) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      const humanTaskId = `h-${randomUUID()}`;
      const artifactId = `a-${randomUUID()}`;
      seedGate(intent.id, humanTaskId, { status: 'pending', callbackId: 'cb-h1' });
      await g
        .addV('Intent')
        .property('id', intent.id)
        .property('project_id', projectId)
        .property('title', 'Intent')
        .next();
      await g
        .addV('Question')
        .property('id', humanTaskId)
        .property('intent_id', intent.id)
        .property('stage_instance_id', 'si-req')
        .property('questions', '[{"text":"?"}]')
        .as('q')
        .V()
        .has('Intent', 'id', intent.id)
        .addE('CONTAINS')
        .to('q')
        .next();
      // Insert the other lane first: resolving the shared authored id would
      // otherwise accidentally select the right vertex and hide the regression.
      await g
        .addV('Artifact')
        .property('id', artifactId)
        .property('intent_id', intent.id)
        .property('artifact_type', 'requirements-analysis')
        .property('created_by_stage_instance_id', 'si-req:unit-beta')
        .as('beta')
        .V()
        .has('Intent', 'id', intent.id)
        .addE('CONTAINS')
        .to('beta')
        .next();

      // Preserve the existing provenance contract for superseded stage outputs.
      await g
        .addV('Artifact')
        .property('id', artifactId)
        .property('intent_id', intent.id)
        .property('artifact_type', 'requirements-analysis')
        .property('title', 'Requirements')
        .property('created_by_stage_instance_id', 'si-req')
        .as('a')
        .V()
        .has('Intent', 'id', intent.id)
        .addE('CONTAINS')
        .to('a')
        .next();
      if (superseded) {
        await g
          .V()
          .has('Artifact', 'id', artifactId)
          .has('created_by_stage_instance_id', 'si-req')
          .property('superseded_at', new Date().toISOString())
          .next();
      }
      const res = await answerGate(sub, projectId, intent.id, humanTaskId);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).status).toBe('answered');
      expect(
        await g
          .V()
          .has('Question', 'id', humanTaskId)
          .out('INFLUENCES')
          .has('id', artifactId)
          .values('created_by_stage_instance_id')
          .toList(),
      ).toEqual(['si-req']);
      const question = await g.V().has('Question', 'id', humanTaskId).valueMap().next();
      expect(question.value.get('answered_by_name')[0]).toBe(`${sub}@x`);

      const detail = await handler({
        httpMethod: 'GET',
        path: `/projects/${projectId}/intents/${intent.id}`,
        pathParameters: { projectId, intentId: intent.id },
        ...claims(sub),
      });
      const event = JSON.parse(detail.body).events.find((e) => e.type === 'v2.question.answered');
      expect(event).toMatchObject({
        humanTaskId,
        answeredByName: `${sub}@x`,
        artifacts: [{ id: artifactId, title: 'Requirements' }],
      });
      // The gate carries a callbackId → the suspended orchestrator is resumed via
      // SendDurableExecutionCallbackSuccess (NOT a fresh Invoke).
      const cbCalls = lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand);
      expect(cbCalls).toHaveLength(1);
      expect(cbCalls[0].args[0].input.CallbackId).toBe('cb-h1');
      expect(orchestratorInvokes()).toHaveLength(0);
    },
  );

  it('does NOT resume when answering a sibling gate without a callbackId (D3)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h-sibling', { status: 'pending', callbackId: null });

    const res = await answerGate(sub, projectId, intent.id, 'h-sibling');
    expect(res.statusCode).toBe(200);
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(0);
  });

  it('409s a double-answer of the same gate (CAS on pending)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });

    expect((await answerGate(sub, projectId, intent.id, 'h1')).statusCode).toBe(200);
    expect((await answerGate(sub, projectId, intent.id, 'h1')).statusCode).toBe(409);
  });

  it('repairs WAITING to FAILED when the durable callback has expired', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    procStore.set(metaKey, {
      ...procStore.get(metaKey),
      status: 'WAITING',
      pendingHumanTaskId: 'h1',
      orchestratorRunId: 'run-old',
    });
    seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });
    const expired = new Error('callback timed out');
    expired.name = 'CallbackTimeoutException';
    lambdaMock.on(SendDurableExecutionCallbackSuccessCommand).rejectsOnce(expired);

    const res = await answerGate(sub, projectId, intent.id, 'h1');

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'durable_execution_expired' });
    expect(procStore.get(metaKey)).toMatchObject({
      status: 'FAILED',
      pendingHumanTaskId: null,
      failureReason: 'durable_callback_expired',
      orchestratorRunId: 'run-old',
    });
    expect(
      [...procStore.values()].some(
        (row) => row.type === 'Event' && row.eventType === 'v2.execution.repaired',
      ),
    ).toBe(true);
  });

  it('returns 503 and records an event when callback resume fails unexpectedly', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    procStore.set(metaKey, {
      ...procStore.get(metaKey),
      status: 'WAITING',
      pendingHumanTaskId: 'h1',
    });
    seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });
    lambdaMock
      .on(SendDurableExecutionCallbackSuccessCommand)
      .rejectsOnce(Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' }));

    const res = await answerGate(sub, projectId, intent.id, 'h1');

    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toMatchObject({
      code: 'durable_callback_resume_failed',
      retryable: true,
    });
    expect(procStore.get(metaKey).status).toBe('WAITING');
    expect(
      [...procStore.values()].some(
        (row) => row.type === 'Event' && row.eventType === 'v2.gate.resume_failed',
      ),
    ).toBe(true);
  });

  it('404s an unknown gate', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const res = await answerGate(sub, projectId, intent.id, 'h-missing');
    expect(res.statusCode).toBe(404);
  });
});

describe('realtime-token — denial paths', () => {
  it('403s a non-member', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/realtime-token`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(`outsider-${randomUUID()}`),
    });
    expect(res.statusCode).toBe(403);
  });

  it('404s an intent that does not belong to the project', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const otherProjectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${otherProjectId}/intents/${intent.id}/realtime-token`,
      pathParameters: { projectId: otherProjectId, intentId: intent.id },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('durable execution watchdog', () => {
  it('repairs stale active intents whose durable execution is terminal', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const stale = JSON.parse(
      (
        await createIntent(sub, projectId, {
          title: 'Stale',
          prompt: 'Build stale',
          scope: 'feature',
        })
      ).body,
    );
    const live = JSON.parse(
      (
        await createIntent(sub, projectId, {
          title: 'Live',
          prompt: 'Build live',
          scope: 'feature',
        })
      ).body,
    );
    const oldExpiry = '2024-01-01T00:00:00.000Z';
    procStore.set(keyOf(`EXEC#${stale.id}`, 'META'), {
      ...procStore.get(keyOf(`EXEC#${stale.id}`, 'META')),
      status: 'WAITING',
      pendingHumanTaskId: 'h-stale',
      orchestratorRunId: 'run-stale',
      orchestratorExpiresAt: oldExpiry,
      durableExecutionArn: 'arn:aws:lambda:durable:stale',
    });
    procStore.set(keyOf(`EXEC#${live.id}`, 'META'), {
      ...procStore.get(keyOf(`EXEC#${live.id}`, 'META')),
      status: 'WAITING',
      pendingHumanTaskId: 'h-live',
      orchestratorRunId: 'run-live',
      orchestratorExpiresAt: oldExpiry,
      durableExecutionArn: 'arn:aws:lambda:durable:live',
    });
    ddbMock.on(ScanCommand).callsFake((input) => {
      const values = input.ExpressionAttributeValues || {};
      return {
        Items: [...procStore.values()]
          .filter((i) => i.sk === values[':meta'])
          .map((i) => ({ ...i })),
      };
    });
    let durableLookup = 0;
    lambdaMock.on(GetDurableExecutionCommand).callsFake(() => ({
      Status: durableLookup++ === 0 ? 'TIMED_OUT' : 'RUNNING',
    }));

    const out = await handler({
      action: 'repair-durable-executions',
      candidates: [
        procStore.get(keyOf(`EXEC#${stale.id}`, 'META')),
        procStore.get(keyOf(`EXEC#${live.id}`, 'META')),
      ],
    });

    expect(out).toMatchObject({ checked: 2, repaired: 1, skipped: 1 });
    expect(procStore.get(keyOf(`EXEC#${stale.id}`, 'META'))).toMatchObject({
      status: 'FAILED',
      pendingHumanTaskId: null,
      failureReason: 'durable_execution_timed_out',
    });
    expect(procStore.get(keyOf(`EXEC#${live.id}`, 'META'))).toMatchObject({
      status: 'WAITING',
      pendingHumanTaskId: 'h-live',
    });
  });

  it('detects a failed durable execution before its configured expiry', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    procStore.set(metaKey, {
      ...procStore.get(metaKey),
      status: 'RUNNING',
      orchestratorRunId: 'run-failed-early',
      orchestratorExpiresAt: '2099-01-01T00:00:00.000Z',
      durableExecutionArn: 'arn:aws:lambda:durable:failed-early',
    });
    lambdaMock.on(GetDurableExecutionCommand).resolves({ Status: 'FAILED' });

    const out = await handler({
      action: 'repair-durable-executions',
      candidates: [procStore.get(metaKey)],
    });

    expect(out).toMatchObject({ checked: 1, repaired: 1, skipped: 0 });
    expect(procStore.get(metaKey)).toMatchObject({
      status: 'FAILED',
      failureReason: 'durable_execution_failed',
    });
  });

  it('does not overwrite a locally completed execution from a stale active-index read', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    const candidate = {
      ...procStore.get(metaKey),
      status: 'RUNNING',
      orchestratorRunId: 'run-finishing',
      durableExecutionArn: 'arn:aws:lambda:durable:finishing',
    };
    procStore.set(metaKey, { ...candidate });
    lambdaMock.on(GetDurableExecutionCommand).callsFake(() => {
      procStore.set(metaKey, {
        ...procStore.get(metaKey),
        status: 'SUCCEEDED',
        completedAt: '2026-07-21T10:00:00.000Z',
      });
      return { Status: 'FAILED' };
    });

    const out = await handler({
      action: 'repair-durable-executions',
      candidates: [{ ...candidate }],
    });

    expect(out).toEqual({ checked: 1, repaired: 0, skipped: 1, errors: [] });
    expect(procStore.get(metaKey)).toMatchObject({
      status: 'SUCCEEDED',
      completedAt: '2026-07-21T10:00:00.000Z',
    });
  });

  it('gives a legacy relaunch without an explicit expiry a fresh launch window', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    const candidate = {
      ...procStore.get(metaKey),
      status: 'CREATED',
      startedAt: '2024-01-01T00:00:00.000Z',
      updatedAt: new Date().toISOString(),
      orchestratorStartedAt: null,
      orchestratorExpiresAt: null,
      durableExecutionName: null,
      durableExecutionArn: null,
    };
    procStore.set(metaKey, { ...candidate });

    const out = await handler({
      action: 'repair-durable-executions',
      candidates: [{ ...candidate }],
    });

    expect(out).toEqual({ checked: 1, repaired: 0, skipped: 1, errors: [] });
    expect(procStore.get(metaKey).status).toBe('CREATED');
  });
});

describe('scheduled unit PR reconciliation', () => {
  const seedWait = ({
    executionId,
    runId = 'run-current',
    slug = 'views',
    repos = [{ repository: 'owner/web', provider: 'github', number: 12 }],
  }) => {
    procStore.set(keyOf(`EXEC#${executionId}`, 'META'), {
      pk: `EXEC#${executionId}`,
      sk: 'META',
      type: 'Execution',
      executionId,
      intentId: executionId,
      projectId: 'p-maintenance',
      status: 'RUNNING',
      orchestratorRunId: runId,
      gitProvider: 'github',
      repoProviders: Object.fromEntries(repos.map((repo) => [repo.repository, repo.provider])),
    });
    const snapshot = repos.map((repo) => ({
      repository: repo.repository,
      number: repo.number,
      state: 'open',
      headSha: `${repo.repository}-head`,
      targetSha: `${repo.repository}-target`,
    }));
    const wait = {
      pk: `EXEC#${executionId}`,
      sk: `UNIT#S1#${slug}`,
      type: 'Unit',
      executionId,
      sectionIndex: 1,
      slug,
      state: 'PR_READY',
      prWaitCallbackId: `callback-${executionId}`,
      prWaitRunId: runId,
      prWaitSnapshot: snapshot,
      GSI3PK: 'PR_WAITS',
      GSI3SK: `EXEC#${executionId}#UNIT#S1#${slug}`,
    };
    procStore.set(keyOf(wait.pk, wait.sk), wait);
    for (const repo of repos) {
      const row = {
        pk: `EXEC#${executionId}`,
        sk: `UNITPR#S1#${slug}#${encodeURIComponent(repo.repository)}`,
        type: 'UnitPullRequest',
        executionId,
        sectionIndex: 1,
        unitSlug: slug,
        repository: repo.repository,
        provider: repo.provider,
        number: repo.number,
        state: 'READY',
      };
      procStore.set(keyOf(row.pk, row.sk), row);
    }
    return { wait, snapshot };
  };

  it('does not wake an unchanged GitHub wait, then wakes a merge exactly once', async () => {
    const { wait, snapshot } = seedWait({ executionId: 'exec-github' });
    let state = 'open';
    sourceControlOperationHandler = (request) =>
      request.operation === 'pr-status'
        ? {
            number: 12,
            state,
            headSha: snapshot[0].headSha,
            targetSha: snapshot[0].targetSha,
          }
        : null;

    const unchanged = await handler({
      action: 'reconcile-provider-state',
      waits: [{ ...wait }],
      candidates: [],
    });
    expect(unchanged.prWaits).toMatchObject({ checked: 1, unchanged: 1, woken: 0 });
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(0);

    state = 'merged';
    const merged = await handler({
      action: 'reconcile-provider-state',
      waits: [{ ...wait }],
      candidates: [],
    });
    expect(merged.prWaits).toMatchObject({ checked: 1, woken: 1 });

    const duplicate = await handler({
      action: 'reconcile-provider-state',
      waits: [{ ...wait }],
      candidates: [],
    });
    expect(duplicate.prWaits).toMatchObject({ checked: 1, duplicates: 1 });
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(1);
  });

  it('reports an unavailable PR status without waking or clearing the wait', async () => {
    const { wait } = seedWait({ executionId: 'exec-status-unavailable' });
    sourceControlOperationHandler = () => null;

    const out = await handler({
      action: 'reconcile-provider-state',
      waits: [{ ...wait }],
      candidates: [],
    });

    expect(out.prWaits).toMatchObject({
      checked: 1,
      woken: 0,
      unchanged: 0,
      errors: [
        {
          executionId: 'exec-status-unavailable',
          unitSlug: 'views',
          error: 'PR status unavailable for owner/web#12',
        },
      ],
    });
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(0);
    expect(procStore.get(keyOf(wait.pk, wait.sk))).toMatchObject({
      prWaitCallbackId: wait.prWaitCallbackId,
      prWaitRunId: wait.prWaitRunId,
    });
  });

  it('wakes one multi-repository wait when a GitLab target branch moves', async () => {
    const repos = [
      { repository: 'owner/api', provider: 'github', number: 21 },
      { repository: 'group/web', provider: 'gitlab', number: 22 },
    ];
    const { wait, snapshot } = seedWait({ executionId: 'exec-multi', repos });
    const providers = [];
    sourceControlOperationHandler = (request) => {
      providers.push(request.provider);
      const before = snapshot.find((entry) => entry.repository === request.repo);
      return {
        number: request.args.number,
        state: 'open',
        headSha: before.headSha,
        targetSha: request.provider === 'gitlab' ? 'advanced-intent-head' : before.targetSha,
      };
    };

    const out = await handler({
      action: 'reconcile-provider-state',
      waits: [{ ...wait }],
      candidates: [],
    });

    expect(out.prWaits).toMatchObject({ checked: 1, woken: 1 });
    expect(providers.toSorted()).toEqual(['github', 'gitlab']);
    const result = JSON.parse(
      Buffer.from(
        lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)[0].args[0].input.Result,
      ).toString(),
    );
    expect(result.answer.reason).toBe('target_moved');
  });

  it('wakes queued feedback and drops a stale-run wait without resuming it', async () => {
    const current = seedWait({ executionId: 'exec-feedback' }).wait;
    const stale = seedWait({ executionId: 'exec-stale', runId: 'run-old' }).wait;
    procStore.set(keyOf('EXEC#exec-stale', 'META'), {
      ...procStore.get(keyOf('EXEC#exec-stale', 'META')),
      orchestratorRunId: 'run-new',
    });
    procStore.set(keyOf('EXEC#exec-feedback', 'FEEDBACK#S1#views#batch-1'), {
      pk: 'EXEC#exec-feedback',
      sk: 'FEEDBACK#S1#views#batch-1',
      type: 'FeedbackBatch',
      executionId: 'exec-feedback',
      sectionIndex: 1,
      unitSlug: 'views',
      batchId: 'batch-1',
      state: 'QUEUED',
    });

    const out = await handler({
      action: 'reconcile-provider-state',
      waits: [{ ...current }, { ...stale }],
      candidates: [],
    });

    expect(out.prWaits).toMatchObject({ checked: 2, woken: 1, stale: 1 });
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(1);
    expect(procStore.get(keyOf(stale.pk, stale.sk))).not.toHaveProperty('prWaitCallbackId');
  });
});

// ── Steering (docs/v2-steering.md) ──

const setStatus = (intentId, patch) => {
  const k = keyOf(`EXEC#${intentId}`, 'META');
  procStore.set(k, { ...procStore.get(k), ...patch });
};
// An open (or finished) Quorum edit session on an intent.
const seedQuorumEdit = (
  intentId,
  { editId = 'qe-open', state = 'AWAITING_APPROVAL', ...rest } = {},
) =>
  procStore.set(keyOf(`EXEC#${intentId}`, `QEDIT#${editId}`), {
    pk: `EXEC#${intentId}`,
    sk: `QEDIT#${editId}`,
    type: 'QuorumEdit',
    executionId: intentId,
    editId,
    artifactId: 'mr',
    state,
    callbackId: 'cb-decision',
    plan: { summary: 's', items: [{ artifactId: 'trends', action: 'update', rationale: 'r' }] },
    ...rest,
  });

const seedIntentAnchor = (intentId) =>
  g.addV('Intent').property('id', intentId).property('title', 'Intent').next();

describe('POST /gates/{id}/answer with steering', () => {
  it('does not expose the answer or resume its callback before attached steering commits', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });

    let releaseTransaction;
    transactWriteBarrier = new Promise((resolve) => {
      releaseTransaction = resolve;
    });
    const answerPromise = answerGate(sub, projectId, intent.id, 'h1', {
      answer: { ok: 1 },
      steering: 'Use the event bus.',
    });

    await vi.waitFor(() => {
      expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
    });
    const humanKey = keyOf(`EXEC#${intent.id}`, 'HUMAN#h1');
    expect(procStore.get(humanKey).status).toBe('pending');
    expect([...procStore.keys()].some((key) => key.includes('|STEER#'))).toBe(false);
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(0);

    releaseTransaction();
    const res = await answerPromise;

    expect(res.statusCode).toBe(200);
    expect(procStore.get(humanKey).status).toBe('answered');
    expect([...procStore.keys()].some((key) => key.includes('|STEER#'))).toBe(true);
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(1);
  });

  it('records a gate-steer STEER row + Steering vertex and still resumes the callback', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    await seedIntentAnchor(intent.id);
    seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });

    const res = await answerGate(sub, projectId, intent.id, 'h1', {
      answer: { ok: 1 },
      steering: 'Stop building REST — integrate with the event bus instead.',
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.status).toBe('answered');
    expect(body.steering).toMatchObject({
      kind: 'gate-steer',
      status: 'pending',
      targetGateId: 'h1',
      message: 'Stop building REST — integrate with the event bus instead.',
    });
    // The callback resume still fires (answer + steering ride together).
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(1);
    // STEER row surfaces on the detail DTO; the recorded event is in the feed.
    const detail = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/${intent.id}`,
          pathParameters: { projectId, intentId: intent.id },
          ...claims(sub),
        })
      ).body,
    );
    expect(detail.steering).toHaveLength(1);
    expect(detail.steering[0]).toMatchObject({ kind: 'gate-steer', status: 'pending' });
    expect(detail.events.some((e) => e.type === 'v2.steering.recorded')).toBe(true);
    // Neptune mirror: Steering vertex anchored to the Intent.
    expect(
      await g
        .V()
        .has('Intent', 'id', intent.id)
        .out('CONTAINS')
        .hasLabel('Steering')
        .has('kind', 'gate-steer')
        .hasNext(),
    ).toBe(true);
  });

  it('a plain answer records NO steering row', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h1', { status: 'pending' });
    const res = await answerGate(sub, projectId, intent.id, 'h1');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).steering).toBeNull();
    const steerRows = [...procStore.keys()].filter((k) => k.includes('|STEER#'));
    expect(steerRows).toHaveLength(0);
  });
});

describe('POST /gates/{id}/revise', () => {
  const revise = (sub, projectId, intentId, humanTaskId, message) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/gates/${humanTaskId}/revise`,
      pathParameters: { projectId, intentId, humanTaskId },
      body: JSON.stringify({ message }),
      ...claims(sub),
    });

  it('layers a revision STEER row on an answered gate (original answer immutable)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    await seedIntentAnchor(intent.id);
    await g
      .addV('Question')
      .property('id', 'h1')
      .property('intent_id', intent.id)
      .property('questions', '[{"text":"?"}]')
      .as('q')
      .V()
      .has('Intent', 'id', intent.id)
      .addE('CONTAINS')
      .to('q')
      .next();
    seedGate(intent.id, 'h1', { status: 'pending' });
    await answerGate(sub, projectId, intent.id, 'h1', { answer: { freeText: 'use REST' } });
    setStatus(intent.id, { status: 'RUNNING' });

    const res = await revise(sub, projectId, intent.id, 'h1', 'Actually: use the event bus.');
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body).toMatchObject({
      kind: 'revision',
      status: 'pending',
      targetGateId: 'h1',
      delivery: 'next-stage-start',
    });
    // The gate carries the revision marker; the original answer is untouched.
    const gateRow = procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h1'));
    expect(gateRow.revisionSteerId).toBe(body.steerId);
    expect(gateRow.answer).toEqual({ freeText: 'use REST' });
    // Graph: Steering --REVISES--> Question.
    expect(
      await g
        .V()
        .has('Steering', 'id', body.steerId)
        .out('REVISES')
        .has('Question', 'id', 'h1')
        .hasNext(),
    ).toBe(true);
  });

  it('reports next-resume delivery for a WAITING run', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h1', { status: 'pending' });
    await answerGate(sub, projectId, intent.id, 'h1');
    setStatus(intent.id, { status: 'WAITING' });
    const res = await revise(sub, projectId, intent.id, 'h1', 'correction');
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body).delivery).toBe('next-resume');
  });

  it('409s revising a still-pending gate (answer it instead)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h1', { status: 'pending' });
    const res = await revise(sub, projectId, intent.id, 'h1', 'correction');
    expect(res.statusCode).toBe(409);
  });

  it('409s revising after the intent SUCCEEDED (nothing left to steer)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h1', { status: 'pending' });
    await answerGate(sub, projectId, intent.id, 'h1');
    setStatus(intent.id, { status: 'SUCCEEDED' });
    const res = await revise(sub, projectId, intent.id, 'h1', 'correction');
    expect(res.statusCode).toBe(409);
  });

  it('400s an empty message', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h1', { status: 'answered' });
    const res = await revise(sub, projectId, intent.id, 'h1', '   ');
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /cancel', () => {
  const cancel = (sub, projectId, intentId) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/cancel`,
      pathParameters: { projectId, intentId },
      ...claims(sub),
    });

  it('retires a WAITING run: supersedes pending gates, wakes the callback, flips CANCELLED', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });
    setStatus(intent.id, { status: 'WAITING', pendingHumanTaskId: 'h1' });

    const res = await cancel(sub, projectId, intent.id);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).status).toBe('CANCELLED');
    // The gate is superseded (never answered) and the suspended orchestrator was
    // woken with the cancel sentinel so it can exit quietly.
    const gateRow = procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h1'));
    expect(gateRow.status).toBe('superseded');
    const cb = lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand);
    expect(cb).toHaveLength(1);
    expect(JSON.parse(Buffer.from(cb[0].args[0].input.Result).toString())).toMatchObject({
      cancelled: true,
    });
  });

  describe('with a Quorum edit open', () => {
    const park = async () => {
      const owner = `u-${randomUUID()}`;
      const requester = `u-${randomUUID()}`;
      const other = `u-${randomUUID()}`;
      const projectId = await seedV2Project(owner);
      await seedMembership(projectId, requester, 'member');
      await seedMembership(projectId, other, 'member');
      const intent = JSON.parse((await createIntent(owner, projectId)).body);
      seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });
      setStatus(intent.id, { status: 'WAITING', pendingHumanTaskId: 'h1' });
      seedQuorumEdit(intent.id, { requestedBy: requester });
      return { owner, requester, other, projectId, intent };
    };

    it("409s another member's cancel and leaves the run and its question as they were", async () => {
      const { other, projectId, intent } = await park();
      const res = await cancel(other, projectId, intent.id);
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body).code).toBe('quorum_edit_active');
      expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).status).toBe('WAITING');
      expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h1')).status).toBe('pending');
      expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(0);
    });

    it.each(['requester', 'owner'])('lets the edit %s cancel the run', async (who) => {
      const fixture = await park();
      const res = await cancel(fixture[who], fixture.projectId, fixture.intent.id);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).status).toBe('CANCELLED');
    });

    it('still cancels a CREATED run whose dispatch is stuck (no execution lock on cancel)', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      setStatus(intent.id, { status: 'CREATED' });
      expect((await cancel(sub, projectId, intent.id)).statusCode).toBe(200);
    });
  });

  it('denies a contributor on an active stage and leaves its question pending', async () => {
    const owner = randomUUID();
    const projectId = await seedV2Project(owner);
    const { id } = JSON.parse((await createIntent(owner, projectId)).body);
    const contributor = await seedStageContributor(projectId, owner, 'requirements');
    setStatus(id, { status: 'WAITING', pendingHumanTaskId: 'h1' });
    seedGate(id, 'h1', { callbackId: 'cb-h1' });
    const pk = `EXEC#${id}`;
    procStore.set(keyOf(pk, 'STAGE#si-req'), {
      pk,
      sk: 'STAGE#si-req',
      stageId: 'requirements',
      stageInstanceId: 'si-req',
      state: 'WAITING_FOR_HUMAN',
    });
    expectStageDenied(await cancel(contributor, projectId, id));
    expect(procStore.get(keyOf(pk, 'META')).status).toBe('WAITING');
    expect(procStore.get(keyOf(pk, 'HUMAN#h1')).status).toBe('pending');
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(0);
  });

  it('still cancels when the watchdog fails the woken run before the CANCELLED write', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });
    setStatus(intent.id, {
      status: 'WAITING',
      pendingHumanTaskId: 'h1',
      orchestratorRunId: 'run-1',
    });
    // The woken orchestrator exits, its durable execution SUCCEEDS, and the watchdog
    // repairs the same run WAITING → FAILED before cancel's own status CAS.
    lambdaMock.on(SendDurableExecutionCallbackSuccessCommand).callsFake(async () => {
      setStatus(intent.id, {
        status: 'FAILED',
        failureReason: 'durable_execution_succeeded',
        pendingHumanTaskId: null,
      });
      return {};
    });

    const res = await cancel(sub, projectId, intent.id);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).status).toBe('CANCELLED');
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).status).toBe('CANCELLED');
  });

  it.each([
    ['a relaunch replaced the run', { status: 'FAILED', orchestratorRunId: 'run-2' }],
    ['the run resumed', { status: 'RUNNING' }],
  ])('409s instead of 500 when %s during cancel', async (_label, patch) => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });
    setStatus(intent.id, {
      status: 'WAITING',
      pendingHumanTaskId: 'h1',
      orchestratorRunId: 'run-1',
    });
    lambdaMock.on(SendDurableExecutionCallbackSuccessCommand).callsFake(async () => {
      setStatus(intent.id, patch);
      return {};
    });

    const res = await cancel(sub, projectId, intent.id);
    expect(res.statusCode).toBe(409);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).status).toBe(patch.status);
  });

  it.each(['RUNNING', 'DRAFT', 'SUCCEEDED', 'CANCELLED'])(
    '409s cancelling a %s run',
    async (status) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      setStatus(intent.id, { status });
      const res = await cancel(sub, projectId, intent.id);
      expect(res.statusCode).toBe(409);
    },
  );

  it('stops the intent runtime session (best-effort) so the cancelled run frees its microVM', async () => {
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    try {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      setStatus(intent.id, {
        status: 'WAITING',
        environment: MANAGED_ENVIRONMENT_SNAPSHOT,
      });
      const res = await cancel(sub, projectId, intent.id);
      expect(res.statusCode).toBe(200);
      const stops = agentcoreMock.commandCalls(StopRuntimeSessionCommand);
      expect(stops).toHaveLength(1);
      expect(stops[0].args[0].input).toMatchObject({
        agentRuntimeArn: MANAGED_ENVIRONMENT_SNAPSHOT.runtimeArn,
        qualifier: MANAGED_ENVIRONMENT_SNAPSHOT.runtimeEndpoint,
      });
      expect(stops[0].args[0].input.runtimeSessionId.startsWith(`aidlc-intent-${intent.id}`)).toBe(
        true,
      );
    } finally {
      delete process.env.AGENTCORE_RUNTIME_ARN;
    }
  });
});

describe('DELETE /projects/{id}/intents/{intentId}', () => {
  const del = (sub, projectId, intentId) =>
    handler({
      httpMethod: 'DELETE',
      path: `/projects/${projectId}/intents/${intentId}`,
      pathParameters: { projectId, intentId },
      ...claims(sub),
    });

  const addMember = async (projectId, sub, role) => {
    await g.addV('User').property('id', sub).property('email', `${sub}@x`).next();

    await seedMembership(projectId, sub, role);
  };

  it('does not dispatch unknown nested DELETE routes as intent deletion', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const result = await handler({
      httpMethod: 'DELETE',
      path: `/projects/${projectId}/intents/${intent.id}/unknown`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });
    expect(result.statusCode).toBeGreaterThanOrEqual(400);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META'))).toBeTruthy();
  });

  it('deletes a DRAFT intent (no Neptune anchor yet) — 204 and the META row is gone', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);

    const res = await del(sub, projectId, intent.id);
    expect(res.statusCode).toBe(204);
    expect(procStore.has(keyOf(`EXEC#${intent.id}`, 'META'))).toBe(false);
    // Idempotent from the caller's view: the intent no longer exists.
    const again = await del(sub, projectId, intent.id);
    expect(again.statusCode).toBe(404);
  });

  it('keeps the intent and reports a retryable conflict while collaboration cleanup is pending', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    ddbMock
      .on(ScanCommand)
      .rejects(Object.assign(new Error('scan budget exhausted'), { code: 'YJS_CLEANUP_PENDING' }));
    const res = await del(sub, projectId, intent.id);
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('deletion_pending');
    expect(procStore.has(keyOf(`EXEC#${intent.id}`, 'META'))).toBe(true);
    expect(yjsStore.get(`scope#intent:${intent.id}`)?.deletedAt).toBeTruthy();
  });

  it('cascades the Neptune subgraph, drains the DDB partition and removes the Yjs docs', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const intentId = intent.id;
    // Graph: anchor + CONTAINS artifact + a discussion thread with a message.
    await seedIntentAnchor(intentId);
    await g
      .addV('Artifact')
      .property('id', `a-${intentId}`)
      .property('intent_id', intentId)
      .as('a')
      .V()
      .has('Intent', 'id', intentId)
      .addE('CONTAINS')
      .to('a')
      .next();
    await g
      .addV('Discussion')
      .property('id', `d-${intentId}`)
      .as('d')
      .addV('DiscussionMessage')
      .property('id', `m-${intentId}`)
      .as('m')
      .V()
      .has('Intent', 'id', intentId)
      .addE('HAS_DISCUSSION')
      .to('d')
      .select('d')
      .addE('HAS_MESSAGE')
      .to('m')
      .next();
    // Process rows beyond META: an answered gate + an output chunk.
    seedGate(intentId, 'h1', { status: 'answered' });
    procStore.set(keyOf(`EXEC#${intentId}`, 'OUTPUT#000000000001'), {
      pk: `EXEC#${intentId}`,
      sk: 'OUTPUT#000000000001',
      seq: 1,
      content: 'x',
    });
    // Intent-scoped realtime docs (+ one unrelated doc that must survive).
    yjsStore.set(`intent-presence-${intentId}`, {});
    yjsStore.set(`intent-sq-${intentId}-h1`, {});
    yjsStore.set(`intent-review-${intentId}-h1`, {});
    yjsStore.set(`intent-discussion-${intentId}-d-${intentId}`, {});
    yjsStore.set('unrelated-doc', {});
    setStatus(intentId, { status: 'SUCCEEDED' });

    const res = await del(sub, projectId, intentId);
    expect(res.statusCode).toBe(204);
    // Neptune: anchor + everything it contained is gone.
    expect(await g.V().has('Intent', 'id', intentId).hasNext()).toBe(false);
    expect(await g.V().has('Artifact', 'id', `a-${intentId}`).hasNext()).toBe(false);
    expect(await g.V().has('Discussion', 'id', `d-${intentId}`).hasNext()).toBe(false);
    expect(await g.V().has('DiscussionMessage', 'id', `m-${intentId}`).hasNext()).toBe(false);
    // DynamoDB: the whole EXEC# partition is drained.
    const leftover = [...procStore.keys()].filter((k) => k.startsWith(`EXEC#${intentId}|`));
    expect(leftover).toEqual([]);
    // Yjs: only the intent-scoped docs are removed.
    expect([...yjsStore.keys()]).toEqual(['unrelated-doc', `scope#intent:${intentId}`]);
    expect(yjsStore.get(`scope#intent:${intentId}`).deletedAt).toEqual(expect.any(Number));
  });

  it('purges every version of the intent native workspace exports from S3', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const intentId = intent.id;
    await seedIntentAnchor(intentId);
    setStatus(intentId, { status: 'SUCCEEDED' });

    const exportPrefix = `workflow-exports/${intentId}/`;
    const exportVersions = [
      { Key: `${exportPrefix}e1.zip`, VersionId: 'v1' },
      { Key: `${exportPrefix}e1.zip`, VersionId: 'v2' },
    ];
    s3Mock
      .on(ListObjectVersionsCommand)
      .callsFake((input) => (input.Prefix === exportPrefix ? { Versions: exportVersions } : {}));
    s3Mock.on(DeleteObjectsCommand).resolves({});

    const res = await del(sub, projectId, intentId);
    expect(res.statusCode).toBe(204);

    const deletes = s3Mock.commandCalls(DeleteObjectsCommand).map((call) => call.args[0].input);
    const exportDelete = deletes.find((input) =>
      input.Delete.Objects.some((object) => object.Key.startsWith(exportPrefix)),
    );
    expect(exportDelete).toBeDefined();
    expect(exportDelete.Delete.Objects).toEqual(exportVersions);
  });

  it('cascade sweeps the derived layer AND spares a sibling intent that shares an artifact id', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const victim = JSON.parse((await createIntent(sub, projectId)).body).id;
    const sibling = JSON.parse((await createIntent(sub, projectId)).body).id;
    await seedIntentAnchor(victim);
    await seedIntentAnchor(sibling);

    // Both intents own an Artifact with the SAME agent-chosen id 'requirements'
    // (the field-incident collision), each with a Section + a Story hanging off
    // it. Distinct vertices only because intent_id differs.
    const seedArtifactWithDerived = async (intentId) => {
      await g
        .addV('Artifact')
        .property('id', 'requirements')
        .property('intent_id', intentId)
        .property('artifact_type', 'requirements')
        .as('a')
        .V()
        .has('Intent', 'id', intentId)
        .addE('CONTAINS')
        .to('a')
        .next();
      await g
        .addV('Section')
        .property('id', 'section:requirements:overview')
        .property('intent_id', intentId)
        .as('sec')
        .V()
        .has('Artifact', 'id', 'requirements')
        .has('intent_id', intentId)
        .addE('HAS_SECTION')
        .to('sec')
        .next();
      await g
        .addV('Story')
        .property('id', `story:${intentId}:s-login`)
        .property('intent_id', intentId)
        .as('it')
        .V()
        .has('Artifact', 'id', 'requirements')
        .has('intent_id', intentId)
        .addE('HAS_ITEM')
        .to('it')
        .next();
    };
    await seedArtifactWithDerived(victim);
    await seedArtifactWithDerived(sibling);
    setStatus(victim, { status: 'SUCCEEDED' });

    const res = await del(sub, projectId, victim);
    expect(res.statusCode).toBe(204);

    // Victim's whole subtree is gone — including the derived layer (no orphan
    // leak: the previous cascade left Section/Story behind).
    expect(
      await g.V().has('Artifact', 'id', 'requirements').has('intent_id', victim).hasNext(),
    ).toBe(false);
    expect(
      await g
        .V()
        .has('Section', 'id', 'section:requirements:overview')
        .has('intent_id', victim)
        .hasNext(),
    ).toBe(false);
    expect(await g.V().has('Story', 'id', `story:${victim}:s-login`).hasNext()).toBe(false);

    // The sibling's same-id artifact and its derived layer SURVIVE intact.
    expect(
      await g.V().has('Artifact', 'id', 'requirements').has('intent_id', sibling).hasNext(),
    ).toBe(true);
    expect(
      await g
        .V()
        .has('Section', 'id', 'section:requirements:overview')
        .has('intent_id', sibling)
        .hasNext(),
    ).toBe(true);
    expect(await g.V().has('Story', 'id', `story:${sibling}:s-login`).hasNext()).toBe(true);
  });

  it('retires a WAITING run first: supersedes the pending gate and wakes the callback', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    await seedIntentAnchor(intent.id);
    seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });
    setStatus(intent.id, { status: 'WAITING', pendingHumanTaskId: 'h1' });

    const res = await del(sub, projectId, intent.id);
    expect(res.statusCode).toBe(204);
    // The suspended orchestrator was woken with the cancel sentinel so it can
    // exit quietly instead of writing into the deleted partition.
    const cb = lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand);
    expect(cb).toHaveLength(1);
    expect(JSON.parse(Buffer.from(cb[0].args[0].input.Result).toString())).toMatchObject({
      cancelled: true,
    });
    expect(procStore.has(keyOf(`EXEC#${intent.id}`, 'META'))).toBe(false);
  });

  it('409s deleting a RUNNING run (live orchestrator + agent session)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, { status: 'RUNNING' });
    const res = await del(sub, projectId, intent.id);
    expect(res.statusCode).toBe(409);
    expect(procStore.has(keyOf(`EXEC#${intent.id}`, 'META'))).toBe(true);
  });

  it('403s a plain member (owner/admin only); admin may delete', async () => {
    const owner = `u-${randomUUID()}`;
    const projectId = await seedV2Project(owner);
    const intent = JSON.parse((await createIntent(owner, projectId)).body);
    const member = `u-${randomUUID()}`;
    await addMember(projectId, member, 'member');
    const denied = await del(member, projectId, intent.id);
    expect(denied.statusCode).toBe(403);
    expect(procStore.has(keyOf(`EXEC#${intent.id}`, 'META'))).toBe(true);

    const admin = `u-${randomUUID()}`;
    await addMember(projectId, admin, 'admin');
    const allowed = await del(admin, projectId, intent.id);
    expect(allowed.statusCode).toBe(204);
  });

  it('404s an intent that belongs to a different project', async () => {
    const sub = `u-${randomUUID()}`;
    const projectA = await seedV2Project(sub);
    const projectB = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectA)).body);
    const res = await del(sub, projectB, intent.id);
    expect(res.statusCode).toBe(404);
    expect(procStore.has(keyOf(`EXEC#${intent.id}`, 'META'))).toBe(true);
  });
});

describe('POST /derive — manual graph-projection backfill', () => {
  // The route sits behind BOTH gates: project membership (like every intent
  // route) AND the platform-admin group.
  const adminClaims = (sub) => ({
    requestContext: {
      authorizer: { claims: { sub, email: `${sub}@x`, 'cognito:groups': 'platform-admin' } },
    },
  });
  const derive = (claimsBag, projectId, intentId) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/derive`,
      pathParameters: { projectId, intentId },
      body: null,
      ...claimsBag,
    });
  const seedMeta = (projectId, intentId, extra = {}) => {
    procStore.set(keyOf(`EXEC#${intentId}`, 'META'), {
      pk: `EXEC#${intentId}`,
      sk: 'META',
      type: 'Execution',
      executionId: intentId,
      intentId,
      projectId,
      status: 'WAITING',
      ...extra,
    });
  };

  beforeEach(() => {
    vi.stubEnv('AGENTCORE_RUNTIME_ARN', 'arn:aws:bedrock-agentcore:eu:1:runtime/x');
  });

  it('requires platform admin (a plain project owner is refused)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedMeta(projectId, 'i-plain');
    const res = await derive(claims(sub), projectId, 'i-plain');
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe('PLATFORM_ADMIN_REQUIRED');
  });

  it('refuses while RUNNING and 404s a project mismatch', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedMeta(projectId, 'i-run', { status: 'RUNNING' });
    expect((await derive(adminClaims(sub), projectId, 'i-run')).statusCode).toBe(409);
    seedMeta('another-project', 'i-other');
    expect((await derive(adminClaims(sub), projectId, 'i-other')).statusCode).toBe(404);
  });

  it('dispatches derive-artifacts to the runtime with the META enrichment/CLI snapshot', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedMeta(projectId, 'i-done', {
      status: 'SUCCEEDED',
      deriveEnrichment: 'llm',
      agentCli: 'claude',
      cliModels: { claude: 'us.anthropic.claude-haiku-4-5' },
      environment: MANAGED_ENVIRONMENT_SNAPSHOT,
    });
    agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
      response: {
        transformToString: async () =>
          JSON.stringify({
            ok: true,
            artifacts: ['a1'],
            sections: 2,
            items: 3,
            enrichment: 'llm',
            enriched: 1,
          }),
      },
    });
    const res = await derive(adminClaims(sub), projectId, 'i-done');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      ok: true,
      artifacts: ['a1'],
      items: 3,
      enriched: 1,
    });
    const call = agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)[0].args[0].input;
    expect(call).toMatchObject({
      agentRuntimeArn: MANAGED_ENVIRONMENT_SNAPSHOT.runtimeArn,
      qualifier: MANAGED_ENVIRONMENT_SNAPSHOT.runtimeEndpoint,
    });
    expect(call.runtimeSessionId.startsWith('aidlc-intent-i-done')).toBe(true);
    expect(call.runtimeSessionId.length).toBeGreaterThanOrEqual(33);
    expect(JSON.parse(Buffer.from(call.payload).toString('utf8'))).toMatchObject({
      command: 'derive-artifacts',
      projectId,
      intentId: 'i-done',
      executionId: 'i-done',
      enrichment: 'llm',
      requestedCli: 'claude',
      cliModels: { claude: 'us.anthropic.claude-haiku-4-5' },
    });
    const { gatewayGrant } = JSON.parse(Buffer.from(call.payload).toString('utf8'));
    await expect(verifiedGatewayGrant(gatewayGrant)).resolves.toMatchObject({
      mode: 'execution',
      projectId,
      intentId: 'i-done',
      executionId: 'i-done',
    });
  });

  it('maps a command-level failure to 422', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedMeta(projectId, 'i-fail', { status: 'FAILED' });
    agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
      response: {
        transformToString: async () =>
          JSON.stringify({ ok: false, reason: 'derive_failed', detail: 'neptune down' }),
      },
    });
    const res = await derive(adminClaims(sub), projectId, 'i-fail');
    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'derive_failed', detail: 'neptune down' });
  });
});

describe('POST /rewind', () => {
  // Two-stage plan for the pinned workflow (version 4, scope 'feature'):
  // design → implement, both led by the reserved 'orchestrator' ref so no AGENT
  // blocks are needed. Placement rows + catalog STAGE blocks feed the same
  // loadExecutionPlan the orchestrator uses.
  const seedPlan = () => {
    const placement = (stageId, order) =>
      procStore.set(keyOf('WF#default#aidlc-v2', `V#4#PLACEMENT#${stageId}`), {
        pk: 'WF#default#aidlc-v2',
        sk: `V#4#PLACEMENT#${stageId}`,
        stageId,
        order,
        scopeMembership: { feature: 'EXECUTE' },
      });
    placement('design', 1);
    placement('implement', 2);
    const stageBlock = (stageId) =>
      procStore.set(keyOf(`BLOCK#${stageId}`, 'META'), {
        pk: `BLOCK#${stageId}`,
        sk: 'META',
        GSI1PK: 'TENANT#default#STAGE',
        GSI1SK: `NAME#${stageId}`,
        id: stageId,
        blockId: stageId,
        type: 'STAGE',
        version: 1,
        mode: 'inline',
        leadAgent: 'orchestrator',
        produces: [],
        consumes: [],
      });
    stageBlock('design');
    stageBlock('implement');
  };

  const siOf = (stageId) => planStageInstanceId('aidlc-v2@4', stageId);

  const seedStageRow = (intentId, stageId, state = 'SUCCEEDED') =>
    procStore.set(keyOf(`EXEC#${intentId}`, `STAGE#${siOf(stageId)}`), {
      pk: `EXEC#${intentId}`,
      sk: `STAGE#${siOf(stageId)}`,
      type: 'Stage',
      executionId: intentId,
      stageInstanceId: siOf(stageId),
      stageId,
      state,
      attempt: 0,
      cli: 'claude',
      cliSessionId: 'sess-1',
    });

  const rewind = (sub, projectId, intentId, body) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/rewind`,
      pathParameters: { projectId, intentId },
      body: JSON.stringify(body),
      ...claims(sub),
    });

  it('denies a contributor on the rewind target before resetting or relaunching it', async () => {
    const owner = randomUUID();
    const projectId = await seedV2Project(owner);
    seedPlan();
    const { id } = JSON.parse((await createIntent(owner, projectId)).body);
    const contributor = await seedStageContributor(projectId, owner, 'implement');
    setStatus(id, { status: 'WAITING' });
    seedStageRow(id, 'design');
    seedStageRow(id, 'implement', 'WAITING_FOR_HUMAN');
    expectStageDenied(await rewind(contributor, projectId, id, { fromStageId: 'implement' }));
    expect(procStore.get(keyOf(`EXEC#${id}`, `STAGE#${siOf('implement')}`))).toMatchObject({
      state: 'WAITING_FOR_HUMAN',
      attempt: 0,
    });
    expect(archiveArtifactsSpy).not.toHaveBeenCalled();
    expect(orchestratorInvokes()).toHaveLength(0);
  });

  it('lets a member retry a FAILED run but keeps guidance a stage decision', async () => {
    const owner = randomUUID();
    const projectId = await seedV2Project(owner);
    seedPlan();
    const { id } = JSON.parse((await createIntent(owner, projectId)).body);
    const contributor = await seedStageContributor(projectId, owner, 'implement');
    setStatus(id, { status: 'FAILED' });
    seedStageRow(id, 'design');
    seedStageRow(id, 'implement', 'FAILED');
    expectStageDenied(
      await rewind(contributor, projectId, id, { fromStageId: 'implement', guidance: 'Use X' }),
    );
    expect(orchestratorInvokes()).toHaveLength(0);
    expect(
      (await rewind(contributor, projectId, id, { fromStageId: 'implement' })).statusCode,
    ).toBe(202);
    expect(orchestratorInvokes()).toHaveLength(1);
  });

  it.each([
    ['eg-halt-s1-r0-run-1', ['retry', 'skip', 'abort']],
    ['eg-lane-retry-s1-api-build-run-1', ['retry', 'request-changes', 'leave-failed']],
  ])(
    'lets a member choose only Retry on engine failure question %s',
    async (humanTaskId, options) => {
      const owner = randomUUID();
      const projectId = await seedV2Project(owner);
      seedPlan();
      const { id } = JSON.parse((await createIntent(owner, projectId)).body);
      const contributor = await seedStageContributor(projectId, owner, 'design');
      setStatus(id, { status: 'WAITING', pendingHumanTaskId: humanTaskId });
      seedGate(id, humanTaskId, { callbackId: 'cb-engine', stageInstanceId: null });
      Object.assign(procStore.get(keyOf(`EXEC#${id}`, `HUMAN#${humanTaskId}`)), {
        kind: 'approval',
        options,
        sectionIndex: 1,
      });
      expectStageDenied(
        await answerGate(contributor, projectId, id, humanTaskId, { answer: options[1] }),
      );
      expectStageDenied(
        await answerGate(contributor, projectId, id, humanTaskId, {
          answer: 'retry',
          steering: 'change scope',
        }),
      );
      const result = await answerGate(contributor, projectId, id, humanTaskId, { answer: 'retry' });
      expect(result.statusCode).toBe(200);
      expect(procStore.get(keyOf(`EXEC#${id}`, `HUMAN#${humanTaskId}`)).status).toBe('answered');
    },
  );

  it('keeps an earlier stage and an aborted run a stage decision for members', async () => {
    const owner = randomUUID();
    const projectId = await seedV2Project(owner);
    seedPlan();
    const { id } = JSON.parse((await createIntent(owner, projectId)).body);
    const contributor = await seedStageContributor(projectId, owner, 'implement');
    const decidedByProductOwner = {
      decisionMakerRoles: ['product-owner'],
      contributorRoles: ['business-analyst'],
    };
    seedStagePolicies([
      { stageId: 'design', permissions: decidedByProductOwner },
      { stageId: 'implement', permissions: decidedByProductOwner },
    ]);
    setStatus(id, { status: 'FAILED' });
    seedStageRow(id, 'design', 'SUCCEEDED');
    seedStageRow(id, 'implement', 'FAILED');
    expectStageDenied(await rewind(contributor, projectId, id, { fromStageId: 'design' }));
    expect(procStore.get(keyOf(`EXEC#${id}`, `STAGE#${siOf('design')}`)).state).toBe('SUCCEEDED');
    setStatus(id, {
      status: 'FAILED',
      failure: { code: 'section_aborted', message: 'human aborted' },
    });
    expectStageDenied(await rewind(contributor, projectId, id, { fromStageId: 'implement' }));
    expect(archiveArtifactsSpy).not.toHaveBeenCalled();
    expect(orchestratorInvokes()).toHaveLength(0);
    expect((await rewind(owner, projectId, id, { fromStageId: 'implement' })).statusCode).toBe(202);
  });

  describe('edit lock', () => {
    const park = async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedPlan();
      const { id } = JSON.parse((await createIntent(sub, projectId)).body);
      setStatus(id, { status: 'WAITING' });
      seedStageRow(id, 'design');
      seedStageRow(id, 'implement', 'WAITING_FOR_HUMAN');
      return { sub, projectId, id };
    };

    it.each(['PLANNING', 'AWAITING_APPROVAL', 'APPLYING'])(
      '409s a rewind while a Quorum edit is %s, before touching the run',
      async (state) => {
        const { sub, projectId, id } = await park();
        seedQuorumEdit(id, { state });
        const res = await rewind(sub, projectId, id, { fromStageId: 'implement' });
        expect(res.statusCode).toBe(409);
        expect(JSON.parse(res.body).code).toBe('quorum_edit_active');
        expect(procStore.get(keyOf(`EXEC#${id}`, 'META')).status).toBe('WAITING');
        expect(procStore.get(keyOf(`EXEC#${id}`, `STAGE#${siOf('implement')}`)).attempt).toBe(0);
        expect(archiveArtifactsSpy).not.toHaveBeenCalled();
        expect(orchestratorInvokes()).toHaveLength(0);
      },
    );

    it.each(['SUCCEEDED', 'FAILED', 'REJECTED', 'CANCELLED'])(
      'rewinds past a Quorum edit that already ended %s (older records)',
      async (state) => {
        const { sub, projectId, id } = await park();
        seedQuorumEdit(id, { state });
        expect((await rewind(sub, projectId, id, { fromStageId: 'implement' })).statusCode).toBe(
          202,
        );
      },
    );
  });

  describe('stage fences on a restart', () => {
    // `design` is decided by the member's business role, `implement` by the
    // product owner (or the other way round when `memberDecides` says so).
    const seedFencedRun = async ({ memberDecides }) => {
      const owner = randomUUID();
      const member = randomUUID();
      const projectId = await seedV2Project(owner);
      seedPlan();
      const { id } = JSON.parse((await createIntent(owner, projectId)).body);
      await seedMembership(projectId, member, 'member');
      for (const [userId, role] of [
        [owner, 'product-owner'],
        [member, 'business-analyst'],
      ])
        await membershipStore.changeLocalRoles({
          spaceId: projectId,
          userId,
          actorId: owner,
          localRoles: [role],
        });
      const permissions = (stageId) => ({
        decisionMakerRoles: [
          memberDecides.includes(stageId) ? 'business-analyst' : 'product-owner',
        ],
        contributorRoles: [],
      });
      seedStagePolicies([
        { stageId: 'design', permissions: permissions('design') },
        { stageId: 'implement', permissions: permissions('implement') },
      ]);
      return { owner, member, projectId, id };
    };

    const expectRunUntouched = (id, gateId) => {
      expect(procStore.get(keyOf(`EXEC#${id}`, `HUMAN#${gateId}`)).status).toBe('pending');
      expect(procStore.get(keyOf(`EXEC#${id}`, 'META')).status).toBe('WAITING');
      expect(archiveArtifactsSpy).not.toHaveBeenCalled();
      expect(orchestratorInvokes()).toHaveLength(0);
    };

    it('denies restarting at a stage the member decides while the run is parked on another', async () => {
      const { member, projectId, id } = await seedFencedRun({ memberDecides: ['implement'] });
      setStatus(id, { status: 'WAITING', currentStage: 'design', pendingHumanTaskId: 'h1' });
      seedStageRow(id, 'design', 'WAITING_FOR_HUMAN');
      seedGate(id, 'h1', { callbackId: 'cb-h1', stageInstanceId: siOf('design') });
      expectStageDenied(await rewind(member, projectId, id, { fromStageId: 'implement' }));
      expect(procStore.get(keyOf(`EXEC#${id}`, `STAGE#${siOf('design')}`)).state).toBe(
        'WAITING_FOR_HUMAN',
      );
      expectRunUntouched(id, 'h1');
    });

    it('denies a rewind whose reset reaches a stage the member does not decide', async () => {
      const { member, projectId, id } = await seedFencedRun({ memberDecides: ['design'] });
      setStatus(id, { status: 'WAITING', currentStage: 'design', pendingHumanTaskId: 'h1' });
      seedStageRow(id, 'design', 'WAITING_FOR_HUMAN');
      seedGate(id, 'h1', { callbackId: 'cb-h1', stageInstanceId: siOf('design') });
      expectStageDenied(await rewind(member, projectId, id, { fromStageId: 'design' }));
      expectRunUntouched(id, 'h1');
    });

    it('denies a rewind while a pending gate belongs to a stage the member does not decide', async () => {
      const { member, projectId, id } = await seedFencedRun({ memberDecides: ['implement'] });
      // No stage row is live; only the gate records where the run is parked.
      setStatus(id, { status: 'WAITING', pendingHumanTaskId: 'h1' });
      seedStageRow(id, 'design', 'SUCCEEDED');
      seedGate(id, 'h1', { callbackId: 'cb-h1', stageInstanceId: siOf('design') });
      expectStageDenied(await rewind(member, projectId, id, { fromStageId: 'implement' }));
      expectRunUntouched(id, 'h1');
    });

    it('denies a rewind while a lane waits without a gate on a stage the member does not decide', async () => {
      const { member, projectId, id } = await seedFencedRun({ memberDecides: ['implement'] });
      // An orphaned wait: the lane row is parked, no gate, and currentStage
      // names another stage.
      setStatus(id, { status: 'WAITING', currentStage: 'implement' });
      seedStageRow(id, 'design', 'WAITING_FOR_HUMAN');
      seedStageRow(id, 'implement', 'SUCCEEDED');
      expectStageDenied(await rewind(member, projectId, id, { fromStageId: 'implement' }));
      expect(procStore.get(keyOf(`EXEC#${id}`, `STAGE#${siOf('design')}`)).state).toBe(
        'WAITING_FOR_HUMAN',
      );
      expect(procStore.get(keyOf(`EXEC#${id}`, `STAGE#${siOf('implement')}`)).attempt).toBe(0);
      expect(orchestratorInvokes()).toHaveLength(0);
    });

    it('denies the recovery retry of a FAILED run while a pending gate belongs to a stage the member does not decide', async () => {
      const { member, projectId, id } = await seedFencedRun({ memberDecides: [] });
      setStatus(id, { status: 'FAILED' });
      seedStageRow(id, 'design', 'SUCCEEDED');
      seedStageRow(id, 'implement', 'FAILED');
      seedGate(id, 'h1', { callbackId: 'cb-h1', stageInstanceId: siOf('design') });
      expectStageDenied(await rewind(member, projectId, id, { fromStageId: 'implement' }));
      expect(procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#h1')).status).toBe('pending');
      expect(procStore.get(keyOf(`EXEC#${id}`, 'META')).status).toBe('FAILED');
      expect(orchestratorInvokes()).toHaveLength(0);
    });

    const cancelRun = (sub, projectId, intentId) =>
      handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intentId}/cancel`,
        pathParameters: { projectId, intentId },
        ...claims(sub),
      });

    it('denies a cancel while a pending gate belongs to a stage the member does not decide', async () => {
      const { member, projectId, id } = await seedFencedRun({ memberDecides: ['design'] });
      // No live row and no currentStage: the fallback names the first stage,
      // which the member decides; only the gate belongs to another role.
      setStatus(id, { status: 'WAITING', pendingHumanTaskId: 'h1' });
      seedStageRow(id, 'design', 'SUCCEEDED');
      seedStageRow(id, 'implement', 'SUCCEEDED');
      seedGate(id, 'h1', { callbackId: 'cb-h1', stageInstanceId: siOf('implement') });
      expectStageDenied(await cancelRun(member, projectId, id));
      expect(procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#h1')).status).toBe('pending');
      expect(procStore.get(keyOf(`EXEC#${id}`, 'META')).status).toBe('WAITING');
      expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(0);
    });

    it('lets a member who decides the gate and the first stage cancel a run that names no stage', async () => {
      const { member, projectId, id } = await seedFencedRun({
        memberDecides: ['design', 'implement'],
      });
      setStatus(id, { status: 'WAITING', pendingHumanTaskId: 'h1' });
      seedStageRow(id, 'implement', 'SUCCEEDED');
      seedGate(id, 'h1', { callbackId: 'cb-h1', stageInstanceId: siOf('implement') });
      const res = await cancelRun(member, projectId, id);
      expect(res.statusCode).toBe(200);
      expect(procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#h1')).status).toBe('superseded');
    });

    it('lets a member who decides every affected stage restart the run', async () => {
      const { member, projectId, id } = await seedFencedRun({
        memberDecides: ['design', 'implement'],
      });
      setStatus(id, { status: 'WAITING', currentStage: 'design', pendingHumanTaskId: 'h1' });
      seedStageRow(id, 'design', 'WAITING_FOR_HUMAN');
      seedGate(id, 'h1', { callbackId: 'cb-h1', stageInstanceId: siOf('design') });
      expect((await rewind(member, projectId, id, { fromStageId: 'design' })).statusCode).toBe(202);
      expect(procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#h1')).status).toBe('superseded');
    });

    it('lets the space owner restart a run parked on a stage another role decides', async () => {
      const { owner, projectId, id } = await seedFencedRun({ memberDecides: ['implement'] });
      setStatus(id, { status: 'WAITING', currentStage: 'design', pendingHumanTaskId: 'h1' });
      seedStageRow(id, 'design', 'WAITING_FOR_HUMAN');
      seedGate(id, 'h1', { callbackId: 'cb-h1', stageInstanceId: siOf('design') });
      expect((await rewind(owner, projectId, id, { fromStageId: 'implement' })).statusCode).toBe(
        202,
      );
    });
  });

  it('rejects HTTP before stopping a parked runtime or resetting work, then accepts corrected settings', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedPlan();
    const servers = { tool: { type: 'http', url: 'http://legacy.example/mcp' } };
    ssmMock.on(GetParameterCommand, { Name: '/collab/dev/custom-mcp-servers' }).resolves({
      Parameter: { Value: JSON.stringify(servers) },
    });
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, { status: 'WAITING' });
    seedStageRow(intent.id, 'design');
    seedStageRow(intent.id, 'implement', 'WAITING_FOR_HUMAN');
    const key = keyOf(`EXEC#${intent.id}`, 'META');
    const before = { ...procStore.get(key) };

    const blocked = await rewind(sub, projectId, intent.id, { fromStageId: 'implement' });
    expect(blocked.statusCode).toBe(400);
    expect(JSON.parse(blocked.body).code).toBe('mcp_config_error');
    expect(procStore.get(key)).toEqual(before);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('implement')}`)).attempt).toBe(0);
    expect(archiveArtifactsSpy).not.toHaveBeenCalled();
    expect(agentcoreMock.calls()).toHaveLength(0);
    expect(orchestratorInvokes()).toHaveLength(0);

    const corrected = { tool: { type: 'http', url: 'https://legacy.example/mcp' } };
    ssmMock.on(GetParameterCommand, { Name: '/collab/dev/custom-mcp-servers' }).resolves({
      Parameter: { Value: JSON.stringify(corrected) },
    });
    expect((await rewind(sub, projectId, intent.id, { fromStageId: 'implement' })).statusCode).toBe(
      202,
    );
    expect(procStore.get(key).mcpServersByTier).toEqual({ global: corrected, project: {} });
    expect(orchestratorInvokes()).toHaveLength(1);
  });

  it('resets the target stage + downstream, supersedes their artifacts, relaunches at the stage', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, { status: 'SUCCEEDED' });
    seedStageRow(intent.id, 'design');
    seedStageRow(intent.id, 'implement');
    procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('implement')}`)).pendingCodeCommitRefs =
      [{ repo: 'owner/repo', sha: 'a'.repeat(40) }];
    procStore.set(keyOf(`EXEC#${intent.id}`, 'CHECKPOINT'), {
      pk: `EXEC#${intent.id}`,
      sk: 'CHECKPOINT',
      checkpointId: 'stale-checkpoint',
    });
    await seedIntentAnchor(intent.id);
    const seedArtifact = async (id, stageId) => {
      await g
        .addV('Artifact')
        .property('id', id)
        .property('intent_id', intent.id)
        .property('artifact_type', 'doc')
        .property('title', id)
        .property('content', `content:${id}`)
        .property('created_at', '2026-01-01T00:00:00.000Z')
        .property('created_by_stage_instance_id', siOf(stageId))
        .as('a')
        .V()
        .has('Intent', 'id', intent.id)
        .addE('CONTAINS')
        .to('a')
        .next();
    };
    await seedArtifact('a-design', 'design');
    await seedArtifact('a-impl', 'implement');

    const res = await rewind(sub, projectId, intent.id, {
      fromStageId: 'implement',
      guidance:
        'The implementation used REST; redo it against the event bus and revert the REST commits.',
    });
    expect(res.statusCode).toBe(202);
    const body = JSON.parse(res.body);
    expect(body.intent.status).toBe('CREATED');
    expect(body.intent.rewindFromStageId).toBe('implement');
    expect(body.steering).toMatchObject({ kind: 'rewind', targetStageId: 'implement' });
    expect(procStore.has(keyOf(`EXEC#${intent.id}`, 'CHECKPOINT'))).toBe(false);

    // The target stage is reset (attempt+1, session cleared); upstream is untouched.
    const implRow = procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('implement')}`));
    expect(implRow).toMatchObject({
      state: 'PENDING',
      attempt: 1,
      cliSessionId: null,
      pendingCodeCommitRefs: null,
    });
    const designRow = procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('design')}`));
    expect(designRow.state).toBe('SUCCEEDED');

    // Only the reset stage's artifact is superseded (lineage kept, not deleted).
    const impl = await g.V().has('Artifact', 'id', 'a-impl').valueMap().next();
    expect(impl.value.get('superseded_at')).toBeDefined();
    const design = await g.V().has('Artifact', 'id', 'a-design').valueMap().next();
    expect(design.value.get('superseded_at')).toBeUndefined();

    // The prior head is immutable history, linked by deterministic generation.
    const archived = await g
      .V()
      .has('Artifact', 'id', 'a-impl')
      .out('HAS_VERSION')
      .valueMap()
      .next();
    expect(archived.value.get('id')[0]).toBe('a-impl:v1');
    expect(archived.value.get('content')[0]).toBe('content:a-impl');
    expect(archived.value.get('generation')[0]).toBe(1);

    // Normal detail excludes the superseded head while history remains
    // authenticated and read-only.
    const detail = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/${intent.id}`,
          pathParameters: { projectId, intentId: intent.id },
          ...claims(sub),
        })
      ).body,
    );
    expect(detail.artifacts.map((artifact) => artifact.id)).toEqual(['a-design']);
    const versionsRes = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}/artifacts/a-impl/versions`,
      pathParameters: { projectId, intentId: intent.id, artifactId: 'a-impl' },
      ...claims(sub),
    });
    expect(versionsRes.statusCode).toBe(200);
    const versions = JSON.parse(versionsRes.body);
    expect(versions.current).toBeNull();
    expect(versions.versions[0]).toMatchObject({
      versionId: 'a-impl:v1',
      generation: 1,
      stageAttempt: 0,
      restartReason: expect.stringContaining('Rewind to implement'),
    });
    const versionRes = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}/artifacts/a-impl/versions/a-impl%3Av1`,
      pathParameters: {
        projectId,
        intentId: intent.id,
        artifactId: 'a-impl',
        versionId: 'a-impl:v1',
      },
      ...claims(sub),
    });
    expect(versionRes.statusCode).toBe(200);
    expect(JSON.parse(versionRes.body)).toMatchObject({
      versionId: 'a-impl:v1',
      content: 'content:a-impl',
      current: false,
    });

    // Relaunched at the rewind point.
    const calls = orchestratorInvokes();
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(Buffer.from(calls[0].args[0].input.Payload).toString());
    expect(payload).toMatchObject({ action: 'start', startAtStageId: 'implement' });
  });

  it('retires a parked WAITING run before relaunching (gate superseded + sentinel)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedStageRow(intent.id, 'design');
    seedStageRow(intent.id, 'implement', 'WAITING_FOR_HUMAN');
    seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });
    setStatus(intent.id, { status: 'WAITING', pendingHumanTaskId: 'h1' });

    const res = await rewind(sub, projectId, intent.id, {
      fromStageId: 'implement',
      guidance: 'wrong direction',
    });
    expect(res.statusCode).toBe(202);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h1')).status).toBe('superseded');
    const cb = lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand);
    expect(cb).toHaveLength(1);
    expect(JSON.parse(Buffer.from(cb[0].args[0].input.Result).toString())).toMatchObject({
      cancelled: true,
    });
    // META cleared of the pending gate pointer.
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).pendingHumanTaskId).toBeNull();
  });

  it('leaves restart state untouched and does not relaunch when archival fails', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedStageRow(intent.id, 'design');
    seedStageRow(intent.id, 'implement', 'WAITING_FOR_HUMAN');
    seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });
    setStatus(intent.id, { status: 'WAITING', pendingHumanTaskId: 'h1' });
    const metaBefore = structuredClone(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')));
    const stageBefore = structuredClone(
      procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('implement')}`)),
    );
    const gateBefore = structuredClone(procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h1')));
    archiveArtifactsSpy.mockRejectedValueOnce(new Error('archive unavailable'));

    const res = await rewind(sub, projectId, intent.id, {
      fromStageId: 'implement',
      guidance: 'redo it',
    });

    expect(res.statusCode).toBe(500);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META'))).toEqual(metaBefore);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('implement')}`))).toEqual(
      stageBefore,
    );
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h1'))).toEqual(gateBefore);
    expect(orchestratorInvokes()).toHaveLength(0);
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(0);
    expect(agentcoreMock.commandCalls(StopRuntimeSessionCommand)).toHaveLength(0);
    expect([...procStore.keys()].filter((key) => key.includes('|STEER#'))).toHaveLength(0);
  });

  it('409s a rewind while RUNNING (steering is deterministic — wait for the stage)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, { status: 'RUNNING' });
    const res = await rewind(sub, projectId, intent.id, {
      fromStageId: 'implement',
      guidance: 'nope',
    });
    expect(res.statusCode).toBe(409);
    expect(orchestratorInvokes()).toHaveLength(0);
  });

  it('400s an unknown stage, listing the plan stages', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, { status: 'FAILED' });
    const res = await rewind(sub, projectId, intent.id, {
      fromStageId: 'nonsense',
      guidance: 'x',
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).stages).toEqual(['design', 'implement']);
  });

  it('relaunches a cancelled autonomous intent gated: cancel withdraws the grant', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedStageRow(intent.id, 'design');
    seedStageRow(intent.id, 'implement', 'WAITING_FOR_HUMAN');
    const grant = {
      source: 'create',
      grantedAt: '2026-01-01T00:00:00.000Z',
      grantedBy: sub,
      grantedByName: `${sub}@x`,
    };
    setStatus(intent.id, {
      status: 'WAITING',
      constructionGateAutonomy: 'autonomous',
      constructionGateAutonomyGrant: grant,
    });

    const cancelled = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/cancel`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });
    expect(cancelled.statusCode).toBe(200);
    expect(JSON.parse(cancelled.body).constructionGateAutonomy).toBeNull();
    const meta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
    expect(meta.constructionGateAutonomy).toBeNull();
    // The original grant stays on record, with who withdrew it, when, and how.
    expect(meta.constructionGateAutonomyGrant).toEqual({
      ...grant,
      revokedAt: expect.any(String),
      revokedBy: sub,
      revokedByName: `${sub}@x`,
      revokedSource: 'cancel',
    });

    const res = await rewind(sub, projectId, intent.id, { fromStageId: 'implement' });
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).intent.constructionGateAutonomy).toBeNull();
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).constructionGateAutonomy).toBeNull();
  });

  it('accepts a guidance-less rewind as a plain retry (no steering row)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedStageRow(intent.id, 'design');
    seedStageRow(intent.id, 'implement', 'FAILED');
    const pendingCodeCommitRefs = [{ repo: 'owner/repo', sha: 'a'.repeat(40) }];
    procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('implement')}`)).pendingCodeCommitRefs =
      pendingCodeCommitRefs;
    setStatus(intent.id, { status: 'FAILED' });
    const res = await rewind(sub, projectId, intent.id, { fromStageId: 'implement' });
    expect(res.statusCode).toBe(202);
    const body = JSON.parse(res.body);
    expect(body.intent.status).toBe('CREATED');
    expect(body.steering).toBeNull();
    // No STEER row — a retry injects nothing into the restarted stage.
    expect([...procStore.keys()].filter((k) => k.includes('|STEER#'))).toHaveLength(0);
    // The failed stage is reset for attempt 2; upstream is untouched.
    const implRow = procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('implement')}`));
    expect(implRow).toMatchObject({
      state: 'PENDING',
      attempt: 1,
      pendingCodeCommitRefs,
    });
    const designRow = procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('design')}`));
    expect(designRow.state).toBe('SUCCEEDED');
    // Relaunched at the retried stage.
    const calls = orchestratorInvokes();
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(Buffer.from(calls[0].args[0].input.Payload).toString());
    expect(payload).toMatchObject({ action: 'start', startAtStageId: 'implement' });
  });

  it('leaves a failed relaunch recoverable instead of restoring WAITING on a superseded gate', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, { status: 'WAITING', pendingHumanTaskId: 'h1' });
    seedStageRow(intent.id, 'implement', 'FAILED');
    seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });
    lambdaMock
      .on(InvokeCommand, { FunctionName: 'orchestrator-test' })
      .rejectsOnce(new Error('invoke failed'));
    const res = await rewind(sub, projectId, intent.id, {
      fromStageId: 'implement',
      guidance: 'x',
    });
    expect(res.statusCode).toBe(500);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META'))).toMatchObject({
      status: 'FAILED',
      pendingHumanTaskId: null,
      failureReason: 'rewind_relaunch_failed',
    });
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h1')).status).toBe('superseded');
  });

  it('stops the intent runtime session BEFORE relaunching (zombie-session fix)', async () => {
    // Field incident: an image redeploy does not kill a live session — the
    // rewound run kept executing on the pre-fix microVM. The rewind must stop
    // the session so the relaunch starts fresh on the current image.
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    try {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedPlan();
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      setStatus(intent.id, {
        status: 'FAILED',
        environment: MANAGED_ENVIRONMENT_SNAPSHOT,
      });
      seedStageRow(intent.id, 'implement', 'FAILED');
      const res = await rewind(sub, projectId, intent.id, { fromStageId: 'implement' });
      expect(res.statusCode).toBe(202);
      const stops = agentcoreMock.commandCalls(StopRuntimeSessionCommand);
      expect(stops).toHaveLength(1);
      expect(stops[0].args[0].input).toMatchObject({
        agentRuntimeArn: MANAGED_ENVIRONMENT_SNAPSHOT.runtimeArn,
        qualifier: MANAGED_ENVIRONMENT_SNAPSHOT.runtimeEndpoint,
      });
      expect(stops[0].args[0].input.runtimeSessionId.startsWith(`aidlc-intent-${intent.id}`)).toBe(
        true,
      );
      // The relaunch still went out after the stop.
      expect(orchestratorInvokes()).toHaveLength(1);
    } finally {
      delete process.env.AGENTCORE_RUNTIME_ARN;
    }
  });

  it('retires the execution’s grants before stopping the old session, then relaunches', async () => {
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    const recorder = recordGrantRetirement();
    try {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedPlan();
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      setStatus(intent.id, { status: 'FAILED', environment: MANAGED_ENVIRONMENT_SNAPSHOT });
      seedStageRow(intent.id, 'implement', 'FAILED');
      const res = await rewind(sub, projectId, intent.id, { fromStageId: 'implement' });
      expect(res.statusCode).toBe(202);
      expect(recorder.retirements.map((r) => r.Key)).toEqual([
        { pk: `EXEC#${intent.id}` },
        { pk: `EXEC#${intent.id}` },
      ]);
      expect(recorder.events.indexOf('retire:rewound')).toBe(0);
      expect(recorder.events).toContain('stop-session');
      expect(orchestratorInvokes()).toHaveLength(1);
    } finally {
      recorder.restore();
      delete process.env.AGENTCORE_RUNTIME_ARN;
    }
  });

  it('retires again after stopping the old run, and stays rewindable if that write fails', async () => {
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    const recorder = recordGrantRetirement({ failWith: new Error('down'), failAt: [2] });
    const log = vi.spyOn((await import('@aws-lambda-powertools/logger')).Logger.prototype, 'error');
    log.mockImplementation(() => {});
    try {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedPlan();
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      setStatus(intent.id, {
        status: 'FAILED',
        orchestratorRunId: 'old-run',
        environment: MANAGED_ENVIRONMENT_SNAPSHOT,
      });
      seedStageRow(intent.id, 'implement', 'FAILED');
      const res = await rewind(sub, projectId, intent.id, { fromStageId: 'implement' });
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body).code).toBe('grant_retirement_unavailable');
      const retirements = recorder.events.filter((e) => e === 'retire:rewound');
      expect(retirements).toHaveLength(2);
      const stop = firstStopIndex(recorder.events);
      expect(stop).toBeGreaterThan(recorder.events.indexOf('retire:rewound'));
      expect(recorder.events.lastIndexOf('retire:rewound')).toBeGreaterThan(stop);
      expect(recorder.retirements).toHaveLength(1);
      const meta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
      expect(meta).toMatchObject({
        status: 'FAILED',
        failureReason: 'rewind_grant_retirement_failed',
      });
      expect(meta.orchestratorRunId).toMatch(/^retired-/);
      expect(orchestratorInvokes()).toHaveLength(0);

      // The retry retires again on the retired run id and relaunches.
      const retried = await rewind(sub, projectId, intent.id, { fromStageId: 'implement' });
      expect(retried.statusCode).toBe(202);
      expect(orchestratorInvokes()).toHaveLength(1);
    } finally {
      recorder.restore();
      log.mockRestore();
      delete process.env.AGENTCORE_RUNTIME_ARN;
    }
  });

  it('a failed retirement refuses the rewind with a 503 before any state change', async () => {
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    const recorder = recordGrantRetirement({
      failWith: Object.assign(new Error('down'), { name: 'InternalServerError' }),
    });
    const log = vi.spyOn((await import('@aws-lambda-powertools/logger')).Logger.prototype, 'error');
    log.mockImplementation(() => {});
    try {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedPlan();
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      setStatus(intent.id, { status: 'FAILED', environment: MANAGED_ENVIRONMENT_SNAPSHOT });
      seedStageRow(intent.id, 'implement', 'FAILED');
      const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
      const stageKey = keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('implement')}`);
      const before = { meta: { ...procStore.get(metaKey) }, stage: { ...procStore.get(stageKey) } };
      const res = await rewind(sub, projectId, intent.id, { fromStageId: 'implement' });
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body).code).toBe('grant_retirement_unavailable');
      expect(procStore.get(metaKey)).toEqual(before.meta);
      expect(procStore.get(stageKey)).toEqual(before.stage);
      expect(recorder.events).toEqual(['retire:rewound']);
      expect(orchestratorInvokes()).toHaveLength(0);
    } finally {
      log.mockRestore();
      recorder.restore();
      delete process.env.AGENTCORE_RUNTIME_ARN;
    }
  });

  it('a failed session stop never blocks the rewind (best-effort)', async () => {
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    try {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedPlan();
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      setStatus(intent.id, { status: 'FAILED' });
      seedStageRow(intent.id, 'implement', 'FAILED');
      agentcoreMock.on(StopRuntimeSessionCommand).rejects(new Error('already stopped'));
      const res = await rewind(sub, projectId, intent.id, { fromStageId: 'implement' });
      expect(res.statusCode).toBe(202);
      expect(orchestratorInvokes()).toHaveLength(1);
    } finally {
      delete process.env.AGENTCORE_RUNTIME_ARN;
    }
  });

  it('409s a rewind to a stage the run scope does not EXECUTE (out-of-scope guard)', async () => {
    // Field incident follow-up: a rewind must not execute a stage the scope
    // excludes (e.g. brownfield-only reverse-engineering on a greenfield run).
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedPlan();
    // Placed in the workflow but SKIP for the run's 'feature' scope.
    procStore.set(keyOf('WF#default#aidlc-v2', 'V#4#PLACEMENT#reverse-engineering'), {
      pk: 'WF#default#aidlc-v2',
      sk: 'V#4#PLACEMENT#reverse-engineering',
      stageId: 'reverse-engineering',
      order: 0,
      scopeMembership: { feature: 'SKIP', enterprise: 'EXECUTE' },
    });
    procStore.set(keyOf('BLOCK#reverse-engineering', 'META'), {
      pk: 'BLOCK#reverse-engineering',
      sk: 'META',
      GSI1PK: 'TENANT#default#STAGE',
      GSI1SK: 'NAME#reverse-engineering',
      id: 'reverse-engineering',
      blockId: 'reverse-engineering',
      type: 'STAGE',
      version: 1,
      mode: 'inline',
      leadAgent: 'orchestrator',
      produces: [],
      consumes: [],
    });
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, { status: 'FAILED' });
    const res = await rewind(sub, projectId, intent.id, { fromStageId: 'reverse-engineering' });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).error).toContain('not executed in scope');
    // Nothing was reset or relaunched.
    expect(orchestratorInvokes()).toHaveLength(0);
  });

  it('still 400s a genuinely unknown rewind target (with the in-scope stage list)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, { status: 'FAILED' });
    const res = await rewind(sub, projectId, intent.id, { fromStageId: 'no-such-stage' });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).stages).toEqual(['design', 'implement']);
  });

  // ── Review regressions: jti-level retirement, stale writers, pending jtis ────

  describe('gateway grant retirement — stale writers, pending jtis, synchronous grants', () => {
    let recorder = null;
    beforeEach(() => {
      process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    });
    afterEach(() => {
      recorder?.restore();
      recorder = null;
      delete process.env.AGENTCORE_RUNTIME_ARN;
    });
    const quietErrors = async () =>
      vi
        .spyOn((await import('@aws-lambda-powertools/logger')).Logger.prototype, 'error')
        .mockImplementation(() => {});
    const post = (sub, projectId, intentId, action, body = {}) =>
      handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intentId}/${action}`,
        pathParameters: { projectId, intentId },
        body: JSON.stringify(body),
        ...claims(sub),
      });
    // A retirement table backed by the recorder's landed writes, read the way
    // every grant consumer reads it.
    const consumerView = () => ({
      send: async ({ input }) => {
        if (input.TableName === 'process') {
          return { Item: procStore.get(keyOf(input.Key.pk, input.Key.sk)) ?? null };
        }
        if (input.Key.pk.startsWith('GRANT#')) {
          const grantId = input.Key.pk.slice('GRANT#'.length);
          return {
            Item: recorder.grantRetirements.find((r) => r.grantId === grantId) ? { pk: 1 } : null,
          };
        }
        const execution = recorder.retirements.find((r) => r.Key.pk === input.Key.pk);
        return {
          Item: execution ? { retiredAt: execution.ExpressionAttributeValues[':retiredAt'] } : null,
        };
      },
    });
    const failedRunWithPendingGrant = async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedPlan();
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      setStatus(intent.id, {
        status: 'FAILED',
        orchestratorRunId: 'run-old',
        environment: MANAGED_ENVIRONMENT_SNAPSHOT,
        failureReason: 'stage_failed: a: gateway_grant_retirement_failed',
        pendingGrantRetirements: new Set(['jti-unretired']),
      });
      seedStageRow(intent.id, 'implement', 'FAILED');
      return { sub, projectId, intent, metaKey: keyOf(`EXEC#${intent.id}`, 'META') };
    };

    it('has every consumer refuse a jti recorded on META before any GRANT# row exists', async () => {
      recorder = recordGrantRetirement();
      const { intent } = await failedRunWithPendingGrant();
      const { isGatewayGrantRetired } = await import('../../shared/gateway-grant-retirement.js');
      const view = {
        ddb: consumerView(),
        tableName: GRANT_RETIREMENT_TABLE,
        processTableName: 'process',
      };
      expect(recorder.grantRetirements).toEqual([]);
      const issuedAt = Math.floor(Date.now() / 1000);
      await expect(
        isGatewayGrantRetired(view, { grantId: 'jti-unretired', executionId: intent.id, issuedAt }),
      ).resolves.toBe(true);
      await expect(
        isGatewayGrantRetired(view, { grantId: 'jti-other', executionId: intent.id, issuedAt }),
      ).resolves.toBe(false);
    });

    it('/start after a FAILED run retires the jtis it could not retire, then relaunches', async () => {
      recorder = recordGrantRetirement();
      const { sub, projectId, intent, metaKey } = await failedRunWithPendingGrant();
      const res = await post(sub, projectId, intent.id, 'start');
      expect(res.statusCode).toBe(202);
      expect(recorder.grantRetirements).toEqual([
        expect.objectContaining({
          pk: 'GRANT#jti-unretired',
          executionId: intent.id,
          outcome: 'pending_retry',
        }),
      ]);
      expect(procStore.get(metaKey).pendingGrantRetirements).toBeUndefined();
      expect(orchestratorInvokes()).toHaveLength(1);
      // The old run's grant is now refused by every consumer; nothing was
      // retired execution-wide, so the relaunch's grants are untouched.
      const { isGatewayGrantRetired } = await import('../../shared/gateway-grant-retirement.js');
      const view = {
        ddb: consumerView(),
        tableName: GRANT_RETIREMENT_TABLE,
        processTableName: 'process',
      };
      await expect(
        isGatewayGrantRetired(view, {
          grantId: 'jti-unretired',
          executionId: intent.id,
          issuedAt: 1,
        }),
      ).resolves.toBe(true);
      await expect(
        isGatewayGrantRetired(view, {
          grantId: 'jti-new-run',
          executionId: intent.id,
          issuedAt: Math.floor(Date.now() / 1000),
        }),
      ).resolves.toBe(false);
      expect(recorder.retirements).toEqual([]);
    });

    it('/start is refused with a 503 while a recorded jti cannot be retired', async () => {
      const log = await quietErrors();
      try {
        recorder = recordGrantRetirement({ failGrantsWith: new Error('down') });
        const { sub, projectId, intent, metaKey } = await failedRunWithPendingGrant();
        const before = { ...procStore.get(metaKey) };
        const res = await post(sub, projectId, intent.id, 'start');
        expect(res.statusCode).toBe(503);
        expect(JSON.parse(res.body).code).toBe('grant_retirement_unavailable');
        expect(procStore.get(metaKey)).toEqual(before);
        expect(orchestratorInvokes()).toHaveLength(0);
      } finally {
        log.mockRestore();
      }
    });

    it('/start retires a jti a concurrent derive recorded after the read, then launches', async () => {
      recorder = recordGrantRetirement();
      const { sub, projectId, intent, metaKey } = await failedRunWithPendingGrant();
      procStore.set(metaKey, { ...procStore.get(metaKey), pendingGrantRetirements: undefined });
      delete procStore.get(metaKey).pendingGrantRetirements;
      let injected = false;
      beforeMetaUpdate = (input) => {
        if (injected || !input.ConditionExpression?.includes('pendingGrantRetirements')) return;
        injected = true;
        procStore.set(metaKey, {
          ...procStore.get(metaKey),
          pendingGrantRetirements: new Set(['jti-late']),
        });
      };
      const res = await post(sub, projectId, intent.id, 'start');
      expect(res.statusCode).toBe(202);
      expect(injected).toBe(true);
      expect(recorder.grantRetirements.map((r) => r.pk)).toEqual(['GRANT#jti-late']);
      expect(procStore.get(metaKey).pendingGrantRetirements).toBeUndefined();
      expect(procStore.get(metaKey).status).toBe('CREATED');
      expect(orchestratorInvokes()).toHaveLength(1);
    });

    it('/start answers 503 when another jti arrives during the single retry', async () => {
      recorder = recordGrantRetirement();
      const { sub, projectId, intent, metaKey } = await failedRunWithPendingGrant();
      delete procStore.get(metaKey).pendingGrantRetirements;
      let arrivals = 0;
      beforeMetaUpdate = (input) => {
        if (!input.ConditionExpression?.includes('pendingGrantRetirements')) return;
        arrivals += 1;
        procStore.get(metaKey).pendingGrantRetirements = new Set([`jti-late-${arrivals}`]);
      };
      const res = await post(sub, projectId, intent.id, 'start');
      expect(arrivals).toBe(2);
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body).code).toBe('grant_retirement_unavailable');
      expect(recorder.grantRetirements.map((r) => r.pk)).toEqual(['GRANT#jti-late-1']);
      expect(procStore.get(metaKey).status).toBe('FAILED');
      expect(orchestratorInvokes()).toHaveLength(0);
    });

    it('a rewind relaunch also answers 503 when another jti arrives during the retry', async () => {
      recorder = recordGrantRetirement();
      const { sub, projectId, intent, metaKey } = await failedRunWithPendingGrant();
      delete procStore.get(metaKey).pendingGrantRetirements;
      let arrivals = 0;
      beforeMetaUpdate = (input) => {
        if (
          input.ExpressionAttributeValues?.[':status'] !== 'CREATED' ||
          !input.ConditionExpression?.includes('pendingGrantRetirements')
        ) {
          return;
        }
        arrivals += 1;
        procStore.get(metaKey).pendingGrantRetirements = new Set([`jti-late-${arrivals}`]);
      };
      const res = await post(sub, projectId, intent.id, 'rewind', { fromStageId: 'implement' });
      expect(arrivals).toBe(2);
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body).code).toBe('grant_retirement_unavailable');
      expect(orchestratorInvokes()).toHaveLength(0);
    });

    it('/start is refused with a 503 when the late jti cannot be retired', async () => {
      const log = await quietErrors();
      try {
        recorder = recordGrantRetirement({ failGrantsWith: new Error('down') });
        const { sub, projectId, intent, metaKey } = await failedRunWithPendingGrant();
        delete procStore.get(metaKey).pendingGrantRetirements;
        beforeMetaUpdate = (input) => {
          if (!input.ConditionExpression?.includes('pendingGrantRetirements')) return;
          procStore.get(metaKey).pendingGrantRetirements = new Set(['jti-late']);
        };
        const res = await post(sub, projectId, intent.id, 'start');
        expect(res.statusCode).toBe(503);
        expect(JSON.parse(res.body).code).toBe('grant_retirement_unavailable');
        expect(procStore.get(metaKey).status).toBe('FAILED');
        expect(orchestratorInvokes()).toHaveLength(0);
      } finally {
        log.mockRestore();
      }
    });

    it('fences the rewind relaunch write on META owing no grant retirement', async () => {
      recorder = recordGrantRetirement();
      const { sub, projectId, intent, metaKey } = await failedRunWithPendingGrant();
      delete procStore.get(metaKey).pendingGrantRetirements;
      let injected = false;
      beforeMetaUpdate = (input) => {
        if (
          injected ||
          !input.ConditionExpression?.includes('pendingGrantRetirements') ||
          input.ExpressionAttributeValues[':status'] !== 'CREATED'
        ) {
          return;
        }
        injected = true;
        procStore.get(metaKey).pendingGrantRetirements = new Set(['jti-late']);
      };
      const res = await post(sub, projectId, intent.id, 'rewind', { fromStageId: 'implement' });
      expect(res.statusCode).toBe(202);
      expect(injected).toBe(true);
      expect(recorder.grantRetirements.map((r) => r.pk)).toEqual(['GRANT#jti-late']);
      expect(procStore.get(metaKey).pendingGrantRetirements).toBeUndefined();
    });

    it('a fresh DRAFT (orchestratorRunId stored as null) can be deleted and cancelled', async () => {
      recorder = recordGrantRetirement();
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const draft = JSON.parse((await createIntent(sub, projectId)).body);
      const draftMeta = procStore.get(keyOf(`EXEC#${draft.id}`, 'META'));
      expect(draftMeta).toHaveProperty('orchestratorRunId', null);
      const deleted = await handler({
        httpMethod: 'DELETE',
        path: `/projects/${projectId}/intents/${draft.id}`,
        pathParameters: { projectId, intentId: draft.id },
        ...claims(sub),
      });
      expect(deleted.statusCode).toBe(204);
      expect(recorder.retirements.map((r) => r.Key.pk)).toEqual([`EXEC#${draft.id}`]);

      // An unclaimed CREATED run (the orchestrator never stamped a run id).
      const created = JSON.parse((await createIntent(sub, projectId)).body);
      setStatus(created.id, { status: 'CREATED' });
      expect(procStore.get(keyOf(`EXEC#${created.id}`, 'META')).orchestratorRunId).toBeNull();
      const cancelled = await post(sub, projectId, created.id, 'cancel');
      expect(cancelled.statusCode).toBe(200);
      expect(recorder.retirements.map((r) => r.Key.pk)).toContain(`EXEC#${created.id}`);
    });

    it('rewind retries recorded jtis before it retires the execution', async () => {
      recorder = recordGrantRetirement();
      const { sub, projectId, intent } = await failedRunWithPendingGrant();
      const res = await post(sub, projectId, intent.id, 'rewind', { fromStageId: 'implement' });
      expect(res.statusCode).toBe(202);
      expect(recorder.events.slice(0, 2)).toEqual(['retire-grant:jti-unretired', 'retire:rewound']);
    });

    it('a stale rewind is refused (409) without retiring the relaunched run or touching anything', async () => {
      const { sub, projectId, intent } = await failedRunWithPendingGrant();
      const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
      procStore.set(metaKey, { ...procStore.get(metaKey), pendingGrantRetirements: undefined });
      const stageKey = keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('implement')}`);
      // The concurrent rewind relaunched the run after this request read META.
      recorder = recordGrantRetirement({
        beforeRetire: () =>
          procStore.set(metaKey, {
            ...procStore.get(metaKey),
            status: 'CREATED',
            orchestratorRunId: 'run-relaunched',
          }),
      });
      const res = await post(sub, projectId, intent.id, 'rewind', { fromStageId: 'implement' });
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body).code).toBe('run_superseded');
      expect(recorder.events).toEqual(['retire:rewound', 'retire-superseded']);
      // No execution-level retirement landed: the relaunched run's grants verify.
      expect(recorder.retirements).toEqual([]);
      const { isGatewayGrantRetired } = await import('../../shared/gateway-grant-retirement.js');
      await expect(
        isGatewayGrantRetired(
          { ddb: consumerView(), tableName: GRANT_RETIREMENT_TABLE, processTableName: 'process' },
          {
            grantId: 'jti-new-run',
            executionId: intent.id,
            issuedAt: Math.floor(Date.now() / 1000),
          },
        ),
      ).resolves.toBe(false);
      expect(procStore.get(metaKey)).toMatchObject({
        status: 'CREATED',
        orchestratorRunId: 'run-relaunched',
      });
      expect(procStore.get(stageKey).state).toBe('FAILED');
      expect(archiveArtifactsSpy).not.toHaveBeenCalled();
      expect(orchestratorInvokes()).toHaveLength(0);
    });

    it('fences cancel on the run it validated, and refuses a stale cancel', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });
      setStatus(intent.id, {
        status: 'WAITING',
        pendingHumanTaskId: 'h1',
        orchestratorRunId: 'run-1',
      });
      const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
      recorder = recordGrantRetirement({
        beforeRetire: () =>
          procStore.set(metaKey, { ...procStore.get(metaKey), orchestratorRunId: 'run-2' }),
      });
      const res = await post(sub, projectId, intent.id, 'cancel');
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body).code).toBe('run_superseded');
      expect(procStore.get(metaKey).status).toBe('WAITING');
      expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h1')).status).toBe('pending');
      expect(recorder.retirements).toEqual([]);
    });

    it('a failed retirement refuses the rewind before any artifact is superseded', async () => {
      const log = await quietErrors();
      try {
        recorder = recordGrantRetirement({ failWith: new Error('down') });
        const { sub, projectId, intent } = await failedRunWithPendingGrant();
        const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
        procStore.set(metaKey, { ...procStore.get(metaKey), pendingGrantRetirements: undefined });
        await seedIntentAnchor(intent.id);
        await g
          .addV('Artifact')
          .property('id', 'a-impl-503')
          .property('intent_id', intent.id)
          .property('artifact_type', 'doc')
          .property('title', 'impl')
          .property('content', 'x')
          .property('created_at', '2026-01-01T00:00:00.000Z')
          .property('created_by_stage_instance_id', siOf('implement'))
          .next();
        const res = await post(sub, projectId, intent.id, 'rewind', { fromStageId: 'implement' });
        expect(res.statusCode).toBe(503);
        expect(archiveArtifactsSpy).not.toHaveBeenCalled();
        const artifact = await g.V().has('Artifact', 'id', 'a-impl-503').valueMap().next();
        expect(artifact.value.get('superseded_at')).toBeUndefined();
      } finally {
        log.mockRestore();
      }
    });

    const deriveAsAdmin = (sub, projectId, intentId) =>
      handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intentId}/derive`,
        pathParameters: { projectId, intentId },
        body: null,
        requestContext: {
          authorizer: { claims: { sub, email: `${sub}@x`, 'cognito:groups': 'platform-admin' } },
        },
      });
    const seedFinishedRun = async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intentId = `i-${randomUUID()}`;
      procStore.set(keyOf(`EXEC#${intentId}`, 'META'), {
        pk: `EXEC#${intentId}`,
        sk: 'META',
        type: 'Execution',
        executionId: intentId,
        intentId,
        projectId,
        status: 'SUCCEEDED',
        environment: MANAGED_ENVIRONMENT_SNAPSHOT,
      });
      agentcoreMock.on(InvokeAgentRuntimeCommand).callsFake(async () => {
        recorder.events.push('derive-returned');
        return { response: { transformToString: async () => JSON.stringify({ ok: true }) } };
      });
      return { sub, projectId, intentId };
    };

    it('retires a synchronous derive grant by jti right after the command returns', async () => {
      recorder = recordGrantRetirement();
      const { sub, projectId, intentId } = await seedFinishedRun();
      const res = await deriveAsAdmin(sub, projectId, intentId);
      expect(res.statusCode).toBe(200);
      const call = agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)[0].args[0].input;
      const { gatewayGrant } = JSON.parse(Buffer.from(call.payload).toString('utf8'));
      // Valid when issued on a SUCCEEDED run: no terminal execution retirement.
      const verified = await verifiedGatewayGrant(gatewayGrant);
      expect(recorder.grantRetirements).toEqual([
        expect.objectContaining({
          pk: `GRANT#${verified.grantId}`,
          executionId: intentId,
          outcome: 'derive-artifacts',
        }),
      ]);
      expect(recorder.events).toEqual(['derive-returned', `retire-grant:${verified.grantId}`]);
      expect(recorder.retirements).toEqual([]);
    });

    it('returns the derive result when its grant cannot be retired, and records the jti', async () => {
      const log = await quietErrors();
      try {
        recorder = recordGrantRetirement({ failGrantsWith: new Error('down') });
        const { sub, projectId, intentId } = await seedFinishedRun();
        const res = await deriveAsAdmin(sub, projectId, intentId);
        expect(res.statusCode).toBe(200);
        const call = agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)[0].args[0].input;
        const { gatewayGrant } = JSON.parse(Buffer.from(call.payload).toString('utf8'));
        const { grantId } = await verifiedGatewayGrant(gatewayGrant);
        expect(recorder.events.filter((e) => e.startsWith('retire-grant:'))).toHaveLength(3);
        expect([
          ...procStore.get(keyOf(`EXEC#${intentId}`, 'META')).pendingGrantRetirements,
        ]).toEqual([grantId]);
        expect(log).toHaveBeenCalledWith(
          'gateway execution retirement failed',
          expect.objectContaining({
            code: 'GATEWAY_GRANT_RETIREMENT_FAILED',
            metric: 'GatewayGrantRetirementFailed',
            grantId,
          }),
        );
      } finally {
        log.mockRestore();
      }
    });

    it('answers 503 when the derive grant can be neither retired nor recorded', async () => {
      const log = await quietErrors();
      try {
        recorder = recordGrantRetirement({ failGrantsWith: new Error('down') });
        const { sub, projectId, intentId } = await seedFinishedRun();
        beforeMetaUpdate = (input) => {
          if (input.UpdateExpression?.startsWith('ADD pendingGrantRetirements')) {
            throw Object.assign(new Error('throttled'), { name: 'ThrottlingException' });
          }
        };
        const res = await deriveAsAdmin(sub, projectId, intentId);
        expect(res.statusCode).toBe(503);
        expect(JSON.parse(res.body).code).toBe('grant_retirement_unavailable');
        // The derive itself ran; only its grant is unaccounted for.
        expect(recorder.events).toContain('derive-returned');
        expect(
          procStore.get(keyOf(`EXEC#${intentId}`, 'META')).pendingGrantRetirements,
        ).toBeUndefined();
        expect(log).toHaveBeenCalledWith(
          'gateway execution retirement failed',
          expect.objectContaining({ reason: 'derive-artifacts_pending_record' }),
        );
      } finally {
        log.mockRestore();
      }
    });
  });
});

// ── WP4: the unit dimension on the API surface (docs/v2-parallel.md) ─────────

describe('WP4 — unit lanes in the detail DTO', () => {
  it('keeps an unpinned serial SUCCEEDED intent free of unit completion diagnostics', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, { status: 'SUCCEEDED', methodologyRelease: null, methodologyPins: null });
    const result = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toMatchObject({
      intent: { status: 'SUCCEEDED' },
      unitCompletion: null,
      unitPlan: null,
      units: [],
    });
  });
  it('surfaces unitPlan + units and lane attribution on stages/gates/events', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    procStore.set(keyOf(`EXEC#${intent.id}`, 'UNITPLAN'), {
      pk: `EXEC#${intent.id}`,
      sk: 'UNITPLAN',
      type: 'UnitPlan',
      executionId: intent.id,
      units: [
        { slug: 'auth', dependsOn: [] },
        { slug: 'billing', dependsOn: ['auth'] },
      ],
      batches: [['auth'], ['billing']],
      unitCount: 2,
      skipMatrix: { billing: ['functional-design'] },
      walkingSkeleton: 'auth',
      autonomyMode: null,
      promotedAt: 'T',
    });
    procStore.set(keyOf(`EXEC#${intent.id}`, 'UNIT#auth'), {
      pk: `EXEC#${intent.id}`,
      sk: 'UNIT#auth',
      type: 'Unit',
      executionId: intent.id,
      slug: 'auth',
      dependsOn: [],
      state: 'MERGED',
      batchIndex: 0,
      branch: 'aidlc/i1',
      mergedAt: 'T2',
    });
    procStore.set(keyOf(`EXEC#${intent.id}`, 'STAGE#si-cg-auth'), {
      pk: `EXEC#${intent.id}`,
      sk: 'STAGE#si-cg-auth',
      type: 'Stage',
      executionId: intent.id,
      stageInstanceId: 'si-cg-auth',
      stageId: 'code-generation',
      unitSlug: 'auth',
      state: 'SUCCEEDED',
      pendingHumanTaskId: 'q-1',
    });
    seedGate(intent.id, 'q-1', { status: 'pending', stageInstanceId: 'si-cg-auth' });
    procStore.set(keyOf(`EXEC#${intent.id}`, 'HUMAN#q-1'), {
      ...procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#q-1')),
      unitSlug: 'auth',
    });
    procStore.set(keyOf(`EXEC#${intent.id}`, 'EVENT#T#e1'), {
      pk: `EXEC#${intent.id}`,
      sk: 'EVENT#T#e1',
      type: 'Event',
      executionId: intent.id,
      eventId: 'e1',
      eventType: 'v2.unit.merged',
      stageInstanceId: null,
      unitSlug: 'auth',
      actor: 'orchestrator',
      summary: 'Unit auth completed',
      timestamp: 'T2',
    });

    const detail = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/${intent.id}`,
          pathParameters: { projectId, intentId: intent.id },
          ...claims(sub),
        })
      ).body,
    );
    expect(detail.unitPlan).toMatchObject({
      unitCount: 2,
      walkingSkeleton: 'auth',
      skipMatrix: { billing: ['functional-design'] },
      batches: [['auth'], ['billing']],
    });
    expect(detail.units).toEqual([
      expect.objectContaining({ slug: 'auth', state: 'MERGED', mergedAt: 'T2' }),
    ]);
    expect(detail.stages).toEqual([
      expect.objectContaining({
        stageId: 'code-generation',
        unitSlug: 'auth',
        pendingHumanTaskId: 'q-1',
      }),
    ]);
    expect(detail.gates).toEqual([
      expect.objectContaining({ humanTaskId: 'q-1', unitSlug: 'auth' }),
    ]);
    expect(detail.events.find((e) => e.type === 'v2.unit.merged')).toMatchObject({
      unitSlug: 'auth',
    });
  });

  it('a pre-promotion intent carries unitPlan null and units []', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const detail = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/${intent.id}`,
          pathParameters: { projectId, intentId: intent.id },
          ...claims(sub),
        })
      ).body,
    );
    expect(detail.unitPlan).toBeNull();
    expect(detail.units).toEqual([]);
  });
});

describe('WP4 — rewind expands per-unit stage instances', () => {
  // Plan: units-gen (produces the DAG) → cg (forEach: unit-of-work) → bt.
  const seedSectionPlan = () => {
    const placement = (stageId, order) =>
      procStore.set(keyOf('WF#default#aidlc-v2', `V#4#PLACEMENT#${stageId}`), {
        pk: 'WF#default#aidlc-v2',
        sk: `V#4#PLACEMENT#${stageId}`,
        stageId,
        order,
        scopeMembership: { feature: 'EXECUTE' },
      });
    placement('units-gen', 1);
    placement('cg', 2);
    placement('bt', 3);
    const stageBlock = (stageId, extra = {}) =>
      procStore.set(keyOf(`BLOCK#${stageId}`, 'META'), {
        pk: `BLOCK#${stageId}`,
        sk: 'META',
        GSI1PK: 'TENANT#default#STAGE',
        GSI1SK: `NAME#${stageId}`,
        id: stageId,
        blockId: stageId,
        type: 'STAGE',
        version: 1,
        mode: 'inline',
        leadAgent: 'orchestrator',
        produces: [],
        consumes: [],
        ...extra,
      });
    stageBlock('units-gen', { produces: ['unit-of-work-dependency'] });
    stageBlock('cg', { forEach: 'unit-of-work', requires: ['units-gen'] });
    stageBlock('bt', { requires: ['cg'] });
  };

  const siOf = (stageId, unitSlug = null, sectionIndex = null) =>
    planStageInstanceId('aidlc-v2@4', stageId, unitSlug, sectionIndex);

  const seedStageRow = (
    intentId,
    stageId,
    unitSlug = null,
    state = 'SUCCEEDED',
    sectionIndex = null,
  ) =>
    procStore.set(keyOf(`EXEC#${intentId}`, `STAGE#${siOf(stageId, unitSlug, sectionIndex)}`), {
      pk: `EXEC#${intentId}`,
      sk: `STAGE#${siOf(stageId, unitSlug, sectionIndex)}`,
      type: 'Stage',
      executionId: intentId,
      stageInstanceId: siOf(stageId, unitSlug, sectionIndex),
      stageId,
      unitSlug,
      sectionIndex,
      state,
      attempt: 0,
      cli: 'claude',
      cliSessionId: 'sess-1',
    });

  const addProjectMember = async (projectId, sub, role) => {
    await g.addV('User').property('id', sub).property('email', `${sub}@x`).next();

    await seedMembership(projectId, sub, role);
  };

  const repair = (sub, projectId, intentId, input = {}) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/repair`,
      pathParameters: { projectId, intentId },
      body: JSON.stringify(input),
      ...claims(sub),
    });

  const falseSuccess = async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSectionPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    await seedIntentAnchor(intent.id);
    setStatus(intent.id, {
      status: 'SUCCEEDED',
      orchestratorRunId: 'finished-run',
      branch: 'aidlc/feature',
    });
    seedStageRow(intent.id, 'units-gen');
    seedStageRow(intent.id, 'cg', 'foundation', 'SUCCEEDED', 1);
    seedStageRow(intent.id, 'bt');
    const pk = `EXEC#${intent.id}`;
    procStore.set(keyOf(pk, 'UNITPLAN'), {
      pk,
      sk: 'UNITPLAN',
      executionId: intent.id,
      units: [
        { slug: 'foundation', dependsOn: [] },
        { slug: 'feature', dependsOn: ['foundation'] },
      ],
      batches: [['foundation'], ['feature']],
      walkingSkeleton: 'feature',
      autonomyMode: 'autonomous',
    });
    for (const [slug, state] of [
      ['foundation', 'MERGED'],
      ['feature', 'BLOCKED'],
      ['old-plan-unit', 'PENDING'],
    ]) {
      procStore.set(keyOf(pk, `UNIT#S1#${slug}`), {
        pk,
        sk: `UNIT#S1#${slug}`,
        type: 'Unit',
        executionId: intent.id,
        sectionIndex: 1,
        slug,
        state,
        branch: `aidlc/feature--${slug}`,
      });
    }
    await g
      .addV('PullRequest')
      .property('id', `pr-${intent.id}`)
      .property('repository', 'owner/repo')
      .property('pr_number', 533)
      .property('pr_url', 'https://github.com/owner/repo/pull/533')
      .property('branch', 'aidlc/feature')
      .addE('HAS_PR')
      .from_(gremlin.process.statics.V().has('Intent', 'id', intent.id))
      .next();
    sourceControlOperationHandler = (request) =>
      request.operation === 'pr-status' ? { state: 'open', sourceBranch: 'aidlc/feature' } : null;
    return { sub, projectId, intent, pk };
  };

  it.each(['CANCELLED', 'FAILED'])(
    'shows an unpinned %s abort on the read-only audit API',
    async (status) => {
      const { sub, projectId, intent, pk } = await falseSuccess();
      setStatus(intent.id, {
        status,
        methodologyRelease: null,
        methodologyPins: null,
        ...(status === 'FAILED' ? { failure: { code: 'section_aborted' } } : {}),
      });
      if (status === 'FAILED') {
        seedGate(intent.id, 'abort-gate', { status: 'answered' });
        Object.assign(procStore.get(keyOf(pk, 'HUMAN#abort-gate')), {
          orchestratorRunId: 'finished-run',
          answer: 'abort',
        });
      }
      const before = structuredClone([...procStore.entries()]);
      planSpy.loadExecutionPlan.mockClear();
      const response = await handler({
        httpMethod: 'GET',
        path: `/projects/${projectId}/intents/${intent.id}/audit`,
        pathParameters: { projectId, intentId: intent.id },
        ...claims(sub),
      });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body).completion).toMatchObject({
        state: 'aborted',
        reason: 'execution_aborted',
        integrated: 1,
        total: 2,
      });
      expect(planSpy.loadExecutionPlan).not.toHaveBeenCalled();
      expect([...procStore.entries()]).toEqual(before);
    },
  );

  it('adds read-only completion diagnostics to the authorized audit route', async () => {
    const { sub, projectId, intent } = await falseSuccess();
    const request = (user = sub) => ({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}/audit`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(user),
    });
    const before = structuredClone([...procStore.entries()]);
    const result = await handler(request());
    expect(result.statusCode).toBe(200);
    const completion = JSON.parse(result.body).completion;
    expect(completion.state).toBe('incomplete');
    expect(completion.unresolved).toEqual(
      expect.arrayContaining([expect.objectContaining({ slug: 'feature', state: 'BLOCKED' })]),
    );
    expect([...procStore.entries()]).toEqual(before);
    expect((await handler(request(`stranger-${randomUUID()}`))).statusCode).toBe(403);
  });

  it.each(['RUNNING', 'WAITING'])(
    'does not resolve a completion plan for a %s audit',
    async (status) => {
      const { sub, projectId, intent } = await falseSuccess();
      setStatus(intent.id, { status });
      planSpy.loadExecutionPlan.mockClear();
      const before = structuredClone([...procStore.entries()]);
      const result = await handler({
        httpMethod: 'GET',
        path: `/projects/${projectId}/intents/${intent.id}/audit`,
        pathParameters: { projectId, intentId: intent.id },
        ...claims(sub),
      });
      expect(result.statusCode).toBe(200);
      expect(JSON.parse(result.body).completion).toBeNull();
      expect(planSpy.loadExecutionPlan).not.toHaveBeenCalled();
      expect([...procStore.entries()]).toEqual(before);
    },
  );

  it.each(['rewind', 'start'])(
    'completes publication after %s without rebuilding pre-deploy multi-repo integrated units',
    async (action) => {
      const { sub, projectId, intent, pk } = await falseSuccess();
      const repos = ['owner/repo', 'owner/second'];
      setStatus(intent.id, { status: action === 'start' ? 'FAILED' : 'SUCCEEDED', repos });
      const plan = procStore.get(keyOf(pk, 'UNITPLAN'));
      plan.walkingSkeleton = 'foundation';
      procStore.get(keyOf(pk, 'UNIT#S1#feature')).state = 'MERGED';
      seedStageRow(intent.id, 'cg', 'feature', 'SUCCEEDED', 1);
      const before = ['foundation', 'feature'].map((slug) =>
        structuredClone(procStore.get(keyOf(pk, `UNIT#S1#${slug}`))),
      );
      expect(before.every((row) => !Object.hasOwn(row, 'integrationResults'))).toBe(true);
      const result = await handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intent.id}/${action}`,
        pathParameters: { projectId, intentId: intent.id },
        body: JSON.stringify(action === 'rewind' ? { fromStageId: 'bt' } : {}),
        ...claims(sub),
      });
      expect(result.statusCode).toBe(202);
      const event = JSON.parse(
        Buffer.from(orchestratorInvokes().at(-1).args[0].input.Payload).toString(),
      );
      const doc = DynamoDBDocumentClient.from(
        new (await import('@aws-sdk/client-dynamodb')).DynamoDBClient({}),
      );
      const store = createProcessStore({ ddb: doc, tableName: 'v2-proc-test' });
      const runtime = vi.fn(async () => ({ ok: true, state: 'SUCCEEDED' }));
      const openPr = vi.fn(async ({ repo }) => ({
        number: 42,
        url: `https://example.test/${repo}/pull/42`,
      }));
      const ctx = {
        logger: { info() {}, error() {}, debug() {} },
        // This inherited regression also covers an A-started history after B deploys.
        step: async (name, fn) =>
          name === 'load-meta' ? loadMetaBeforeDelivery(store, intent.id) : fn(),
        createCallback: async (name) => {
          if (name.startsWith('await-')) {
            const humanTaskId = name.slice('await-'.length);
            await store.answerHumanTask({
              executionId: intent.id,
              humanTaskId,
              status: 'answered',
              answer: { decision: 'approve' },
              answeredBy: sub,
            });
            return [Promise.resolve({ answer: { decision: 'approve' } }), `cb-${name}`];
          }
          return [Promise.resolve({ ok: true, state: 'SUCCEEDED' }), `cb-${name}`];
        },
        runInChildContext: async (_name, fn) => fn(ctx),
        promise: {
          allSettled: async (_name, promises) => Promise.allSettled(promises),
          race: async (_name, promises) => Promise.race(promises),
        },
      };
      const completed = await runOrchestrator(event, ctx, {
        store,
        loadPlan: (args) => planSpy.actual({ ddb: doc, tableName: 'v2-blocks-test', ...args }),
        invokeRuntime: runtime,
        stopSession: async () => ({ stopped: true }),
        broadcast: async () => {},
        comparePrBranches: async () => ({ status: 'ahead' }),
        openPr,
      });
      expect(completed, JSON.stringify(completed)).toMatchObject({ ok: true });
      expect((await store.getExecution(intent.id)).status).toBe('SUCCEEDED');
      expect(openPr).toHaveBeenCalledTimes(2);
      expect(runtime.mock.calls.filter(([p]) => p.unitSlug || p.command === 'merge-lane')).toEqual(
        [],
      );
      expect(
        ['foundation', 'feature'].map((slug) => procStore.get(keyOf(pk, `UNIT#S1#${slug}`))),
      ).toEqual(before);
      doc.destroy();
    },
  );
  it.each(['ownership race', 'storage failure'])(
    'stops rewind after a retirement %s',
    async (failure) => {
      const { sub, projectId, intent, pk } = await falseSuccess();
      seedGate(intent.id, 'keep-pending', { status: 'pending' });
      if (failure === 'ownership race') {
        archiveArtifactsSpy.mockImplementationOnce(async () => {
          procStore.get(keyOf(pk, 'META')).orchestratorRunId = 'concurrent-run';
          return [];
        });
      } else {
        ddbMock
          .on(UpdateCommand, {
            Key: { pk, sk: 'META' },
            ExpressionAttributeValues: { ':ifOrid': 'finished-run' },
          })
          .rejects(new Error('storage unavailable'));
      }
      const result = await handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intent.id}/rewind`,
        pathParameters: { projectId, intentId: intent.id },
        body: JSON.stringify({ fromStageId: 'cg' }),
        ...claims(sub),
      });
      expect(result.statusCode).toBe(failure === 'ownership race' ? 409 : 500);
      if (failure === 'ownership race')
        expect(JSON.parse(result.body).code).toBe('execution_changed');
      expect(procStore.get(keyOf(pk, 'HUMAN#keep-pending')).status).toBe('pending');
      expect(procStore.get(keyOf(pk, `STAGE#${siOf('cg', 'foundation', 1)}`))).toMatchObject({
        state: 'SUCCEEDED',
        attempt: 0,
      });
      expect(procStore.get(keyOf(pk, 'UNIT#S1#foundation')).state).toBe('MERGED');
      expect(agentcoreMock.commandCalls(StopRuntimeSessionCommand)).toHaveLength(0);
      expect(orchestratorInvokes()).toHaveLength(0);
    },
  );

  it('ordinary rewind explicitly clears a prior omission without changing the answered gate', async () => {
    const { sub, projectId, intent, pk } = await falseSuccess();
    procStore.get(keyOf(pk, 'UNIT#S1#feature')).completionSkip = {
      humanTaskId: 'old-halt',
      planIdentity: 'old-plan',
    };
    seedGate(intent.id, 'old-halt', { status: 'answered' });
    procStore.get(keyOf(pk, 'HUMAN#old-halt')).answer = { decision: 'skip' };
    const result = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/rewind`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ fromStageId: 'cg' }),
      ...claims(sub),
    });
    expect(result.statusCode).toBe(202);
    expect(procStore.get(keyOf(pk, 'UNIT#S1#feature'))).toMatchObject({
      state: 'PENDING',
      completionSkip: null,
    });
    expect(procStore.get(keyOf(pk, 'HUMAN#old-halt'))).toMatchObject({
      status: 'answered',
      answer: { decision: 'skip' },
    });
  });
  it.each(['complete', 'partial', 'incomplete'])(
    'keeps terminal %s work outside ordinary repair',
    async (state) => {
      const { sub, projectId, intent, pk } = await falseSuccess();
      const unit = procStore.get(keyOf(pk, 'UNIT#S1#feature'));
      if (state === 'complete') unit.state = 'MERGED';
      if (state === 'partial')
        unit.completionSkip = {
          humanTaskId: 'accepted',
          planIdentity: unitPlanIdentity(procStore.get(keyOf(pk, 'UNITPLAN'))),
        };
      const before = structuredClone([...procStore.entries()]);
      for (const input of [{}, { preview: true }])
        expect((await repair(sub, projectId, intent.id, input)).statusCode).toBe(409);
      expect([...procStore.entries()]).toEqual(before);
      expect(orchestratorInvokes()).toHaveLength(0);
    },
  );

  const seedRepairableRun = async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSectionPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    await seedIntentAnchor(intent.id);
    setStatus(intent.id, {
      status: 'RUNNING',
      durableExecutionArn: 'arn:aws:lambda:eu-central-1:123:durable-execution:old',
      orchestratorRunId: 'old-run',
      pendingHumanTaskId: 'answered-gate',
    });
    procStore.set(keyOf(`EXEC#${intent.id}`, 'CHECKPOINT'), {
      pk: `EXEC#${intent.id}`,
      sk: 'CHECKPOINT',
      checkpointId: 'stale-checkpoint',
    });
    seedStageRow(intent.id, 'units-gen');
    seedStageRow(intent.id, 'cg', 'foundation', 'SUCCEEDED', 1);
    seedStageRow(intent.id, 'cg', 'asset-containment', 'WAITING_FOR_HUMAN', 1);
    seedStageRow(intent.id, 'cg', 'live-data-energy-flow', 'WAITING_FOR_HUMAN', 1);
    seedStageRow(intent.id, 'cg', 'echarts-integration', 'SUCCEEDED', 1);
    seedGate(intent.id, 'answered-gate', {
      status: 'answered',
      stageInstanceId: siOf('cg', 'live-data-energy-flow', 1),
    });
    procStore.set(keyOf(`EXEC#${intent.id}`, 'UNITPLAN'), {
      pk: `EXEC#${intent.id}`,
      sk: 'UNITPLAN',
      executionId: intent.id,
      units: [
        { slug: 'foundation', dependsOn: [] },
        { slug: 'asset-containment', dependsOn: ['foundation'] },
        { slug: 'live-data-energy-flow', dependsOn: ['foundation'] },
        { slug: 'echarts-integration', dependsOn: ['foundation'] },
        { slug: 'blocked-dependent', dependsOn: ['asset-containment'] },
        { slug: 'dependent', dependsOn: ['asset-containment'] },
      ],
      batches: [
        ['foundation'],
        ['asset-containment', 'live-data-energy-flow', 'echarts-integration'],
        ['blocked-dependent', 'dependent'],
      ],
    });
    const unitRow = (slug, state) =>
      procStore.set(keyOf(`EXEC#${intent.id}`, `UNIT#S1#${slug}`), {
        pk: `EXEC#${intent.id}`,
        sk: `UNIT#S1#${slug}`,
        type: 'Unit',
        executionId: intent.id,
        sectionIndex: 1,
        slug,
        state,
      });
    unitRow('foundation', 'MERGED');
    unitRow('asset-containment', 'RUNNING');
    unitRow('live-data-energy-flow', 'RUNNING');
    unitRow('echarts-integration', 'PR_DRAFT');
    unitRow('blocked-dependent', 'BLOCKED');
    unitRow('dependent', 'PENDING');
    procStore.set(keyOf(`EXEC#${intent.id}`, 'UNITPR#S1#echarts-integration#owner%2Frepo'), {
      pk: `EXEC#${intent.id}`,
      sk: 'UNITPR#S1#echarts-integration#owner%2Frepo',
      type: 'UnitPr',
      executionId: intent.id,
      sectionIndex: 1,
      unitSlug: 'echarts-integration',
      repository: 'owner/repo',
      state: 'READY',
      readyHeadSha: 'tainted-head',
    });

    return { sub, projectId, intent };
  };

  it('a failed retirement refuses the repair with a 503 before the run is retired or stopped', async () => {
    const { sub, projectId, intent } = await seedRepairableRun();
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    const before = { ...procStore.get(metaKey) };
    const recorder = recordGrantRetirement({ failWith: new Error('down') });
    const log = vi.spyOn((await import('@aws-lambda-powertools/logger')).Logger.prototype, 'error');
    log.mockImplementation(() => {});
    let res;
    try {
      res = await repair(sub, projectId, intent.id);
    } finally {
      recorder.restore();
      log.mockRestore();
    }
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body).code).toBe('grant_retirement_unavailable');
    expect(procStore.get(metaKey)).toEqual(before);
    expect(recorder.events).toEqual(['retire:lane_repair']);
    expect(lambdaMock.commandCalls(StopDurableExecutionCommand)).toHaveLength(0);
    expect(orchestratorInvokes()).toHaveLength(0);
  });

  it('finishes an interrupted repair cleanup from its record instead of skipping it', async () => {
    const { sub, projectId, intent } = await seedRepairableRun();
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    const unitKey = (slug) => keyOf(`EXEC#${intent.id}`, `UNIT#S1#${slug}`);
    // The request dies after the stage rows were reset, before any unit row
    // was updated.
    beforeUpdate = (input) => {
      if (input.Key.sk?.startsWith('UNIT#')) throw new Error('Lambda timed out');
    };
    const log = vi.spyOn((await import('@aws-lambda-powertools/logger')).Logger.prototype, 'error');
    log.mockImplementation(() => {});
    let first;
    try {
      first = await repair(sub, projectId, intent.id);
    } finally {
      log.mockRestore();
    }
    expect(first.statusCode).toBe(500);
    expect(procStore.get(metaKey).repairRelaunch).toMatchObject({ phase: 'cleanup' });
    expect(procStore.get(unitKey('asset-containment')).recoveryPreserveCompleted).toBeUndefined();
    expect(orchestratorInvokes()).toHaveLength(0);

    beforeUpdate = null;
    const retried = await repair(sub, projectId, intent.id);
    expect(retried.statusCode).toBe(202);
    // The cleanup ran to completion on the retry: the unit rows preserve
    // completed stages, and the completed lane stage was never reset.
    for (const slug of ['asset-containment', 'live-data-energy-flow']) {
      expect(procStore.get(unitKey(slug))).toMatchObject({
        state: 'PENDING',
        recoveryPreserveCompleted: true,
      });
    }
    expect(
      procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('cg', 'foundation', 1)}`)).state,
    ).toBe('SUCCEEDED');
    const payload = JSON.parse(
      Buffer.from(orchestratorInvokes().at(-1).args[0].input.Payload).toString(),
    );
    expect(payload).toMatchObject({ action: 'start', startAtStageId: 'cg' });
    expect(procStore.get(metaKey).repairRelaunch).toBeUndefined();
  });

  it('a stale relaunch-phase retry never deletes the newer run’s checkpoint', async () => {
    const { sub, projectId, intent } = await seedRepairableRun();
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    const checkpointKey = keyOf(`EXEC#${intent.id}`, 'CHECKPOINT');
    procStore.set(metaKey, {
      ...procStore.get(metaKey),
      status: 'FAILED',
      orchestratorRunId: 'retired-x',
      repairRelaunch: {
        repairId: 'repair-x',
        retiredRunId: 'retired-x',
        sectionIndex: 1,
        fromStageId: 'cg',
        laneSlugs: ['asset-containment'],
        phase: 'relaunch',
      },
    });
    // Another request relaunched after this retry read META, and the new run
    // has already checkpointed; the retry only learns it at its fenced write.
    procStore.set(checkpointKey, {
      pk: `EXEC#${intent.id}`,
      sk: 'CHECKPOINT',
      checkpointId: 'new-run-checkpoint',
    });
    beforeMetaUpdate = (input) => {
      if (input.ExpressionAttributeValues?.[':status'] !== 'CREATED') return;
      procStore.set(metaKey, {
        ...procStore.get(metaKey),
        status: 'RUNNING',
        orchestratorRunId: 'run-new',
      });
    };
    const res = await repair(sub, projectId, intent.id);
    expect(res.statusCode).toBe(409);
    expect(procStore.get(checkpointKey)).toMatchObject({ checkpointId: 'new-run-checkpoint' });
    expect(procStore.get(metaKey)).toMatchObject({
      status: 'RUNNING',
      orchestratorRunId: 'run-new',
    });
    expect(orchestratorInvokes()).toHaveLength(0);
  });

  it('resumes a recorded repair relaunch that a pending-grant refusal stopped', async () => {
    const { sub, projectId, intent } = await seedRepairableRun();
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    // The relaunch write meets a jti a derive recorded meanwhile, and it
    // cannot be retired: the repair's cleanup is done, its relaunch refused.
    let recorder = recordGrantRetirement({ failGrantsWith: new Error('down') });
    beforeMetaUpdate = (input) => {
      if (
        input.ExpressionAttributeValues?.[':status'] === 'CREATED' &&
        input.ConditionExpression?.includes('pendingGrantRetirements')
      ) {
        procStore.get(metaKey).pendingGrantRetirements = new Set(['jti-late']);
      }
    };
    const log = vi.spyOn((await import('@aws-lambda-powertools/logger')).Logger.prototype, 'error');
    log.mockImplementation(() => {});
    let refused;
    try {
      refused = await repair(sub, projectId, intent.id);
    } finally {
      recorder.restore();
      log.mockRestore();
    }
    expect(refused.statusCode).toBe(503);
    expect(JSON.parse(refused.body).code).toBe('grant_retirement_unavailable');
    expect(procStore.get(metaKey)).toMatchObject({
      status: 'FAILED',
      repairRelaunch: expect.objectContaining({ fromStageId: 'cg', sectionIndex: 1 }),
    });
    expect(orchestratorInvokes()).toHaveLength(0);

    // Retry: the lanes are already reset (nothing looks orphaned any more), so
    // the recorded relaunch is resumed once the late jti can be retired.
    beforeMetaUpdate = null;
    recorder = recordGrantRetirement();
    let retried;
    try {
      retried = await repair(sub, projectId, intent.id);
    } finally {
      recorder.restore();
    }
    expect(retried.statusCode).toBe(202);
    expect(JSON.parse(retried.body).repair).toMatchObject({ fromStageId: 'cg', sectionIndex: 1 });
    expect(recorder.grantRetirements.map((r) => r.pk)).toEqual(['GRANT#jti-late']);
    const payload = JSON.parse(
      Buffer.from(orchestratorInvokes().at(-1).args[0].input.Payload).toString(),
    );
    expect(payload).toMatchObject({ action: 'start', startAtStageId: 'cg' });
    expect(procStore.get(metaKey).status).toBe('CREATED');
    expect(procStore.get(metaKey).repairRelaunch).toBeUndefined();
    expect(procStore.get(metaKey).pendingGrantRetirements).toBeUndefined();
  });

  it('retires again after stopping the old run, and stays repairable if that write fails', async () => {
    const { sub, projectId, intent } = await seedRepairableRun();
    const recorder = recordGrantRetirement({ failWith: new Error('down'), failAt: [2] });
    const log = vi.spyOn((await import('@aws-lambda-powertools/logger')).Logger.prototype, 'error');
    log.mockImplementation(() => {});
    let res;
    try {
      res = await repair(sub, projectId, intent.id);
    } finally {
      recorder.restore();
      log.mockRestore();
    }
    expect(res.statusCode).toBe(503);
    expect(recorder.events).toEqual(['retire:lane_repair', 'stop-durable', 'retire:lane_repair']);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META'))).toMatchObject({
      status: 'FAILED',
      failureReason: 'lane_repair_grant_retirement_failed',
    });
    expect(orchestratorInvokes()).toHaveLength(0);
  });

  it('repairs orphaned parallel waits while preserving merged units', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSectionPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    await seedIntentAnchor(intent.id);
    setStatus(intent.id, {
      status: 'RUNNING',
      durableExecutionArn: 'arn:aws:lambda:eu-central-1:123:durable-execution:old',
      orchestratorRunId: 'old-run',
      pendingHumanTaskId: 'answered-gate',
    });
    procStore.set(keyOf(`EXEC#${intent.id}`, 'CHECKPOINT'), {
      pk: `EXEC#${intent.id}`,
      sk: 'CHECKPOINT',
      checkpointId: 'stale-checkpoint',
    });
    seedStageRow(intent.id, 'units-gen');
    seedStageRow(intent.id, 'cg', 'foundation', 'SUCCEEDED', 1);
    seedStageRow(intent.id, 'cg', 'asset-containment', 'WAITING_FOR_HUMAN', 1);
    seedStageRow(intent.id, 'cg', 'live-data-energy-flow', 'WAITING_FOR_HUMAN', 1);
    seedStageRow(intent.id, 'cg', 'echarts-integration', 'SUCCEEDED', 1);
    seedGate(intent.id, 'answered-gate', {
      status: 'answered',
      stageInstanceId: siOf('cg', 'live-data-energy-flow', 1),
    });
    procStore.set(keyOf(`EXEC#${intent.id}`, 'UNITPLAN'), {
      pk: `EXEC#${intent.id}`,
      sk: 'UNITPLAN',
      executionId: intent.id,
      units: [
        { slug: 'foundation', dependsOn: [] },
        { slug: 'asset-containment', dependsOn: ['foundation'] },
        { slug: 'live-data-energy-flow', dependsOn: ['foundation'] },
        { slug: 'echarts-integration', dependsOn: ['foundation'] },
        { slug: 'blocked-dependent', dependsOn: ['asset-containment'] },
        { slug: 'dependent', dependsOn: ['asset-containment'] },
      ],
      batches: [
        ['foundation'],
        ['asset-containment', 'live-data-energy-flow', 'echarts-integration'],
        ['blocked-dependent', 'dependent'],
      ],
    });
    const unitRow = (slug, state) =>
      procStore.set(keyOf(`EXEC#${intent.id}`, `UNIT#S1#${slug}`), {
        pk: `EXEC#${intent.id}`,
        sk: `UNIT#S1#${slug}`,
        type: 'Unit',
        executionId: intent.id,
        sectionIndex: 1,
        slug,
        state,
      });
    unitRow('foundation', 'MERGED');
    unitRow('asset-containment', 'RUNNING');
    unitRow('live-data-energy-flow', 'RUNNING');
    unitRow('echarts-integration', 'PR_DRAFT');
    unitRow('blocked-dependent', 'BLOCKED');
    unitRow('dependent', 'PENDING');
    procStore.set(keyOf(`EXEC#${intent.id}`, 'UNITPR#S1#echarts-integration#owner%2Frepo'), {
      pk: `EXEC#${intent.id}`,
      sk: 'UNITPR#S1#echarts-integration#owner%2Frepo',
      type: 'UnitPr',
      executionId: intent.id,
      sectionIndex: 1,
      unitSlug: 'echarts-integration',
      repository: 'owner/repo',
      state: 'READY',
      readyHeadSha: 'tainted-head',
    });

    const recorder = recordGrantRetirement();
    let res;
    try {
      res = await repair(sub, projectId, intent.id);
    } finally {
      recorder.restore();
    }

    expect(res.statusCode).toBe(202);
    // The old run's grants are retired before its durable execution is stopped.
    expect(recorder.events.slice(0, 3)).toEqual([
      'retire:lane_repair',
      'stop-durable',
      'retire:lane_repair',
    ]);
    expect(procStore.has(keyOf(`EXEC#${intent.id}`, 'CHECKPOINT'))).toBe(false);
    expect(JSON.parse(res.body).repair).toMatchObject({
      sectionIndex: 1,
      laneSlugs: [
        'asset-containment',
        'blocked-dependent',
        'echarts-integration',
        'live-data-energy-flow',
      ],
      fromStageId: 'cg',
    });
    expect(lambdaMock.commandCalls(StopDurableExecutionCommand)).toHaveLength(1);
    expect(
      lambdaMock.commandCalls(StopDurableExecutionCommand)[0].args[0].input.DurableExecutionArn,
    ).toBe('arn:aws:lambda:eu-central-1:123:durable-execution:old');
    expect(archiveArtifactsSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        intentId: intent.id,
        stageInstanceIds: expect.arrayContaining([
          siOf('cg', 'asset-containment', 1),
          siOf('cg', 'live-data-energy-flow', 1),
        ]),
      }),
    );
    expect(archiveArtifactsSpy.mock.calls[0][0].stageInstanceIds).not.toContain(
      siOf('cg', 'echarts-integration', 1),
    );
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'UNIT#S1#foundation'))).toMatchObject({
      state: 'MERGED',
    });
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'UNIT#S1#dependent'))).toMatchObject({
      state: 'PENDING',
    });
    for (const slug of [
      'asset-containment',
      'blocked-dependent',
      'live-data-energy-flow',
      'echarts-integration',
    ]) {
      expect(procStore.get(keyOf(`EXEC#${intent.id}`, `UNIT#S1#${slug}`))).toMatchObject({
        state: slug === 'echarts-integration' ? 'PR_DRAFT' : 'PENDING',
        failureReason: null,
      });
      const stageRow = procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('cg', slug, 1)}`));
      if (slug === 'asset-containment' || slug === 'live-data-energy-flow') {
        expect(stageRow).toMatchObject({
          state: 'PENDING',
          attempt: 1,
          pendingHumanTaskId: null,
        });
      } else if (slug === 'echarts-integration') {
        expect(stageRow).toMatchObject({ state: 'SUCCEEDED', attempt: 0 });
      }
    }
    expect(
      procStore.get(keyOf(`EXEC#${intent.id}`, 'UNITPR#S1#echarts-integration#owner%2Frepo')),
    ).toMatchObject({
      state: 'READY',
      readyHeadSha: 'tainted-head',
    });
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META'))).toMatchObject({
      status: 'CREATED',
      pendingHumanTaskId: null,
      rewindFromStageId: 'cg',
      failureReason: null,
    });
    const invokes = orchestratorInvokes();
    expect(invokes).toHaveLength(1);
    expect(JSON.parse(Buffer.from(invokes[0].args[0].input.Payload).toString())).toMatchObject({
      action: 'start',
      startAtStageId: 'cg',
    });
    expect(
      [...procStore.values()].some(
        (row) => row.pk === `EXEC#${intent.id}` && row.eventType === 'v2.execution.lanes_repaired',
      ),
    ).toBe(true);
  });

  // A squash merge leaves its own commit on the intent branch, never the
  // reviewed head; the provider reports it as the PR's merge result.
  it.each([
    ['a merge commit', { ancestors: ['comparison-head'], mergeResultSha: 'merge-11' }],
    ['a squash merge', { ancestors: ['squash-11'], mergeResultSha: 'squash-11' }],
  ])('reconciles PR #11 merged by %s; resumes draft PR #12', async (_label, merge) => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSectionPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    await seedIntentAnchor(intent.id);
    setStatus(intent.id, {
      status: 'RUNNING',
      prStrategy: 'pr-per-unit',
      durableExecutionArn: 'arn:aws:lambda:eu-central-1:123:durable-execution:old-pr-wait',
      orchestratorRunId: 'old-pr-wait-run',
    });
    seedStageRow(intent.id, 'units-gen');
    seedStageRow(intent.id, 'cg', 'comparison-feature', 'SUCCEEDED', 1);
    seedStageRow(intent.id, 'cg', 'views', 'SUCCEEDED', 1);
    procStore.set(keyOf(`EXEC#${intent.id}`, 'UNITPLAN'), {
      pk: `EXEC#${intent.id}`,
      sk: 'UNITPLAN',
      executionId: intent.id,
      units: [
        { slug: 'comparison-feature', dependsOn: [] },
        { slug: 'views', dependsOn: ['comparison-feature'] },
      ],
      batches: [['comparison-feature'], ['views']],
      walkingSkeleton: 'comparison-feature',
      autonomyMode: 'autonomous',
    });
    for (const slug of ['comparison-feature', 'views']) {
      procStore.set(keyOf(`EXEC#${intent.id}`, `UNIT#S1#${slug}`), {
        pk: `EXEC#${intent.id}`,
        sk: `UNIT#S1#${slug}`,
        type: 'Unit',
        executionId: intent.id,
        sectionIndex: 1,
        slug,
        state: 'PR_READY',
      });
    }
    const unitPr = (slug, number, headSha) => {
      const row = {
        pk: `EXEC#${intent.id}`,
        sk: `UNITPR#S1#${slug}#owner%2Frepo`,
        type: 'UnitPullRequest',
        executionId: intent.id,
        sectionIndex: 1,
        unitSlug: slug,
        repository: 'owner/repo',
        provider: 'github',
        number,
        state: 'READY',
        sourceBranch: `aidlc/i--s1-unit-${slug}`,
        targetBranch: 'aidlc/i',
        headSha,
        readyHeadSha: headSha,
        targetSha: 'intent-before',
      };
      procStore.set(keyOf(row.pk, row.sk), row);
    };
    unitPr('comparison-feature', 11, 'comparison-head');
    unitPr('views', 12, 'views-head');
    sourceControlOperationHandler = (request) => {
      if (request.operation === 'is-ancestor')
        return merge.ancestors.includes(request.args.ancestorSha);
      if (request.operation !== 'pr-status') return null;
      return request.args.number === 11
        ? {
            number: 11,
            state: 'merged',
            draft: false,
            headSha: 'comparison-head',
            targetSha: 'intent-after-comparison',
            mergeResultSha: merge.mergeResultSha,
          }
        : {
            number: 12,
            state: 'open',
            draft: true,
            headSha: 'views-head',
            targetSha: 'intent-after-comparison',
          };
    };
    // A healthy PR review is not a failure: Members cannot repair it.
    const member = `u-${randomUUID()}`;
    await addProjectMember(projectId, member, 'member');
    expect((await repair(member, projectId, intent.id)).statusCode).toBe(403);
    expect(orchestratorInvokes()).toHaveLength(0);
    vi.stubEnv('V2_ORCHESTRATOR_FUNCTION', 'orchestrator-test:live');
    try {
      const res = await repair(sub, projectId, intent.id);

      expect(res.statusCode).toBe(202);
      expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'UNIT#S1#comparison-feature'))).toMatchObject(
        {
          state: 'MERGED',
        },
      );
      expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'UNIT#S1#views'))).toMatchObject({
        state: 'PR_DRAFT',
        recoveryPreserveCompleted: true,
      });
      expect(
        procStore.get(keyOf(`EXEC#${intent.id}`, 'UNITPR#S1#comparison-feature#owner%2Frepo')),
      ).toMatchObject({
        number: 11,
        state: 'MERGED',
        repositoryOutcome: 'merged',
      });
      expect(
        procStore.get(keyOf(`EXEC#${intent.id}`, 'UNITPR#S1#views#owner%2Frepo')),
      ).toMatchObject({
        number: 12,
        state: 'DRAFT',
        headSha: 'views-head',
      });
      expect(
        procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('cg', 'comparison-feature', 1)}`)),
      ).toMatchObject({ state: 'SUCCEEDED', attempt: 0 });
      expect(
        procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('cg', 'views', 1)}`)),
      ).toMatchObject({ state: 'SUCCEEDED', attempt: 0 });
      expect(archiveArtifactsSpy.mock.calls.at(-1)[0].stageInstanceIds).toEqual([]);
      const relaunch = lambdaMock
        .commandCalls(InvokeCommand)
        .find((call) => call.args[0].input.FunctionName === 'orchestrator-test:live');
      expect(relaunch).toBeDefined();
      expect(JSON.parse(Buffer.from(relaunch.args[0].input.Payload).toString())).toMatchObject({
        action: 'start',
        startAtStageId: 'cg',
      });
    } finally {
      vi.stubEnv('V2_ORCHESTRATOR_FUNCTION', 'orchestrator-test');
    }
  });

  it('leaves a stop failure retryable without archiving or resetting lanes', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSectionPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, {
      status: 'RUNNING',
      durableExecutionArn: 'arn:aws:lambda:eu-central-1:123:durable-execution:old',
    });
    seedStageRow(intent.id, 'units-gen');
    seedStageRow(intent.id, 'cg', 'asset-containment', 'WAITING_FOR_HUMAN', 1);
    procStore.set(keyOf(`EXEC#${intent.id}`, 'UNIT#S1#asset-containment'), {
      pk: `EXEC#${intent.id}`,
      sk: 'UNIT#S1#asset-containment',
      type: 'Unit',
      executionId: intent.id,
      sectionIndex: 1,
      slug: 'asset-containment',
      state: 'RUNNING',
    });
    lambdaMock.on(StopDurableExecutionCommand).rejectsOnce(new Error('durable service down'));

    const res = await repair(sub, projectId, intent.id);

    expect(res.statusCode).toBe(502);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'durable_stop_failed' });
    expect(archiveArtifactsSpy).not.toHaveBeenCalled();
    expect(orchestratorInvokes()).toHaveLength(0);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META'))).toMatchObject({
      status: 'FAILED',
      failureReason: 'lane_repair_durable_stop_failed',
    });
    expect(
      procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('cg', 'asset-containment', 1)}`)),
    ).toMatchObject({ state: 'WAITING_FOR_HUMAN', attempt: 0 });
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'UNIT#S1#asset-containment'))).toMatchObject({
      state: 'RUNNING',
    });
  });

  it('lets members repair, denies viewers, and still refuses healthy runs', async () => {
    const owner = `u-${randomUUID()}`;
    const projectId = await seedV2Project(owner);
    seedSectionPlan();
    const intent = JSON.parse((await createIntent(owner, projectId)).body);
    setStatus(intent.id, { status: 'RUNNING' });
    const member = `u-${randomUUID()}`;
    const viewer = `u-${randomUUID()}`;
    await addProjectMember(projectId, member, 'member');
    await addProjectMember(projectId, viewer, 'viewer');

    expect((await repair(viewer, projectId, intent.id)).statusCode).toBe(403);
    const memberResult = await repair(member, projectId, intent.id);
    expect(memberResult.statusCode).toBe(409);
    expect(JSON.parse(memberResult.body)).toMatchObject({ code: 'repair_not_needed' });
  });

  const seedResumingLane = (intentId, callbackConsumedAt) => {
    seedStageRow(intentId, 'cg', 'auth', 'WAITING_FOR_HUMAN', 1);
    procStore.get(keyOf(`EXEC#${intentId}`, `STAGE#${siOf('cg', 'auth', 1)}`)).pendingHumanTaskId =
      'delivered-gate';
    seedGate(intentId, 'delivered-gate', {
      status: 'answered',
      callbackId: 'cb-auth',
      stageInstanceId: siOf('cg', 'auth', 1),
    });
    Object.assign(procStore.get(keyOf(`EXEC#${intentId}`, 'HUMAN#delivered-gate')), {
      unitSlug: 'auth',
      sectionIndex: 1,
      answeredAt: callbackConsumedAt,
      callbackConsumedAt,
    });
    procStore.set(keyOf(`EXEC#${intentId}`, 'UNIT#S1#auth'), {
      pk: `EXEC#${intentId}`,
      sk: 'UNIT#S1#auth',
      type: 'Unit',
      executionId: intentId,
      sectionIndex: 1,
      slug: 'auth',
      state: 'RUNNING',
    });
  };

  it('refuses to repair while a lane is resuming after its answer was delivered', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSectionPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, {
      status: 'RUNNING',
      durableExecutionArn: 'arn:aws:lambda:eu-central-1:123:durable-execution:live',
    });
    seedResumingLane(intent.id, new Date(Date.now() - 30_000).toISOString());
    lambdaMock.on(GetDurableExecutionCommand).resolves({ Status: 'RUNNING' });

    const res = await repair(sub, projectId, intent.id);

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({
      code: 'lane_resuming',
      lanes: [{ stageInstanceId: siOf('cg', 'auth', 1), unitSlug: 'auth', sectionIndex: 1 }],
    });
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'UNIT#S1#auth')).state).toBe('RUNNING');
    expect(lambdaMock.commandCalls(StopDurableExecutionCommand)).toHaveLength(0);
    expect(orchestratorInvokes()).toHaveLength(0);
  });

  it('treats a delivered answer that never resumed as orphaned once the grace window passes', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSectionPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, {
      status: 'RUNNING',
      durableExecutionArn: 'arn:aws:lambda:eu-central-1:123:durable-execution:live',
    });
    seedResumingLane(intent.id, new Date(Date.now() - 11 * 60_000).toISOString());
    lambdaMock.on(GetDurableExecutionCommand).resolves({ Status: 'RUNNING' });

    const res = await repair(sub, projectId, intent.id);

    expect(JSON.parse(res.body).code).not.toBe('lane_resuming');
  });

  it('allows repair at once when the run a delivered answer woke has ended', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSectionPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, {
      status: 'RUNNING',
      durableExecutionArn: 'arn:aws:lambda:eu-central-1:123:durable-execution:dead',
    });
    seedResumingLane(intent.id, new Date(Date.now() - 30_000).toISOString());
    lambdaMock.on(GetDurableExecutionCommand).resolves({ Status: 'FAILED' });

    const res = await repair(sub, projectId, intent.id);

    expect(JSON.parse(res.body).code).not.toBe('lane_resuming');
  });

  it('reports a lane as resuming in the intent detail only while its run is live', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSectionPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    await seedIntentAnchor(intent.id);
    setStatus(intent.id, { status: 'RUNNING' });
    seedResumingLane(intent.id, new Date(Date.now() - 30_000).toISOString());
    const detail = async () =>
      JSON.parse(
        (
          await handler({
            httpMethod: 'GET',
            path: `/projects/${projectId}/intents/${intent.id}`,
            pathParameters: { projectId, intentId: intent.id },
            ...claims(sub),
          })
        ).body,
      );

    const live = await detail();
    expect(live.stages.find((s) => s.unitSlug === 'auth')).toMatchObject({ laneResuming: true });

    setStatus(intent.id, { status: 'FAILED' });
    const failed = await detail();
    expect(failed.stages.find((s) => s.unitSlug === 'auth')).toMatchObject({ laneResuming: false });
  });

  // The answer commits before its callback is sent, and the consumption marker
  // is written afterwards (best-effort), so a recent answer counts as
  // resuming on its own.
  const answeredNoMarker = (intentId, answeredAt) => {
    seedResumingLane(intentId, answeredAt);
    const gate = procStore.get(keyOf(`EXEC#${intentId}`, 'HUMAN#delivered-gate'));
    delete gate.callbackConsumedAt;
  };

  it('refuses to repair while an answer is committed but its delivery marker is missing', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSectionPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, {
      status: 'RUNNING',
      durableExecutionArn: 'arn:aws:lambda:eu-central-1:123:durable-execution:live',
    });
    answeredNoMarker(intent.id, new Date(Date.now() - 5_000).toISOString());
    lambdaMock.on(GetDurableExecutionCommand).resolves({ Status: 'RUNNING' });

    const res = await repair(sub, projectId, intent.id);

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'lane_resuming' });
    expect(lambdaMock.commandCalls(StopDurableExecutionCommand)).toHaveLength(0);
  });

  it('reads the records it judges consistently', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSectionPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, {
      status: 'RUNNING',
      durableExecutionArn: 'arn:aws:lambda:eu-central-1:123:durable-execution:live',
    });
    answeredNoMarker(intent.id, new Date(Date.now() - 5_000).toISOString());
    lambdaMock.on(GetDurableExecutionCommand).resolves({ Status: 'RUNNING' });
    const before = ddbMock.commandCalls(QueryCommand).length;

    await repair(sub, projectId, intent.id);

    const reads = ddbMock
      .commandCalls(QueryCommand)
      .slice(before)
      .map((call) => call.args[0].input)
      .filter((input) => input.ExpressionAttributeValues?.[':pk'] === `EXEC#${intent.id}`);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((input) => input.ConsistentRead === true)).toBe(true);
  });

  it('leaves an answer whose delivery is recorded as failed to Resume', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSectionPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, {
      status: 'RUNNING',
      durableExecutionArn: 'arn:aws:lambda:eu-central-1:123:durable-execution:live',
      resumeRequired: { humanTaskId: 'delivered-gate', callbackId: 'cb-auth' },
    });
    answeredNoMarker(intent.id, new Date(Date.now() - 5_000).toISOString());
    lambdaMock.on(GetDurableExecutionCommand).resolves({ Status: 'RUNNING' });

    const res = await repair(sub, projectId, intent.id);

    expect(JSON.parse(res.body).code).not.toBe('lane_resuming');
  });

  it('checks again before stopping the run, so an answer that lands mid-repair is kept', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSectionPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, { status: 'RUNNING', durableExecutionName: 'intent-run' });
    // auth: genuinely orphaned (its answer is long past the grace window).
    seedResumingLane(intent.id, new Date(Date.now() - 20 * 60_000).toISOString());
    // billing: parked on a pending question that is answered while repair runs.
    seedStageRow(intent.id, 'cg', 'billing', 'WAITING_FOR_HUMAN', 1);
    procStore.get(
      keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('cg', 'billing', 1)}`),
    ).pendingHumanTaskId = 'billing-gate';
    seedGate(intent.id, 'billing-gate', {
      callbackId: 'cb-billing',
      stageInstanceId: siOf('cg', 'billing', 1),
    });
    Object.assign(procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#billing-gate')), {
      unitSlug: 'billing',
      sectionIndex: 1,
    });
    procStore.set(keyOf(`EXEC#${intent.id}`, 'UNIT#S1#billing'), {
      pk: `EXEC#${intent.id}`,
      sk: 'UNIT#S1#billing',
      type: 'Unit',
      executionId: intent.id,
      sectionIndex: 1,
      slug: 'billing',
      state: 'RUNNING',
    });
    // Repair looks up the run to stop after its first read; the human
    // answers billing's question in that window.
    lambdaMock.on(ListDurableExecutionsByFunctionCommand).callsFake(() => {
      Object.assign(procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#billing-gate')), {
        status: 'answered',
        answer: { ok: 1 },
        answeredAt: new Date().toISOString(),
      });
      return {
        DurableExecutions: [
          {
            DurableExecutionArn: 'arn:aws:lambda:eu-central-1:123:durable-execution:live',
            Status: 'RUNNING',
          },
        ],
      };
    });

    const res = await repair(sub, projectId, intent.id);

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({
      code: 'lane_resuming',
      lanes: [{ unitSlug: 'billing', sectionIndex: 1 }],
    });
    expect(lambdaMock.commandCalls(StopDurableExecutionCommand)).toHaveLength(0);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).status).toBe('RUNNING');
  });

  it('does not treat a legacy wait with no section index as section zero', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSectionPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, { status: 'RUNNING' });
    seedStageRow(intent.id, 'cg', 'legacy-unit', 'WAITING_FOR_HUMAN', null);
    procStore.set(keyOf(`EXEC#${intent.id}`, 'UNIT#legacy-unit'), {
      pk: `EXEC#${intent.id}`,
      sk: 'UNIT#legacy-unit',
      executionId: intent.id,
      slug: 'legacy-unit',
      state: 'RUNNING',
    });

    const res = await repair(sub, projectId, intent.id);

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).sections).toEqual([]);
    expect(lambdaMock.commandCalls(StopDurableExecutionCommand)).toHaveLength(0);
    expect(orchestratorInvokes()).toHaveLength(0);
  });

  it('resets every lane instance of a forEach stage and re-opens the touched lanes', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSectionPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, { status: 'FAILED' });
    await seedIntentAnchor(intent.id);
    seedStageRow(intent.id, 'units-gen');
    seedStageRow(intent.id, 'cg', 'auth', 'SUCCEEDED', 1);
    seedStageRow(intent.id, 'cg', 'billing', 'FAILED', 1);
    procStore.set(keyOf(`EXEC#${intent.id}`, 'UNITPLAN'), {
      pk: `EXEC#${intent.id}`,
      sk: 'UNITPLAN',
      executionId: intent.id,
      units: [
        { slug: 'auth', dependsOn: [] },
        { slug: 'billing', dependsOn: ['auth'] },
      ],
      batches: [['auth'], ['billing']],
    });
    const unitRow = (slug, state, extra = {}) =>
      procStore.set(keyOf(`EXEC#${intent.id}`, `UNIT#S1#${slug}`), {
        pk: `EXEC#${intent.id}`,
        sk: `UNIT#S1#${slug}`,
        executionId: intent.id,
        sectionIndex: 1,
        slug,
        state,
        ...extra,
      });
    unitRow('auth', 'MERGED');
    unitRow('billing', 'FAILED', { failureReason: 'cg: sensor_blocked' });

    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/rewind`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({
        fromStageId: 'cg',
        guidance: 'Regenerate both units against the new schema.',
      }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(202);

    // BOTH lane instances of cg were reset; units-gen upstream untouched.
    expect(
      procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('cg', 'auth', 1)}`)),
    ).toMatchObject({
      state: 'PENDING',
      attempt: 1,
    });
    expect(
      procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('cg', 'billing', 1)}`)),
    ).toMatchObject({ state: 'PENDING', attempt: 1 });
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('units-gen')}`))).toMatchObject({
      state: 'SUCCEEDED',
    });

    // The touched lanes were re-opened (PENDING, verdict fields cleared).
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'UNIT#S1#auth'))).toMatchObject({
      state: 'PENDING',
    });
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'UNIT#S1#billing'))).toMatchObject({
      state: 'PENDING',
      failureReason: null,
    });

    // Reset events carry the lane attribution.
    const events = [...procStore.values()].filter(
      (i) => i.pk === `EXEC#${intent.id}` && i.eventType === 'v2.stage.reset',
    );
    expect(events.some((e) => e.unitSlug === 'auth')).toBe(true);
    expect(events.some((e) => e.unitSlug === 'billing')).toBe(true);
  });

  it('stops intent and lane sessions concurrently during a section rewind', async () => {
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    let inFlight = 0;
    let maxInFlight = 0;
    agentcoreMock.on(StopRuntimeSessionCommand).callsFake(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return {};
    });
    try {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedSectionPlan();
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      setStatus(intent.id, {
        status: 'FAILED',
        environment: MANAGED_ENVIRONMENT_SNAPSHOT,
      });
      seedStageRow(intent.id, 'units-gen');
      seedStageRow(intent.id, 'cg', 'auth', 'SUCCEEDED', 1);
      seedStageRow(intent.id, 'cg', 'billing', 'FAILED', 1);
      procStore.set(keyOf(`EXEC#${intent.id}`, 'UNITPLAN'), {
        pk: `EXEC#${intent.id}`,
        sk: 'UNITPLAN',
        executionId: intent.id,
        units: [
          { slug: 'auth', dependsOn: [] },
          { slug: 'billing', dependsOn: ['auth'] },
        ],
        batches: [['auth'], ['billing']],
      });

      const res = await handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intent.id}/rewind`,
        pathParameters: { projectId, intentId: intent.id },
        body: JSON.stringify({ fromStageId: 'cg' }),
        ...claims(sub),
      });

      expect(res.statusCode).toBe(202);
      const stops = agentcoreMock.commandCalls(StopRuntimeSessionCommand);
      expect(stops).toHaveLength(3);
      expect(
        stops.every(
          (call) =>
            call.args[0].input.agentRuntimeArn === MANAGED_ENVIRONMENT_SNAPSHOT.runtimeArn &&
            call.args[0].input.qualifier === MANAGED_ENVIRONMENT_SNAPSHOT.runtimeEndpoint,
        ),
      ).toBe(true);
      expect(maxInFlight).toBeGreaterThan(1);
    } finally {
      delete process.env.AGENTCORE_RUNTIME_ARN;
    }
  });

  it('restarts an incomplete unit section from its first stage when a later stage is retried', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSectionPlan();
    procStore.set(keyOf('WF#default#aidlc-v2', 'V#4#PLACEMENT#design'), {
      pk: 'WF#default#aidlc-v2',
      sk: 'V#4#PLACEMENT#design',
      stageId: 'design',
      order: 2,
      scopeMembership: { feature: 'EXECUTE' },
    });
    procStore.set(keyOf('WF#default#aidlc-v2', 'V#4#PLACEMENT#cg'), {
      ...procStore.get(keyOf('WF#default#aidlc-v2', 'V#4#PLACEMENT#cg')),
      order: 3,
    });
    procStore.set(keyOf('WF#default#aidlc-v2', 'V#4#PLACEMENT#bt'), {
      ...procStore.get(keyOf('WF#default#aidlc-v2', 'V#4#PLACEMENT#bt')),
      order: 4,
    });
    procStore.set(keyOf('BLOCK#design', 'META'), {
      pk: 'BLOCK#design',
      sk: 'META',
      GSI1PK: 'TENANT#default#STAGE',
      GSI1SK: 'NAME#design',
      id: 'design',
      blockId: 'design',
      type: 'STAGE',
      version: 1,
      mode: 'inline',
      leadAgent: 'orchestrator',
      produces: [],
      consumes: [],
      forEach: 'unit-of-work',
      requires: ['units-gen'],
    });
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, { status: 'WAITING' });
    seedStageRow(intent.id, 'units-gen');
    seedStageRow(intent.id, 'design', 'foundation', 'SUCCEEDED', 1);
    seedStageRow(intent.id, 'cg', 'foundation', 'FAILED', 1);
    procStore.set(keyOf(`EXEC#${intent.id}`, 'UNITPLAN'), {
      pk: `EXEC#${intent.id}`,
      sk: 'UNITPLAN',
      executionId: intent.id,
      units: [
        { slug: 'foundation', dependsOn: [] },
        { slug: 'next-unit', dependsOn: ['foundation'] },
      ],
      batches: [['foundation'], ['next-unit']],
    });
    for (const [slug, state] of [
      ['foundation', 'FAILED'],
      ['next-unit', 'PENDING'],
    ]) {
      procStore.set(keyOf(`EXEC#${intent.id}`, `UNIT#S1#${slug}`), {
        pk: `EXEC#${intent.id}`,
        sk: `UNIT#S1#${slug}`,
        executionId: intent.id,
        sectionIndex: 1,
        slug,
        state,
      });
    }

    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/rewind`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ fromStageId: 'cg' }),
      ...claims(sub),
    });

    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body)).toMatchObject({
      intent: { rewindFromStageId: 'design' },
      restart: {
        requestedFromStageId: 'cg',
        fromStageId: 'design',
        sectionRestarted: true,
      },
    });
    expect(
      procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('design', 'foundation', 1)}`)),
    ).toMatchObject({ state: 'PENDING', attempt: 1 });
    expect(
      procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('cg', 'foundation', 1)}`)),
    ).toMatchObject({ state: 'PENDING', attempt: 1 });
    const calls = orchestratorInvokes();
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(Buffer.from(calls[0].args[0].input.Payload).toString());
    expect(payload).toMatchObject({ action: 'start', startAtStageId: 'design' });
  });

  it('rewinding to a post-section stage leaves lanes and lane instances alone', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSectionPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, { status: 'SUCCEEDED' });
    await seedIntentAnchor(intent.id);
    seedStageRow(intent.id, 'units-gen');
    seedStageRow(intent.id, 'cg', 'auth');
    seedStageRow(intent.id, 'cg', 'billing');
    seedStageRow(intent.id, 'bt');
    procStore.set(keyOf(`EXEC#${intent.id}`, 'UNIT#auth'), {
      pk: `EXEC#${intent.id}`,
      sk: 'UNIT#auth',
      executionId: intent.id,
      slug: 'auth',
      state: 'MERGED',
    });

    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/rewind`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ fromStageId: 'bt', guidance: 'Re-run the build only.' }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(202);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('bt')}`))).toMatchObject({
      state: 'PENDING',
      attempt: 1,
    });
    // Lane instances + lane rows untouched.
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('cg', 'auth')}`))).toMatchObject({
      state: 'SUCCEEDED',
      attempt: 0,
    });
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'UNIT#auth'))).toMatchObject({
      state: 'MERGED',
    });
  });
});

// ── Post-hoc artifact editing (impact / content / verify / quorum edit) ─────

// Seed one artifact vertex anchored to the intent. Downstream wiring is done
// by the caller (downstream --CONSUMES/DERIVED_FROM--> upstream in-edges).
const seedArtifact = async (intentId, id, { type = 'doc', title = id, content = '# x' } = {}) => {
  await g
    .addV('Artifact')
    .property('id', id)
    .property('intent_id', intentId)
    .property('artifact_type', type)
    .property('title', title)
    .property('content', content)
    .next();
  await g
    .V()
    .has('Intent', 'id', intentId)
    .addE('CONTAINS')
    .to(gremlin.process.statics.V().has('Artifact', 'id', id).has('intent_id', intentId))
    .next();
};

const linkArtifacts = (intentId, fromId, toId, edge) =>
  g
    .V()
    .has('Artifact', 'id', fromId)
    .has('intent_id', intentId)
    .addE(edge)
    .to(gremlin.process.statics.V().has('Artifact', 'id', toId).has('intent_id', intentId))
    .next();

// market-research (mr) is consumed by trends (depth 1), which build-vs-buy
// derives from (depth 2) — the canonical drift chain.
const seedEditFixture = async (sub) => {
  const projectId = await seedV2Project(sub);
  const intent = JSON.parse((await createIntent(sub, projectId)).body);
  seedLegacyWorkflowSnapshot();
  await seedIntentAnchor(intent.id);
  await seedArtifact(intent.id, 'mr', { type: 'market-research', title: 'Market research' });
  await seedArtifact(intent.id, 'trends', { type: 'market-trends', title: 'Trends' });
  await seedArtifact(intent.id, 'bvb', { type: 'build-vs-buy', title: 'Build vs buy' });
  await linkArtifacts(intent.id, 'trends', 'mr', 'CONSUMES');
  await linkArtifacts(intent.id, 'bvb', 'trends', 'DERIVED_FROM');
  const references = Object.fromEntries(
    [
      ['mr', 'market-research'],
      ['trends', 'market-trends'],
      ['bvb', 'build-vs-buy'],
    ].map(([id, artifactType]) => [id, artifactLogicalKey({ intentId: intent.id, artifactType })]),
  );
  return { projectId, intent, references };
};

describe('GET /artifacts/{id}/impact', () => {
  it('returns the transitive downstream closure + the edit-blocking verdict', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent, references } = await seedEditFixture(sub);
    const res = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}/artifacts/mr/impact`,
      pathParameters: { projectId, intentId: intent.id, artifactId: 'mr' },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    const impact = JSON.parse(res.body);
    expect(impact.artifactId).toBe(references.mr);
    expect(impact.downstream.map((d) => [d.id, d.depth])).toEqual([
      [references.trends, 1],
      [references.bvb, 2],
    ]);
    expect(impact.downstream[0].via).toEqual(['CONSUMES']);
    expect(impact).toMatchObject({ executionActive: false, editBlocked: false });
  });

  it('404s an unknown artifact', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    const res = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}/artifacts/nope/impact`,
      pathParameters: { projectId, intentId: intent.id, artifactId: 'nope' },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('GET /artifacts (paged artifact bodies)', () => {
  const getDetail = (sub, projectId, intentId, query = { artifactContent: 'separate' }) =>
    handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intentId}`,
      pathParameters: { projectId, intentId },
      queryStringParameters: query,
      ...claims(sub),
    });
  const getContents = (sub, projectId, intentId, cursor) =>
    handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intentId}/artifacts`,
      pathParameters: { projectId, intentId },
      queryStringParameters: cursor ? { cursor } : null,
      ...claims(sub),
    });
  const readAll = async (sub, projectId, intentId) => {
    const pages = [];
    let cursor = null;
    do {
      const res = await getContents(sub, projectId, intentId, cursor);
      expect(res.statusCode).toBe(200);
      const page = JSON.parse(res.body);
      pages.push(page.artifacts);
      cursor = page.nextCursor;
    } while (cursor && pages.length < 10);
    return pages;
  };

  it('omits bodies from the intent detail and serves them separately', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    const detail = JSON.parse((await getDetail(sub, projectId, intent.id)).body);
    expect(detail.artifacts.map((a) => a.id).toSorted()).toEqual(['bvb', 'mr', 'trends']);
    for (const artifact of detail.artifacts) expect(artifact).not.toHaveProperty('content');

    const pages = await readAll(sub, projectId, intent.id);
    expect(pages).toHaveLength(1);
    expect(
      pages[0]
        .map(({ id, content }) => ({ id, content }))
        .toSorted((a, b) => a.id.localeCompare(b.id)),
    ).toEqual([
      { id: 'bvb', content: '# x' },
      { id: 'mr', content: '# x' },
      { id: 'trends', content: '# x' },
    ]);
    // Each body pairs with exactly one detail artifact.
    const keys = new Map(detail.artifacts.map((a) => [a.contentKey, a.id]));
    expect(keys.size).toBe(3);
    for (const entry of pages[0]) expect(keys.get(entry.contentKey)).toBe(entry.id);
  });

  it('keeps bodies in the detail for a client that has not opted in', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    // A tab still running an older bundle never calls /artifacts: an empty body
    // there would seed its editor and could be saved over the real one.
    for (const query of [null, {}, { artifactContent: 'inline' }]) {
      const detail = JSON.parse((await getDetail(sub, projectId, intent.id, query)).body);
      expect(
        detail.artifacts
          .map(({ id, content }) => ({ id, content }))
          .toSorted((a, b) => a.id.localeCompare(b.id)),
      ).toEqual([
        { id: 'bvb', content: '# x' },
        { id: 'mr', content: '# x' },
        { id: 'trends', content: '# x' },
      ]);
      for (const artifact of detail.artifacts)
        expect(artifact.contentKey).toEqual(expect.any(String));
    }
  });

  it('pages bodies within the byte budget without gaps or repeats', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    vi.stubEnv('ARTIFACT_CONTENT_PAGE_BYTES', '60');
    try {
      const pages = await readAll(sub, projectId, intent.id);
      expect(pages.length).toBeGreaterThan(1);
      expect(
        pages
          .flat()
          .map((a) => a.id)
          .toSorted(),
      ).toEqual(['bvb', 'mr', 'trends']);
    } finally {
      vi.stubEnv('ARTIFACT_CONTENT_PAGE_BYTES', undefined);
    }
  });

  it('gives a body over the page budget a page of its own', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    const body = 'x'.repeat(250);
    await seedArtifact(intent.id, 'big', { type: 'big-doc', content: body });
    vi.stubEnv('ARTIFACT_CONTENT_PAGE_BYTES', '200');
    vi.stubEnv('ARTIFACT_CONTENT_ENTRY_BYTES', '1000');
    try {
      const pages = await readAll(sub, projectId, intent.id);
      const bigPage = pages.find((page) => page.some((a) => a.id === 'big'));
      expect(bigPage).toEqual([expect.objectContaining({ id: 'big', content: body })]);
      expect(
        pages
          .flat()
          .map((a) => a.id)
          .toSorted(),
      ).toEqual(['big', 'bvb', 'mr', 'trends']);
    } finally {
      vi.stubEnv('ARTIFACT_CONTENT_PAGE_BYTES', undefined);
      vi.stubEnv('ARTIFACT_CONTENT_ENTRY_BYTES', undefined);
    }
  });

  it('marks a body too large for any response instead of failing the page', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    await seedArtifact(intent.id, 'big', { type: 'big-doc', content: 'x'.repeat(500) });
    vi.stubEnv('ARTIFACT_CONTENT_PAGE_BYTES', '200');
    vi.stubEnv('ARTIFACT_CONTENT_ENTRY_BYTES', '300');
    try {
      const entries = (await readAll(sub, projectId, intent.id)).flat();
      expect(entries.find((a) => a.id === 'big')).toMatchObject({
        id: 'big',
        content: null,
        contentOmitted: 'too_large',
      });
      expect(entries.find((a) => a.id === 'mr')).toMatchObject({ id: 'mr', content: '# x' });
    } finally {
      vi.stubEnv('ARTIFACT_CONTENT_PAGE_BYTES', undefined);
      vi.stubEnv('ARTIFACT_CONTENT_ENTRY_BYTES', undefined);
    }
  });

  it('keeps same-id artifacts from different lanes apart', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    await seedIntentAnchor(intent.id);
    for (const unit of ['alpha', 'beta']) {
      const stage = `si-spec:unit-${unit}`;
      await g
        .addV('Artifact')
        .property('id', 'spec')
        .property('intent_id', intent.id)
        .property('artifact_type', 'spec')
        .property('unit_slug', unit)
        .property('section_index', '1')
        .property('created_by_stage_instance_id', stage)
        .property('content', `# ${unit}`)
        .next();
      await g
        .V()
        .has('Intent', 'id', intent.id)
        .addE('CONTAINS')
        .to(
          gremlin.process.statics
            .V()
            .has('Artifact', 'id', 'spec')
            .has('intent_id', intent.id)
            .has('created_by_stage_instance_id', stage),
        )
        .next();
    }

    const detail = JSON.parse((await getDetail(sub, projectId, intent.id)).body);
    const byUnit = new Map(detail.artifacts.map((a) => [a.unitSlug, a.contentKey]));
    expect(byUnit.size).toBe(2);
    expect(byUnit.get('alpha')).not.toBe(byUnit.get('beta'));
    const bodies = new Map(
      (await readAll(sub, projectId, intent.id)).flat().map((e) => [e.contentKey, e.content]),
    );
    expect(bodies.get(byUnit.get('alpha'))).toBe('# alpha');
    expect(bodies.get(byUnit.get('beta'))).toBe('# beta');
  });

  it('404s an intent from another project and 403s a non-member', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    const otherProjectId = await seedV2Project(sub);
    expect((await getContents(sub, otherProjectId, intent.id)).statusCode).toBe(404);
    expect((await getContents(`outsider-${randomUUID()}`, projectId, intent.id)).statusCode).toBe(
      403,
    );
  });
});

const putContent = (sub, projectId, intentId, artifactId, content, extra = {}) =>
  handler({
    httpMethod: 'PUT',
    path: `/projects/${projectId}/intents/${intentId}/artifacts/${artifactId}/content`,
    pathParameters: { projectId, intentId, artifactId },
    body: JSON.stringify({ content, collaborationEpoch: null, ifEditRevision: null, ...extra }),
    ...claims(sub),
  });

// Match the WebSocket path forwarded by the Yjs service, not a raw room name.
const receivedYjsDoc = (room) =>
  new URL(`/yjs/${encodeURIComponent(room)}`, 'http://localhost').pathname.replace(/^\/yjs\//, '');

describe('artifact addressing across unit lanes (#714)', () => {
  const fixture = async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedLegacyWorkflowSnapshot();
    await seedIntentAnchor(intent.id);
    for (const [index, unitSlug] of ['alpha', 'beta'].entries()) {
      const writer = createGraphWriter({
        g,
        scope: {
          projectId,
          intentId: intent.id,
          executionId: intent.id,
          stageInstanceId: `si-spec:unit-${unitSlug}`,
          sectionIndex: 1,
          unitSlug,
        },
        clock: () => `2026-01-01T00:00:0${index}.000Z`,
      });
      await writer.createArtifact({
        id: 'spec',
        artifactType: 'requirements',
        title: unitSlug,
        content: `# ${unitSlug}`,
      });
    }
    const detail = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          pathParameters: { projectId, intentId: intent.id },
          ...claims(sub),
        })
      ).body,
    );
    expect(detail.artifacts).toHaveLength(2);
    expect(detail.artifacts.map((a) => a.id)).toEqual(['spec', 'spec']);
    return { sub, projectId, intent, artifacts: detail.artifacts };
  };

  it('refuses an ambiguous authored id instead of returning the newest lane', async () => {
    const { sub, projectId, intent } = await fixture();
    const response = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}/artifacts/spec/versions`,
      pathParameters: { projectId, intentId: intent.id, artifactId: 'spec' },
      ...claims(sub),
    });
    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body).code).toBe('ambiguous_artifact');
  });

  it('addresses each lane by the logical key already returned with its content', async () => {
    const { sub, projectId, intent, artifacts } = await fixture();
    for (const artifact of artifacts) {
      const response = await handler({
        httpMethod: 'GET',
        path: `/projects/${projectId}/intents/${intent.id}/artifacts/${encodeURIComponent(artifact.contentKey)}/versions`,
        pathParameters: { projectId, intentId: intent.id, artifactId: artifact.contentKey },
        ...claims(sub),
      });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body).current.unitSlug).toBe(artifact.unitSlug);
    }
  });

  it('edits and marks only the selected lane, then verifies only its consumer', async () => {
    const { sub, projectId, intent, artifacts } = await fixture();
    const alpha = artifacts.find((artifact) => artifact.unitSlug === 'alpha');
    const consumers = new Map();
    for (const artifact of artifacts) {
      const scope = {
        projectId,
        intentId: intent.id,
        executionId: intent.id,
        stageInstanceId: `si-consumer:unit-${artifact.unitSlug}`,
        sectionIndex: 1,
        unitSlug: artifact.unitSlug,
      };
      await createGraphWriter({ g, scope }).createArtifact({
        id: 'consumer',
        artifactType: 'market-trends',
        title: `${artifact.unitSlug} consumer`,
        content: '# Consumer',
        links: [{ edge: 'CONSUMES', toId: artifact.contentKey }],
      });
      consumers.set(
        artifact.unitSlug,
        artifactLogicalKey({ ...scope, artifactType: 'market-trends' }),
      );
    }
    const impact = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}/artifacts/${encodeURIComponent(alpha.contentKey)}/impact`,
      pathParameters: { projectId, intentId: intent.id, artifactId: alpha.contentKey },
      ...claims(sub),
    });
    expect(impact.statusCode).toBe(200);
    expect(JSON.parse(impact.body).downstream.map((row) => row.id)).toEqual([
      consumers.get('alpha'),
    ]);

    const edited = await putContent(sub, projectId, intent.id, alpha.contentKey, '# Alpha edited', {
      collaborationEpoch: alpha.collaborationEpoch,
    });
    expect(edited.statusCode).toBe(200);
    expect(JSON.parse(edited.body).staleMarked).toEqual([consumers.get('alpha')]);
    const read = (id, unit) =>
      g.V().has('Artifact', 'id', id).has('intent_id', intent.id).has('unit_slug', unit);
    expect((await read('spec', 'alpha').values('content').next()).value).toBe('# Alpha edited');
    expect((await read('spec', 'beta').values('content').next()).value).toBe('# beta');
    expect(await read('consumer', 'alpha').has('stale_since').hasNext()).toBe(true);
    expect(await read('consumer', 'beta').has('stale_since').hasNext()).toBe(false);

    const verified = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/artifacts/${encodeURIComponent(consumers.get('alpha'))}/verify`,
      pathParameters: { projectId, intentId: intent.id, artifactId: consumers.get('alpha') },
      body: '{}',
      ...claims(sub),
    });
    expect(verified.statusCode).toBe(200);
    expect(await read('consumer', 'alpha').has('verified_by', sub).hasNext()).toBe(true);
    expect(await read('consumer', 'alpha').has('stale_since').hasNext()).toBe(false);
    expect(await read('consumer', 'beta').has('verified_by').hasNext()).toBe(false);
  });

  it('keeps same-id archived versions in their own lane', async () => {
    const { sub, projectId, intent, artifacts } = await fixture();
    await archiveArtifactsForStages({
      g,
      intentId: intent.id,
      stageInstanceIds: artifacts.map((artifact) => artifact.createdByStageInstanceId),
      restartId: 'restart-lanes',
      reason: 'Redo',
      actor: sub,
    });
    for (const artifact of artifacts) {
      const response = await handler({
        httpMethod: 'GET',
        path: `/projects/${projectId}/intents/${intent.id}/artifacts/${encodeURIComponent(artifact.contentKey)}/versions/spec%3Av1`,
        pathParameters: {
          projectId,
          intentId: intent.id,
          artifactId: artifact.contentKey,
          versionId: 'spec:v1',
        },
        ...claims(sub),
      });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({
        unitSlug: artifact.unitSlug,
        content: `# ${artifact.unitSlug}`,
      });
    }
  });

  it('authorizes each logical Yjs room only with its own lane epoch and intent membership', async () => {
    const { sub, intent, artifacts } = await fixture();
    const [alpha, beta] = ['alpha', 'beta'].map((unit) =>
      artifacts.find((artifact) => artifact.unitSlug === unit),
    );
    const roomAccess = (userId, artifact, epoch) =>
      handler({
        action: 'realtime-permissions',
        sub: userId,
        scope: `intent:${intent.id}`,
        docName: receivedYjsDoc(
          `intent-artifact-${intent.id}-${artifact.contentKey}-epoch-${epoch}`,
        ),
      });
    for (const [artifact, other] of [
      [alpha, beta],
      [beta, alpha],
    ]) {
      expect(await roomAccess(sub, artifact, artifact.collaborationEpoch)).toMatchObject({
        read: true,
        write: true,
      });
      expect(await roomAccess(sub, artifact, other.collaborationEpoch)).toMatchObject({
        read: false,
        write: false,
      });
      expect(await roomAccess(randomUUID(), artifact, artifact.collaborationEpoch)).toMatchObject({
        read: false,
        write: false,
      });
      expect(artifact.collaborationKey).toBe(artifact.contentKey);
      expect(
        await roomAccess(
          sub,
          { ...artifact, contentKey: artifact.id },
          artifact.collaborationEpoch,
        ),
      ).toMatchObject({ read: false, write: false });
    }
  });

  it('stores the selected logical address for Quorum and preserves authorization', async () => {
    const { sub, projectId, intent, artifacts } = await fixture();
    const alpha = artifacts.find((artifact) => artifact.unitSlug === 'alpha');
    const event = {
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/artifacts/${encodeURIComponent(alpha.contentKey)}/quorum-edit`,
      pathParameters: { projectId, intentId: intent.id, artifactId: alpha.contentKey },
      body: JSON.stringify({ changeDescription: 'Clarify alpha' }),
    };
    expect((await handler({ ...event, ...claims(`outsider-${randomUUID()}`) })).statusCode).toBe(
      403,
    );
    const otherProject = await seedV2Project(sub);
    expect(
      (
        await handler({
          ...event,
          pathParameters: { ...event.pathParameters, projectId: otherProject },
          ...claims(sub),
        })
      ).statusCode,
    ).toBe(404);
    const response = await handler({ ...event, ...claims(sub) });
    expect(response.statusCode).toBe(202);
    const rows = [...procStore.values()].filter((row) => row.sk?.startsWith('QEDIT#'));
    expect(rows).toHaveLength(1);
    expect(rows[0].artifactId).toBe(alpha.contentKey);
  });

  it('uses logical rooms when another output retains the authored id as an alias', async () => {
    const { sub, projectId, intent } = await fixture();
    await g
      .V()
      .has('Artifact', 'id', 'spec')
      .has('intent_id', intent.id)
      .has('unit_slug', 'beta')
      .property('id', 'beta-spec')
      .property('artifact_aliases', JSON.stringify(['spec']))
      .next();
    const detail = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          pathParameters: { projectId, intentId: intent.id },
          ...claims(sub),
        })
      ).body,
    );
    const alpha = detail.artifacts.find((a) => a.unitSlug === 'alpha');
    const beta = detail.artifacts.find((a) => a.unitSlug === 'beta');
    expect(alpha.collaborationKey).toBe(alpha.contentKey);
    expect(beta.collaborationKey).toBe('beta-spec');
    for (const artifact of [alpha, beta]) {
      expect(
        await handler({
          action: 'realtime-permissions',
          sub,
          scope: `intent:${intent.id}`,
          docName: receivedYjsDoc(
            `intent-artifact-${intent.id}-${artifact.collaborationKey}-epoch-${artifact.collaborationEpoch}`,
          ),
        }),
      ).toMatchObject({ read: true, write: true });
    }
  });

  it.each([
    ['GET', 'impact', {}],
    ['POST', 'verify', {}],
    ['POST', 'quorum-edit', { changeDescription: 'Clarify' }],
    ['PUT', 'content', { content: '# changed', collaborationEpoch: null, ifEditRevision: null }],
  ])(
    'refuses ambiguous %s %s requests before mutating either lane',
    async (httpMethod, route, body) => {
      const { sub, projectId, intent } = await fixture();
      const response = await handler({
        httpMethod,
        path: `/projects/${projectId}/intents/${intent.id}/artifacts/spec/${route}`,
        pathParameters: { projectId, intentId: intent.id, artifactId: 'spec' },
        body: JSON.stringify(body),
        ...claims(sub),
      });
      expect(response.statusCode).toBe(409);
      expect(JSON.parse(response.body).code).toBe('ambiguous_artifact');
      expect(
        await g
          .V()
          .has('Artifact', 'id', 'spec')
          .has('intent_id', intent.id)
          .has('edited_by')
          .hasNext(),
      ).toBe(false);
      expect(
        await g
          .V()
          .has('Artifact', 'id', 'spec')
          .has('intent_id', intent.id)
          .has('verified_by')
          .hasNext(),
      ).toBe(false);
    },
  );
});

describe('PUT /artifacts/{id}/content (simple edit)', () => {
  it.each(['authored', 'logical'])(
    'enforces the producing stage decision on both the content API and the current Yjs room (%s address)',
    async (address) => {
      const owner = randomUUID();
      const { projectId, intent } = await seedEditFixture(owner);
      const contributor = await seedStageContributor(projectId, owner, 'research');
      const pk = `EXEC#${intent.id}`;
      procStore.set(keyOf(pk, 'STAGE#si-research'), {
        pk,
        sk: 'STAGE#si-research',
        stageInstanceId: 'si-research',
        stageId: 'research',
      });
      const artifact = () => g.V().has('Artifact', 'id', 'mr').has('intent_id', intent.id);
      const epoch = randomUUID();
      await artifact()
        .property('created_by_stage_instance_id', 'si-research')
        .property('collaboration_epoch', epoch)
        .next();
      const reference =
        address === 'logical'
          ? artifactLogicalKey({
              intentId: intent.id,
              stageInstanceId: 'si-research',
              artifactType: 'market-research',
            })
          : 'mr';
      const roomAccess = (sub, roomEpoch) =>
        handler({
          action: 'realtime-permissions',
          sub,
          scope: `intent:${intent.id}`,
          docName: receivedYjsDoc(`intent-artifact-${intent.id}-mr-epoch-${roomEpoch}`),
        });
      expect(await roomAccess(contributor, epoch)).toMatchObject({ read: true, write: false });
      expect(await roomAccess(owner, epoch)).toMatchObject({ read: true, write: true });
      expect(await roomAccess(owner, randomUUID())).toMatchObject({ read: false, write: false });
      expectStageDenied(
        await putContent(contributor, projectId, intent.id, reference, 'Updated', {
          collaborationEpoch: epoch,
        }),
      );
      expect(await artifact().values('content').toList()).toEqual(['# x']);
      expect(
        (
          await putContent(owner, projectId, intent.id, reference, 'Updated', {
            collaborationEpoch: epoch,
          })
        ).statusCode,
      ).toBe(200);
    },
  );

  it('keeps one authored-id collaboration room for an unambiguous output', async () => {
    const sub = randomUUID();
    const { projectId, intent } = await seedEditFixture(sub);
    const detail = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          pathParameters: { projectId, intentId: intent.id },
          ...claims(sub),
        })
      ).body,
    );
    const artifact = detail.artifacts.find((a) => a.id === 'mr');
    const roomAccess = (reference) =>
      handler({
        action: 'realtime-permissions',
        sub,
        scope: `intent:${intent.id}`,
        docName: receivedYjsDoc(
          `intent-artifact-${intent.id}-${reference}-epoch-${artifact.collaborationEpoch ?? 'legacy'}`,
        ),
      });
    expect(await roomAccess('mr')).toMatchObject({ read: true, write: true });
    expect(await roomAccess(artifact.contentKey)).toMatchObject({ read: false, write: false });
    expect(artifact.collaborationKey).toBe('mr');
  });

  it('decodes canonical room targets and rejects malformed or alternate spellings', async () => {
    const sub = randomUUID();
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedLegacyWorkflowSnapshot();
    await seedIntentAnchor(intent.id);
    const epoch = randomUUID();
    const access = (docName) =>
      handler({
        action: 'realtime-permissions',
        sub,
        scope: `intent:${intent.id}`,
        docName,
      });
    for (const id of ['FR:001 spec', 'requisitos-função', '100% done']) {
      await seedArtifact(intent.id, id, { type: `t-${randomUUID()}`, title: id });
      await g
        .V()
        .has('Artifact', 'id', id)
        .has('intent_id', intent.id)
        .property('collaboration_epoch', epoch)
        .next();
      expect(
        await access(receivedYjsDoc(`intent-artifact-${intent.id}-${id}-epoch-${epoch}`)),
      ).toMatchObject({ read: true, write: true });
    }
    for (const id of ['FR%E0%A4%A', 'FR%3a001%20spec', 'FR:001 spec', '%46R%3A001%20spec']) {
      expect(await access(`intent-artifact-${intent.id}-${id}-epoch-${epoch}`)).toMatchObject({
        read: false,
        write: false,
      });
    }
    expect(
      await access(
        receivedYjsDoc(`intent-artifact-${intent.id}-FR:001 spec-epoch-${randomUUID()}`),
      ),
    ).toMatchObject({ read: false, write: false });
    seedGate(intent.id, 'requirements');
    expect(await access(`intent-sq-${intent.id}-requirements`)).toMatchObject({ read: true });
    expect(await access(`intent-sq-${intent.id}-require%6Dents`)).toMatchObject({
      read: false,
      write: false,
    });
  });

  it('rejects a delayed older projection and accepts a retry with the current revision', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    const newer = await putContent(sub, projectId, intent.id, 'mr', 'AB');
    expect(newer.statusCode).toBe(200);
    const stale = await putContent(sub, projectId, intent.id, 'mr', 'A');
    expect(stale.statusCode).toBe(409);
    expect(JSON.parse(stale.body).code).toBe('edit_conflict');
    const state = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId, intentId: intent.id },
      queryStringParameters: { editState: 'mr' },
      ...claims(sub),
    });
    const revision = JSON.parse(state.body);
    expect(revision.editRevision).toBeTruthy();
    const retry = await putContent(sub, projectId, intent.id, 'mr', 'ABC', {
      ifEditRevision: revision.editRevision,
    });
    expect(retry.statusCode).toBe(200);
    const missing = await putContent(sub, projectId, intent.id, 'mr', 'unversioned', {
      ifEditRevision: undefined,
    });
    expect(missing.statusCode).toBe(428);
  });

  it('refuses a stale collaboration epoch after the content was replaced', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    await g
      .V()
      .has('Artifact', 'id', 'mr')
      .has('intent_id', intent.id)
      .property('collaboration_epoch', 'replacement')
      .next();
    const stale = await putContent(sub, projectId, intent.id, 'mr', 'stale draft', {
      collaborationEpoch: null,
    });
    expect(stale.statusCode).toBe(409);
    expect(JSON.parse(stale.body).code).toBe('artifact_replaced');
    const current = await putContent(sub, projectId, intent.id, 'mr', 'current draft', {
      collaborationEpoch: 'replacement',
    });
    expect(current.statusCode).toBe(200);
  });
  it('writes content + human provenance, marks the closure stale, records the event', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent, references } = await seedEditFixture(sub);
    const res = await putContent(sub, projectId, intent.id, 'mr', '# Market research\nEU focus.');
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.artifactId).toBe(references.mr);
    expect(body.staleMarked.toSorted()).toEqual([references.bvb, references.trends].toSorted());

    // The vertex carries the new content + the server-stamped provenance.
    const detail = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/${intent.id}`,
          pathParameters: { projectId, intentId: intent.id },
          ...claims(sub),
        })
      ).body,
    );
    const mr = detail.artifacts.find((a) => a.id === 'mr');
    const contents = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/${intent.id}/artifacts`,
          pathParameters: { projectId, intentId: intent.id },
          ...claims(sub),
        })
      ).body,
    );
    expect(contents.artifacts.find((a) => a.id === 'mr').content).toBe(
      '# Market research\nEU focus.',
    );
    expect(mr.editOrigin).toBe('human');
    expect(mr.editedBy).toBe(sub);
    expect(mr.staleSince).toBeNull(); // the edited doc itself is never stale
    const trends = detail.artifacts.find((a) => a.id === 'trends');
    expect(trends.staleSince).toBeTruthy();
    expect(trends.staleReason).toContain(`edit:${references.mr}`);
    // Audit event landed in the feed.
    expect(detail.events.some((e) => e.type === 'v2.artifact.edited')).toBe(true);
  });

  it('refuses an edit that turns a text artifact into HTML', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    const res = await putContent(
      sub,
      projectId,
      intent.id,
      'mr',
      '<!doctype html><html><body><h2>A</h2></body></html>',
    );
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).code).toBe('html_not_allowed');
    const content = await g
      .V()
      .has('Artifact', 'id', 'mr')
      .has('intent_id', intent.id)
      .values('content')
      .next();
    expect(String(content.value)).not.toMatch(/<!doctype html>/i);
  });

  it('re-derives the edited document with an execution-scoped gateway grant', async () => {
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    try {
      agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
        response: { transformToString: async () => JSON.stringify({ ok: true }) },
      });
      const sub = `u-${randomUUID()}`;
      const { projectId, intent } = await seedEditFixture(sub);
      const res = await putContent(sub, projectId, intent.id, 'mr', '# EU focus');
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).derived).toBe(true);
      const call = agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)[0].args[0].input;
      const payload = JSON.parse(Buffer.from(call.payload).toString());
      expect(payload).toMatchObject({
        command: 'derive-artifacts',
        projectId,
        intentId: intent.id,
        artifactTypes: ['market-research'],
      });
      await expect(verifiedGatewayGrant(payload.gatewayGrant)).resolves.toMatchObject({
        mode: 'execution',
        projectId,
        intentId: intent.id,
        executionId: intent.id,
      });
    } finally {
      delete process.env.AGENTCORE_RUNTIME_ARN;
    }
  });

  it('409s while a stage is genuinely executing (block-while-running policy)', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    for (const status of ['RUNNING', 'CREATED']) {
      setStatus(intent.id, { status });
      const res = await putContent(sub, projectId, intent.id, 'mr', 'new');
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body).code).toBe('execution_active');
    }
  });

  it('a parked run (WAITING) is editable and the edit is announced via a steering row', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent, references } = await seedEditFixture(sub);
    setStatus(intent.id, { status: 'WAITING' });
    const res = await putContent(sub, projectId, intent.id, 'mr', '# EU focus');
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    // The parked conversation is told to re-read the edited document at the
    // next deterministic injection point (gate resume / fresh stage start).
    expect(body.steering).toMatchObject({ kind: 'artifact-edit', status: 'pending' });
    expect(body.steering.message).toContain('Market research');
    expect(body.steering.message).toContain(references.mr);
    const steerRows = [...procStore.values()].filter(
      (r) => r.pk === `EXEC#${intent.id}` && r.sk.startsWith('STEER#'),
    );
    expect(steerRows).toHaveLength(1);
    expect(steerRows[0]).toMatchObject({ kind: 'artifact-edit', status: 'pending' });
  });

  it('a terminal-state edit records NO steering row (nothing will resume)', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    const res = await putContent(sub, projectId, intent.id, 'mr', '# EU focus');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).steering).toBeNull();
    const steerRows = [...procStore.values()].filter(
      (r) => r.pk === `EXEC#${intent.id}` && r.sk.startsWith('STEER#'),
    );
    expect(steerRows).toHaveLength(0);
  });

  it('rejects empty content', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    const res = await putContent(sub, projectId, intent.id, 'mr', '   ');
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /artifacts/{id}/verify', () => {
  it('clears the drift marker and stamps the verifier', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    await putContent(sub, projectId, intent.id, 'mr', 'changed');
    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/artifacts/trends/verify`,
      pathParameters: { projectId, intentId: intent.id, artifactId: 'trends' },
      body: JSON.stringify({ note: 'still valid' }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    const detail = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/${intent.id}`,
          pathParameters: { projectId, intentId: intent.id },
          ...claims(sub),
        })
      ).body,
    );
    const trends = detail.artifacts.find((a) => a.id === 'trends');
    expect(trends.staleSince).toBeNull();
    expect(trends.verifiedBy).toBe(sub);
    // bvb was NOT verified — its marker stays.
    expect(detail.artifacts.find((a) => a.id === 'bvb').staleSince).toBeTruthy();
  });
});

const startQuorumEdit = (sub, projectId, intentId, artifactId, changeDescription) =>
  handler({
    httpMethod: 'POST',
    path: `/projects/${projectId}/intents/${intentId}/artifacts/${artifactId}/quorum-edit`,
    pathParameters: { projectId, intentId, artifactId },
    body: JSON.stringify({ changeDescription }),
    ...claims(sub),
  });

describe('POST /artifacts/{id}/quorum-edit', () => {
  it('creates the QEDIT session and hands off to the orchestrator', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent, references } = await seedEditFixture(sub);
    const res = await startQuorumEdit(sub, projectId, intent.id, 'mr', 'Target the EU market');
    expect(res.statusCode).toBe(202);
    const body = JSON.parse(res.body);
    expect(body).toMatchObject({
      artifactId: references.mr,
      state: 'PLANNING',
      changeDescription: 'Target the EU market',
    });
    // Orchestrator invoked with the quorum-edit action.
    const invoke = orchestratorInvokes()[0].args[0].input;
    expect(JSON.parse(Buffer.from(invoke.Payload).toString())).toMatchObject({
      action: 'quorum-edit',
      intentId: intent.id,
      editId: body.editId,
    });
    // The session rides the detail DTO.
    const detail = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/${intent.id}`,
          pathParameters: { projectId, intentId: intent.id },
          ...claims(sub),
        })
      ).body,
    );
    expect(detail.quorumEdits).toHaveLength(1);
    expect(detail.quorumEdits[0].state).toBe('PLANNING');
    expect(detail.quorumEdits[0].artifactId).toBe(references.mr);
  });

  it('409s a second edit while one is live, and blocks simple edits + start too', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    await startQuorumEdit(sub, projectId, intent.id, 'mr', 'change 1');
    const second = await startQuorumEdit(sub, projectId, intent.id, 'trends', 'change 2');
    expect(second.statusCode).toBe(409);
    expect(JSON.parse(second.body).code).toBe('quorum_edit_active');
    const put = await putContent(sub, projectId, intent.id, 'mr', 'race');
    expect(put.statusCode).toBe(409);
    const start = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });
    expect(start.statusCode).toBe(409);
    expect(JSON.parse(start.body).code).toBe('quorum_edit_active');
  });

  it('a parked run (WAITING) can start a Quorum edit, but its gates cannot be answered until it finishes', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    setStatus(intent.id, { status: 'WAITING' });
    seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });

    const res = await startQuorumEdit(sub, projectId, intent.id, 'mr', 'Target the EU market');
    expect(res.statusCode).toBe(202);

    // Answering the gate would resume the parked stage INTO Quorum's writes.
    const answer = await answerGate(sub, projectId, intent.id, 'h1');
    expect(answer.statusCode).toBe(409);
    expect(JSON.parse(answer.body).code).toBe('quorum_edit_active');
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(0);

    // Once the edit is terminal, the gate answers normally.
    const body = JSON.parse(res.body);
    procStore.set(keyOf(`EXEC#${intent.id}`, `QEDIT#${body.editId}`), {
      ...procStore.get(keyOf(`EXEC#${intent.id}`, `QEDIT#${body.editId}`)),
      state: 'SUCCEEDED',
    });
    const answered = await answerGate(sub, projectId, intent.id, 'h1');
    expect(answered.statusCode).toBe(200);
  });

  it('requires a change description', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    const res = await startQuorumEdit(sub, projectId, intent.id, 'mr', '');
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /quorum-edits/{editId}/decision', () => {
  const seedAwaiting = (intentId, editId) => {
    procStore.set(keyOf(`EXEC#${intentId}`, `QEDIT#${editId}`), {
      pk: `EXEC#${intentId}`,
      sk: `QEDIT#${editId}`,
      type: 'QuorumEdit',
      executionId: intentId,
      editId,
      artifactId: 'mr',
      state: 'AWAITING_APPROVAL',
      callbackId: 'cb-decision',
      plan: {
        summary: 's',
        items: [
          { artifactId: 'trends', action: 'update', rationale: 'r' },
          { artifactId: 'bvb', action: 'verify-unaffected', rationale: 'ok' },
        ],
      },
    });
  };

  const decide = (sub, projectId, intentId, editId, body) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/quorum-edits/${editId}/decision`,
      pathParameters: { projectId, intentId, editId },
      body: JSON.stringify(body),
      ...claims(sub),
    });

  it('checks the source and every selected downstream document before applying a Quorum decision', async () => {
    const owner = randomUUID();
    const member = randomUUID();
    const { projectId, intent } = await seedEditFixture(owner);
    await seedMembership(projectId, member, 'member');
    await membershipStore.changeLocalRoles({
      spaceId: projectId,
      userId: member,
      actorId: owner,
      localRoles: ['business-analyst'],
    });
    const stages = [
      {
        stageId: 'research',
        permissions: { decisionMakerRoles: ['business-analyst'], contributorRoles: [] },
      },
      {
        stageId: 'design',
        permissions: { decisionMakerRoles: ['product-owner'], contributorRoles: [] },
      },
    ];
    const pk = 'WF#default#aidlc-v2';
    for (const item of [
      { sk: 'V#4#META', cedarPolicies: generateStagePolicies(stages) },
      ...stages.map((stage) => ({ sk: `V#4#PLACEMENT#${stage.stageId}`, ...stage })),
    ])
      procStore.set(keyOf(pk, item.sk), { pk, ...item });
    for (const [doc, stage] of [
      ['mr', 'research'],
      ['trends', 'design'],
    ]) {
      await g
        .V()
        .has('Artifact', 'id', doc)
        .has('intent_id', intent.id)
        .property('created_by_stage_instance_id', `si-${stage}`)
        .next();
      procStore.set(keyOf(`EXEC#${intent.id}`, `STAGE#si-${stage}`), { stageId: stage });
    }
    seedAwaiting(intent.id, 'protected');
    expect(
      (
        await decide(member, projectId, intent.id, 'protected', {
          decision: 'approve',
          approvedArtifactIds: ['trends'],
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await decide(owner, projectId, intent.id, 'protected', { decision: 'reject' })).statusCode,
    ).toBe(403);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'QEDIT#protected')).state).toBe(
      'AWAITING_APPROVAL',
    );
    expect(
      (await decide(member, projectId, intent.id, 'protected', { decision: 'reject' })).statusCode,
    ).toBe(200);
  });
  it('approve narrows to PLAN artifacts, CASes to APPLYING and resumes the callback', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    seedAwaiting(intent.id, 'qe-1');
    const res = await decide(sub, projectId, intent.id, 'qe-1', {
      decision: 'approve',
      approvedArtifactIds: ['trends', 'fabricated'],
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.state).toBe('APPLYING');
    expect(body.approvedArtifactIds).toEqual(['trends']); // fabricated dropped
    const cb = lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)[0].args[0].input;
    expect(cb.CallbackId).toBe('cb-decision');
    expect(JSON.parse(Buffer.from(cb.Result).toString()).answer).toMatchObject({
      decision: 'approve',
      approvedArtifactIds: ['trends'],
    });
    // A second decision loses the CAS.
    const again = await decide(sub, projectId, intent.id, 'qe-1', { decision: 'reject' });
    expect(again.statusCode).toBe(409);
  });

  it('reject terminates the session without an apply', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    seedAwaiting(intent.id, 'qe-1');
    const res = await decide(sub, projectId, intent.id, 'qe-1', { decision: 'reject' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).state).toBe('REJECTED');
    // Rejection still wakes the parked orchestrator (it closes the loop).
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(1);
  });

  it.each(['CREATED', 'RUNNING'])(
    'refuses to approve while the run is %s, and keeps the edit awaiting approval',
    async (status) => {
      const sub = `u-${randomUUID()}`;
      const { projectId, intent } = await seedEditFixture(sub);
      seedAwaiting(intent.id, 'qe-1');
      setStatus(intent.id, { status });
      const res = await decide(sub, projectId, intent.id, 'qe-1', { decision: 'approve' });
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body).code).toBe('execution_active');
      expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'QEDIT#qe-1')).state).toBe(
        'AWAITING_APPROVAL',
      );
      expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(0);
    },
  );

  it('still rejects while the run executes, so an edit left open by an older relaunch can be closed', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    seedAwaiting(intent.id, 'qe-1');
    setStatus(intent.id, { status: 'RUNNING' });
    const res = await decide(sub, projectId, intent.id, 'qe-1', { decision: 'reject' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).state).toBe('REJECTED');
  });

  it('approves once the run is parked again', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    seedAwaiting(intent.id, 'qe-1');
    setStatus(intent.id, { status: 'WAITING' });
    const res = await decide(sub, projectId, intent.id, 'qe-1', { decision: 'approve' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).state).toBe('APPLYING');
  });

  it('409s when the session is not awaiting approval', async () => {
    const sub = `u-${randomUUID()}`;
    const { projectId, intent } = await seedEditFixture(sub);
    procStore.set(keyOf(`EXEC#${intent.id}`, 'QEDIT#qe-1'), {
      pk: `EXEC#${intent.id}`,
      sk: 'QEDIT#qe-1',
      editId: 'qe-1',
      state: 'PLANNING',
      callbackId: null,
    });
    const res = await decide(sub, projectId, intent.id, 'qe-1', { decision: 'approve' });
    expect(res.statusCode).toBe(409);
  });
});

// ── Per-intent stage skipping (shared/stage-skip.js) ──

describe('stage skipping — create-time deselection + rewind un-skip', () => {
  // Plan for the pinned workflow (version 4, scope 'feature'):
  // optional (CONDITIONAL) → main (ALWAYS), reserved 'orchestrator' lead.
  const seedSkippablePlan = () => {
    const placement = (stageId, order) =>
      procStore.set(keyOf('WF#default#aidlc-v2', `V#4#PLACEMENT#${stageId}`), {
        pk: 'WF#default#aidlc-v2',
        sk: `V#4#PLACEMENT#${stageId}`,
        stageId,
        order,
        scopeMembership: { feature: 'EXECUTE' },
      });
    placement('optional', 1);
    placement('main', 2);
    const stageBlock = (stageId, execution) =>
      procStore.set(keyOf(`BLOCK#${stageId}`, 'META'), {
        pk: `BLOCK#${stageId}`,
        sk: 'META',
        GSI1PK: 'TENANT#default#STAGE',
        GSI1SK: `NAME#${stageId}`,
        id: stageId,
        blockId: stageId,
        type: 'STAGE',
        version: 1,
        phase: 'construction',
        mode: 'inline',
        leadAgent: 'orchestrator',
        execution,
        produces: [],
        consumes: [],
      });
    stageBlock('optional', 'CONDITIONAL');
    stageBlock('main', 'ALWAYS');
  };

  const enableProjectSkipping = (projectId) =>
    g
      .V()
      .has('Project', 'id', projectId)
      .property(gremlin.process.cardinality.single, 'stage_skipping', 'enabled')
      .next();

  it('rejects skipStageIds when stage skipping is disabled (platform default, no override)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSkippablePlan();
    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'X',
      scope: 'feature',
      skipStageIds: ['optional'],
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/disabled/);
  });

  it('accepts CONDITIONAL skips under the project override and snapshots them onto the intent', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSkippablePlan();
    await enableProjectSkipping(projectId);
    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'X',
      scope: 'feature',
      skipStageIds: ['optional', 'optional'], // deduped
    });
    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.stageSkipping).toBe('enabled');
    expect(intent.skipStageIds).toEqual(['optional']);
    // The snapshot rides META so the orchestrator/rewind recomputes agree.
    const meta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
    expect(meta.skipStageIds).toEqual(['optional']);
    expect(meta.stageSkipping).toBe('enabled');
  });

  it('a run without skips still snapshots the effective mode (gate-time skips key off it)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSkippablePlan();
    await enableProjectSkipping(projectId);
    const res = await createIntent(sub, projectId);
    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.stageSkipping).toBe('enabled');
    expect(intent.skipStageIds).toBeNull();
  });

  it('400s an ALWAYS-stage skip with the structured skip_not_allowed error', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSkippablePlan();
    await enableProjectSkipping(projectId);
    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'X',
      scope: 'feature',
      skipStageIds: ['main'],
    });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error).toMatch(/not runnable/);
    expect(body.errors.map((e) => e.code)).toContain('skip_not_allowed');
    // Nothing was written.
    const metas = [...procStore.values()].filter(
      (i) => i.type === 'Execution' && i.projectId === projectId,
    );
    expect(metas).toEqual([]);
  });

  it('rewinding TO a skipped stage un-skips it (overlay shrinks on META, relaunch runs it)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSkippablePlan();
    await enableProjectSkipping(projectId);
    const intent = JSON.parse(
      (
        await createIntent(sub, projectId, {
          title: 'I',
          prompt: 'X',
          scope: 'feature',
          skipStageIds: ['optional'],
        })
      ).body,
    );
    await seedIntentAnchor(intent.id);
    // The run finished: main SUCCEEDED, optional holds its SKIPPED audit row.
    const siOf = (stageId) => planStageInstanceId('aidlc-v2@4', stageId);
    procStore.set(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('optional')}`), {
      pk: `EXEC#${intent.id}`,
      sk: `STAGE#${siOf('optional')}`,
      type: 'Stage',
      executionId: intent.id,
      stageInstanceId: siOf('optional'),
      stageId: 'optional',
      state: 'SKIPPED',
      attempt: 0,
    });
    setStatus(intent.id, { status: 'SUCCEEDED' });

    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/rewind`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ fromStageId: 'optional' }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(202);
    // The overlay shrank to empty → stored as null (sparse META).
    const meta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
    expect(meta.skipStageIds).toBeNull();
    // The SKIPPED row was reset for the re-run.
    const row = procStore.get(keyOf(`EXEC#${intent.id}`, `STAGE#${siOf('optional')}`));
    expect(row).toMatchObject({ state: 'PENDING', attempt: 1 });
    // Relaunched AT the un-skipped stage.
    const calls = orchestratorInvokes();
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(Buffer.from(calls[0].args[0].input.Payload).toString());
    expect(payload).toMatchObject({ action: 'start', startAtStageId: 'optional' });
  });
});

describe('stage skipping — start-time override (DRAFT screen)', () => {
  const seedSkippablePlan = () => {
    const placement = (stageId, order) =>
      procStore.set(keyOf('WF#default#aidlc-v2', `V#4#PLACEMENT#${stageId}`), {
        pk: 'WF#default#aidlc-v2',
        sk: `V#4#PLACEMENT#${stageId}`,
        stageId,
        order,
        scopeMembership: { feature: 'EXECUTE' },
      });
    placement('optional', 1);
    placement('main', 2);
    const stageBlock = (stageId, execution) =>
      procStore.set(keyOf(`BLOCK#${stageId}`, 'META'), {
        pk: `BLOCK#${stageId}`,
        sk: 'META',
        GSI1PK: 'TENANT#default#STAGE',
        GSI1SK: `NAME#${stageId}`,
        id: stageId,
        blockId: stageId,
        type: 'STAGE',
        version: 1,
        phase: 'construction',
        mode: 'inline',
        leadAgent: 'orchestrator',
        execution,
        produces: [],
        consumes: [],
      });
    stageBlock('optional', 'CONDITIONAL');
    stageBlock('main', 'ALWAYS');
  };

  const enableProjectSkipping = (projectId) =>
    g
      .V()
      .has('Project', 'id', projectId)
      .property(gremlin.process.cardinality.single, 'stage_skipping', 'enabled')
      .next();

  const startIntent = (sub, projectId, intentId, bodyObj) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/start`,
      pathParameters: { projectId, intentId },
      body: JSON.stringify(bodyObj),
      ...claims(sub),
    });

  it('lets a space member with no business roles start a draft with a mapped first stage', async () => {
    const owner = randomUUID();
    const projectId = await seedV2Project(owner);
    seedSkippablePlan();
    const { id } = JSON.parse((await createIntent(owner, projectId)).body);
    await seedStageContributor(projectId, owner, 'optional');
    const member = randomUUID();
    await seedMembership(projectId, member, 'member');
    expect((await startIntent(member, projectId, id, { agentCli: 'kiro' })).statusCode).toBe(202);
    expect(procStore.get(keyOf(`EXEC#${id}`, 'META'))).toMatchObject({
      status: 'CREATED',
      startedBy: member,
    });
    expect(orchestratorInvokes()).toHaveLength(1);
  });

  it('lets a member without decision rights restart a run that failed on a stage', async () => {
    const owner = randomUUID();
    const projectId = await seedV2Project(owner);
    seedSkippablePlan();
    const { id } = JSON.parse((await createIntent(owner, projectId)).body);
    const contributor = await seedStageContributor(projectId, owner, 'main');
    setStatus(id, { status: 'FAILED', currentStage: 'main' });
    expect((await startIntent(contributor, projectId, id, {})).statusCode).toBe(202);
    expect(orchestratorInvokes()).toHaveLength(1);
  });

  it('keeps restarting an aborted run a stage decision for members', async () => {
    const owner = randomUUID();
    const projectId = await seedV2Project(owner);
    seedSkippablePlan();
    const { id } = JSON.parse((await createIntent(owner, projectId)).body);
    const contributor = await seedStageContributor(projectId, owner, 'main');
    setStatus(id, {
      status: 'FAILED',
      currentStage: 'main',
      failure: { code: 'section_aborted', message: 'human aborted' },
    });
    expectStageDenied(await startIntent(contributor, projectId, id, {}));
    expect(orchestratorInvokes()).toHaveLength(0);
    expect((await startIntent(owner, projectId, id, {})).statusCode).toBe(202);
  });

  it('a DRAFT start may replace the skip overlay (validated + persisted on META)', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSkippablePlan();
    await enableProjectSkipping(projectId);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);

    const res = await startIntent(sub, projectId, intent.id, {
      agentCli: 'kiro',
      skipStageIds: ['optional'],
    });
    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).skipStageIds).toEqual(['optional']);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).skipStageIds).toEqual(['optional']);
  });

  it('a DRAFT start with skipStageIds: [] clears the create-time selection', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSkippablePlan();
    await enableProjectSkipping(projectId);
    const intent = JSON.parse(
      (
        await createIntent(sub, projectId, {
          title: 'I',
          prompt: 'X',
          scope: 'feature',
          skipStageIds: ['optional'],
        })
      ).body,
    );
    const res = await startIntent(sub, projectId, intent.id, {
      agentCli: 'kiro',
      skipStageIds: [],
    });
    expect(res.statusCode).toBe(202);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).skipStageIds).toBeNull();
  });

  it('an omitted skipStageIds leaves the create-time snapshot untouched', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSkippablePlan();
    await enableProjectSkipping(projectId);
    const intent = JSON.parse(
      (
        await createIntent(sub, projectId, {
          title: 'I',
          prompt: 'X',
          scope: 'feature',
          skipStageIds: ['optional'],
        })
      ).body,
    );
    const res = await startIntent(sub, projectId, intent.id, { agentCli: 'kiro' });
    expect(res.statusCode).toBe(202);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META')).skipStageIds).toEqual(['optional']);
  });

  it('rejects the override when skipping is disabled for the run, or the stage is ALWAYS', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSkippablePlan();
    // Disabled run (no override, platform default = disabled).
    const plain = JSON.parse((await createIntent(sub, projectId)).body);
    const denied = await startIntent(sub, projectId, plain.id, {
      agentCli: 'kiro',
      skipStageIds: ['optional'],
    });
    expect(denied.statusCode).toBe(400);
    expect(JSON.parse(denied.body).error).toMatch(/disabled/);
    // Enabled run, but an ALWAYS stage → structured plan error.
    await enableProjectSkipping(projectId);
    const enabled = JSON.parse((await createIntent(sub, projectId)).body);
    const bad = await startIntent(sub, projectId, enabled.id, {
      agentCli: 'kiro',
      skipStageIds: ['main'],
    });
    expect(bad.statusCode).toBe(400);
    expect(JSON.parse(bad.body).errors.map((e) => e.code)).toContain('skip_not_allowed');
  });

  it("409s a skip override on a non-DRAFT restart (the prior run's plan holds)", async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedSkippablePlan();
    await enableProjectSkipping(projectId);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    setStatus(intent.id, { status: 'FAILED' });
    const res = await startIntent(sub, projectId, intent.id, { skipStageIds: ['optional'] });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).error).toMatch(/DRAFT/);
    // A plain restart still works.
    const retry = await startIntent(sub, projectId, intent.id, {});
    expect(retry.statusCode).toBe(202);
  });
});

// Release-pinned intents must resolve their methodology
// from the published immutable closure, not from the reseedable SYSTEM rows.
describe('AI-DLC release pinning', () => {
  const releaseBundle = buildReleaseBundle({
    profileId: RELEASE_PROFILE,
    files: filesFromCompatibilityFixture({
      profileId: RELEASE_PROFILE,
      fixture: JSON.parse(
        readFileSync(
          new URL(
            `../../shared/test/fixtures/aidlc-compatibility/${RELEASE_PROFILE}.json`,
            import.meta.url,
          ),
          'utf8',
        ),
      ),
    }),
  });
  const releasePin = methodologyReleasePinFromManifest(releaseBundle.manifest);
  const releaseSha = releaseBundle.manifest.sourceSha;
  const releaseStore = new Map();

  const seedSelectableRelease = () => {
    procStore.set(keyOf(`AIDLC_RELEASE#${releasePin.releaseId}`, 'META'), {
      pk: `AIDLC_RELEASE#${releasePin.releaseId}`,
      sk: 'META',
      type: 'AidlcRelease',
      ...releasePin,
      profileId: RELEASE_PROFILE,
      upstreamVersion: '2.3.3',
      trustTier: 'T1',
      supportState: 'selectable',
      structurallyValid: true,
      fidelityGaps: [],
      visible: true,
      runnable: true,
      revision: 1,
      GSI1PK: 'AIDLC_RELEASES',
    });
  };

  // The published release, plus only the release, is readable from S3.
  const installReleaseObjects = ({ withManifest = true, withCatalog = true } = {}) => {
    releaseStore.clear();
    if (withManifest) {
      releaseStore.set(releasePin.manifestKey, JSON.stringify(releaseBundle.manifest, null, 2));
    }
    if (withCatalog) {
      releaseStore.set(releasePin.catalogKey, JSON.stringify(releaseBundle.catalog, null, 2));
    }
    s3Mock.on(GetObjectCommand).callsFake((input) => {
      if (!releaseStore.has(input.Key)) {
        const error = new Error('missing');
        error.name = 'NoSuchKey';
        error.$metadata = { httpStatusCode: 404 };
        throw error;
      }
      return { Body: Buffer.from(releaseStore.get(input.Key)) };
    });
  };

  // The workflow/stage the create path resolves, attributed to the release SHA
  // so `aidlcRepoRef` lands on exactly the SHA a release was published for.
  const seedReleaseAttributedPlan = () => {
    procStore.set(keyOf('WF#default#aidlc-v2', 'V#4#META'), {
      pk: 'WF#default#aidlc-v2',
      sk: 'V#4#META',
      sourceRef: releaseSha,
    });
    procStore.set(keyOf('WF#default#aidlc-v2', 'V#4#PLACEMENT#intent-capture'), {
      pk: 'WF#default#aidlc-v2',
      sk: 'V#4#PLACEMENT#intent-capture',
      stageId: 'intent-capture',
      order: 0,
      scopeMembership: { feature: 'EXECUTE' },
    });
    procStore.set(keyOf('BLOCK#SYSTEM#STAGE#intent-capture', 'V#latest'), {
      pk: 'BLOCK#SYSTEM#STAGE#intent-capture',
      sk: 'V#latest',
      GSI1PK: 'TENANT#SYSTEM#STAGE',
      GSI1SK: 'intent-capture',
      id: 'intent-capture',
      blockId: 'intent-capture',
      tenantId: 'SYSTEM',
      version: 1,
      phase: 'inception',
      mode: 'inline',
      leadAgent: 'orchestrator',
      produces: [],
      consumes: [],
      sensors: [],
      humanValidation: 'none',
      sourceRef: releaseSha,
    });
  };

  const getObjectKeys = () =>
    s3Mock.commandCalls(GetObjectCommand).map((call) => call.args[0].input.Key);

  const repinToRelease = (intentId, overrides = {}) => {
    const metaKey = keyOf(`EXEC#${intentId}`, 'META');
    const meta = {
      ...procStore.get(metaKey),
      workflowVersion: 1,
      scope: 'bugfix',
      methodologyPins: null,
      methodologyRelease: releasePin,
      ...overrides,
    };
    procStore.set(metaKey, meta);
    return meta;
  };

  beforeEach(() => {
    vi.stubEnv('AIDLC_RELEASE_PINNING', 'off');
    // A resolved closure is immutable, so the resolver caches it for the life of
    // the process. Each test must therefore start from a cold cache.
    releaseResolverTest.releaseClosureCache.clear();
  });

  it('stamps the release pin on create only when the write flag is on', async () => {
    vi.stubEnv('AIDLC_RELEASE_PINNING', 'on');
    installReleaseObjects();
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedReleaseAttributedPlan();
    seedSelectableRelease();

    const intent = JSON.parse((await createIntent(sub, projectId)).body);

    const meta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
    expect(meta.aidlcRepoRef).toBe(releaseSha);
    expect(meta.methodologyRelease).toEqual(releasePin);
  });

  it('leaves the intent unpinned while the write flag is off', async () => {
    installReleaseObjects();
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedReleaseAttributedPlan();

    const intent = JSON.parse((await createIntent(sub, projectId)).body);

    const meta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
    expect(meta.aidlcRepoRef).toBe(releaseSha);
    expect(meta.methodologyRelease ?? null).toBeNull();
    expect(getObjectKeys()).not.toContain(releasePin.manifestKey);
  });

  it('creates the intent unpinned when the resolved ref has no published release', async () => {
    vi.stubEnv('AIDLC_RELEASE_PINNING', 'on');
    installReleaseObjects({ withManifest: false });
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedReleaseAttributedPlan();

    const res = await createIntent(sub, projectId);

    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    const meta = procStore.get(keyOf(`EXEC#${intent.id}`, 'META'));
    expect(meta.methodologyRelease ?? null).toBeNull();
    expect(getObjectKeys()).not.toContain(releasePin.manifestKey);
  });

  it('forwards the pin so a start resolves its plan from the release closure', async () => {
    installReleaseObjects();
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedReleaseAttributedPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    repinToRelease(intent.id);
    s3Mock.resetHistory();

    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      // `skipStageIds: []` clears the create-time overlay, which is what makes
      // start re-resolve the pinned plan before launching.
      body: JSON.stringify({ agentCli: 'kiro', skipStageIds: [] }),
      ...claims(sub),
    });

    expect(res.statusCode).toBe(202);
    expect(getObjectKeys()).toEqual(
      expect.arrayContaining([releasePin.manifestKey, releasePin.catalogKey]),
    );
  });

  it('builds the native export plan from the release closure, never the legacy catalog', async () => {
    installReleaseObjects();
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedReleaseAttributedPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    repinToRelease(intent.id, { status: 'WAITING', startedAt: '2026-08-14T10:00:00.000Z' });
    s3Mock.resetHistory();

    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/export`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ harness: 'codex' }),
      ...claims(sub),
    });

    expect(res.statusCode).toBe(201);
    expect(getObjectKeys()).toEqual(
      expect.arrayContaining([releasePin.manifestKey, releasePin.catalogKey]),
    );
    expect(getObjectKeys()).not.toContain(methodologyCatalogKey(releaseSha));
  });

  // A user-library copy of a release block, stored the way the block API
  // stores it, plus the pin a release-pinned intent replays it from.
  const seedUserCopy = (type, blockId, version, overrides = {}) => {
    const releaseBlock = releaseBundle.catalog.blocks[type].find((block) => block.id === blockId);
    if (!releaseBlock) throw new Error(`missing ${type} fixture block ${blockId}`);
    const pk = `BLOCK#default#${type}#${blockId}`;
    procStore.set(keyOf(pk, `V#${version}`), {
      ...releaseBlock,
      pk,
      sk: `V#${version}`,
      tenantId: 'default',
      blockType: type,
      version,
      sourceRef: undefined,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      ...overrides,
    });
    return { tenantId: 'default', version };
  };

  const exportIntent = async (sub, projectId, intentId) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/export`,
      pathParameters: { projectId, intentId },
      body: JSON.stringify({ harness: 'codex' }),
      ...claims(sub),
    });

  const createPinnedIntent = async (overrides) => {
    installReleaseObjects();
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedReleaseAttributedPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    repinToRelease(intent.id, {
      status: 'WAITING',
      startedAt: '2026-08-14T10:00:00.000Z',
      ...overrides,
    });
    return { sub, projectId, intentId: intent.id };
  };

  it('exports library copies that only rename release blocks, under the release names', async () => {
    const { sub, projectId, intentId } = await createPinnedIntent({
      methodologyPins: {
        AGENT: {
          'aidlc-developer-agent': seedUserCopy('AGENT', 'aidlc-developer-agent', 7, {
            name: 'ACME Developer Agent',
            displayName: 'ACME Developer Agent',
          }),
        },
        SENSOR: { linter: seedUserCopy('SENSOR', 'linter', 2) },
      },
    });

    const res = await exportIntent(sub, projectId, intentId);

    expect(res.statusCode).toBe(201);
    const { warnings } = createNativeExportSpy.mock.calls[0][0];
    const renamedWarning = warnings.find((warning) => warning.includes('release names'));
    expect(renamedWarning).toContain('AGENT:aidlc-developer-agent');
    expect(renamedWarning).not.toContain('SENSOR:linter');
  });

  it('still refuses a library copy that edits a release block, whatever its name', async () => {
    const { sub, projectId, intentId } = await createPinnedIntent({
      methodologyPins: {
        AGENT: {
          'aidlc-developer-agent': seedUserCopy('AGENT', 'aidlc-developer-agent', 7, {
            name: 'ACME Developer Agent',
            description: 'Senior developer who follows the ACME standards',
          }),
          'aidlc-product-agent': seedUserCopy('AGENT', 'aidlc-product-agent', 4, {
            name: 'ACME Product Agent',
          }),
        },
      },
    });

    const res = await exportIntent(sub, projectId, intentId);

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).incompatibleBlocks).toEqual(['AGENT:aidlc-developer-agent']);
    expect(createNativeExportSpy).not.toHaveBeenCalled();
  });

  // A forked workflow that places a renamed library stage: the stage row is
  // read at the version the plan resolved and compared with the release stage.
  const seedForkedWorkflow = (version, stagePlacement) => {
    const { workflow } = releaseBundle.catalog;
    const pk = `WF#default#${workflow.id}`;
    const put = (sk, item) =>
      procStore.set(keyOf(pk, `V#${version}#${sk}`), { pk, sk: `V#${version}#${sk}`, ...item });
    put('META', { sourceRef: null });
    for (const placement of workflow.placements) {
      put(`PLACEMENT#${placement.stageId}`, {
        ...placement,
        ...(placement.stageId === stagePlacement.stageId ? stagePlacement : {}),
      });
    }
    for (const ruleRef of workflow.ruleRefs ?? []) {
      put(`RULEREF#${ruleRef.layer}#${ruleRef.ruleId}`, ruleRef);
    }
    for (const scopeRef of workflow.scopeRefs ?? []) put(`SCOPEREF#${scopeRef.scopeId}`, scopeRef);
    for (const phase of workflow.phases ?? []) put(`PHASE#${phase.phaseId}`, phase);
  };

  it.each([
    ['exports a forked workflow stage that only renames the release stage', {}, 201],
    [
      'refuses a forked workflow stage that edits the release stage',
      { humanValidation: 'none' },
      409,
    ],
  ])('%s', async (_label, edit, statusCode) => {
    seedUserCopy('STAGE', 'code-generation', 3, { name: 'ACME Code Generation', ...edit });
    seedForkedWorkflow(9, { stageId: 'code-generation', stageTenant: 'default', pinnedVersion: 3 });
    const { sub, projectId, intentId } = await createPinnedIntent({ workflowVersion: 9 });

    const res = await exportIntent(sub, projectId, intentId);

    expect(res.statusCode).toBe(statusCode);
    if (statusCode === 409) {
      expect(JSON.parse(res.body).incompatibleBlocks).toEqual(['STAGE:code-generation']);
    } else {
      expect(createNativeExportSpy.mock.calls[0][0].warnings.join('\n')).toContain(
        'STAGE:code-generation',
      );
    }
  });

  it('refuses a library copy that only changes a sensor severity', async () => {
    const { sub, projectId, intentId } = await createPinnedIntent({
      methodologyPins: {
        SENSOR: { linter: seedUserCopy('SENSOR', 'linter', 2, { severity: 'blocking' }) },
      },
    });

    const res = await exportIntent(sub, projectId, intentId);

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).incompatibleBlocks).toEqual(['SENSOR:linter']);
  });

  it('refuses a library agent the release does not ship', async () => {
    const releaseAgent = releaseBundle.catalog.blocks.AGENT.find(
      (block) => block.id === 'aidlc-developer-agent',
    );
    const agentPk = 'BLOCK#default#AGENT#acme-developer-agent';
    procStore.set(keyOf(agentPk, 'V#1'), {
      ...releaseAgent,
      pk: agentPk,
      sk: 'V#1',
      id: 'acme-developer-agent',
      blockId: 'acme-developer-agent',
      tenantId: 'default',
      version: 1,
    });
    seedUserCopy('STAGE', 'code-generation', 3, { leadAgent: 'acme-developer-agent' });
    seedForkedWorkflow(9, { stageId: 'code-generation', stageTenant: 'default', pinnedVersion: 3 });
    const { sub, projectId, intentId } = await createPinnedIntent({
      workflowVersion: 9,
      methodologyPins: { AGENT: { 'acme-developer-agent': { tenantId: 'default', version: 1 } } },
    });

    const res = await exportIntent(sub, projectId, intentId);

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).incompatibleBlocks).toEqual([
      'AGENT:acme-developer-agent',
      'STAGE:code-generation',
    ]);
  });

  it('refuses an intent whose pinned library copy no longer exists', async () => {
    const { sub, projectId, intentId } = await createPinnedIntent({
      methodologyPins: { AGENT: { 'aidlc-developer-agent': { tenantId: 'default', version: 99 } } },
    });

    const res = await exportIntent(sub, projectId, intentId);

    // The pinned plan no longer resolves, so the export never gets as far as
    // comparing blocks; the deleted row is never exported as the release block.
    expect(res.statusCode).toBe(409);
    expect(createNativeExportSpy).not.toHaveBeenCalled();
  });

  it('classifies a library copy by its block id, not by an id field the client sent', async () => {
    // updateBlock keeps a client-sent `id`, so the stored row can disagree with
    // its key. The plan resolves the row by `blockId`, so the edit must be
    // reported under that id rather than hidden behind the forged one.
    const { sub, projectId, intentId } = await createPinnedIntent({
      methodologyPins: {
        AGENT: {
          'aidlc-developer-agent': seedUserCopy('AGENT', 'aidlc-developer-agent', 7, {
            id: 'not-in-this-plan',
            description: 'Senior developer who follows the ACME standards',
          }),
        },
      },
    });

    const res = await exportIntent(sub, projectId, intentId);

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).incompatibleBlocks).toEqual(['AGENT:aidlc-developer-agent']);
  });

  it('refuses to start when the pinned release cannot be resolved', async () => {
    installReleaseObjects({ withCatalog: false });
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedReleaseAttributedPlan();
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    repinToRelease(intent.id);

    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/start`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({ agentCli: 'kiro', skipStageIds: [] }),
      ...claims(sub),
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).errors.map((error) => error.code)).toContain(
      'release_closure_mismatch',
    );
    expect(orchestratorInvokes()).toHaveLength(0);
  });
});

// Per-intent release selection at create time.
//
// The property under test: an explicitly selected release decides the intent's
// ref AND the vocabulary its plan is validated against. Release B is picked
// while the DynamoDB deployment workflow is attributed to release A, so a scope
// that only B offers must be accepted and a scope that only the deployment
// workflow offers must be rejected — proving the validation moved to B rather
// than merely stamping a different pin.
describe('AI-DLC per-intent release selection', () => {
  const bundleFor = (profileId) =>
    buildReleaseBundle({
      profileId,
      files: filesFromCompatibilityFixture({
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
      }),
    });

  const bundleA = bundleFor('current-stable');
  const bundleB = bundleFor('v2.9.0');
  const pinA = methodologyReleasePinFromManifest(bundleA.manifest);
  const pinB = methodologyReleasePinFromManifest(bundleB.manifest);
  const shaA = bundleA.manifest.sourceSha;
  const shaB = bundleB.manifest.sourceSha;
  // `express` exists only in v2.9.0; `legacy-only` only in the DynamoDB
  // deployment workflow seeded below. Neither release offers the other's scope.
  const SCOPE_ONLY_IN_B = 'express';
  const SCOPE_ONLY_IN_DEPLOYMENT = 'legacy-only';

  const releaseStore = new Map();

  const installReleaseObjects = () => {
    releaseStore.clear();
    for (const bundle of [bundleA, bundleB]) {
      const pin = methodologyReleasePinFromManifest(bundle.manifest);
      releaseStore.set(pin.manifestKey, JSON.stringify(bundle.manifest, null, 2));
      releaseStore.set(pin.catalogKey, JSON.stringify(bundle.catalog, null, 2));
    }
    s3Mock.on(GetObjectCommand).callsFake((input) => {
      if (!releaseStore.has(input.Key)) {
        const error = new Error('missing');
        error.name = 'NoSuchKey';
        error.$metadata = { httpStatusCode: 404 };
        throw error;
      }
      return { Body: Buffer.from(releaseStore.get(input.Key)) };
    });
  };

  // The workflow the platform would resolve WITHOUT a selection: version 1 (so a
  // release selection resolves the catalog workflow rather than a user fork),
  // attributed to release A, and offering only a scope no release knows about.
  const seedDeploymentWorkflowAtV1 = (scopeId = SCOPE_ONLY_IN_DEPLOYMENT, sourceSha = shaA) => {
    procStore.set(keyOf('WF#default#aidlc-v2', 'META'), {
      pk: 'WF#default#aidlc-v2',
      sk: 'META',
      version: 1,
    });
    procStore.set(keyOf('WF#default#aidlc-v2', 'V#1#META'), {
      pk: 'WF#default#aidlc-v2',
      sk: 'V#1#META',
      sourceRef: sourceSha,
    });
    procStore.set(keyOf('WF#default#aidlc-v2', `V#1#SCOPEREF#${scopeId}`), {
      pk: 'WF#default#aidlc-v2',
      sk: `V#1#SCOPEREF#${scopeId}`,
      scopeId,
    });
    procStore.set(keyOf('WF#default#aidlc-v2', 'V#1#PLACEMENT#intent-capture'), {
      pk: 'WF#default#aidlc-v2',
      sk: 'V#1#PLACEMENT#intent-capture',
      stageId: 'intent-capture',
      order: 0,
      scopeMembership: { [scopeId]: 'EXECUTE' },
    });
    procStore.set(keyOf('BLOCK#SYSTEM#STAGE#intent-capture', 'V#latest'), {
      pk: 'BLOCK#SYSTEM#STAGE#intent-capture',
      sk: 'V#latest',
      GSI1PK: 'TENANT#SYSTEM#STAGE',
      GSI1SK: 'intent-capture',
      id: 'intent-capture',
      blockId: 'intent-capture',
      tenantId: 'SYSTEM',
      version: 1,
      phase: 'inception',
      mode: 'inline',
      leadAgent: 'orchestrator',
      produces: [],
      consumes: [],
      sensors: [],
      humanValidation: 'none',
      sourceRef: sourceSha,
    });
  };

  const seedRegistryRecord = (bundle, profileId, overrides = {}) => {
    const pin = methodologyReleasePinFromManifest(bundle.manifest);
    procStore.set(keyOf(`AIDLC_RELEASE#${pin.releaseId}`, 'META'), {
      pk: `AIDLC_RELEASE#${pin.releaseId}`,
      sk: 'META',
      type: 'AidlcRelease',
      ...pin,
      profileId,
      upstreamVersion: profileId === 'current-stable' ? '2.3.3' : '2.9.0',
      upstreamChannel: 'stable',
      trustTier: 'T1',
      supportState: 'selectable',
      fidelityGaps: [],
      structurallyValid: true,
      visible: true,
      runnable: true,
      notes: null,
      revision: 1,
      GSI1PK: 'AIDLC_RELEASES',
      ...overrides,
    });
  };

  const seedDefaultAgentOverride = (bundle, agentId = 'aidlc-architect-agent', version = 7) => {
    const baseAgent = bundle.catalog.blocks.AGENT.find((block) => block.id === agentId);
    const pk = `BLOCK#default#AGENT#${agentId}`;
    const userAgent = {
      ...baseAgent,
      pk,
      sk: `V#${version}`,
      tenantId: 'default',
      version,
    };
    procStore.set(keyOf(pk, `V#${version}`), userAgent);
    procStore.set(keyOf(pk, 'V#latest'), {
      ...userAgent,
      sk: 'V#latest',
      GSI1PK: 'TENANT#default#AGENT',
      GSI1SK: agentId,
    });
  };

  const USER_METHODOLOGY_OVERRIDES = [
    ['AGENT', 'aidlc-architect-agent'],
    ['RULE', 'aidlc-org'],
    ['SENSOR', 'linter'],
    ['KNOWLEDGE', 'architect-agent-adr-template'],
  ];

  const seedDefaultMethodologyOverrides = (bundle, version = 7) => {
    for (const [type, blockId] of USER_METHODOLOGY_OVERRIDES) {
      const baseBlock = bundle.catalog.blocks[type].find((block) => block.id === blockId);
      if (!baseBlock) throw new Error(`missing ${type} fixture block ${blockId}`);
      const pk = `BLOCK#default#${type}#${blockId}`;
      const block = { ...baseBlock, pk, sk: `V#${version}`, tenantId: 'default', version };
      procStore.set(keyOf(pk, `V#${version}`), block);
      procStore.set(keyOf(pk, 'V#latest'), {
        ...block,
        sk: 'V#latest',
        GSI1PK: `TENANT#default#${type}`,
        GSI1SK: blockId,
      });
    }
  };

  const expectMethodologyOverridesPinned = (methodologyPins) => {
    for (const [type, blockId] of USER_METHODOLOGY_OVERRIDES) {
      expect(methodologyPins[type][blockId]).toEqual({ tenantId: 'default', version: 7 });
    }
  };

  const expectMethodologyOverridesReplayed = () => {
    const fetchedKeys = ddbMock.commandCalls(GetCommand).map((call) => call.args[0].input.Key);
    expect(fetchedKeys).toEqual(
      expect.arrayContaining(
        USER_METHODOLOGY_OVERRIDES.map(([type, blockId]) => ({
          pk: `BLOCK#default#${type}#${blockId}`,
          sk: 'V#7',
        })),
      ),
    );
  };

  const seedStableChannel = (releaseId) => {
    procStore.set(keyOf('AIDLC_RELEASE_CHANNEL#stable', 'META'), {
      pk: 'AIDLC_RELEASE_CHANNEL#stable',
      sk: 'META',
      type: 'AidlcReleaseChannel',
      channel: 'stable',
      releaseId,
      revision: 1,
    });
  };

  const metaFor = (intentId) => procStore.get(keyOf(`EXEC#${intentId}`, 'META'));

  beforeEach(() => {
    vi.stubEnv('AIDLC_RELEASE_PINNING', 'on');
    releaseResolverTest.releaseClosureCache.clear();
    installReleaseObjects();
  });

  it('pins to the requested release B and validates the plan against B, not the deployment', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleB, 'v2.9.0');

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: SCOPE_ONLY_IN_B,
      methodologyReleaseId: pinB.releaseId,
    });

    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.methodologyRelease).toEqual({ ...pinB, upstreamVersion: '2.9.0' });
    const meta = metaFor(intent.id);
    // The deployment workflow is attributed to A; the selection wins.
    expect(meta.aidlcRepoRef).toBe(shaB);
    expect(meta.aidlcRepoRef).not.toBe(shaA);
    expect(meta.methodologyRelease).toEqual(pinB);
    expect(meta.scope).toBe(SCOPE_ONLY_IN_B);
  });

  const changeDraftRelease = (
    sub,
    projectId,
    intent,
    releaseId,
    revision = intent.draftRevision,
    overrides = {},
  ) =>
    handler({
      httpMethod: 'PATCH',
      path: `/projects/${projectId}/intents/${intent.id}`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({
        ifDraftRevision: revision,
        configuration: { kind: 'aidlc', methodologyReleaseId: releaseId, ...overrides },
      }),
      ...claims(sub),
    });

  it('changes a draft version while preserving its business data, plan and captured runtime/Git settings', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleA, 'current-stable');
    seedRegistryRecord(bundleB, 'v2.9.0');
    const created = await createIntent(sub, projectId, {
      title: 'Keep this title',
      prompt: 'Keep this prompt',
      scope: 'feature',
      methodologyReleaseId: pinA.releaseId,
    });
    expect(created.statusCode).toBe(201);
    const intent = JSON.parse(created.body);
    const before = metaFor(intent.id);
    Object.assign(before, {
      attachments: [{ attachmentId: 'brief', filename: 'brief.md' }],
      baseBranches: { 'owner/repo': 'develop' },
      sparseCheckout: { 'owner/repo': ['src'] },
      cliModels: { claude: 'captured-model' },
      environment: { environmentId: 'captured-environment', revisionId: 'captured-revision' },
      conversationLanguage: { tag: 'fr', label: 'French' },
    });
    const retained = structuredClone(before);
    const response = await changeDraftRelease(sub, projectId, intent, pinB.releaseId);
    expect(response.statusCode).toBe(200);
    const after = metaFor(intent.id);
    expect(after.methodologyRelease).toEqual(pinB);
    expect(after.aidlcRepoRef).toBe(shaB);
    for (const field of [
      'title',
      'prompt',
      'scope',
      'composedGrid',
      'skipStageIds',
      'attachments',
      'branch',
      'baseBranch',
      'baseBranches',
      'sparseCheckout',
      'repos',
      'cliModels',
      'environment',
      'conversationLanguage',
      'prStrategy',
      'stageSkipping',
    ])
      expect(after[field], field).toEqual(retained[field]);
    expect(after.draftRevision).toBe(intent.draftRevision + 1);
    expect((await changeDraftRelease(sub, projectId, intent, pinA.releaseId)).statusCode).toBe(409);
    expect(metaFor(intent.id).methodologyRelease).toEqual(pinB);
    after.status = 'RUNNING';
    expect(
      (await changeDraftRelease(sub, projectId, intent, pinA.releaseId, after.draftRevision))
        .statusCode,
    ).toBe(409);
    expect(metaFor(intent.id).methodologyRelease).toEqual(pinB);
  });

  it('keeps the old draft version when its scope does not exist in the requested release', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleA, 'current-stable');
    seedRegistryRecord(bundleB, 'v2.9.0');
    const created = await createIntent(sub, projectId, {
      title: 'Keep',
      prompt: 'Build',
      scope: SCOPE_ONLY_IN_B,
      methodologyReleaseId: pinB.releaseId,
    });
    expect(created.statusCode).toBe(201);
    const intent = JSON.parse(created.body);
    const before = structuredClone(metaFor(intent.id));
    const response = await changeDraftRelease(sub, projectId, intent, pinA.releaseId);
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toContain('Unknown scope');
    expect(metaFor(intent.id)).toEqual(before);
  });

  const seedModernRelease = () => {
    const bundle = bundleFor('v2.11.3');
    const pin = methodologyReleasePinFromManifest(bundle.manifest);
    seedRegistryRecord(bundle, 'v2.11.3');
    releaseStore.set(pin.manifestKey, JSON.stringify(bundle.manifest));
    releaseStore.set(pin.catalogKey, JSON.stringify(bundle.catalog));
    return pin;
  };

  it('requires a new owner autonomy grant when changing releases, but retains it for the same release', async () => {
    const owner = `u-${randomUUID()}`;
    const member = `u-${randomUUID()}`;
    const projectId = await seedV2Project(owner);
    await seedMembership(projectId, member, 'member');
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleB, 'v2.9.0');
    const modern = seedModernRelease();
    const created = await createIntent(owner, projectId, {
      title: 'Autonomous',
      prompt: 'Build',
      scope: 'feature',
      methodologyReleaseId: pinB.releaseId,
      constructionGateAutonomy: 'autonomous',
    });
    expect(created.statusCode).toBe(201);
    const intent = JSON.parse(created.body);
    const originalGrant = structuredClone(metaFor(intent.id).constructionGateAutonomyGrant);
    const same = await changeDraftRelease(member, projectId, intent, pinB.releaseId);
    expect(same.statusCode).toBe(200);
    expect(metaFor(intent.id).constructionGateAutonomyGrant).toEqual(originalGrant);
    const current = JSON.parse(same.body);
    const before = structuredClone(metaFor(intent.id));
    const denied = await changeDraftRelease(member, projectId, current, modern.releaseId);
    expect(denied.statusCode).toBe(403);
    expect(metaFor(intent.id)).toEqual(before);

    const ownerChange = await changeDraftRelease(owner, projectId, current, modern.releaseId);
    expect(ownerChange.statusCode).toBe(200);
    expect(metaFor(intent.id).constructionGateAutonomyGrant).toMatchObject({
      source: 'configure',
      grantedBy: owner,
    });
    expect([...procStore.values()]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: 'v2.intent.settings.changed',
          summary: `AI-DLC version changed from ${pinB.releaseId} to ${modern.releaseId}`,
        }),
      ]),
    );
    const cleared = await changeDraftRelease(
      member,
      projectId,
      JSON.parse(ownerChange.body),
      modern.releaseId,
      undefined,
      { constructionGateAutonomy: null },
    );
    expect(cleared.statusCode).toBe(200);
    expect(metaFor(intent.id).constructionGateAutonomy).toBeNull();
    expect(metaFor(intent.id).constructionGateAutonomyGrant).toBeNull();
  });

  it('refuses an initial autonomous wizard configuration by a nonowner', async () => {
    const owner = `u-${randomUUID()}`;
    const member = `u-${randomUUID()}`;
    const projectId = await seedV2Project(owner);
    await seedMembership(projectId, member, 'member');
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleB, 'v2.9.0');
    const created = await createIntent(member, projectId, {
      draftOnly: true,
      title: 'Autonomous',
      prompt: 'Build',
    });
    const intent = JSON.parse(created.body);
    const before = structuredClone(metaFor(intent.id));
    const denied = await changeDraftRelease(member, projectId, intent, pinB.releaseId, undefined, {
      initial: true,
      constructionGateAutonomy: 'autonomous',
    });
    expect(denied.statusCode).toBe(403);
    expect(metaFor(intent.id)).toEqual(before);
  });

  it('records settings removed when the selected release supports none of the old overrides', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleB, 'v2.9.0');
    const modern = seedModernRelease();
    const created = await createIntent(sub, projectId, {
      title: 'Settings',
      prompt: 'Build',
      scope: 'feature',
      methodologyReleaseId: modern.releaseId,
      aidlcSettings: { guardPolicy: 'strict' },
    });
    expect(created.statusCode).toBe(201);
    const intent = JSON.parse(created.body);
    expect(metaFor(intent.id).aidlcSettings).toEqual({ guardPolicy: 'strict' });
    const changed = await changeDraftRelease(sub, projectId, intent, pinB.releaseId);
    expect(changed.statusCode).toBe(200);
    expect(JSON.parse(changed.body)).not.toHaveProperty('aidlcSettings');
    expect([...procStore.values()]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: 'v2.intent.settings.changed',
          summary: expect.stringMatching(/guard.?policy.*withdrawn/i),
        }),
      ]),
    );
  });

  it('pins the closure workflow version when the current workflow version has no user fork', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    // Keep the project's mutable V4 default, but leave no V4 snapshot that
    // release mode could mistake for a user-authored workflow fork.
    procStore.delete(keyOf('WF#default#aidlc-v2', 'V#4#SCOPEREF#feature'));
    seedRegistryRecord(bundleA, 'current-stable');

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      methodologyReleaseId: pinA.releaseId,
    });

    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.workflowVersion).toBe(1);
    expect(intent.methodologyRelease.releaseId).toBe(pinA.releaseId);
    expect(metaFor(intent.id)).toMatchObject({
      workflowVersion: 1,
      methodologyRelease: pinA,
    });
  });

  it('snapshots a default-tenant agent override into a selected release intent', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    procStore.delete(keyOf('WF#default#aidlc-v2', 'V#4#SCOPEREF#feature'));
    seedDeploymentWorkflowAtV1();
    seedDefaultAgentOverride(bundleB);
    seedRegistryRecord(bundleB, 'v2.9.0');

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: SCOPE_ONLY_IN_B,
      methodologyReleaseId: pinB.releaseId,
    });

    expect(res.statusCode).toBe(201);
    const meta = metaFor(JSON.parse(res.body).id);
    expect(meta.methodologyRelease).toEqual(pinB);
    expect(meta.methodologyPins.AGENT['aidlc-architect-agent']).toEqual({
      tenantId: 'default',
      version: 7,
    });
    expect(ddbMock.commandCalls(GetCommand).map((call) => call.args[0].input.Key)).toContainEqual({
      pk: 'BLOCK#default#AGENT#aidlc-architect-agent',
      sk: 'V#7',
    });
  });

  it.each([
    ['selected', bundleB, 'v2.9.0', SCOPE_ONLY_IN_B, true],
    ['auto-pinned', bundleA, 'current-stable', 'feature', false],
  ])(
    'captures and replays default-tenant RULE, SENSOR, and KNOWLEDGE overrides through %s release creation',
    async (_label, bundle, profileId, scope, explicitlySelected) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      if (explicitlySelected)
        procStore.delete(keyOf('WF#default#aidlc-v2', 'V#4#SCOPEREF#feature'));
      seedDeploymentWorkflowAtV1(explicitlySelected ? undefined : 'feature');
      seedDefaultMethodologyOverrides(bundle);
      seedRegistryRecord(bundle, profileId);

      const res = await createIntent(sub, projectId, {
        title: 'I',
        prompt: 'Build X',
        scope,
        ...(explicitlySelected ? { methodologyReleaseId: pinB.releaseId } : {}),
      });

      expect(res.statusCode).toBe(201);
      const intent = JSON.parse(res.body);
      const meta = metaFor(intent.id);
      expect(meta.methodologyRelease).toEqual(explicitlySelected ? pinB : pinA);
      expectMethodologyOverridesPinned(meta.methodologyPins);

      ddbMock.resetHistory();
      const started = await handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intent.id}/start`,
        pathParameters: { projectId, intentId: intent.id },
        body: JSON.stringify({ agentCli: 'kiro', skipStageIds: [] }),
        ...claims(sub),
      });

      expect(started.statusCode).toBe(202);
      expectMethodologyOverridesReplayed();
    },
  );

  it('rejects a scope that only the DynamoDB deployment workflow offers', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleB, 'v2.9.0');

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: SCOPE_ONLY_IN_DEPLOYMENT,
      methodologyReleaseId: pinB.releaseId,
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain(SCOPE_ONLY_IN_DEPLOYMENT);
  });

  it('leaves that same deployment-only scope unpinned rather than auto-pinning a release that cannot run it', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: SCOPE_ONLY_IN_DEPLOYMENT,
    });

    expect(res.statusCode).toBe(201);
    const meta = metaFor(JSON.parse(res.body).id);
    expect(meta.aidlcRepoRef).toBe(shaA);
    // The auto-pin candidate is release A, whose closure does not offer this
    // scope. Stamping it anyway would 201 here and then fail every run with a
    // permanent plan_invalid, so the intent stays on the legacy DynamoDB path.
    expect(meta.methodologyRelease ?? null).toBeNull();
    expect(meta.scope).toBe(SCOPE_ONLY_IN_DEPLOYMENT);
  });

  it('lets an admin test a hidden qualified release without publishing it', async () => {
    const sub = 'u-' + randomUUID();
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleB, 'v2.9.0', { visible: false });
    const event = {
      httpMethod: 'POST',
      path: '/projects/' + projectId + '/intents',
      pathParameters: { projectId },
      body: JSON.stringify({
        title: 'Version validation',
        scope: SCOPE_ONLY_IN_B,
        methodologyReleaseId: pinB.releaseId,
        methodologyReleaseTest: true,
      }),
      ...claims(sub),
    };
    event.requestContext.authorizer.claims['cognito:groups'] = '[platform-admin]';
    const res = await handler(event);
    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.methodologyReleaseTest).toBe(true);
    expect(metaFor(intent.id)).toMatchObject({
      methodologyRelease: pinB,
      methodologyReleaseTest: true,
      startedBy: sub,
    });
    expect(procStore.get(keyOf('AIDLC_RELEASE#' + pinB.releaseId, 'META'))).toMatchObject({
      visible: false,
      revision: 1,
    });
    const beforeStart = JSON.stringify([...procStore]);
    const memberStart = await handler({
      httpMethod: 'POST',
      path: '/projects/' + projectId + '/intents/' + intent.id + '/start',
      pathParameters: { projectId, intentId: intent.id },
      body: '{}',
      ...claims(sub),
    });
    expect(memberStart.statusCode).toBe(403);
    expect(JSON.parse(memberStart.body).code).toBe('PLATFORM_ADMIN_REQUIRED');
    expect(JSON.stringify([...procStore])).toBe(beforeStart);
  });

  // A validation intent runs a release nobody else can select yet. Every route
  // that relaunches its orchestrator is therefore a platform-admin action, not
  // only the start endpoint: a project owner must not reach the hidden release
  // through a recovery route.
  it.each([
    { route: 'rewind', body: { fromStageId: 'build' } },
    { route: 'recompose', body: { composedGrid: { build: 'EXECUTE' } } },
    { route: 'repair', body: {} },
  ])(
    'refuses a project owner relaunching a validation intent through $route',
    async ({ route, body }) => {
      const sub = 'u-' + randomUUID();
      const projectId = await seedV2Project(sub);
      seedDeploymentWorkflowAtV1();
      seedRegistryRecord(bundleB, 'v2.9.0', { visible: false });
      const create = {
        httpMethod: 'POST',
        path: '/projects/' + projectId + '/intents',
        pathParameters: { projectId },
        body: JSON.stringify({
          title: 'Version validation',
          scope: SCOPE_ONLY_IN_B,
          methodologyReleaseId: pinB.releaseId,
          methodologyReleaseTest: true,
        }),
        ...claims(sub),
      };
      create.requestContext.authorizer.claims['cognito:groups'] = '[platform-admin]';
      const intent = JSON.parse((await handler(create)).body);
      const metaKey = keyOf('EXEC#' + intent.id, 'META');
      procStore.set(metaKey, { ...procStore.get(metaKey), status: 'FAILED' });
      const before = JSON.stringify([...procStore]);

      const res = await handler({
        httpMethod: 'POST',
        path: '/projects/' + projectId + '/intents/' + intent.id + '/' + route,
        pathParameters: { projectId, intentId: intent.id },
        body: JSON.stringify(body),
        ...claims(sub),
      });

      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.body).code).toBe('PLATFORM_ADMIN_REQUIRED');
      expect(JSON.stringify([...procStore])).toBe(before);
    },
  );

  it('refuses hidden-version test privilege to an ordinary project owner before creating an intent', async () => {
    const sub = 'u-' + randomUUID();
    const projectId = await seedV2Project(sub);
    seedRegistryRecord(bundleB, 'v2.9.0', { visible: false });
    const before = [...procStore.keys()];
    const res = await createIntent(sub, projectId, {
      title: 'Test',
      methodologyReleaseId: pinB.releaseId,
      methodologyReleaseTest: true,
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe('PLATFORM_ADMIN_REQUIRED');
    expect([...procStore.keys()]).toEqual(before);
  });

  it.each([
    { runnable: false },
    { supportState: 'structurally-valid' },
    { supportState: 'existing-only' },
  ])('does not let admin tests bypass qualification %j', async (overrides) => {
    const sub = 'u-' + randomUUID();
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleB, 'v2.9.0', { visible: false, ...overrides });
    const before = [...procStore.keys()];
    const event = {
      httpMethod: 'POST',
      path: '/projects/' + projectId + '/intents',
      pathParameters: { projectId },
      body: JSON.stringify({
        title: 'Test',
        scope: SCOPE_ONLY_IN_B,
        methodologyReleaseId: pinB.releaseId,
        methodologyReleaseTest: true,
      }),
      ...claims(sub),
    };
    event.requestContext.authorizer.claims['cognito:groups'] = '[platform-admin]';
    const res = await handler(event);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).code).toBe('release_not_selectable');
    expect([...procStore.keys()]).toEqual(before);
  });

  it('rejects a release that is registered but not selectable', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleB, 'v2.9.0', { visible: false });

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: SCOPE_ONLY_IN_B,
      methodologyReleaseId: pinB.releaseId,
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).code).toBe('release_not_selectable');
    expect(procStore.has(keyOf(`EXEC#${JSON.parse(res.body).intentId ?? 'none'}`, 'META'))).toBe(
      false,
    );
  });

  it('rejects an unregistered release id instead of substituting the stable one', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleA, 'current-stable');
    seedStableChannel(pinA.releaseId);

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: 'feature',
      methodologyReleaseId: 'aidlc:not-registered',
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).code).toBe('release_not_found');
  });

  it('rejects a selection outright while the write flag is off', async () => {
    vi.stubEnv('AIDLC_RELEASE_PINNING', 'off');
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleB, 'v2.9.0');

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: SCOPE_ONLY_IN_B,
      methodologyReleaseId: pinB.releaseId,
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).code).toBe('release_selection_disabled');
  });

  it('falls back to the stable channel when no id is requested', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleB, 'v2.9.0');
    seedStableChannel(pinB.releaseId);

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: SCOPE_ONLY_IN_B,
    });

    expect(res.statusCode).toBe(201);
    const meta = metaFor(JSON.parse(res.body).id);
    expect(meta.methodologyRelease).toEqual(pinB);
    expect(meta.aidlcRepoRef).toBe(shaB);
  });

  it('leaves the no-selection path unpinned when no stable channel is set and the release cannot run the scope', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleB, 'v2.9.0');

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: SCOPE_ONLY_IN_DEPLOYMENT,
    });

    expect(res.statusCode).toBe(201);
    const meta = metaFor(JSON.parse(res.body).id);
    // Derived from the resolved deployment ref when no release is selected.
    expect(meta.aidlcRepoRef).toBe(shaA);
    // A1: release A does not offer this deployment-only scope, so the auto-pin is
    // abandoned rather than stamped onto an intent that could never run it.
    expect(meta.methodologyRelease ?? null).toBeNull();
  });

  it.each([
    ['unregistered', null],
    ['hidden', { visible: false }],
    ['existing-only', { supportState: 'existing-only' }],
    ['unpromoted 2.9.0', { supportState: 'structurally-valid' }],
    [
      'unhonoured capability',
      {
        supportState: 'selectable',
        fidelityGaps: [{ blockType: 'STAGE', field: 'mode', value: 'agent-team' }],
      },
    ],
  ])(
    'does not auto-pin the deployment-ref release without eligibility: %s',
    async (_label, registryOverrides) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedDeploymentWorkflowAtV1('feature', shaB);
      if (registryOverrides) {
        seedRegistryRecord(bundleB, 'v2.9.0', registryOverrides);
      }

      const res = await createIntent(sub, projectId, {
        title: 'I',
        prompt: 'Build X',
        scope: 'feature',
      });

      expect(res.statusCode).toBe(201);
      const meta = metaFor(JSON.parse(res.body).id);
      expect(meta.aidlcRepoRef).toBe(shaB);
      expect(meta.methodologyRelease ?? null).toBeNull();
    },
  );

  it('exposes methodologyRelease on the intent detail projection', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleB, 'v2.9.0');
    const intentId = JSON.parse(
      (
        await createIntent(sub, projectId, {
          title: 'I',
          prompt: 'Build X',
          scope: SCOPE_ONLY_IN_B,
          methodologyReleaseId: pinB.releaseId,
        })
      ).body,
    ).id;

    const res = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intentId}`,
      pathParameters: { projectId, intentId },
      ...claims(sub),
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).intent.methodologyRelease).toEqual({
      ...pinB,
      upstreamVersion: '2.9.0',
    });
  });

  // ── Review round 1, findings A1/A2/A10 ──

  it.each([
    ['a number', 7],
    ['an object', { releaseId: 'aidlc:x' }],
    ['an array', ['aidlc:x']],
    ['a boolean', true],
  ])(
    '400s a non-string methodologyReleaseId (%s) instead of ignoring it',
    async (_label, value) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedDeploymentWorkflowAtV1();
      seedRegistryRecord(bundleB, 'v2.9.0');
      seedStableChannel(pinB.releaseId);

      const res = await createIntent(sub, projectId, {
        title: 'I',
        prompt: 'Build X',
        methodologyReleaseId: value,
      });

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).code).toBe('release_selection_invalid');
    },
  );

  it('treats an explicit null methodologyReleaseId as no selection', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleB, 'v2.9.0');
    seedStableChannel(pinB.releaseId);

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      methodologyReleaseId: null,
    });

    // Falls through to the stable channel, which is the documented no-id path.
    expect(res.statusCode).toBe(201);
    expect(metaFor(JSON.parse(res.body).id).methodologyRelease).toEqual(pinB);
  });

  it('stores an explicit gated choice on a release-pinned intent as no grant', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleB, 'v2.9.0');

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: SCOPE_ONLY_IN_B,
      methodologyReleaseId: pinB.releaseId,
      constructionGateAutonomy: 'gated',
    });

    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.constructionGateAutonomy).toBeNull();
    expect(metaFor(intent.id)).not.toHaveProperty('constructionGateAutonomy');
    expect(metaFor(intent.id)).not.toHaveProperty('constructionGateAutonomyGrant');
  });

  it('400s an autonomy grant on a pinned release that ships no construction protocol', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    procStore.delete(keyOf('WF#default#aidlc-v2', 'V#4#SCOPEREF#feature'));
    seedRegistryRecord(bundleA, 'current-stable');
    const before = structuredClone([...procStore]);

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      methodologyReleaseId: pinA.releaseId,
      constructionGateAutonomy: 'autonomous',
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).code).toBe('construction_autonomy_unavailable');
    // Refused before the execution exists.
    expect([...procStore]).toEqual(before);
  });

  it('freezes an autonomous construction autonomy grant onto a release-pinned intent', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleB, 'v2.9.0');

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: SCOPE_ONLY_IN_B,
      methodologyReleaseId: pinB.releaseId,
      constructionGateAutonomy: 'autonomous',
    });

    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.constructionGateAutonomy).toBe('autonomous');
    // The grant is frozen on META with durable attribution — who gave it, when,
    // and through which door — so an audit never depends on the timeline event.
    const meta = metaFor(intent.id);
    expect(meta.constructionGateAutonomy).toBe('autonomous');
    expect(meta.constructionGateAutonomyGrant).toMatchObject({
      source: 'create',
      grantedBy: sub,
      grantedByName: `${sub}@x`,
      grantedAt: expect.any(String),
    });
    expect(meta.startedBy).toBe(sub);
    expect(meta.startedAt).toEqual(expect.any(String));
  });

  it.each([
    ['the stable channel', () => seedStableChannel(pinB.releaseId), SCOPE_ONLY_IN_B, undefined],
    ['the deployment ref', () => {}, 'feature', shaB],
  ])(
    'freezes an autonomous grant onto an intent pinned through %s with no release selected',
    async (_label, seedSelection, scope, deploymentSha) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedDeploymentWorkflowAtV1(deploymentSha ? 'feature' : undefined, deploymentSha);
      seedRegistryRecord(bundleB, 'v2.9.0');
      seedSelection();

      const res = await createIntent(sub, projectId, {
        title: 'I',
        prompt: 'Build X',
        scope,
        constructionGateAutonomy: 'autonomous',
      });

      expect(res.statusCode).toBe(201);
      const meta = metaFor(JSON.parse(res.body).id);
      expect(meta.methodologyRelease).toEqual(pinB);
      expect(meta.constructionGateAutonomy).toBe('autonomous');
    },
  );

  it('auto-pins when the release CAN reproduce the plan, and persists no SYSTEM pins', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    // The deployment workflow offers `feature`, which release A also offers, so
    // the release-mode re-validation reproduces the plan and the pin is stamped.
    seedDeploymentWorkflowAtV1('feature');
    seedRegistryRecord(bundleA, 'current-stable');
    seedDefaultAgentOverride(bundleA);
    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: 'feature',
    });

    expect(res.statusCode).toBe(201);
    const meta = metaFor(JSON.parse(res.body).id);
    expect(meta.methodologyRelease).toEqual(pinA);
    expect(meta.methodologyPins.AGENT['aidlc-architect-agent']).toEqual({
      tenantId: 'default',
      version: 7,
    });
    // A2: every closure block is (SYSTEM, V#1) — exactly the coordinates a reseed
    // rewrites — so none of them may be persisted as a pin.
    for (const pins of Object.values(meta.methodologyPins ?? {})) {
      for (const pin of Object.values(pins ?? {})) {
        expect(pin.tenantId).not.toBe('SYSTEM');
      }
    }
  });

  it('persists no SYSTEM pins for an explicitly selected release either', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleB, 'v2.9.0');

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: SCOPE_ONLY_IN_B,
      methodologyReleaseId: pinB.releaseId,
    });

    expect(res.statusCode).toBe(201);
    const meta = metaFor(JSON.parse(res.body).id);
    const pinnedTenants = Object.values(meta.methodologyPins ?? {}).flatMap((pins) =>
      Object.values(pins ?? {}).map((pin) => pin.tenantId),
    );
    expect(pinnedTenants).not.toContain('SYSTEM');
  });

  it('stays unpinned rather than auto-pinning when the closure is unreadable', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1('feature');
    // The manifest is published but its catalog is gone: the pin would resolve to
    // a release whose plan can never be built.
    releaseStore.delete(pinA.catalogKey);

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: 'feature',
    });

    expect(res.statusCode).toBe(201);
    expect(metaFor(JSON.parse(res.body).id).methodologyRelease ?? null).toBeNull();
  });

  it("matches the intent's own SCOPE keywords in the deterministic compose pre-pass", async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1('feature');
    seedRegistryRecord(bundleA, 'current-stable');
    const pk = 'BLOCK#default#SCOPE#feature';
    const scope = {
      ...bundleA.catalog.blocks.SCOPE.find((block) => block.id === 'feature'),
      pk,
      sk: 'V#7',
      id: 'feature',
      blockId: 'feature',
      tenantId: 'default',
      version: 7,
      keywords: ['isolated-fork-keyword'],
    };
    procStore.set(keyOf(pk, 'V#7'), scope);
    procStore.set(keyOf(pk, 'V#latest'), {
      ...scope,
      sk: 'V#latest',
      GSI1PK: 'TENANT#default#SCOPE',
      GSI1SK: 'feature',
    });
    const created = await createIntent(sub, projectId, {
      title: 'isolated-fork-keyword',
      prompt: 'An isolated keyword',
      scope: 'feature',
      methodologyReleaseId: pinA.releaseId,
    });
    expect(created.statusCode).toBe(201);
    const intentId = JSON.parse(created.body).id;
    // A later edit to the live row must not reach this already-created intent.
    procStore.set(keyOf(pk, 'V#latest'), { ...scope, keywords: ['later-keyword'] });

    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/compose`,
      pathParameters: { projectId, intentId },
      body: JSON.stringify({ mode: 'front', agentCli: 'kiro' }),
      ...claims(sub),
    });

    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body)).toMatchObject({
      source: 'match',
      proposal: { scope: 'feature' },
    });
    expect(agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)).toHaveLength(0);
  });

  it.each(['manifest access denied', 'corrupt manifest', 'registry throttled'])(
    'refuses the create when the auto-pin lookup cannot complete: %s',
    async (failure) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedDeploymentWorkflowAtV1('feature');
      seedRegistryRecord(bundleA, 'current-stable');
      const before = structuredClone([...procStore]);
      if (failure === 'manifest access denied') {
        s3Mock
          .on(GetObjectCommand, { Bucket: 'artifacts-test', Key: pinA.manifestKey })
          .rejects(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
      } else if (failure === 'corrupt manifest') {
        releaseStore.set(pinA.manifestKey, '{');
      } else {
        ddbMock
          .on(GetCommand, {
            TableName: 'blocks-test',
            Key: { pk: `AIDLC_RELEASE#${pinA.releaseId}`, sk: 'META' },
          })
          .rejects(Object.assign(new Error('throttled'), { name: 'ThrottlingException' }));
      }

      const res = await createIntent(sub, projectId, {
        title: 'I',
        prompt: 'Build X',
        scope: 'feature',
      });

      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body).code).toBe('release_resolution_failed');
      expect([...procStore]).toEqual(before);
      expect(orchestratorInvokes()).toHaveLength(0);
    },
  );

  // Without s3:ListBucket, S3 answers a GET for an absent key with 403
  // AccessDenied, so an unimported deployment ref looks exactly like a denied
  // read. Only the registry can tell the two apart.
  it.each([
    ['no registry row stays unpinned without reading the manifest', false],
    ['a registry row refuses the create', true],
  ])('a masked 403 on the deployment-ref manifest with %s', async (_label, registered) => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1('feature');
    if (registered) seedRegistryRecord(bundleA, 'current-stable');
    s3Mock.on(GetObjectCommand, { Bucket: 'artifacts-test', Key: pinA.manifestKey }).rejects(
      Object.assign(new Error('Access Denied'), {
        name: 'AccessDenied',
        $metadata: { httpStatusCode: 403 },
      }),
    );
    const before = structuredClone([...procStore]);

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: 'feature',
    });

    const manifestReads = s3Mock
      .commandCalls(GetObjectCommand)
      .filter((call) => call.args[0].input.Key === pinA.manifestKey);
    if (registered) {
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body).code).toBe('release_resolution_failed');
      expect([...procStore]).toEqual(before);
    } else {
      expect(res.statusCode).toBe(201);
      expect(metaFor(JSON.parse(res.body).id).methodologyRelease ?? null).toBeNull();
      expect(manifestReads).toHaveLength(0);
    }
  });

  it('stays unpinned when the published closure no longer matches its registry row', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1('feature');
    // A re-import is mid-flight: the registry row still describes the closure
    // the previous importer revision produced.
    seedRegistryRecord(bundleA, 'current-stable', { closureDigest: `sha256:${'0'.repeat(64)}` });
    const logs = [];
    const capture = (chunk) => {
      logs.push(String(chunk));
      return true;
    };
    const spies = [
      vi.spyOn(process.stdout, 'write').mockImplementation(capture),
      vi.spyOn(process.stderr, 'write').mockImplementation(capture),
    ];

    let res;
    try {
      res = await createIntent(sub, projectId, { title: 'I', prompt: 'Build X', scope: 'feature' });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(res.statusCode).toBe(201);
    expect(metaFor(JSON.parse(res.body).id).methodologyRelease ?? null).toBeNull();
    const warned = logs
      .flatMap((line) => line.split('\n'))
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.level === 'WARN' && entry.code === 'release_registry_skew');
    expect(warned).toMatchObject({ releaseId: pinA.releaseId });
  });

  // After an importer-revision bump the runtime addresses closures at the new
  // revision, but an eligible row still points at the previous one until the
  // release is re-imported. Without s3:ListBucket the missing new-revision
  // manifest reads as 403, so the row's own revision must be compared first.
  it.each([
    [
      'a row at the previous importer revision stays unpinned without reading the manifest',
      AIDLC_RELEASE_IMPORTER_REVISION - 1,
    ],
    ['a row at the current importer revision pins as before', AIDLC_RELEASE_IMPORTER_REVISION],
  ])('%s', async (_label, rowRevision) => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1('feature');
    seedRegistryRecord(bundleA, 'current-stable', { importerRevision: rowRevision });
    if (rowRevision !== AIDLC_RELEASE_IMPORTER_REVISION) {
      s3Mock.on(GetObjectCommand, { Bucket: 'artifacts-test', Key: pinA.manifestKey }).rejects(
        Object.assign(new Error('Access Denied'), {
          name: 'AccessDenied',
          $metadata: { httpStatusCode: 403 },
        }),
      );
    }
    const logs = [];
    const capture = (chunk) => {
      logs.push(String(chunk));
      return true;
    };
    const spies = [
      vi.spyOn(process.stdout, 'write').mockImplementation(capture),
      vi.spyOn(process.stderr, 'write').mockImplementation(capture),
    ];

    let res;
    try {
      res = await createIntent(sub, projectId, { title: 'I', prompt: 'Build X', scope: 'feature' });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(res.statusCode).toBe(201);
    const pin = metaFor(JSON.parse(res.body).id).methodologyRelease ?? null;
    const manifestReads = s3Mock
      .commandCalls(GetObjectCommand)
      .filter((call) => call.args[0].input.Key === pinA.manifestKey);
    const warned = logs
      .flatMap((line) => line.split('\n'))
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.level === 'WARN' && entry.code === 'release_registry_skew');
    if (rowRevision === AIDLC_RELEASE_IMPORTER_REVISION) {
      expect(pin).toMatchObject({
        releaseId: pinA.releaseId,
        importerRevision: AIDLC_RELEASE_IMPORTER_REVISION,
      });
      expect(manifestReads.length).toBeGreaterThan(0);
      expect(warned).toBeUndefined();
    } else {
      expect(pin).toBeNull();
      expect(manifestReads).toHaveLength(0);
      expect(warned).toMatchObject({
        releaseId: pinA.releaseId,
        fields: ['importerRevision'],
        registeredImporterRevision: AIDLC_RELEASE_IMPORTER_REVISION - 1,
        currentImporterRevision: AIDLC_RELEASE_IMPORTER_REVISION,
      });
    }
  });

  it('refuses the create when an eligible release closure is unreadable', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1('feature');
    seedRegistryRecord(bundleA, 'current-stable');
    const before = structuredClone([...procStore]);
    releaseStore.delete(pinA.catalogKey);

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: 'feature',
    });

    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body).code).toBe('release_resolution_failed');
    expect([...procStore]).toEqual(before);
    expect(orchestratorInvokes()).toHaveLength(0);
  });

  it.each([false, true])(
    'an overlay the stable release cannot apply: explicit selection=%s stays strict',
    async (explicit) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      seedDeploymentWorkflowAtV1('feature');
      seedRegistryRecord(bundleA, 'current-stable');
      seedStableChannel(pinA.releaseId);
      seedDefaultAgentOverride(bundleA);
      // The live user row still resolves on the legacy path, but the immutable
      // snapshot the release overlay needs is gone.
      procStore.delete(keyOf('BLOCK#default#AGENT#aidlc-architect-agent', 'V#7'));
      const before = structuredClone([...procStore]);

      const res = await createIntent(sub, projectId, {
        title: 'I',
        prompt: 'Build X',
        scope: 'feature',
        ...(explicit ? { methodologyReleaseId: pinA.releaseId } : {}),
      });

      if (explicit) {
        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body).errors).toEqual(
          expect.arrayContaining([expect.objectContaining({ code: 'user_block_missing' })]),
        );
        expect([...procStore]).toEqual(before);
      } else {
        expect(res.statusCode).toBe(201);
        expect(metaFor(JSON.parse(res.body).id).methodologyRelease ?? null).toBeNull();
      }
    },
  );

  it('reports a stable-channel overlay fallback that auto-pins the deployment-ref release', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1('feature');
    seedRegistryRecord(bundleA, 'current-stable');
    seedRegistryRecord(bundleB, 'v2.9.0');
    seedStableChannel(pinB.releaseId);
    seedDefaultAgentOverride(bundleA);
    planSpy.loadExecutionPlan.mockImplementation(async (args) =>
      args.methodologyRelease?.releaseId === pinB.releaseId && args.methodologyPins
        ? { valid: false, errors: [{ code: 'user_block_missing' }] }
        : planSpy.actual(args),
    );
    const lines = [];
    const capture = (chunk) => {
      lines.push(...String(chunk).split('\n'));
      return true;
    };
    const spies = [
      vi.spyOn(process.stdout, 'write').mockImplementation(capture),
      vi.spyOn(process.stderr, 'write').mockImplementation(capture),
    ];

    let res;
    try {
      res = await createIntent(sub, projectId, { title: 'I', prompt: 'Build X', scope: 'feature' });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(res.statusCode).toBe(201);
    expect(metaFor(JSON.parse(res.body).id).methodologyRelease).toEqual(pinA);
    const logged = lines
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    expect(logged.map((entry) => entry.message).join('\n')).not.toMatch(/stays unpinned/);
    expect(logged).toContainEqual(
      expect.objectContaining({
        level: 'INFO',
        releaseId: pinA.releaseId,
        skippedReleaseId: pinB.releaseId,
      }),
    );
  });

  it('refuses the create when the deployment-ref release capabilities cannot be verified', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1('feature');
    // No recorded gaps, so the capability check has to read the closure.
    seedRegistryRecord(bundleA, 'current-stable', { fidelityGaps: undefined });
    s3Mock
      .on(GetObjectCommand, { Bucket: 'artifacts-test', Key: pinA.manifestKey })
      .rejects(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
    const before = structuredClone([...procStore]);

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: 'feature',
    });

    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body).code).toBe('release_resolution_failed');
    expect([...procStore]).toEqual(before);
  });

  it('refuses the create when the deployment-ref release plan fails with a release error', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1('feature');
    seedRegistryRecord(bundleA, 'current-stable');
    planSpy.loadExecutionPlan.mockImplementation(async (args) =>
      args.methodologyRelease
        ? { valid: false, errors: [{ code: 'release_closure_mismatch' }] }
        : planSpy.actual(args),
    );
    const before = structuredClone([...procStore]);

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: 'feature',
    });

    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body).code).toBe('release_resolution_failed');
    expect([...procStore]).toEqual(before);
  });

  it('keeps the overlay error when the stable release is invalid without the overlay too', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1('feature');
    seedRegistryRecord(bundleA, 'current-stable');
    seedStableChannel(pinA.releaseId);
    seedDefaultAgentOverride(bundleA);
    planSpy.loadExecutionPlan.mockImplementation(async (args) => {
      if (!args.methodologyRelease) return planSpy.actual(args);
      return args.methodologyPins
        ? { valid: false, errors: [{ code: 'user_block_missing' }] }
        : { valid: false, errors: [{ code: 'stage_not_found' }] };
    });
    const before = structuredClone([...procStore]);

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: 'feature',
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).errors).toEqual([{ code: 'user_block_missing' }]);
    expect([...procStore]).toEqual(before);
  });

  it('hands the compose pre-pass to the composer agent when the pinned closure is unreadable', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1('feature');
    seedRegistryRecord(bundleA, 'current-stable');
    const created = await createIntent(sub, projectId, {
      title: 'feature',
      prompt: 'Add a new feature',
      scope: 'feature',
      methodologyReleaseId: pinA.releaseId,
    });
    expect(created.statusCode).toBe(201);
    const intentId = JSON.parse(created.body).id;
    releaseStore.delete(pinA.catalogKey);
    releaseResolverTest.releaseClosureCache.clear();
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
    agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
      response: { transformToString: async () => JSON.stringify({ ok: true, accepted: true }) },
    });

    let res;
    try {
      res = await handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intentId}/compose`,
        pathParameters: { projectId, intentId },
        body: JSON.stringify({ mode: 'front', agentCli: 'kiro' }),
        ...claims(sub),
      });
    } finally {
      delete process.env.AGENTCORE_RUNTIME_ARN;
    }

    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).source).toBe('llm');
    const composeRows = [...procStore.values()].filter(
      (row) => row.pk === `EXEC#${intentId}` && String(row.sk).startsWith('COMPOSE#'),
    );
    expect(composeRows.map((row) => row.source)).not.toContain('match');
    expect(agentcoreMock.commandCalls(InvokeAgentRuntimeCommand).length).toBeGreaterThan(0);
  });

  it('never auto-pins while the flag is off', async () => {
    vi.stubEnv('AIDLC_RELEASE_PINNING', 'off');
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1('feature');

    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: 'feature',
    });

    expect(res.statusCode).toBe(201);
    expect(metaFor(JSON.parse(res.body).id).methodologyRelease ?? null).toBeNull();
  });

  it('degrades to unpinned when the stable channel names a demoted release', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();
    seedRegistryRecord(bundleB, 'v2.9.0', { supportState: 'existing-only' });
    seedStableChannel(pinB.releaseId);

    // A3: a stranded stable pointer must not block intent creation platform-wide.
    const res = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: SCOPE_ONLY_IN_DEPLOYMENT,
    });

    expect(res.statusCode).toBe(201);
    expect(metaFor(JSON.parse(res.body).id).methodologyRelease ?? null).toBeNull();
  });

  // Closure upgrade (issue #482): the registry record moves from the i1 closure
  // an older importer produced to the corrected i2 closure of the same SHA.
  it('pins new intents to the upgraded closure while an existing intent keeps its i1 pin', async () => {
    const legacyB = legacyReleaseBundle(bundleB);
    const legacyPinB = methodologyReleasePinFromManifest(legacyB.manifest);
    releaseStore.set(legacyPinB.manifestKey, JSON.stringify(legacyB.manifest, null, 2));
    releaseStore.set(legacyPinB.catalogKey, JSON.stringify(legacyB.catalog, null, 2));
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    seedDeploymentWorkflowAtV1();

    // Before the upgrade: the record points at the i1 closure. Selecting it is
    // allowed (the record is stale, not broken).
    seedRegistryRecord(bundleB, 'v2.9.0', {
      importerRevision: legacyPinB.importerRevision,
      closureDigest: legacyPinB.closureDigest,
      catalogKey: legacyPinB.catalogKey,
      manifestKey: legacyPinB.manifestKey,
    });
    const before = await createIntent(sub, projectId, {
      title: 'Before',
      prompt: 'Build X',
      scope: SCOPE_ONLY_IN_B,
      methodologyReleaseId: pinB.releaseId,
    });
    expect(before.statusCode).toBe(201);
    const existingId = JSON.parse(before.body).id;
    expect(metaFor(existingId).methodologyRelease).toEqual(legacyPinB);

    // After the upgrade: the record points at i2 and audits the i1 pointer.
    seedRegistryRecord(bundleB, 'v2.9.0', {
      revision: 2,
      importerHistory: [
        {
          from: {
            importerRevision: legacyPinB.importerRevision,
            closureDigest: legacyPinB.closureDigest,
            manifestKey: legacyPinB.manifestKey,
            catalogKey: legacyPinB.catalogKey,
          },
          to: {
            importerRevision: pinB.importerRevision,
            closureDigest: pinB.closureDigest,
            manifestKey: pinB.manifestKey,
            catalogKey: pinB.catalogKey,
          },
          upgradedAt: '2026-09-24T00:00:00.000Z',
          upgradedBy: 'admin-1',
        },
      ],
    });
    const after = await createIntent(sub, projectId, {
      title: 'After',
      prompt: 'Build X',
      scope: SCOPE_ONLY_IN_B,
      methodologyReleaseId: pinB.releaseId,
    });

    expect(after.statusCode).toBe(201);
    expect(metaFor(JSON.parse(after.body).id).methodologyRelease).toEqual(pinB);
    expect(pinB.importerRevision).toBe(AIDLC_RELEASE_IMPORTER_REVISION);
    // The existing intent's persisted pin is untouched by the registry move.
    expect(metaFor(existingId).methodologyRelease).toEqual(legacyPinB);
    expect(legacyPinB.importerRevision).toBe(1);
  });
});

// Anti-stuck recovery. The gate answer is already
// durable when `resumeDurableCallback` fails, so the only thing missing is the
// record that the run STILL NEEDS RESUMING — without it the intent sits WAITING
// with no pending gate and nothing able to wake it. Each case below must end in
// a running run or a recoverable FAILED, never an indefinite wait.
describe('gate resume recovery — POST /projects/{p}/intents/{i}/resume', () => {
  const resume = (sub, projectId, intentId) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/resume`,
      pathParameters: { projectId, intentId },
      body: null,
      ...claims(sub),
    });

  const parkedOnGate = async (sub, projectId) => {
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    procStore.set(metaKey, {
      ...procStore.get(metaKey),
      status: 'WAITING',
      pendingHumanTaskId: 'h1',
      orchestratorRunId: 'run-old',
    });
    seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });
    return { intent, metaKey };
  };

  it('resends every saved answer for a member without decision rights', async () => {
    const owner = randomUUID();
    const member = randomUUID();
    const projectId = await seedV2Project(owner);
    await seedMembership(projectId, member, 'member');
    const { id } = JSON.parse((await createIntent(owner, projectId)).body);
    const pk = `EXEC#${id}`;
    const stages = [
      {
        stageId: 'design',
        permissions: { decisionMakerRoles: ['product-owner'], contributorRoles: [] },
      },
      { stageId: 'code', permissions: { decisionMakerRoles: ['developer'], contributorRoles: [] } },
    ];
    seedStagePolicies(stages);
    const marker = { humanTaskId: 'design', callbackId: 'cb-design' };
    setStatus(id, { status: 'RUNNING', resumeRequired: marker });
    for (const { stageId } of stages) {
      const stageInstanceId = `si-${stageId}`;
      seedGate(id, stageId, { status: 'answered', callbackId: `cb-${stageId}`, stageInstanceId });
      procStore.set(keyOf(pk, `STAGE#${stageInstanceId}`), {
        pk,
        sk: `STAGE#${stageInstanceId}`,
        stageInstanceId,
        stageId,
        state: 'WAITING_FOR_HUMAN',
        pendingHumanTaskId: stageId,
      });
    }
    const result = await resume(member, projectId, id);
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).resumed).toBe(true);
    const sent = lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand);
    expect(sent.map((call) => call.args[0].input.CallbackId).toSorted()).toEqual([
      'cb-code',
      'cb-design',
    ]);
  });

  it('records resumeRequired on a non-timeout resume failure and recovers on resume', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent, metaKey } = await parkedOnGate(sub, projectId);
    lambdaMock
      .on(SendDurableExecutionCallbackSuccessCommand)
      .rejectsOnce(Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' }));

    const answered = await answerGate(sub, projectId, intent.id, 'h1');
    expect(answered.statusCode).toBe(503);
    // The answer is durable and so is the need to resume.
    expect(procStore.get(metaKey)).toMatchObject({
      status: 'WAITING',
      resumeRequired: { humanTaskId: 'h1', callbackId: 'cb-h1' },
    });
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h1')).status).toBe('answered');

    const res = await resume(sub, projectId, intent.id);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ resumed: true });
    expect(procStore.get(metaKey)).not.toHaveProperty('resumeRequired');
    // The recorded answer is re-sent verbatim — the human is not asked again.
    const sent = lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand).at(-1);
    expect(sent.args[0].input.CallbackId).toBe('cb-h1');
    expect(JSON.parse(Buffer.from(sent.args[0].input.Result).toString())).toEqual({
      answer: { ok: 1 },
    });
    expect(
      [...procStore.values()].some(
        (row) => row.type === 'Event' && row.eventType === 'v2.gate.resumed',
      ),
    ).toBe(true);
  });

  it('recovers from an answered gate when the resume marker write fails', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent, metaKey } = await parkedOnGate(sub, projectId);
    failResumeMarkerWrites = 1;
    lambdaMock
      .on(SendDurableExecutionCallbackSuccessCommand)
      .rejectsOnce(Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' }));

    const answered = await answerGate(sub, projectId, intent.id, 'h1');
    expect(answered.statusCode).toBe(503);
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h1'))).toMatchObject({
      status: 'answered',
      callbackId: 'cb-h1',
    });
    expect(procStore.get(metaKey).resumeRequired ?? null).toBeNull();

    const resumed = await resume(sub, projectId, intent.id);
    expect(resumed.statusCode).toBe(200);
    expect(JSON.parse(resumed.body)).toMatchObject({ resumed: true });
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(2);
  });

  it.each(['approved', 'rejected'])(
    'recovers markerless validation gates with %s status',
    async (status) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const { intent } = await parkedOnGate(sub, projectId);
      const gateKey = keyOf(`EXEC#${intent.id}`, 'HUMAN#h1');
      procStore.set(gateKey, {
        ...procStore.get(gateKey),
        status,
        answer: { decision: status === 'approved' ? 'approve' : 'request-changes' },
      });

      const resumed = await resume(sub, projectId, intent.id);

      expect(resumed.statusCode).toBe(200);
      expect(JSON.parse(resumed.body)).toMatchObject({ resumed: true });
      expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(1);
    },
  );

  it.each(['approved', 'rejected'])(
    'marks an unconsumed %s gate as resumeAvailable',
    async (status) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const { intent } = await parkedOnGate(sub, projectId);

      const answered = await answerGate(sub, projectId, intent.id, 'h1', {
        status,
        answer: { decision: status === 'approved' ? 'approve' : 'request-changes' },
      });

      expect(answered.statusCode).toBe(200);
      expect(JSON.parse(answered.body)).toMatchObject({ status, resumeAvailable: true });
    },
  );

  it('surfaces resumeRequired on the intent DTO so the UI can offer the action', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent, metaKey } = await parkedOnGate(sub, projectId);
    lambdaMock
      .on(SendDurableExecutionCallbackSuccessCommand)
      .rejectsOnce(Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' }));
    await answerGate(sub, projectId, intent.id, 'h1');

    const detail = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });
    // The callback id is run-control authority: it stays in META and never
    // reaches a reader of the DTO.
    expect(JSON.parse(detail.body).intent.resumeRequired).toEqual({
      humanTaskId: 'h1',
      answeredAt: expect.any(String),
    });
    expect(detail.body).not.toContain('cb-h1');
    expect(procStore.get(metaKey).resumeRequired).toMatchObject({ callbackId: 'cb-h1' });
  });

  it('keeps the callback id out of the plain and the paged intent lists', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent, metaKey } = await parkedOnGate(sub, projectId);
    lambdaMock
      .on(SendDurableExecutionCallbackSuccessCommand)
      .rejectsOnce(Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' }));
    await answerGate(sub, projectId, intent.id, 'h1');
    expect(procStore.get(metaKey).resumeRequired).toMatchObject({ callbackId: 'cb-h1' });

    const list = (queryStringParameters) =>
      handler({
        httpMethod: 'GET',
        path: `/projects/${projectId}/intents`,
        pathParameters: { projectId },
        queryStringParameters,
        ...claims(sub),
      });
    const plain = await list({});
    const paged = await list({ paged: '1' });
    for (const res of [plain, paged]) {
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain('cb-h1');
    }
    const rows = [JSON.parse(plain.body), JSON.parse(paged.body).items];
    for (const items of rows) {
      expect(items.find((row) => row.id === intent.id).resumeRequired).toEqual({
        humanTaskId: 'h1',
        answeredAt: expect.any(String),
      });
    }
  });

  it('is idempotent: nothing to resume is a 200, and a second resume is harmless', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent } = await parkedOnGate(sub, projectId);

    const first = await resume(sub, projectId, intent.id);
    expect(first.statusCode).toBe(200);
    expect(JSON.parse(first.body)).toMatchObject({ resumed: false });
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(0);

    lambdaMock
      .on(SendDurableExecutionCallbackSuccessCommand)
      .rejectsOnce(Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' }));
    await answerGate(sub, projectId, intent.id, 'h1');
    expect((await resume(sub, projectId, intent.id)).statusCode).toBe(200);
    const second = await resume(sub, projectId, intent.id);
    expect(second.statusCode).toBe(200);
    expect(JSON.parse(second.body)).toMatchObject({ resumed: false });
  });

  it('fails the intent (rewind-recoverable) when the callback has expired', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent, metaKey } = await parkedOnGate(sub, projectId);
    // Attempt 1 fails transiently (setting the marker); by the time the human
    // clicks Resume the durable execution has aged out entirely.
    let attempt = 0;
    lambdaMock.on(SendDurableExecutionCallbackSuccessCommand).callsFake(() => {
      attempt += 1;
      throw attempt === 1
        ? Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' })
        : Object.assign(new Error('callback timed out'), { name: 'CallbackTimeoutException' });
    });
    await answerGate(sub, projectId, intent.id, 'h1');

    const res = await resume(sub, projectId, intent.id);
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'durable_execution_expired' });
    // FAILED is the documented, rewindable state — never an indefinite WAITING.
    expect(procStore.get(metaKey)).toMatchObject({
      status: 'FAILED',
      failureReason: 'durable_callback_expired',
      pendingHumanTaskId: null,
    });
    // The marker is cleared: a button that can no longer work is not offered.
    expect(procStore.get(metaKey)).not.toHaveProperty('resumeRequired');
  });

  it('returns 503 and keeps the marker when the retry itself fails transiently', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent, metaKey } = await parkedOnGate(sub, projectId);
    lambdaMock.on(SendDurableExecutionCallbackSuccessCommand).callsFake(() => {
      throw Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' });
    });
    await answerGate(sub, projectId, intent.id, 'h1');

    const res = await resume(sub, projectId, intent.id);
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toMatchObject({
      code: 'durable_callback_resume_failed',
      retryable: true,
    });
    expect(procStore.get(metaKey).resumeRequired).toMatchObject({ callbackId: 'cb-h1' });
  });

  it('404s an intent from another project', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const other = await seedV2Project(sub);
    const { intent } = await parkedOnGate(sub, projectId);
    expect((await resume(sub, other, intent.id)).statusCode).toBe(404);
  });

  const stuckMarker = async (sub, projectId) => {
    const { intent, metaKey } = await parkedOnGate(sub, projectId);
    lambdaMock
      .on(SendDurableExecutionCallbackSuccessCommand)
      .rejectsOnce(Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' }));
    const answered = await answerGate(sub, projectId, intent.id, 'h1');
    expect(answered.statusCode).toBe(503);
    expect(procStore.get(metaKey).resumeRequired).toMatchObject({ callbackId: 'cb-h1' });
    return { intent, metaKey };
  };

  it('clears the marker when the intent is cancelled instead of resumed', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent, metaKey } = await stuckMarker(sub, projectId);

    const cancelled = await handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intent.id}/cancel`,
      pathParameters: { projectId, intentId: intent.id },
      body: null,
      ...claims(sub),
    });

    expect(cancelled.statusCode).toBe(200);
    expect(procStore.get(metaKey)).not.toHaveProperty('resumeRequired');
  });

  it('treats a callback that already completed as resumed and clears the marker', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent, metaKey } = await stuckMarker(sub, projectId);
    lambdaMock.on(SendDurableExecutionCallbackSuccessCommand).rejects(
      Object.assign(new Error('callback already completed'), {
        name: 'InvalidParameterValueException',
      }),
    );

    const res = await resume(sub, projectId, intent.id);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ resumed: false });
    expect(procStore.get(metaKey)).not.toHaveProperty('resumeRequired');
    expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h1')).callbackConsumedAt).toBeTruthy();
  });

  it('does not re-send a stale marker once the intent is no longer waiting', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent, metaKey } = await stuckMarker(sub, projectId);
    procStore.set(metaKey, { ...procStore.get(metaKey), status: 'FAILED' });
    const sendsBefore = lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand).length;

    const res = await resume(sub, projectId, intent.id);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ resumed: false });
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(
      sendsBefore,
    );
    expect(procStore.get(metaKey)).not.toHaveProperty('resumeRequired');
  });

  it('does not re-send a marker whose gate callback was already consumed', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent, metaKey } = await stuckMarker(sub, projectId);
    const gateKey = keyOf(`EXEC#${intent.id}`, 'HUMAN#h1');
    procStore.set(gateKey, { ...procStore.get(gateKey), callbackConsumedAt: 'T' });
    const sendsBefore = lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand).length;

    const res = await resume(sub, projectId, intent.id);

    expect(JSON.parse(res.body)).toMatchObject({ resumed: false });
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(
      sendsBefore,
    );
    expect(procStore.get(metaKey)).not.toHaveProperty('resumeRequired');
  });

  // A unit-lane question parks only its STAGE row: META stays RUNNING because
  // sibling lanes keep going, and the single META pointer is not the lane's.
  const laneParkedOnGate = async (sub, projectId) => {
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    procStore.set(metaKey, {
      ...procStore.get(metaKey),
      status: 'RUNNING',
      pendingHumanTaskId: null,
      orchestratorRunId: 'run-old',
    });
    seedGate(intent.id, 'h-lane', {
      status: 'pending',
      callbackId: 'cb-lane',
      stageInstanceId: 'si-lane',
    });
    const stageKey = keyOf(`EXEC#${intent.id}`, 'STAGE#si-lane');
    procStore.set(stageKey, {
      pk: `EXEC#${intent.id}`,
      sk: 'STAGE#si-lane',
      type: 'Stage',
      executionId: intent.id,
      stageInstanceId: 'si-lane',
      stageId: 'code-generation',
      unitSlug: 'billing',
      sectionIndex: 1,
      state: 'WAITING_FOR_HUMAN',
      pendingHumanTaskId: 'h-lane',
    });
    lambdaMock
      .on(SendDurableExecutionCallbackSuccessCommand)
      .rejectsOnce(Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' }));
    const answered = await answerGate(sub, projectId, intent.id, 'h-lane');
    expect(answered.statusCode).toBe(503);
    expect(procStore.get(metaKey).resumeRequired).toMatchObject({ callbackId: 'cb-lane' });
    return { intent, metaKey, stageKey };
  };

  // A second unit lane of the same intent, parked on its own answered question
  // whose first callback send failed too.
  const addParkedLane = async (sub, projectId, intent, n) => {
    seedGate(intent.id, `h-lane-${n}`, {
      status: 'pending',
      callbackId: `cb-lane-${n}`,
      stageInstanceId: `si-lane-${n}`,
    });
    procStore.set(keyOf(`EXEC#${intent.id}`, `STAGE#si-lane-${n}`), {
      pk: `EXEC#${intent.id}`,
      sk: `STAGE#si-lane-${n}`,
      type: 'Stage',
      executionId: intent.id,
      stageInstanceId: `si-lane-${n}`,
      stageId: 'code-generation',
      unitSlug: `unit-${n}`,
      sectionIndex: 1,
      state: 'WAITING_FOR_HUMAN',
      pendingHumanTaskId: `h-lane-${n}`,
    });
    lambdaMock
      .on(SendDurableExecutionCallbackSuccessCommand)
      .rejects(Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' }));
    const answered = await answerGate(sub, projectId, intent.id, `h-lane-${n}`);
    expect(answered.statusCode).toBe(503);
    lambdaMock.on(SendDurableExecutionCallbackSuccessCommand).resolves({});
  };
  const sentCallbackIds = () =>
    lambdaMock
      .commandCalls(SendDurableExecutionCallbackSuccessCommand)
      .map((call) => call.args[0].input.CallbackId);

  it('re-sends every owed lane answer in one call, whichever the marker names', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent, metaKey } = await laneParkedOnGate(sub, projectId);
    await addParkedLane(sub, projectId, intent, 2);
    expect(procStore.get(metaKey).resumeRequired).toMatchObject({ humanTaskId: 'h-lane-2' });
    const sentBefore = sentCallbackIds().length;

    const res = await resume(sub, projectId, intent.id);

    expect(JSON.parse(res.body)).toMatchObject({ resumed: true });
    expect(sentCallbackIds().slice(sentBefore).toSorted()).toEqual(['cb-lane', 'cb-lane-2']);
    expect(
      procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h-lane')).callbackConsumedAt,
    ).toBeTruthy();
    expect(
      procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h-lane-2')).callbackConsumedAt,
    ).toBeTruthy();
    expect(procStore.get(metaKey)).not.toHaveProperty('resumeRequired');
  });

  it('re-sends an owed lane answer even when its marker could not be written', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent, metaKey } = await laneParkedOnGate(sub, projectId);
    failResumeMarkerWrites = 1;
    await addParkedLane(sub, projectId, intent, 3);
    const marker = procStore.get(metaKey).resumeRequired;
    expect(marker?.humanTaskId).not.toBe('h-lane-3');
    const sentBefore = sentCallbackIds().length;

    const res = await resume(sub, projectId, intent.id);

    expect(JSON.parse(res.body)).toMatchObject({ resumed: true });
    expect(sentCallbackIds().slice(sentBefore)).toContain('cb-lane-3');
  });

  it('resumes the owed gate when the marker names one that is no longer owed', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent, metaKey } = await laneParkedOnGate(sub, projectId);
    procStore.set(metaKey, {
      ...procStore.get(metaKey),
      resumeRequired: { humanTaskId: 'h-gone', callbackId: 'cb-gone', answeredAt: null },
    });
    const sentBefore = sentCallbackIds().length;

    const res = await resume(sub, projectId, intent.id);

    expect(JSON.parse(res.body)).toMatchObject({ resumed: true });
    expect(sentCallbackIds().slice(sentBefore)).toEqual(['cb-lane']);
    expect(procStore.get(metaKey)).not.toHaveProperty('resumeRequired');
  });

  it('resumes an answered lane question while the intent keeps running', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent, metaKey } = await laneParkedOnGate(sub, projectId);

    const res = await resume(sub, projectId, intent.id);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ resumed: true });
    const sent = lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand).at(-1);
    expect(sent.args[0].input.CallbackId).toBe('cb-lane');
    expect(procStore.get(metaKey)).not.toHaveProperty('resumeRequired');
  });

  it('offers the resume on the parked lane gate in the intent detail', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent } = await laneParkedOnGate(sub, projectId);

    const res = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });

    const gate = JSON.parse(res.body).gates.find((row) => row.humanTaskId === 'h-lane');
    expect(gate.resumeAvailable).toBe(true);
  });

  it('clears the marker once the stage resumed on that gate', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent, metaKey, stageKey } = await laneParkedOnGate(sub, projectId);
    procStore.set(stageKey, {
      ...procStore.get(stageKey),
      state: 'RUNNING',
      pendingHumanTaskId: null,
    });
    const sendsBefore = lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand).length;

    const res = await resume(sub, projectId, intent.id);

    expect(JSON.parse(res.body)).toMatchObject({ resumed: false });
    expect(lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand)).toHaveLength(
      sendsBefore,
    );
    expect(procStore.get(metaKey)).not.toHaveProperty('resumeRequired');
  });

  it('does not offer the resume of a lane gate whose stage already resumed', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { intent, stageKey } = await laneParkedOnGate(sub, projectId);
    procStore.set(stageKey, {
      ...procStore.get(stageKey),
      state: 'RUNNING',
      pendingHumanTaskId: null,
    });

    const res = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });

    const gate = JSON.parse(res.body).gates.find((row) => row.humanTaskId === 'h-lane');
    expect(gate.resumeAvailable).toBe(false);
  });

  // An engine gate owned by one lane: META keeps running with no pointer, and
  // no stage row is parked on it.
  it.each([
    ['the current run', 'run-old', true],
    ['a retired run', 'run-retired', false],
  ])('owes the resume of a lane engine gate of %s: %s', async (_label, runId, owed) => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    procStore.set(metaKey, {
      ...procStore.get(metaKey),
      status: 'RUNNING',
      pendingHumanTaskId: null,
      orchestratorRunId: 'run-old',
    });
    procStore.set(keyOf(`EXEC#${intent.id}`, 'HUMAN#eg-lane'), {
      pk: `EXEC#${intent.id}`,
      sk: 'HUMAN#eg-lane',
      type: 'HumanTask',
      executionId: intent.id,
      humanTaskId: 'eg-lane',
      stageInstanceId: null,
      unitSlug: 'billing',
      sectionIndex: 1,
      kind: 'approval',
      status: 'answered',
      answer: { decision: 'retry' },
      callbackId: 'cb-eg-lane',
      orchestratorRunId: runId,
      laneGate: true,
    });

    const res = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });
    const gate = JSON.parse(res.body).gates.find((row) => row.humanTaskId === 'eg-lane');
    expect(gate.resumeAvailable).toBe(owed);

    const sentBefore = sentCallbackIds().length;
    const resumed = await resume(sub, projectId, intent.id);
    expect(JSON.parse(resumed.body)).toMatchObject({ resumed: owed });
    expect(sentCallbackIds().slice(sentBefore)).toEqual(owed ? ['cb-eg-lane'] : []);
  });
});

describe('GET intent — timeline event fields', () => {
  it.each([
    [
      { artifactId: 'requirements', authorizationId: 'private-receipt', content: 'body' },
      { artifactId: 'requirements' },
    ],
    [{ artifactId: { unexpected: 'object' } }, undefined],
    [{ artifactId: '' }, undefined],
  ])(
    'forwards only a usable document reference from the event detail: %j',
    async (detail, expected) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const intent = JSON.parse((await createIntent(sub, projectId)).body);
      procStore.set(keyOf(`EXEC#${intent.id}`, 'EVENT#T#doc'), {
        pk: `EXEC#${intent.id}`,
        sk: 'EVENT#T#doc',
        type: 'Event',
        executionId: intent.id,
        eventId: 'doc',
        eventType: 'v2.artifact.stamped',
        stageInstanceId: 'si-req',
        timestamp: 'T2',
        detail,
      });
      const res = await handler({
        httpMethod: 'GET',
        path: `/projects/${projectId}/intents/${intent.id}`,
        pathParameters: { projectId, intentId: intent.id },
        ...claims(sub),
      });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).events.find((row) => row.eventId === 'doc').detail).toEqual(
        expected,
      );
    },
  );

  it('forwards only the dissent counters from the event detail', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    procStore.set(keyOf(`EXEC#${intent.id}`, 'EVENT#T#e1'), {
      pk: `EXEC#${intent.id}`,
      sk: 'EVENT#T#e1',
      type: 'Event',
      executionId: intent.id,
      eventId: 'e1',
      eventType: 'v2.review.dissent',
      actor: 'reviewer',
      summary: 'Maintained dissent',
      timestamp: 'T2',
      detail: { round: 1, maxRounds: 2, findings: 'verbatim agent text' },
    });

    const res = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });

    const event = JSON.parse(res.body).events.find((row) => row.eventId === 'e1');
    expect(event).toBeDefined();
    expect(event.detail).toEqual({ round: 1, maxRounds: 2 });
  });
});

describe('GET intent — sensor run detail', () => {
  it('drops the per-artifact coverage records and provenance the UI never renders', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const sensorRow = (id, sensorId, detail) =>
      procStore.set(keyOf(`EXEC#${intent.id}`, `SENSOR#T#${id}`), {
        pk: `EXEC#${intent.id}`,
        sk: `SENSOR#T#${id}`,
        type: 'SensorRun',
        executionId: intent.id,
        sensorRunId: id,
        stageInstanceId: 'si-1',
        sensorId,
        result: 'FAIL',
        severity: 'blocking',
        held: false,
        detail,
        timestamp: 'T1',
      });
    sensorRow('s1', 'upstream-coverage', {
      artifacts: [
        {
          artifact: 'design',
          id: 'design',
          consumes: ['req'],
          unreferenced: [],
          findings_count: 0,
        },
        { artifact: 'spec', id: null, reason: 'not found in graph', headings: ['## A'] },
      ],
    });
    sensorRow('s2', 'linter', {
      reason: 'lint failed',
      provenance: { files: ['a.js', 'b.js'] },
      files: [{ file: 'a.js', result: 'FAIL', detail: { reason: 'bad' } }],
    });
    sensorRow('s3', 'reviewer:arch', { verdict: 'NOT_READY', findings: 'fix it', round: 1 });
    // A lane reviewer's findings for other units: the timeline event carries a
    // bounded excerpt, so the review renders this field and it must arrive whole.
    const crossUnitFindings = `The billing unit owns the invoice schema. ${'x'.repeat(5000)}`;
    sensorRow('s4', 'reviewer:unit', {
      verdict: 'READY',
      findings: 'ok',
      round: 0,
      crossUnitFindings,
    });
    const res = await handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intent.id}`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });

    const byId = new Map(JSON.parse(res.body).sensorRuns.map((s) => [s.sensorRunId, s.detail]));
    expect(byId.get('s1')).toEqual({
      artifacts: [{ artifact: 'spec', reason: 'not found in graph', id: null }],
    });
    expect(byId.get('s2')).toEqual({
      reason: 'lint failed',
      files: [{ file: 'a.js', result: 'FAIL', detail: { reason: 'bad' } }],
    });
    expect(byId.get('s3')).toEqual({ verdict: 'NOT_READY', findings: 'fix it', round: 1 });
    expect(byId.get('s4').crossUnitFindings).toBe(crossUnitFindings);
  });
});

// Per-intent AI-DLC settings at the API.
//
// The property under test: the settings are ORDINARY DRAFT SELECTION STATE. They
// arrive in the same `PATCH` body as the scope and the composed grid, under the
// same draft-revision CAS, are normalised against the selection in that same
// body, store only the deltas from the scope default, are locked once the run
// starts, and are never writable by an agent. The release used here is the 2.9.0
// fixture carrying the real 2.11.0 scope frontmatter, so "the release authors
// this setting" means authored bytes.
describe('per-intent AI-DLC settings', () => {
  const SCOPE_FIXTURE = JSON.parse(
    readFileSync(
      new URL('../../shared/test/fixtures/aidlc-211-scopes.json', import.meta.url),
      'utf8',
    ),
  );
  const SETTINGS_PROFILE = 'v2.9.0';

  const filesWithSettingsScopes = () => {
    const files = filesFromCompatibilityFixture({
      profileId: SETTINGS_PROFILE,
      fixture: JSON.parse(
        readFileSync(
          new URL(
            `../../shared/test/fixtures/aidlc-compatibility/${SETTINGS_PROFILE}.json`,
            import.meta.url,
          ),
          'utf8',
        ),
      ),
    });
    for (const path of files.keys()) {
      if (path.startsWith('core/scopes/')) files.delete(path);
    }
    for (const [path, entry] of Object.entries(SCOPE_FIXTURE.scopes)) {
      files.set(path, `---\n${entry.frontmatter}\n---\n[BODY OMITTED]\n`);
    }
    return files;
  };

  const bundle = buildReleaseBundle({
    profileId: SETTINGS_PROFILE,
    files: filesWithSettingsScopes(),
  });
  const pin = methodologyReleasePinFromManifest(bundle.manifest);
  const releaseStore = new Map();

  const installReleaseObjects = () => {
    releaseStore.clear();
    releaseStore.set(pin.manifestKey, JSON.stringify(bundle.manifest, null, 2));
    releaseStore.set(pin.catalogKey, JSON.stringify(bundle.catalog, null, 2));
    s3Mock.on(GetObjectCommand).callsFake((input) => {
      if (!releaseStore.has(input.Key)) {
        const error = new Error('missing');
        error.name = 'NoSuchKey';
        error.$metadata = { httpStatusCode: 404 };
        throw error;
      }
      return { Body: Buffer.from(releaseStore.get(input.Key)) };
    });
  };

  const seedRegistryRecord = () => {
    procStore.set(keyOf(`AIDLC_RELEASE#${pin.releaseId}`, 'META'), {
      pk: `AIDLC_RELEASE#${pin.releaseId}`,
      sk: 'META',
      type: 'AidlcRelease',
      ...pin,
      profileId: SETTINGS_PROFILE,
      upstreamVersion: '2.9.0',
      upstreamChannel: 'stable',
      trustTier: 'T1',
      supportState: 'selectable',
      fidelityGaps: [],
      structurallyValid: true,
      visible: true,
      runnable: true,
      notes: null,
      revision: 1,
      GSI1PK: 'AIDLC_RELEASES',
    });
  };

  const metaFor = (intentId) => procStore.get(keyOf(`EXEC#${intentId}`, 'META'));

  const create = async (sub, projectId, body = {}) =>
    createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: 'classic',
      methodologyReleaseId: pin.releaseId,
      ...body,
    });

  const patch = (sub, projectId, intentId, body, { revision = null } = {}) =>
    handler({
      httpMethod: 'PATCH',
      path: `/projects/${projectId}/intents/${intentId}`,
      pathParameters: { projectId, intentId },
      body: JSON.stringify({
        ifDraftRevision: revision ?? metaFor(intentId)?.draftRevision ?? 0,
        ...body,
      }),
      ...claims(sub),
    });

  // The shape the collaborative page always sends: the whole selection, with the
  // settings beside it. Nothing else can set a setting.
  const save = (sub, projectId, intentId, body = {}, options = {}) =>
    patch(
      sub,
      projectId,
      intentId,
      {
        scope: metaFor(intentId)?.scope ?? 'classic',
        composedGrid: null,
        ...body,
      },
      options,
    );

  const settingsEvents = () =>
    [...procStore.values()].filter((row) => row.eventType === 'v2.intent.settings.changed');

  const addProjectMember = async (projectId, sub, role = 'member') => {
    await g.addV('User').property('id', sub).property('email', `${sub}@x`).next();

    await seedMembership(projectId, sub, role);
  };

  const settingsFixture = async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    procStore.delete(keyOf('WF#default#aidlc-v2', 'V#4#SCOPEREF#feature'));
    seedRegistryRecord();
    return { sub, projectId };
  };

  beforeEach(() => {
    vi.stubEnv('AIDLC_RELEASE_PINNING', 'on');
    releaseResolverTest.releaseClosureCache.clear();
    installReleaseObjects();
  });

  it('stores a member’s override and says so in the timeline', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId)).body);

    const res = await save(sub, projectId, intent.id, {
      aidlcSettings: { guardPolicy: 'strict' },
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).aidlcSettings).toEqual({
      guardPolicy: 'strict',
    });
    expect(metaFor(intent.id).aidlcSettings).toEqual({ guardPolicy: 'strict' });
    const events = settingsEvents();
    expect(events).toHaveLength(1);
    expect(events[0].summary).toBe(
      'guard_policy set to strict for this intent (the classic scope default: off)',
    );
    expect(events[0].actor).toBeTruthy();
  });

  // The invariant that makes every later statement about a setting's origin
  // true: `classic` authors plan_approval on, so choosing "on" is not an
  // override and nothing is stored for it.
  it('stores nothing for a choice that equals the scope default', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId)).body);

    const res = await save(sub, projectId, intent.id, {
      aidlcSettings: { planApproval: 'on' },
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).not.toHaveProperty('aidlcSettings');
    expect(Object.hasOwn(metaFor(intent.id), 'aidlcSettings')).toBe(false);
    expect(settingsEvents()).toEqual([]);
  });

  it('refuses a value the capability registry does not allow, naming the field', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId)).body);

    const res = await save(sub, projectId, intent.id, {
      aidlcSettings: { guardPolicy: 'paranoid' },
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({
      code: 'aidlc_setting_invalid',
      field: 'guardPolicy',
      values: ['strict', 'relaxed', 'off'],
    });
    expect(metaFor(intent.id).aidlcSettings).toBeUndefined();
  });

  // The create/PATCH boundary is where a client supplies raw JSON: an accepted
  // `['off']` or `'true'` would be stored with that type and then match no
  // runtime branch, because every consumer compares with `===`.
  it.each([
    ['a singleton array', { collaborators: ['off'] }, 'collaborators'],
    ['a quoted boolean', { existingCode: 'true' }, 'existingCode'],
    ['a number', { planApproval: 0 }, 'planApproval'],
    ['a record object', { guardPolicy: { value: 'off' } }, 'guardPolicy'],
  ])(
    'refuses %s for a setting of the wrong authored type',
    async (_label, aidlcSettings, field) => {
      const { sub, projectId } = await settingsFixture();
      const intent = JSON.parse((await create(sub, projectId, { scope: 'bugfix' })).body);

      const res = await save(sub, projectId, intent.id, {
        scope: 'bugfix',
        aidlcSettings,
      });

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toMatchObject({
        code: 'aidlc_setting_invalid',
        field,
      });
    },
  );

  it('refuses a setting name it does not know', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId)).body);

    const res = await save(sub, projectId, intent.id, {
      aidlcSettings: { teamMemoryTier: 'strict' },
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({
      code: 'aidlc_setting_unknown',
      field: 'teamMemoryTier',
    });
  });

  // A setting the selection does not author is DROPPED rather than refused: the
  // page offers no control for it, so a save that still carries one is a stale
  // document, not a confused client. The response names what went.
  it('drops a setting the selection does not author and names it', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId, { scope: 'bugfix' })).body);
    await save(sub, projectId, intent.id, {
      scope: 'bugfix',
      aidlcSettings: { existingCode: false, guardPolicy: 'strict' },
    });
    expect(metaFor(intent.id).aidlcSettings).toEqual({
      existingCode: false,
      guardPolicy: 'strict',
    });

    const moved = await save(sub, projectId, intent.id, {
      scope: 'classic',
      aidlcSettings: { existingCode: false, guardPolicy: 'strict' },
    });

    expect(moved.statusCode).toBe(200);
    const body = JSON.parse(moved.body);
    expect(body.aidlcSettings).toEqual({ guardPolicy: 'strict' });
    expect(body.aidlcSettingsDropped).toEqual(['existingCode']);
    expect(
      settingsEvents()
        .map((row) => row.summary)
        .at(-1),
    ).toBe('existing_code withdrawn: the classic scope does not offer it');
  });

  it('returns a setting to the scope default when the override is cleared', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId)).body);
    await save(sub, projectId, intent.id, {
      aidlcSettings: { guardPolicy: 'strict' },
    });

    const cleared = await save(sub, projectId, intent.id, {
      aidlcSettings: null,
    });

    expect(cleared.statusCode).toBe(200);
    expect(JSON.parse(cleared.body)).not.toHaveProperty('aidlcSettings');
    // Cleared REMOVEs the attribute rather than writing null, so a draft that
    // ends with no overrides has exactly the row shape it had before it ever
    // had one.
    expect(Object.hasOwn(metaFor(intent.id), 'aidlcSettings')).toBe(false);
    expect(
      settingsEvents()
        .map((row) => row.summary)
        .at(-1),
    ).toBe('guard_policy returned to the classic scope default (off)');
  });

  // A draft that has no settings is not on the settings path, however a client
  // phrases that: `aidlcSettings: null` for an intent that has none asks for
  // nothing. The row keeps exactly the attributes it had, the DTO is unchanged
  // and nothing is audited.
  it('leaves a draft with no settings on the path it always took', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const before = metaFor(intent.id);

    const res = await patch(sub, projectId, intent.id, {
      scope: before.scope,
      composedGrid: null,
      aidlcSettings: null,
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).not.toHaveProperty('aidlcSettings');
    expect(Object.hasOwn(metaFor(intent.id), 'aidlcSettings')).toBe(false);
    expect(settingsEvents()).toEqual([]);
  });

  // The extra CONSISTENT pre-image read belongs to the settings path, and a body
  // that never mentions the field cannot reach it: the selection save every
  // unpinned, 2.3.3, 2.8.2 and 2.9.0 draft makes still reads the row exactly
  // once, eventually consistently.
  it('reads a draft once for a selection save that mentions no setting', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const before = metaFor(intent.id);
    const metaReadsFrom = (index) =>
      ddbMock
        .commandCalls(GetCommand)
        .slice(index)
        .map((call) => call.args[0].input)
        .filter((input) => input.Key?.pk === `EXEC#${intent.id}` && input.Key?.sk === 'META');
    const readsBefore = ddbMock.commandCalls(GetCommand).length;

    const res = await patch(sub, projectId, intent.id, {
      scope: before.scope,
      composedGrid: null,
    });

    expect(res.statusCode).toBe(200);
    expect(metaReadsFrom(readsBefore).filter((input) => input.ConsistentRead)).toEqual([]);
    expect(Object.hasOwn(metaFor(intent.id), 'aidlcSettings')).toBe(false);
    expect(settingsEvents()).toEqual([]);
  });

  // The same body on a STARTED intent of a draft that has no settings is the
  // ordinary "the draft is closed" refusal, not the settings-specific one: a
  // client that mentions no setting is not asking to change one.
  it('refuses a no-settings save on a started intent as a closed draft', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const metaRow = metaFor(intent.id);
    procStore.set(keyOf(`EXEC#${intent.id}`, 'META'), { ...metaRow, status: 'RUNNING' });

    const res = await patch(sub, projectId, intent.id, {
      scope: metaRow.scope,
      composedGrid: null,
      aidlcSettings: null,
    });

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBeUndefined();
  });

  // The run honours whatever META holds, so a selection change must not leave an
  // override the new scope does not author sitting there to be honoured — even
  // when the client never mentions the settings. The same write records the
  // withdrawal.
  it('normalises the recorded settings when the selection changes without them', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId, { scope: 'bugfix' })).body);
    await save(sub, projectId, intent.id, {
      scope: 'bugfix',
      aidlcSettings: { existingCode: false },
    });
    expect(metaFor(intent.id).aidlcSettings).toEqual({ existingCode: false });

    const moved = await patch(sub, projectId, intent.id, {
      scope: 'classic',
      composedGrid: null,
    });

    expect(moved.statusCode).toBe(200);
    expect(JSON.parse(moved.body)).not.toHaveProperty('aidlcSettings');
    expect(Object.hasOwn(metaFor(intent.id), 'aidlcSettings')).toBe(false);
    expect(
      settingsEvents()
        .map((row) => row.summary)
        .at(-1),
    ).toBe('existing_code withdrawn: the classic scope does not offer it');
  });

  // The page prunes a setting the new selection does not author locally, before
  // saving, so the payload that arrives no longer carries it and the server
  // drops nothing. It is still a WITHDRAWAL: the new scope does not offer the
  // setting, so it cannot have a default to return to.
  it('audits a setting the client already pruned as withdrawn', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId, { scope: 'bugfix' })).body);
    await save(sub, projectId, intent.id, {
      scope: 'bugfix',
      aidlcSettings: { existingCode: false },
    });

    const moved = await save(sub, projectId, intent.id, {
      scope: 'classic',
      aidlcSettings: {},
    });

    expect(moved.statusCode).toBe(200);
    expect(JSON.parse(moved.body)).not.toHaveProperty('aidlcSettingsDropped');
    expect(
      settingsEvents()
        .map((row) => row.summary)
        .at(-1),
    ).toBe('existing_code withdrawn: the classic scope does not offer it');
  });

  // The pre-image the diff and the authored map come from is read CONSISTENTLY
  // on the settings path, so a replication lag is not turned into a refusal:
  // the save conditions on the revision it will actually replace.
  it('does not turn a lagging read into a conflict', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId)).body);
    await save(sub, projectId, intent.id, { aidlcSettings: { guardPolicy: 'strict' } });
    const current = metaFor(intent.id);
    ddbMock.on(GetCommand, { Key: { pk: `EXEC#${intent.id}`, sk: 'META' } }).callsFake((input) => {
      const item = metaFor(intent.id);
      if (input.ConsistentRead) return { Item: { ...item } };
      return { Item: { ...item, draftRevision: (item.draftRevision ?? 0) - 1 } };
    });

    const res = await save(
      sub,
      projectId,
      intent.id,
      { aidlcSettings: { guardPolicy: 'relaxed' } },
      { revision: current.draftRevision },
    );

    expect(res.statusCode).toBe(200);
    expect(metaFor(intent.id).aidlcSettings).toEqual({ guardPolicy: 'relaxed' });
  });

  // The same lag on a clear-all. The page sends `aidlcSettings: null` only once
  // it has seen a setting, so a replica that has not yet caught up with the
  // write that recorded one must not be what decides that the body asks for
  // nothing: that would answer 200, keep the override the run honours, show the
  // scope default on the page and audit nothing.
  it('clears every setting over a lagging read', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId)).body);
    const lagging = structuredClone(metaFor(intent.id));
    await save(sub, projectId, intent.id, { aidlcSettings: { guardPolicy: 'strict' } });
    const current = metaFor(intent.id);
    ddbMock.on(GetCommand, { Key: { pk: `EXEC#${intent.id}`, sk: 'META' } }).callsFake((input) => {
      if (input.ConsistentRead) return { Item: { ...metaFor(intent.id) } };
      // The replica has not yet seen the write that recorded the override.
      return { Item: { ...lagging } };
    });

    const res = await save(
      sub,
      projectId,
      intent.id,
      { aidlcSettings: null },
      { revision: current.draftRevision },
    );

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).not.toHaveProperty('aidlcSettings');
    expect(Object.hasOwn(metaFor(intent.id), 'aidlcSettings')).toBe(false);
    expect(
      settingsEvents()
        .map((row) => row.summary)
        .at(-1),
    ).toBe('guard_policy returned to the classic scope default (off)');
  });

  // The guard that makes the stale-snapshot class unreachable: the settings are
  // only ever normalised against a selection that arrived in the same body.
  it('refuses settings sent without the selection they belong to', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId)).body);

    const res = await patch(sub, projectId, intent.id, {
      aidlcSettings: { guardPolicy: 'strict' },
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).code).toBe('selection_required_with_settings');
    expect(metaFor(intent.id).aidlcSettings).toBeUndefined();
  });

  // The second half of the same guard: the row the diff and the authored map
  // came from must be the row the CAS replaces, so an eventually consistent
  // read cannot produce a correct write with a false timeline entry.
  it('refuses a settings save whose read revision is not the one it conditions on', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId)).body);
    const stale = (metaFor(intent.id).draftRevision ?? 0) + 3;

    const res = await save(
      sub,
      projectId,
      intent.id,
      { aidlcSettings: { guardPolicy: 'strict' } },
      { revision: stale },
    );

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('edit_conflict');
    expect(metaFor(intent.id).aidlcSettings).toBeUndefined();
    expect(settingsEvents()).toEqual([]);
  });

  it('refuses a stale draft revision like every other selection change', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId)).body);
    await save(sub, projectId, intent.id, {
      aidlcSettings: { guardPolicy: 'strict' },
    });

    const res = await save(
      sub,
      projectId,
      intent.id,
      { aidlcSettings: { guardPolicy: 'relaxed' } },
      { revision: 0 },
    );

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('edit_conflict');
    expect(metaFor(intent.id).aidlcSettings).toEqual({ guardPolicy: 'strict' });
  });

  it('answers 428 when no edit revision was read at all', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId)).body);

    const res = await handler({
      httpMethod: 'PATCH',
      path: `/projects/${projectId}/intents/${intent.id}`,
      pathParameters: { projectId, intentId: intent.id },
      body: JSON.stringify({
        scope: 'classic',
        aidlcSettings: { guardPolicy: 'strict' },
      }),
      ...claims(sub),
    });

    expect(res.statusCode).toBe(428);
    expect(JSON.parse(res.body).code).toBe('edit_precondition_required');
  });

  // A mid-run settings change is refused by name in the dialect annex.
  // This is the endpoint saying a human cannot make one either, once the run
  // has started — with its own code, distinct from "the draft is closed".
  it('locks the settings once the run has started', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId)).body);
    const row = metaFor(intent.id);
    procStore.set(keyOf(`EXEC#${intent.id}`, 'META'), {
      ...row,
      status: 'RUNNING',
    });

    const res = await save(sub, projectId, intent.id, {
      aidlcSettings: { guardPolicy: 'strict' },
    });

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('settings_locked');
    const plain = await patch(sub, projectId, intent.id, { title: 'Renamed' });
    expect(plain.statusCode).toBe(409);
    expect(JSON.parse(plain.body).code).toBeUndefined();
  });

  // An intent that never had these switches must come back exactly as it did
  // before they existed: no new key, not even a null one.
  it('omits the settings entirely from an intent that has none', async () => {
    const { sub, projectId } = await settingsFixture();
    const created = JSON.parse((await create(sub, projectId)).body);

    expect(created).not.toHaveProperty('aidlcSettings');
    const saved = await patch(sub, projectId, created.id, { title: 'Renamed' });
    expect(saved.statusCode).toBe(200);
    const body = JSON.parse(saved.body);
    expect(body).not.toHaveProperty('aidlcSettings');
    expect(body).not.toHaveProperty('aidlcSettingsDropped');
    expect(settingsEvents()).toEqual([]);
  });

  it('accepts the settings at create, normalised against the created selection', async () => {
    const { sub, projectId } = await settingsFixture();

    const res = await create(sub, projectId, {
      aidlcSettings: { guardPolicy: 'strict', planApproval: 'on' },
    });

    expect(res.statusCode).toBe(201);
    const intent = JSON.parse(res.body);
    expect(intent.aidlcSettings).toEqual({ guardPolicy: 'strict' });
    expect(metaFor(intent.id).aidlcSettings).toEqual({ guardPolicy: 'strict' });
    expect(settingsEvents().map((row) => row.summary)).toEqual([
      'guard_policy set to strict for this intent (the classic scope default: off)',
    ]);

    const bad = await create(sub, projectId, {
      aidlcSettings: { guardPolicy: 'paranoid' },
    });
    expect(bad.statusCode).toBe(400);
    expect(JSON.parse(bad.body).code).toBe('aidlc_setting_invalid');
  });

  // Two members changing DIFFERENT settings concurrently both survive, because
  // the document merges them per key and the save that lands carries both.
  // Changing the SAME setting is last-writer-wins, identical to two members
  // changing the scope.
  it('keeps both members’ settings when they change different ones', async () => {
    const { sub, projectId } = await settingsFixture();
    const peer = `u-${randomUUID()}`;
    await addProjectMember(projectId, peer);
    const intent = JSON.parse((await create(sub, projectId)).body);

    await save(sub, projectId, intent.id, {
      aidlcSettings: { guardPolicy: 'strict' },
    });
    const second = await save(peer, projectId, intent.id, {
      aidlcSettings: { guardPolicy: 'strict', collaborators: 'on' },
    });

    expect(second.statusCode).toBe(200);
    expect(JSON.parse(second.body).aidlcSettings).toEqual({
      guardPolicy: 'strict',
      collaborators: 'on',
    });
    // Only the key that actually changed is on the timeline, with the member
    // whose write changed it.
    const events = settingsEvents();
    expect(events).toHaveLength(2);
    expect(events[1].summary).toBe(
      'collaborators set to on for this intent (the classic scope default: off)',
    );
    expect(events[1].actor).toContain(peer);
  });

  it('writes no event and no revision bump for a save that changes no setting', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId)).body);
    await save(sub, projectId, intent.id, {
      aidlcSettings: { guardPolicy: 'strict' },
    });
    const before = settingsEvents().length;

    const again = await save(sub, projectId, intent.id, {
      aidlcSettings: { guardPolicy: 'strict' },
    });

    expect(again.statusCode).toBe(200);
    expect(JSON.parse(again.body).aidlcSettings).toEqual({
      guardPolicy: 'strict',
    });
    expect(settingsEvents()).toHaveLength(before);
  });

  it('refuses a draft whose settings do not resolve a runnable plan', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId)).body);

    const res = await save(sub, projectId, intent.id, {
      scope: 'not-a-scope',
      aidlcSettings: { guardPolicy: 'strict' },
    });

    expect(res.statusCode).toBe(400);
    expect(metaFor(intent.id).aidlcSettings).toBeUndefined();
  });

  it('refuses a settings write from a member of another project', async () => {
    const { sub, projectId } = await settingsFixture();
    const intent = JSON.parse((await create(sub, projectId)).body);
    const outsider = `u-${randomUUID()}`;
    await g.addV('User').property('id', outsider).property('email', `${outsider}@x`).next();

    const res = await save(outsider, projectId, intent.id, {
      aidlcSettings: { guardPolicy: 'strict' },
    });

    expect(res.statusCode).toBe(403);
    expect(metaFor(intent.id).aidlcSettings).toBeUndefined();
  });
});

// The stock scope a composed grid runs on. The grid's own `scope` is a label,
// so this field is what carries the policy and the settings a member may
// choose; it belongs to the grid and must leave with it.
describe('the policy scope a composed grid runs on', () => {
  const SCOPE_FIXTURE = JSON.parse(
    readFileSync(
      new URL('../../shared/test/fixtures/aidlc-211-scopes.json', import.meta.url),
      'utf8',
    ),
  );
  const PROFILE = 'v2.9.0';

  const compatibilityFiles = () =>
    filesFromCompatibilityFixture({
      profileId: PROFILE,
      fixture: JSON.parse(
        readFileSync(
          new URL(
            `../../shared/test/fixtures/aidlc-compatibility/${PROFILE}.json`,
            import.meta.url,
          ),
          'utf8',
        ),
      ),
    });

  const filesWithSettingsScopes = () => {
    const files = compatibilityFiles();
    for (const path of files.keys()) {
      if (path.startsWith('core/scopes/')) files.delete(path);
    }
    for (const [path, entry] of Object.entries(SCOPE_FIXTURE.scopes)) {
      files.set(path, `---\n${entry.frontmatter}\n---\n[BODY OMITTED]\n`);
    }
    return files;
  };

  const bundle = buildReleaseBundle({ profileId: PROFILE, files: filesWithSettingsScopes() });
  const pin = methodologyReleasePinFromManifest(bundle.manifest);
  const releaseStore = new Map();

  const installReleaseObjects = () => {
    releaseStore.clear();
    releaseStore.set(pin.manifestKey, JSON.stringify(bundle.manifest, null, 2));
    releaseStore.set(pin.catalogKey, JSON.stringify(bundle.catalog, null, 2));
    s3Mock.on(GetObjectCommand).callsFake((input) => {
      if (!releaseStore.has(input.Key)) {
        const error = new Error('missing');
        error.name = 'NoSuchKey';
        error.$metadata = { httpStatusCode: 404 };
        throw error;
      }
      return { Body: Buffer.from(releaseStore.get(input.Key)) };
    });
  };

  const seedRegistryRecord = () => {
    procStore.set(keyOf(`AIDLC_RELEASE#${pin.releaseId}`, 'META'), {
      pk: `AIDLC_RELEASE#${pin.releaseId}`,
      sk: 'META',
      type: 'AidlcRelease',
      ...pin,
      profileId: PROFILE,
      upstreamVersion: '2.9.0',
      upstreamChannel: 'stable',
      trustTier: 'T1',
      supportState: 'selectable',
      fidelityGaps: [],
      structurallyValid: true,
      visible: true,
      runnable: true,
      notes: null,
      revision: 1,
      GSI1PK: 'AIDLC_RELEASES',
    });
  };

  const metaFor = (intentId) => procStore.get(keyOf(`EXEC#${intentId}`, 'META'));

  const fixture = async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    procStore.delete(keyOf('WF#default#aidlc-v2', 'V#4#SCOPEREF#feature'));
    seedRegistryRecord();
    return { sub, projectId };
  };

  const GRID = Object.fromEntries(
    bundle.catalog.workflow.placements.map((placement) => [placement.stageId, 'EXECUTE']),
  );

  const gridFor = async (sub, projectId) =>
    JSON.parse(
      (
        await createIntent(sub, projectId, {
          title: 'I',
          prompt: 'Build X',
          scope: 'enterprise',
          methodologyReleaseId: pin.releaseId,
        })
      ).body,
    );

  const patch = (sub, projectId, intentId, body) =>
    handler({
      httpMethod: 'PATCH',
      path: `/projects/${projectId}/intents/${intentId}`,
      pathParameters: { projectId, intentId },
      body: JSON.stringify({
        ifDraftRevision: metaFor(intentId)?.draftRevision ?? 0,
        ...body,
      }),
      ...claims(sub),
    });

  beforeEach(() => {
    vi.stubEnv('AIDLC_RELEASE_PINNING', 'on');
    releaseResolverTest.releaseClosureCache.clear();
    installReleaseObjects();
  });

  it('keeps the base scope with the grid and offers its settings', async () => {
    const { sub, projectId } = await fixture();
    const intent = await gridFor(sub, projectId);

    const saved = await patch(sub, projectId, intent.id, {
      scope: 'enterprise-custom',
      composedGrid: GRID,
      policyScope: 'enterprise',
      aidlcSettings: { guardPolicy: 'off' },
    });

    expect(saved.statusCode).toBe(200);
    const body = JSON.parse(saved.body);
    expect(body.policyScope).toBe('enterprise');
    // `enterprise` authors guard_policy strict, so `off` is a real override and
    // is kept — which it could not be if the label carried the policy.
    expect(body.aidlcSettings).toEqual({ guardPolicy: 'off' });
    expect(metaFor(intent.id).policyScope).toBe('enterprise');
  });

  it('clears the base scope in the same write that clears the grid', async () => {
    const { sub, projectId } = await fixture();
    const intent = await gridFor(sub, projectId);
    await patch(sub, projectId, intent.id, {
      scope: 'enterprise-custom',
      composedGrid: GRID,
      policyScope: 'enterprise',
    });
    expect(metaFor(intent.id).policyScope).toBe('enterprise');

    const cleared = await patch(sub, projectId, intent.id, {
      scope: 'enterprise',
      composedGrid: null,
    });

    expect(cleared.statusCode).toBe(200);
    expect(JSON.parse(cleared.body)).not.toHaveProperty('policyScope');
    expect(metaFor(intent.id).policyScope).toBeUndefined();
  });

  it('refuses a base scope for a selection that names its scope directly', async () => {
    const { sub, projectId } = await fixture();
    const intent = await gridFor(sub, projectId);

    const res = await patch(sub, projectId, intent.id, {
      scope: 'enterprise',
      composedGrid: null,
      policyScope: 'enterprise',
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/applies to a composed stage grid/);
  });

  it('refuses a base scope the pinned workflow does not have', async () => {
    const { sub, projectId } = await fixture();
    const intent = await gridFor(sub, projectId);

    const res = await patch(sub, projectId, intent.id, {
      scope: 'enterprise-custom',
      composedGrid: GRID,
      policyScope: 'not-a-scope',
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/Unknown policyScope "not-a-scope"/);
  });

  it('omits the field entirely for an intent that names its scope directly', async () => {
    const { sub, projectId } = await fixture();
    const intent = await gridFor(sub, projectId);

    expect(intent).not.toHaveProperty('policyScope');
    expect(metaFor(intent.id).policyScope).toBeUndefined();
  });

  it('records the base scope a grid is created with', async () => {
    const { sub, projectId } = await fixture();

    const created = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: 'enterprise-custom',
      composedGrid: GRID,
      policyScope: 'enterprise',
      methodologyReleaseId: pin.releaseId,
    });

    expect(created.statusCode).toBe(201);
    const intent = JSON.parse(created.body);
    expect(intent.policyScope).toBe('enterprise');
    expect(metaFor(intent.id).policyScope).toBe('enterprise');
  });

  // Where the base IS honoured it has to name a real scope block, at create as
  // on the save: a grid created with a base that resolves to nothing would run
  // with no policy at all.
  it('refuses a base scope the pinned workflow does not have at create', async () => {
    const { sub, projectId } = await fixture();

    const created = await createIntent(sub, projectId, {
      title: 'I',
      prompt: 'Build X',
      scope: 'enterprise-custom',
      composedGrid: GRID,
      policyScope: 'not-a-scope',
      methodologyReleaseId: pin.releaseId,
    });

    expect(created.statusCode).toBe(400);
    expect(JSON.parse(created.body).error).toMatch(/Unknown policyScope "not-a-scope"/);
  });

  // The same field against a library whose scopes author none of these
  // settings. The base resolves no policy there, so it is IGNORED: accepted,
  // never stored and never a refusal. The page records the base for every
  // stock scope, so this is the save a 2.3.3, 2.8.2 or 2.9.0 draft now makes,
  // and its row has to stay the row it had before this field existed.
  describe('against a library that authors no settings', () => {
    const legacyBundle = buildReleaseBundle({ profileId: PROFILE, files: compatibilityFiles() });
    const legacyPin = methodologyReleasePinFromManifest(legacyBundle.manifest);

    const legacyFixture = async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      procStore.delete(keyOf('WF#default#aidlc-v2', 'V#4#SCOPEREF#feature'));
      procStore.set(keyOf(`AIDLC_RELEASE#${legacyPin.releaseId}`, 'META'), {
        pk: `AIDLC_RELEASE#${legacyPin.releaseId}`,
        sk: 'META',
        type: 'AidlcRelease',
        ...legacyPin,
        profileId: PROFILE,
        upstreamVersion: '2.9.0',
        upstreamChannel: 'stable',
        trustTier: 'T1',
        supportState: 'selectable',
        fidelityGaps: [],
        structurallyValid: true,
        visible: true,
        runnable: true,
        notes: null,
        revision: 1,
        GSI1PK: 'AIDLC_RELEASES',
      });
      releaseStore.set(legacyPin.manifestKey, JSON.stringify(legacyBundle.manifest, null, 2));
      releaseStore.set(legacyPin.catalogKey, JSON.stringify(legacyBundle.catalog, null, 2));
      const intent = JSON.parse(
        (
          await createIntent(sub, projectId, {
            title: 'I',
            prompt: 'Build X',
            scope: 'enterprise',
            methodologyReleaseId: legacyPin.releaseId,
          })
        ).body,
      );
      return { sub, projectId, intent };
    };

    const LEGACY_GRID = Object.fromEntries(
      legacyBundle.catalog.workflow.placements.map((placement) => [placement.stageId, 'EXECUTE']),
    );

    it('accepts a base scope and stores nothing for it', async () => {
      const { sub, projectId, intent } = await legacyFixture();

      const saved = await patch(sub, projectId, intent.id, {
        scope: 'enterprise-custom',
        composedGrid: LEGACY_GRID,
        policyScope: 'enterprise',
      });

      expect(saved.statusCode).toBe(200);
      expect(JSON.parse(saved.body)).not.toHaveProperty('policyScope');
      expect(Object.hasOwn(metaFor(intent.id), 'policyScope')).toBe(false);
    });

    // Not a refusal either when the name resolves to nothing: an older bundle
    // sent the display label here, and the member who is still running it must
    // not have a save rejected for a field this library never reads.
    it('ignores a base scope it cannot resolve instead of refusing the save', async () => {
      const { sub, projectId, intent } = await legacyFixture();

      const saved = await patch(sub, projectId, intent.id, {
        scope: 'enterprise-custom',
        composedGrid: LEGACY_GRID,
        policyScope: 'enterprise-custom',
      });

      expect(saved.statusCode).toBe(200);
      expect(Object.hasOwn(metaFor(intent.id), 'policyScope')).toBe(false);
    });

    // Create answers the same way, so the field is ignored on every route this
    // library has. A member who composes a grid before the first save sends the
    // base at create, and the row create writes has to be the row it has always
    // written.
    it('creates a grid intent with nothing stored for its base scope', async () => {
      const { sub, projectId } = await legacyFixture();

      const created = await createIntent(sub, projectId, {
        title: 'I',
        prompt: 'Build X',
        scope: 'enterprise-custom',
        composedGrid: LEGACY_GRID,
        policyScope: 'enterprise',
        methodologyReleaseId: legacyPin.releaseId,
      });

      expect(created.statusCode).toBe(201);
      const intent = JSON.parse(created.body);
      expect(intent).not.toHaveProperty('policyScope');
      expect(Object.hasOwn(metaFor(intent.id), 'policyScope')).toBe(false);
    });

    it('creates a grid intent with a base scope it cannot resolve', async () => {
      const { sub, projectId } = await legacyFixture();

      const created = await createIntent(sub, projectId, {
        title: 'I',
        prompt: 'Build X',
        scope: 'enterprise-custom',
        composedGrid: LEGACY_GRID,
        policyScope: 'enterprise-custom',
        methodologyReleaseId: legacyPin.releaseId,
      });

      expect(created.statusCode).toBe(201);
      expect(Object.hasOwn(metaFor(JSON.parse(created.body).id), 'policyScope')).toBe(false);
    });
  });
});

// ── Execution-level Gateway grant retirement (paths without a stage callback) ──

const GRANT_RETIREMENT_TABLE = 'retired-grants';
// Routes the retirement table's writes to a recorder and records, in one
// timeline, when the run is woken/stopped — so a test can assert the
// retirement lands BEFORE anything is stopped. Returns a restore function.
// `failAt` (1-based write numbers) limits `failWith` to those writes.
// Execution retirements are fenced on the run the request validated (a
// ConditionCheck on META in the same transaction); the fake evaluates it
// against procStore. `retirements` holds the landed execution updates,
// `grantRetirements` the landed jti puts.
const recordGrantRetirement = ({
  failWith = null,
  failAt = null,
  failGrantsWith = null,
  beforeRetire = null,
} = {}) => {
  process.env.GATEWAY_GRANT_RETIREMENT_TABLE = GRANT_RETIREMENT_TABLE;
  const events = [];
  const retirements = [];
  const grantRetirements = [];
  let writes = 0;
  // Evaluated as DynamoDB would on the marshalled META: a stored null run id
  // is an existing NULL attribute, not an absent one.
  const runCheckFails = (check) =>
    Boolean(check) &&
    !conditionCheckPasses(check, procStore.get(keyOf(check.Key.pk, check.Key.sk)) ?? null);
  const record = async (input, check = null) => {
    writes += 1;
    beforeRetire?.(writes);
    events.push(`retire:${input.ExpressionAttributeValues[':reason']}`);
    if (failWith && (!failAt || failAt.includes(writes))) throw failWith;
    if (runCheckFails(check)) {
      events.push('retire-superseded');
      throw Object.assign(new Error('cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
      });
    }
    retirements.push(input);
    return {};
  };
  ddbMock
    .on(UpdateCommand, { TableName: GRANT_RETIREMENT_TABLE })
    .callsFake((input) => record(input));
  ddbMock.on(TransactWriteCommand).callsFake(async (input) => {
    const items = input.TransactItems ?? [];
    const update = items.find((item) => item.Update?.TableName === GRANT_RETIREMENT_TABLE)?.Update;
    if (!update) return procTransact(input);
    return record(update, items.find((item) => item.ConditionCheck)?.ConditionCheck ?? null);
  });
  ddbMock.on(PutCommand, { TableName: GRANT_RETIREMENT_TABLE }).callsFake(async (input) => {
    events.push(`retire-grant:${input.Item.grantId}`);
    if (failGrantsWith) throw failGrantsWith;
    grantRetirements.push(input.Item);
    return {};
  });
  lambdaMock.on(StopDurableExecutionCommand).callsFake(async () => {
    events.push('stop-durable');
    return { StopTimestamp: new Date('2026-07-17T00:00:00.000Z') };
  });
  lambdaMock.on(SendDurableExecutionCallbackSuccessCommand).callsFake(async () => {
    events.push('wake');
    return {};
  });
  agentcoreMock.on(StopRuntimeSessionCommand).callsFake(async () => {
    events.push('stop-session');
    return {};
  });
  const restore = () => {
    delete process.env.GATEWAY_GRANT_RETIREMENT_TABLE;
  };
  return { events, retirements, grantRetirements, restore };
};
const firstStopIndex = (events) =>
  events.findIndex((e) => ['stop-durable', 'wake', 'stop-session'].includes(e));

describe('gateway execution grant retirement — intents writers', () => {
  const cancel = (sub, projectId, intentId) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/cancel`,
      pathParameters: { projectId, intentId },
      ...claims(sub),
    });
  let recorder = null;
  beforeEach(() => {
    process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
  });
  afterEach(() => {
    recorder?.restore();
    recorder = null;
    delete process.env.AGENTCORE_RUNTIME_ARN;
  });

  const parkedIntent = async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });
    setStatus(intent.id, {
      status: 'WAITING',
      pendingHumanTaskId: 'h1',
      orchestratorRunId: 'run-1',
      environment: MANAGED_ENVIRONMENT_SNAPSHOT,
    });
    return { sub, projectId, intent };
  };

  it('cancel retires the execution’s grants before waking or stopping the run', async () => {
    recorder = recordGrantRetirement();
    const { sub, projectId, intent } = await parkedIntent();
    const res = await cancel(sub, projectId, intent.id);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).status).toBe('CANCELLED');
    expect(recorder.retirements).toHaveLength(1);
    expect(recorder.retirements[0]).toMatchObject({
      TableName: GRANT_RETIREMENT_TABLE,
      Key: { pk: `EXEC#${intent.id}` },
      ConditionExpression: 'attribute_not_exists(retiredAt) OR retiredAt < :retiredAt',
      ExpressionAttributeValues: expect.objectContaining({
        ':executionId': intent.id,
        ':reason': 'cancelled',
        ':retiredAt': expect.any(Number),
      }),
    });
    expect(recorder.events[0]).toBe('retire:cancelled');
    expect(recorder.events).toEqual(expect.arrayContaining(['wake', 'stop-session']));
    expect(recorder.events.indexOf('retire:cancelled')).toBeLessThan(
      firstStopIndex(recorder.events),
    );
  });

  const retirementDown = () =>
    Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
  const runStopEvents = (events) =>
    events.filter((e) => ['stop-durable', 'wake', 'stop-session'].includes(e));

  it('a failed retirement refuses the cancel with a retryable 503 and changes nothing', async () => {
    const { Logger } = await import('@aws-lambda-powertools/logger');
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    try {
      recorder = recordGrantRetirement({ failWith: retirementDown() });
      const { sub, projectId, intent } = await parkedIntent();
      const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
      const before = { ...procStore.get(metaKey) };
      const res = await cancel(sub, projectId, intent.id);
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body).code).toBe('grant_retirement_unavailable');
      expect(procStore.get(metaKey)).toEqual(before);
      expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h1')).status).toBe('pending');
      expect(runStopEvents(recorder.events)).toEqual([]);
      expect(log).toHaveBeenCalledWith(
        'gateway execution retirement failed',
        expect.objectContaining({
          code: 'GATEWAY_GRANT_RETIREMENT_FAILED',
          metric: 'GatewayGrantRetirementFailed',
          value: 1,
          executionId: intent.id,
          reason: 'cancelled',
          error: 'AccessDeniedException',
        }),
      );

      // The retry succeeds once the table is reachable again.
      recorder.restore();
      recorder = recordGrantRetirement();
      const retried = await cancel(sub, projectId, intent.id);
      expect(retried.statusCode).toBe(200);
      expect(JSON.parse(retried.body).status).toBe('CANCELLED');
      expect(recorder.events[0]).toBe('retire:cancelled');
    } finally {
      log.mockRestore();
    }
  });

  it('a failed retirement refuses the delete with a 503 and removes nothing', async () => {
    const log = vi.spyOn((await import('@aws-lambda-powertools/logger')).Logger.prototype, 'error');
    log.mockImplementation(() => {});
    try {
      recorder = recordGrantRetirement({ failWith: retirementDown() });
      const { sub, projectId, intent } = await parkedIntent();
      const res = await handler({
        httpMethod: 'DELETE',
        path: `/projects/${projectId}/intents/${intent.id}`,
        pathParameters: { projectId, intentId: intent.id },
        ...claims(sub),
      });
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body).code).toBe('grant_retirement_unavailable');
      expect(procStore.has(keyOf(`EXEC#${intent.id}`, 'META'))).toBe(true);
      expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'HUMAN#h1')).status).toBe('pending');
      expect(runStopEvents(recorder.events)).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  it('writes nothing when the deployment has no retirement table', async () => {
    const { sub, projectId, intent } = await parkedIntent();
    expect((await cancel(sub, projectId, intent.id)).statusCode).toBe(200);
    expect(
      ddbMock
        .commandCalls(UpdateCommand)
        .filter((c) => c.args[0].input.TableName === GRANT_RETIREMENT_TABLE),
    ).toHaveLength(0);
  });

  it('delete retires the execution’s grants before retiring or releasing the run', async () => {
    recorder = recordGrantRetirement();
    const { sub, projectId, intent } = await parkedIntent();
    const res = await handler({
      httpMethod: 'DELETE',
      path: `/projects/${projectId}/intents/${intent.id}`,
      pathParameters: { projectId, intentId: intent.id },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(204);
    expect(recorder.retirements.map((r) => r.ExpressionAttributeValues[':reason'])).toEqual([
      'deleted',
    ]);
    expect(recorder.events[0]).toBe('retire:deleted');
    expect(firstStopIndex(recorder.events)).toBeGreaterThan(0);
  });

  describe('durable watchdog', () => {
    const transactRetirements = [];
    const routeRetirementTransactions = () => {
      transactRetirements.length = 0;
      ddbMock.on(TransactWriteCommand).callsFake(async (input) => {
        const [{ ConditionCheck: check }, { Update: update }] = input.TransactItems;
        expect(update.TableName).toBe(GRANT_RETIREMENT_TABLE);
        const meta = procStore.get(keyOf(check.Key.pk, check.Key.sk));
        if (meta?.orchestratorRunId !== check.ExpressionAttributeValues?.[':retiringRun']) {
          throw Object.assign(new Error('cancelled'), {
            name: 'TransactionCanceledException',
            CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
          });
        }
        transactRetirements.push({ check, update });
        return {};
      });
    };

    it('retires a dead run’s grants only while that run still owns the execution', async () => {
      recorder = recordGrantRetirement();
      const { intent } = await parkedIntent();
      routeRetirementTransactions();
      setStatus(intent.id, { orchestratorExpiresAt: '2024-01-01T00:00:00.000Z' });
      const out = await handler({
        action: 'repair-durable-executions',
        candidates: [procStore.get(keyOf(`EXEC#${intent.id}`, 'META'))],
      });
      expect(out).toMatchObject({ repaired: 1 });
      expect(transactRetirements).toHaveLength(1);
      expect(transactRetirements[0].check).toMatchObject({
        TableName: 'v2-proc-test',
        Key: { pk: `EXEC#${intent.id}`, sk: 'META' },
        ConditionExpression: 'orchestratorRunId = :retiringRun',
        ExpressionAttributeValues: { ':retiringRun': 'run-1' },
      });
      expect(transactRetirements[0].update).toMatchObject({
        Key: { pk: `EXEC#${intent.id}` },
        ExpressionAttributeValues: expect.objectContaining({ ':reason': expect.any(String) }),
      });
    });

    it('retires before the status write, and leaves the intent active for the next tick when it fails', async () => {
      const log = vi.spyOn(
        (await import('@aws-lambda-powertools/logger')).Logger.prototype,
        'error',
      );
      log.mockImplementation(() => {});
      try {
        recorder = recordGrantRetirement();
        const { intent } = await parkedIntent();
        routeRetirementTransactions();
        setStatus(intent.id, { orchestratorExpiresAt: '2024-01-01T00:00:00.000Z' });
        const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
        let down = true;
        ddbMock.on(TransactWriteCommand).callsFake(async (input) => {
          if (down) throw Object.assign(new Error('throttled'), { name: 'ThrottlingException' });
          const [{ ConditionCheck: check }, { Update: update }] = input.TransactItems;
          // Ownership is checked while META still names the dead run: the
          // status write has not happened yet.
          expect(procStore.get(metaKey).status).toBe('WAITING');
          transactRetirements.push({ check, update });
          return {};
        });

        const first = await handler({
          action: 'repair-durable-executions',
          candidates: [procStore.get(metaKey)],
        });
        expect(first).toMatchObject({ repaired: 0 });
        expect(first.errors).toEqual([expect.objectContaining({ executionId: intent.id })]);
        expect(procStore.get(metaKey).status).toBe('WAITING');

        down = false;
        const next = await handler({
          action: 'repair-durable-executions',
          candidates: [procStore.get(metaKey)],
        });
        expect(next).toMatchObject({ repaired: 1 });
        expect(transactRetirements).toHaveLength(1);
        expect(procStore.get(metaKey).status).toBe('FAILED');
      } finally {
        log.mockRestore();
      }
    });

    it('treats a relaunch that already claimed the execution as retired and skips the repair', async () => {
      recorder = recordGrantRetirement();
      const { intent } = await parkedIntent();
      routeRetirementTransactions();
      setStatus(intent.id, { orchestratorExpiresAt: '2024-01-01T00:00:00.000Z' });
      const candidate = { ...procStore.get(keyOf(`EXEC#${intent.id}`, 'META')) };
      // A relaunch re-stamped the run id after the watchdog read its candidate.
      setStatus(intent.id, { orchestratorRunId: 'run-2', status: 'RUNNING' });
      const out = await handler({ action: 'repair-durable-executions', candidates: [candidate] });
      expect(out).toMatchObject({ repaired: 0, skipped: 1, errors: [] });
      expect(transactRetirements).toHaveLength(0);
      expect(procStore.get(keyOf(`EXEC#${intent.id}`, 'META'))).toMatchObject({
        status: 'RUNNING',
        orchestratorRunId: 'run-2',
      });
    });
  });
});
describe('unused intent branch cleanup (opt-in)', () => {
  const cancel = (sub, projectId, intentId) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/cancel`,
      pathParameters: { projectId, intentId },
      ...claims(sub),
    });
  const cleanupInvokes = () =>
    orchestratorInvokes()
      .map((call) => ({
        name: call.args[0].input.DurableExecutionName,
        type: call.args[0].input.InvocationType,
        payload: JSON.parse(Buffer.from(call.args[0].input.Payload).toString()),
      }))
      .filter((invoke) => invoke.payload.action === 'cleanup-branches');
  const waitingIntent = async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const intent = JSON.parse((await createIntent(sub, projectId)).body);
    const metaKey = keyOf(`EXEC#${intent.id}`, 'META');
    procStore.set(metaKey, {
      ...procStore.get(metaKey),
      status: 'WAITING',
      pendingHumanTaskId: 'h1',
      orchestratorRunId: 'run-1',
    });
    seedGate(intent.id, 'h1', { status: 'pending', callbackId: 'cb-h1' });
    return { sub, projectId, intent, metaKey };
  };
  it('hands the cleanup of a cancelled run to the orchestrator, without waiting for it', async () => {
    const { sub, projectId, intent } = await waitingIntent();
    const res = await cancel(sub, projectId, intent.id);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).status).toBe('CANCELLED');
    const [invoke, ...rest] = cleanupInvokes();
    expect(rest).toEqual([]);
    expect(invoke.type).toBe('Event');
    expect(invoke.name).toMatch(/^branches-[0-9a-f]{32}$/);
    expect(invoke.payload).toEqual({
      action: 'cleanup-branches',
      projectId,
      intentId: intent.id,
      executionId: intent.id,
      runId: 'run-1',
    });
  });

  it('still cancels when the cleanup cannot be requested', async () => {
    const { sub, projectId, intent, metaKey } = await waitingIntent();
    lambdaMock.on(InvokeCommand, { FunctionName: 'orchestrator-test' }).rejects(new Error('down'));
    const res = await cancel(sub, projectId, intent.id);
    expect(res.statusCode).toBe(200);
    expect(procStore.get(metaKey).status).toBe('CANCELLED');
  });

  it('refuses a restart, rewind or cancel while the ended run is being cleaned up', async () => {
    const { sub, projectId, intent, metaKey } = await waitingIntent();
    procStore.set(metaKey, {
      ...procStore.get(metaKey),
      status: 'CANCELLED',
      branchCleanupLeaseUntil: new Date(Date.now() + 60_000).toISOString(),
    });
    for (const action of ['start', 'rewind', 'cancel']) {
      const res = await handler({
        httpMethod: 'POST',
        path: `/projects/${projectId}/intents/${intent.id}/${action}`,
        pathParameters: { projectId, intentId: intent.id },
        body: JSON.stringify({}),
        ...claims(sub),
      });
      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body).code).toBe('branch_cleanup_in_progress');
    }
    procStore.set(metaKey, {
      ...procStore.get(metaKey),
      branchCleanupLeaseUntil: new Date(Date.now() - 1000).toISOString(),
    });
    // Once the lease lapses the request reaches its own checks again.
    const after = await cancel(sub, projectId, intent.id);
    expect(JSON.parse(after.body).code).not.toBe('branch_cleanup_in_progress');
  });

  it('requests a cleanup when an expired durable run is repaired to FAILED', async () => {
    const { sub, projectId, intent, metaKey } = await waitingIntent();
    const expired = new Error('callback timed out');
    expired.name = 'CallbackTimeoutException';
    lambdaMock.on(SendDurableExecutionCallbackSuccessCommand).rejectsOnce(expired);
    const res = await answerGate(sub, projectId, intent.id, 'h1');
    expect(res.statusCode).toBe(409);
    expect(procStore.get(metaKey).status).toBe('FAILED');
    expect(cleanupInvokes().map((invoke) => invoke.payload)).toEqual([
      expect.objectContaining({ executionId: intent.id, runId: 'run-1' }),
    ]);
  });
});

describe('Viewer intent access', () => {
  it('reads an intent but rejects every mutation family before side effects, regardless of SSO claims', async () => {
    const sub = `viewer-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { id: intentId } = JSON.parse((await createIntent(sub, projectId)).body);
    await seedMembership(projectId, sub, 'viewer');
    const event = {
      pathParameters: {
        projectId,
        intentId,
        artifactId: 'artifact',
        humanTaskId: 'gate',
        editId: 'edit',
      },
      requestContext: {
        authorizer: { claims: { sub, 'cognito:groups': '[platform-admin developer architect]' } },
      },
    };
    expect(
      (
        await handler({
          ...event,
          httpMethod: 'GET',
          path: `/projects/${projectId}/intents/${intentId}`,
          pathParameters: { projectId, intentId },
        })
      ).statusCode,
    ).toBe(200);
    const before = structuredClone([...procStore]);
    for (const [method, suffix] of [
      ['POST', '/start'],
      ['POST', '/compose'],
      ['POST', '/cancel'],
      ['POST', '/resume'],
      ['POST', '/rewind'],
      ['POST', '/recompose'],
      ['POST', '/repair'],
      ['POST', '/delivery'],
      ['POST', '/answer'],
      ['POST', '/revise'],
      ['PUT', '/content'],
      ['POST', '/quorum-edit'],
      ['POST', '/decision'],
      ['POST', '/verify'],
      ['POST', '/derive'],
      ['POST', '/attachments/upload'],
      ['POST', '/attachments/import'],
      ['POST', '/export'],
      ['PATCH', ''],
      ['DELETE', ''],
    ]) {
      const result = await handler({
        ...event,
        httpMethod: method,
        path: `/projects/${projectId}/intents/${intentId}${suffix}`,
        body: '{}',
      });
      expect(result.statusCode, `${method} ${suffix}`).toBe(403);
      expect(JSON.parse(result.body).code).toBe('SPACE_WRITE_FORBIDDEN');
    }
    expect([...procStore]).toEqual(before);
    expect((await createIntent(sub, projectId)).statusCode).toBe(403);
  });
});

// ── Native execution (docs/development/native-execution-plan.md) ──

describe('native engine', () => {
  const FLAG = '/collab/dev/native-execution';
  // The platform flag is one SSM parameter. The suite default answers every
  // read with ParameterNotFound, which is a deployment that never set it.
  const setNativeFlag = (value) =>
    ssmMock.on(GetParameterCommand, { Name: FLAG }).resolves({ Parameter: { Value: value } });
  const flagReads = () =>
    ssmMock.commandCalls(GetParameterCommand).filter((call) => call.args[0].input.Name === FLAG);
  const createNative = (sub, projectId, over = {}) =>
    createIntent(sub, projectId, { engine: 'native', title: 'Native', prompt: 'Build X', ...over });
  const metaOf = (intentId) => procStore.get(keyOf(`EXEC#${intentId}`, 'META'));
  const request = (sub, projectId, intentId, method, suffix = '', over = {}) =>
    handler({
      httpMethod: method,
      path: `/projects/${projectId}/intents/${intentId}${suffix}`,
      pathParameters: { projectId, intentId },
      ...claims(sub),
      ...over,
    });
  const patchDraft = (sub, projectId, intentId, body) =>
    request(sub, projectId, intentId, 'PATCH', '', {
      body: JSON.stringify({ ifDraftRevision: metaOf(intentId)?.draftRevision ?? 0, ...body }),
    });
  // One value per plan input a platform create accepts.
  const PLAN_INPUTS = [
    ['scope', 'feature'],
    ['composedGrid', { build: 'EXECUTE' }],
    ['policyScope', 'feature'],
    ['skipStageIds', ['build']],
    ['aidlcSettings', { depth: 'standard' }],
    ['methodologyReleaseId', 'aidlc-2.11.1'],
    ['methodologyReleaseTest', true],
    ['constructionGateAutonomy', 'autonomous'],
    ['sparseCheckout', { 'owner/repo': ['src'] }],
  ];

  describe('with the flag disabled', () => {
    it.each([
      ['the parameter does not exist', () => {}],
      [
        'the parameter cannot be read',
        () =>
          ssmMock
            .on(GetParameterCommand, { Name: FLAG })
            .rejects(Object.assign(new Error('denied'), { name: 'AccessDeniedException' })),
      ],
      ['the value is "disabled"', () => setNativeFlag('disabled')],
      ['the value is not exactly "enabled"', () => setNativeFlag('Enabled')],
    ])('refuses a native create and writes nothing when %s', async (_label, arrange) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      arrange();
      const before = structuredClone([...procStore]);

      const res = await createNative(sub, projectId);

      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body).code).toBe('native_execution_disabled');
      expect([...procStore]).toEqual(before);
    });

    it('answers the same way whatever else the request carries', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);

      for (const over of [{ scope: 'feature' }, { primaryRepo: 'not/there' }, { title: '' }]) {
        const res = await createNative(sub, projectId, { prompt: '', ...over });
        expect(res.statusCode).toBe(409);
        expect(JSON.parse(res.body).code).toBe('native_execution_disabled');
      }
    });

    it('still reads, lists, and refuses to start or compose a native draft created before', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      setNativeFlag('enabled');
      const { id } = JSON.parse((await createNative(sub, projectId)).body);
      setNativeFlag('disabled');
      const before = structuredClone(metaOf(id));

      const detail = await request(sub, projectId, id, 'GET');
      expect(detail.statusCode).toBe(200);
      expect(JSON.parse(detail.body).intent.engine).toBe('native');
      const list = await handler({
        httpMethod: 'GET',
        path: `/projects/${projectId}/intents`,
        pathParameters: { projectId },
        ...claims(sub),
      });
      expect(JSON.parse(list.body).map((intent) => intent.engine)).toEqual(['native']);
      const started = await request(sub, projectId, id, 'POST', '/start', {
        body: JSON.stringify({ agentCli: 'claude' }),
      });
      // No new start while the flag is off: nothing is written or handed off.
      expect(started.statusCode).toBe(409);
      expect(JSON.parse(started.body)).toEqual({
        error: 'Native execution is disabled',
        code: 'native_execution_disabled',
      });
      expect(metaOf(id)).toEqual(before);
      expect(orchestratorInvokes()).toHaveLength(0);
      expect(agentcoreMock.calls()).toHaveLength(0);
      const composed = await request(sub, projectId, id, 'POST', '/compose', {
        body: JSON.stringify({ agentCli: 'kiro' }),
      });
      expect(composed.statusCode).toBe(409);
      expect(JSON.parse(composed.body).code).toBe('not_supported_for_native');
    });
  });

  describe('with the flag enabled', () => {
    beforeEach(() => setNativeFlag('enabled'));

    // A native intent has no workflow, so no stage of it carries roles. No
    // native intent leaves the draft before the orchestrator loop exists, so
    // the test puts the row where the loop will: waiting at a question that
    // names no stage.
    it('lets every Owner and Member answer and cancel while stage roles are enforced, and nobody else', async () => {
      const owner = `u-${randomUUID()}`;
      const member = `u-${randomUUID()}`;
      const viewer = `u-${randomUUID()}`;
      const stranger = `u-${randomUUID()}`;
      const projectId = await seedV2Project(owner);
      await seedMembership(projectId, member, 'member');
      await seedMembership(projectId, viewer, 'viewer');
      const { id } = JSON.parse((await createNative(owner, projectId)).body);
      procStore.set(keyOf('SETTINGS#STAGE_ROLES', 'CURRENT'), { enabled: true });
      const gateKey = keyOf(`EXEC#${id}`, 'HUMAN#native-question');
      const park = () => {
        setStatus(id, { status: 'WAITING', pendingHumanTaskId: 'native-question' });
        seedGate(id, 'native-question', { stageInstanceId: null });
      };
      park();
      const room = {
        action: 'realtime-permissions',
        scope: `intent:${id}`,
        docName: `intent-sq-${id}-native-question`,
      };
      const reply = { answer: { answers: [{ selectedOptions: [], freeText: 'the small plan' }] } };

      // The draft of an answer, which members write together.
      expect(await handler({ ...room, sub: owner })).toMatchObject({ read: true, write: true });
      expect(await handler({ ...room, sub: member })).toMatchObject({ read: true, write: true });
      expect(await handler({ ...room, sub: viewer })).toMatchObject({ read: true, write: false });
      expect(await handler({ ...room, sub: stranger })).toMatchObject({
        read: false,
        write: false,
      });

      // The same draft as the page saves it while a member writes.
      const saveDraft = (sub) =>
        request(sub, projectId, id, 'PUT', '/gates/native-question/draft', {
          pathParameters: { projectId, intentId: id, humanTaskId: 'native-question' },
          body: JSON.stringify({ answers: [{ selectedOptions: [], freeText: 'the small' }] }),
        });
      for (const sub of [viewer, stranger]) {
        expect((await saveDraft(sub)).statusCode).toBe(403);
      }
      expect(procStore.get(gateKey).draftAnswer).toBeUndefined();
      for (const sub of [owner, member]) {
        expect((await saveDraft(sub)).statusCode).toBe(200);
        expect(procStore.get(gateKey)).toMatchObject({ status: 'pending', draftSavedBy: sub });
      }

      for (const sub of [viewer, stranger]) {
        expect((await answerGate(sub, projectId, id, 'native-question', reply)).statusCode).toBe(
          403,
        );
        expect((await request(sub, projectId, id, 'POST', '/cancel')).statusCode).toBe(403);
      }
      expect(procStore.get(gateKey)).toMatchObject({ status: 'pending', answer: null });
      expect(metaOf(id).status).toBe('WAITING');

      const answered = await answerGate(member, projectId, id, 'native-question', reply);
      expect(answered.statusCode).toBe(200);
      expect(procStore.get(gateKey)).toMatchObject({ status: 'answered', answeredBy: member });

      park();
      expect((await answerGate(owner, projectId, id, 'native-question', reply)).statusCode).toBe(
        200,
      );
      expect(procStore.get(gateKey)).toMatchObject({ status: 'answered', answeredBy: owner });

      park();
      const cancelled = await request(member, projectId, id, 'POST', '/cancel');
      expect(cancelled.statusCode).toBe(200);
      expect(metaOf(id).status).toBe('CANCELLED');
    });

    it('stores a native draft and reports the engine on every intent response', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);

      const res = await createNative(sub, projectId, { baseBranch: 'develop' });

      expect(res.statusCode).toBe(201);
      const intent = JSON.parse(res.body);
      expect(intent).toMatchObject({
        engine: 'native',
        status: 'DRAFT',
        title: 'Native',
        prompt: 'Build X',
        repos: ['owner/repo'],
        primaryRepo: 'owner/repo',
        baseBranch: 'develop',
        baseBranches: null,
        branch: 'aidlc/native',
        workflowId: null,
        workflowVersion: null,
        scope: null,
        aidlcRepoRef: null,
        methodologyRelease: null,
        stageSkipping: null,
        skipStageIds: null,
        composedGrid: null,
        planWarnings: null,
        agentCli: null,
        attachments: [],
      });
      expect(metaOf(intent.id)).toMatchObject({
        engine: 'native',
        status: 'DRAFT',
        projectId,
        startedBy: sub,
        title: 'Native',
        prompt: 'Build X',
        repos: ['owner/repo'],
        primaryRepo: 'owner/repo',
        baseBranch: 'develop',
        workflowId: null,
        workflowVersion: null,
        methodologyPins: null,
      });

      const detail = await request(sub, projectId, intent.id, 'GET');
      expect(detail.statusCode).toBe(200);
      expect(JSON.parse(detail.body).intent).toMatchObject({ engine: 'native', id: intent.id });
      expect(JSON.parse(detail.body).stages).toEqual([]);
      const list = await handler({
        httpMethod: 'GET',
        path: `/projects/${projectId}/intents`,
        pathParameters: { projectId },
        ...claims(sub),
      });
      expect(JSON.parse(list.body)).toEqual([expect.objectContaining({ engine: 'native' })]);
    });

    it('snapshots every space setting a platform draft snapshots, and no plan', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const language = { tag: 'ko', englishName: 'Korean', nativeName: '한국어' };
      await g
        .V()
        .has('Project', 'id', projectId)
        .property(
          gremlin.process.cardinality.single,
          'conversation_language',
          JSON.stringify(language),
        )
        .property(
          gremlin.process.cardinality.single,
          'custom_mcp_servers',
          JSON.stringify({ docs: { type: 'http', url: 'https://docs.example/mcp' } }),
        )
        .next();
      const body = { title: 'Same', prompt: 'Build X', branch: 'aidlc/same' };

      const platform = metaOf(
        JSON.parse((await createIntent(sub, projectId, { ...body, scope: 'feature' })).body).id,
      );
      const native = metaOf(JSON.parse((await createNative(sub, projectId, body)).body).id);

      // What a native draft does not take over: the plan of the stage engine.
      // Every other attribute of the platform row must equal the native row's,
      // so a setting added to the platform snapshot cannot miss the native one
      // unnoticed.
      const planOnly = {
        workflowId: null,
        workflowVersion: null,
        aidlcRepoRef: null,
        methodologyPins: null,
        scope: null,
        stageSkipping: null,
      };
      // Differ per intent by construction: keys, ids and timestamps.
      const perIntent = /^(pk|sk|GSI\d(PK|SK)|executionId|intentId|startedAt|updatedAt)$/;
      const nativeOnly = ['engine', 'primaryRepo'];
      for (const [field, value] of Object.entries(platform)) {
        if (perIntent.test(field) || field in planOnly) continue;
        expect(native[field], field).toEqual(value);
      }
      expect(native).toMatchObject(planOnly);
      expect(
        Object.keys(native)
          .filter((field) => !(field in platform))
          .toSorted(),
      ).toEqual(nativeOnly);
      expect(native.conversationLanguage).toEqual(language);
      expect(native.mcpServersByTier.project).toHaveProperty('docs');
      expect(native.cliModels).toEqual({ claude: 'us.anthropic.claude-opus-4-8' });
      expect(native.environment).toBeTruthy();
    });

    it('snapshots the PR strategy the space resolves', async () => {
      ssmMock
        .on(GetParameterCommand, { Name: '/collab/dev/pr-strategy' })
        .resolves({ Parameter: { Value: 'pr-per-unit' } });
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      // Inherit the platform strategy.
      await g
        .V()
        .has('Project', 'id', projectId)
        .property(gremlin.process.cardinality.single, 'pr_strategy', 'default')
        .next();

      const res = await createNative(sub, projectId);

      expect(res.statusCode).toBe(201);
      const intent = JSON.parse(res.body);
      expect(intent).toMatchObject({ engine: 'native', prStrategy: 'pr-per-unit' });
      expect(metaOf(intent.id).prStrategy).toBe('pr-per-unit');
    });

    it('snapshots the lane sync policy the space resolves', async () => {
      ssmMock
        .on(GetParameterCommand, { Name: '/collab/dev/lane-sync-policy' })
        .resolves({ Parameter: { Value: 'before-stage' } });
      const sub = `u-${randomUUID()}`;
      // A space without the property inherits the platform value.
      const inheriting = await seedV2Project(sub);
      // A space with a value of its own keeps it.
      const explicit = await seedV2Project(sub);
      await g
        .V()
        .has('Project', 'id', explicit)
        .property(gremlin.process.cardinality.single, 'lane_sync_policy', 'none')
        .next();

      const inherited = JSON.parse((await createNative(sub, inheriting)).body);
      const own = JSON.parse((await createNative(sub, explicit)).body);

      expect(inherited).toMatchObject({ engine: 'native', laneSyncPolicy: 'before-stage' });
      expect(metaOf(inherited.id).laneSyncPolicy).toBe('before-stage');
      expect(metaOf(own.id).laneSyncPolicy).toBe('none');
    });

    it('refuses a PR strategy the space cannot honour, as a platform create does', async () => {
      ssmMock
        .on(GetParameterCommand, { Name: '/collab/dev/pr-strategy' })
        .resolves({ Parameter: { Value: 'pr-per-unit' } });
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      // Inherit the platform strategy, with a CodeCommit repository: PR per
      // unit needs draft pull requests, which CodeCommit does not have.
      await g
        .V()
        .has('Project', 'id', projectId)
        .property(gremlin.process.cardinality.single, 'pr_strategy', 'default')
        .out('HAS_REPO')
        .property(gremlin.process.cardinality.single, 'provider', 'codecommit')
        .next();
      const platform = await createIntent(sub, projectId);
      const before = structuredClone([...procStore]);

      const res = await createNative(sub, projectId);

      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body)).toEqual(JSON.parse(platform.body));
      expect(JSON.parse(res.body).code).toBe('PR_STRATEGY_UNSUPPORTED');
      expect([...procStore]).toEqual(before);
    });

    it('refuses a native create in a space whose environment is not published', async () => {
      vi.stubEnv('ENVIRONMENT_REGISTRY_TABLE', 'environment-registry-test');
      try {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        await g
          .V()
          .has('Project', 'id', projectId)
          .property(gremlin.process.cardinality.single, 'environment_id', 'polyglot')
          .next();
        const before = structuredClone([...procStore]);

        const res = await createNative(sub, projectId);

        expect(res.statusCode).toBe(409);
        expect(JSON.parse(res.body).code).toBe('ENVIRONMENT_NOT_PUBLISHED');
        expect([...procStore]).toEqual(before);
      } finally {
        vi.stubEnv('ENVIRONMENT_REGISTRY_TABLE', undefined);
      }
    });

    it('creates a platform draft exactly as before when the request names no engine', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);

      const res = await createIntent(sub, projectId);

      expect(res.statusCode).toBe(201);
      const intent = JSON.parse(res.body);
      expect(intent).toMatchObject({
        workflowId: 'aidlc-v2',
        workflowVersion: 4,
        scope: 'feature',
      });
      expect(intent).not.toHaveProperty('engine');
      expect(intent).not.toHaveProperty('primaryRepo');
      expect(metaOf(intent.id)).not.toHaveProperty('engine');
      expect(metaOf(intent.id)).not.toHaveProperty('primaryRepo');
      // A platform create does not even read the flag.
      expect(flagReads()).toHaveLength(0);
    });

    it('treats an explicit null engine as a platform intent', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);

      const res = await createIntent(sub, projectId, {
        title: 'I',
        prompt: 'Build X',
        scope: 'feature',
        engine: null,
      });

      expect(res.statusCode).toBe(201);
      expect(JSON.parse(res.body)).not.toHaveProperty('engine');
    });

    it.each(['platform', 'Native', '', 7, true, ['native']])(
      'refuses the unknown engine %j and writes nothing',
      async (engine) => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        const before = structuredClone([...procStore]);

        const res = await createIntent(sub, projectId, { title: 'I', prompt: 'Build X', engine });

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body).code).toBe('engine_invalid');
        expect([...procStore]).toEqual(before);
      },
    );

    it.each(PLAN_INPUTS)('refuses the plan input %s and writes nothing', async (field, value) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const before = structuredClone([...procStore]);

      const res = await createNative(sub, projectId, { [field]: value });

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toMatchObject({
        code: 'native_input_not_supported',
        fields: [field],
      });
      expect([...procStore]).toEqual(before);
    });

    it('refuses a plan input that is null, on create and on save', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);

      const created = await createNative(sub, projectId, { methodologyReleaseId: null });
      expect(created.statusCode).toBe(400);
      expect(JSON.parse(created.body).fields).toEqual(['methodologyReleaseId']);

      const { id } = JSON.parse((await createNative(sub, projectId)).body);
      const before = structuredClone(metaOf(id));
      const saved = await patchDraft(sub, projectId, id, { title: 'Renamed', skipStageIds: null });
      expect(saved.statusCode).toBe(400);
      expect(JSON.parse(saved.body).fields).toEqual(['skipStageIds']);
      expect(metaOf(id)).toEqual(before);
    });

    it('needs a title or a prompt, like a platform draft', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);

      const res = await createIntent(sub, projectId, { engine: 'native' });

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe('title or prompt is required');
    });

    it('records the tracker issue a native draft was created from', async () => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const bindingId = await seedTrackerBinding(projectId);

      const res = await createNative(sub, projectId, {
        source: { bindingId, resourceType: 'issue', resourceId: '42' },
      });

      expect(res.statusCode).toBe(201);
      expect(JSON.parse(res.body).source).toMatchObject({
        bindingId,
        provider: 'github-issues',
        resourceId: '42',
      });
    });

    describe('repositories', () => {
      it('takes every repository of the space, with the chosen primary first', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        await addRepo(projectId, 'owner/lib');
        await addRepo(projectId, 'owner/docs');

        const res = await createNative(sub, projectId, {
          primaryRepo: 'owner/lib',
          baseBranches: { 'owner/lib': 'develop', 'owner/docs': 'main' },
        });

        expect(res.statusCode).toBe(201);
        const intent = JSON.parse(res.body);
        expect(intent.primaryRepo).toBe('owner/lib');
        expect(intent.repos).toEqual(['owner/lib', 'owner/repo', 'owner/docs']);
        expect(intent.baseBranches).toEqual({ 'owner/lib': 'develop', 'owner/docs': 'main' });
        expect(metaOf(intent.id)).toMatchObject({
          primaryRepo: 'owner/lib',
          repos: ['owner/lib', 'owner/repo', 'owner/docs'],
        });
      });

      it('requires primaryRepo when the space has several repositories', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        await addRepo(projectId, 'owner/lib');
        const before = structuredClone([...procStore]);

        const res = await createNative(sub, projectId);

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body)).toMatchObject({
          code: 'primary_repo_required',
          repos: ['owner/repo', 'owner/lib'],
        });
        expect([...procStore]).toEqual(before);
      });

      it.each(['owner/elsewhere', '', 7, ['owner/repo'], { url: 'owner/repo' }])(
        'refuses the primaryRepo %j, which is not a repository of the space',
        async (primaryRepo) => {
          const sub = `u-${randomUUID()}`;
          const projectId = await seedV2Project(sub);
          const before = structuredClone([...procStore]);

          const res = await createNative(sub, projectId, { primaryRepo });

          expect(res.statusCode).toBe(400);
          expect(JSON.parse(res.body).code).toBe('primary_repo_invalid');
          expect([...procStore]).toEqual(before);
        },
      );

      it('refuses a base branch for a repository that is not on the space', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);

        const res = await createNative(sub, projectId, {
          baseBranches: { 'owner/elsewhere': 'main' },
        });

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body).error).toContain('owner/elsewhere');
      });

      it.each([
        ['an option-shaped name', { branch: '--detach' }],
        ['a unit-lane separator', { branch: 'feature--s1-unit-auth' }],
        ['a full ref spelling', { branch: 'refs/heads/main' }],
        ['an option-shaped base', { baseBranch: '-f' }],
        ['a blank base', { baseBranch: '   ' }],
        ['a non-string base', { baseBranch: ['main'] }],
        ['an option-shaped per-repo base', { baseBranches: { 'owner/repo': '--detach' } }],
      ])('refuses %s before writing the intent', async (_label, override) => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        const before = structuredClone([...procStore]);

        const res = await createNative(sub, projectId, override);

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body).error).toMatch(/not a valid branch name/);
        expect([...procStore]).toEqual(before);
      });

      it('accepts a git-valid base outside the working-branch charset', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);

        const res = await createNative(sub, projectId, {
          baseBranch: 'feature/#42-login',
          baseBranches: { 'owner/repo': 'release+1.2' },
        });

        expect(res.statusCode).toBe(201);
        const intent = JSON.parse(res.body);
        expect(intent.baseBranch).toBe('feature/#42-login');
        expect(intent.baseBranches).toEqual({ 'owner/repo': 'release+1.2' });
      });

      it('trims the single baseBranch and the per-repo map alike', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);

        const res = await createNative(sub, projectId, {
          baseBranch: ' main ',
          baseBranches: { 'owner/repo': ' develop ' },
        });

        expect(res.statusCode).toBe(201);
        const intent = JSON.parse(res.body);
        expect(intent.baseBranch).toBe('main');
        expect(intent.baseBranches).toEqual({ 'owner/repo': 'develop' });
      });

      it('refuses a space without a repository', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        await g.V().has('Project', 'id', projectId).outE('HAS_REPO').drop().next();

        const res = await createNative(sub, projectId);

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body).code).toBe('native_repository_required');
      });
    });

    describe('draft routes', () => {
      it.each(['platform', 'native'])(
        'uploads, lists and deletes an attachment on a %s draft',
        async (kind) => {
          const sub = `u-${randomUUID()}`;
          const projectId = await seedV2Project(sub);
          const created =
            kind === 'native'
              ? await createNative(sub, projectId)
              : await createIntent(sub, projectId);
          const { id: intentId } = JSON.parse(created.body);

          const uploaded = await request(sub, projectId, intentId, 'POST', '/attachments/upload', {
            body: JSON.stringify({
              attachments: [{ filename: 'notes.md', mimeType: 'text/markdown', size: 42 }],
            }),
          });
          expect(uploaded.statusCode).toBe(200);
          const [upload] = JSON.parse(uploaded.body).uploads;
          expect(upload.s3Key).toBe(
            `intent-attachments/staging/${intentId}/${upload.attachmentId}.md`,
          );

          // S3 reports the browser's upload; the reservation becomes an attachment.
          s3Mock.on(HeadObjectCommand).resolves({
            ContentType: 'text/markdown',
            ContentLength: 42,
            VersionId: 'staged',
          });
          s3Mock.on(CopyObjectCommand).resolves({ VersionId: 'committed' });
          s3Mock.on(DeleteObjectCommand).resolves({});
          await expect(
            handler({
              source: 'aws.s3',
              detail: {
                bucket: { name: 'artifacts-test' },
                object: { key: upload.s3Key, 'version-id': 'staged' },
              },
            }),
          ).resolves.toEqual({ ok: true });

          const listed = await request(sub, projectId, intentId, 'GET', '/attachments');
          expect(listed.statusCode).toBe(200);
          const { attachments, attachmentRevision } = JSON.parse(listed.body);
          expect(attachments).toEqual([
            expect.objectContaining({ attachmentId: upload.attachmentId, filename: 'notes.md' }),
          ]);

          const removed = await request(
            sub,
            projectId,
            intentId,
            'DELETE',
            `/attachments/${upload.attachmentId}`,
            { queryStringParameters: { attachmentRevision: String(attachmentRevision) } },
          );
          expect(removed.statusCode).toBe(200);
          expect(JSON.parse(removed.body).attachments).toEqual([]);
          expect(metaOf(intentId).attachments).toEqual([]);
        },
      );

      it('lists the tracker attachments of a native draft created from an issue', async () => {
        vi.stubEnv('TRACKERS_FUNCTION', 'trackers-test');
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        const bindingId = await seedTrackerBinding(projectId);
        const { id } = JSON.parse(
          (await createNative(sub, projectId, { source: { bindingId, resourceId: '42' } })).body,
        );
        lambdaMock.on(InvokeCommand, { FunctionName: 'trackers-test' }).resolves({
          Payload: Buffer.from(JSON.stringify({ attachments: [] })),
        });

        const res = await request(sub, projectId, id, 'GET', '/attachments/import');

        expect(res.statusCode).toBe(200);
        const [call] = lambdaMock
          .commandCalls(InvokeCommand)
          .filter((entry) => entry.args[0].input.FunctionName === 'trackers-test');
        expect(JSON.parse(Buffer.from(call.args[0].input.Payload).toString())).toMatchObject({
          action: 'issue-attachments',
          projectId,
          bindingId,
          resourceId: '42',
        });
      });

      it('saves the title, the prompt and the conversation language of a native draft', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        const { id } = JSON.parse((await createNative(sub, projectId)).body);

        const res = await patchDraft(sub, projectId, id, {
          title: 'Renamed',
          prompt: 'Build Y',
          conversationLanguage: 'ko',
        });

        expect(res.statusCode).toBe(200);
        expect(JSON.parse(res.body)).toMatchObject({
          engine: 'native',
          title: 'Renamed',
          prompt: 'Build Y',
          conversationLanguage: { tag: 'ko' },
        });
        expect(metaOf(id)).toMatchObject({ engine: 'native', title: 'Renamed', prompt: 'Build Y' });
      });

      it('saves the model of a native draft, CLI by CLI, and records who changed it', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        const created = JSON.parse((await createNative(sub, projectId)).body);
        const { id } = created;
        // The draft starts with the models it snapshotted from the space.
        expect(created.cliModels).toEqual({ claude: 'us.anthropic.claude-opus-4-8' });

        const set = await patchDraft(sub, projectId, id, {
          cliModels: { claude: ' us.anthropic.claude-sonnet-4-6 ' },
        });
        expect(set.statusCode).toBe(200);
        expect(JSON.parse(set.body).cliModels).toEqual({
          claude: 'us.anthropic.claude-sonnet-4-6',
        });

        // A CLI the body does not name keeps its model.
        const other = await patchDraft(sub, projectId, id, {
          cliModels: { codex: 'openai.gpt-5.5' },
        });
        expect(other.statusCode).toBe(200);
        expect(metaOf(id).cliModels).toEqual({
          claude: 'us.anthropic.claude-sonnet-4-6',
          codex: 'openai.gpt-5.5',
        });

        // The value the draft already has is no change: nothing to write.
        const same = await patchDraft(sub, projectId, id, {
          cliModels: { claude: 'us.anthropic.claude-sonnet-4-6' },
        });
        expect(same.statusCode).toBe(400);
        expect(JSON.parse(same.body).error).toBe('Nothing to update');

        // null and '' remove a model. A draft left without any stores null,
        // as a create in a space without models does.
        const cleared = await patchDraft(sub, projectId, id, {
          title: 'Renamed',
          cliModels: { claude: null, codex: '' },
        });
        expect(cleared.statusCode).toBe(200);
        expect(JSON.parse(cleared.body)).toMatchObject({ title: 'Renamed', cliModels: null });
        expect(metaOf(id).cliModels).toBeNull();

        const events = [...procStore.values()].filter(
          (row) => row.pk === `EXEC#${id}` && row.eventType === 'v2.intent.settings.changed',
        );
        expect(events.map((row) => row.summary)).toEqual([
          'Model for claude set to us.anthropic.claude-sonnet-4-6 for this intent',
          'Model for codex set to openai.gpt-5.5 for this intent',
          'Model for claude removed for this intent (was us.anthropic.claude-sonnet-4-6)',
          'Model for codex removed for this intent (was openai.gpt-5.5)',
        ]);
        // The actor is the member's display name, which the test claims derive
        // from the email.
        expect(new Set(events.map((row) => row.actor))).toEqual(new Set([`${sub}@x`]));
      });

      // A replica that has not seen the last save must not be what a model
      // change is merged into, or compared with: the draft revision the save
      // is checked against is read consistently, so it would not catch the
      // stale models.
      it('merges a model change into the current models, not into a lagging read', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        const { id } = JSON.parse((await createNative(sub, projectId)).body);
        const metaKey = keyOf(`EXEC#${id}`, 'META');
        const lagging = structuredClone(metaOf(id));
        const saved = await patchDraft(sub, projectId, id, {
          cliModels: { claude: 'us.anthropic.claude-sonnet-4-6', codex: 'openai.gpt-5.5' },
        });
        expect(saved.statusCode).toBe(200);
        ddbMock.on(GetCommand, { Key: { pk: `EXEC#${id}`, sk: 'META' } }).callsFake((input) => {
          const current = procStore.get(metaKey);
          if (input.ConsistentRead) return { Item: { ...current } };
          // The replica still shows the first Claude Code model and no Codex one.
          return { Item: { ...lagging, draftRevision: current.draftRevision } };
        });

        const res = await patchDraft(sub, projectId, id, {
          cliModels: { claude: 'us.anthropic.claude-opus-4-8' },
        });

        // Not "nothing to update", and the Codex model is still there.
        expect(res.statusCode).toBe(200);
        expect(metaOf(id).cliModels).toEqual({
          claude: 'us.anthropic.claude-opus-4-8',
          codex: 'openai.gpt-5.5',
        });
      });

      it.each([
        ["a model id in another CLI's format", { claude: 'amazon-bedrock/us.anthropic.claude' }],
        ['a CLI that does not exist', { cursor: 'gpt' }],
        ['a model that is not a string', { claude: 7 }],
        ['a list', ['us.anthropic.claude-sonnet-4-6']],
        ['null', null],
        ['a string', '{"claude":"us.anthropic.claude-sonnet-4-6"}'],
      ])('refuses %s as the model of a native draft and writes nothing', async (_label, value) => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        const { id } = JSON.parse((await createNative(sub, projectId)).body);
        const before = structuredClone(metaOf(id));

        const res = await patchDraft(sub, projectId, id, { title: 'Renamed', cliModels: value });

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body)).toMatchObject({
          error: 'Invalid cliModels configuration',
          issues: [expect.objectContaining({ message: expect.any(String) })],
        });
        expect(metaOf(id)).toEqual(before);
      });

      it('leaves the models of a platform draft alone, as before', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        const { id } = JSON.parse((await createIntent(sub, projectId)).body);
        const models = structuredClone(metaOf(id).cliModels);

        const res = await patchDraft(sub, projectId, id, {
          title: 'Renamed',
          cliModels: { claude: 'us.anthropic.claude-sonnet-4-6' },
        });

        expect(res.statusCode).toBe(200);
        expect(metaOf(id)).toMatchObject({ title: 'Renamed', cliModels: models });
        // The field alone is still an empty request for a platform draft.
        const alone = await patchDraft(sub, projectId, id, { cliModels: { claude: null } });
        expect(alone.statusCode).toBe(400);
        expect(JSON.parse(alone.body).error).toBe('Nothing to update');
        expect(metaOf(id).cliModels).toEqual(models);
      });

      it.each(PLAN_INPUTS)(
        'refuses to save the plan input %s on a native draft',
        async (field, value) => {
          const sub = `u-${randomUUID()}`;
          const projectId = await seedV2Project(sub);
          const { id } = JSON.parse((await createNative(sub, projectId)).body);
          const before = structuredClone(metaOf(id));

          const res = await patchDraft(sub, projectId, id, { title: 'Renamed', [field]: value });

          expect(res.statusCode).toBe(400);
          expect(JSON.parse(res.body)).toMatchObject({
            code: 'native_input_not_supported',
            fields: [field],
          });
          expect(metaOf(id)).toEqual(before);
        },
      );

      it.each(['platform', 'native'])(
        'refuses to change the engine of a %s draft',
        async (kind) => {
          const sub = `u-${randomUUID()}`;
          const projectId = await seedV2Project(sub);
          const created =
            kind === 'native'
              ? await createNative(sub, projectId)
              : await createIntent(sub, projectId);
          const { id } = JSON.parse(created.body);
          const before = structuredClone(metaOf(id));

          for (const engine of ['native', 'platform', null]) {
            const res = await patchDraft(sub, projectId, id, { title: 'Renamed', engine });
            expect(res.statusCode).toBe(400);
            expect(JSON.parse(res.body).code).toBe('engine_immutable');
          }
          expect(metaOf(id)).toEqual(before);
        },
      );

      it('deletes a native draft', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        const { id } = JSON.parse((await createNative(sub, projectId)).body);

        const res = await request(sub, projectId, id, 'DELETE');

        expect(res.statusCode).toBe(204);
        expect(metaOf(id)).toBeUndefined();
        expect((await request(sub, projectId, id, 'GET')).statusCode).toBe(404);
      });

      it('refuses to compose a native draft, in every mode, before the composer runs', async () => {
        process.env.AGENTCORE_RUNTIME_ARN = 'arn:aws:bedrock-agentcore:eu:1:runtime/x';
        try {
          agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
            response: { transformToString: async () => JSON.stringify({ ok: true }) },
          });
          const sub = `u-${randomUUID()}`;
          const projectId = await seedV2Project(sub);
          const compose = (intentId, body = {}) =>
            request(sub, projectId, intentId, 'POST', '/compose', {
              body: JSON.stringify({ agentCli: 'kiro', ...body }),
            });
          const composeRows = (intentId) =>
            [...procStore.values()].filter(
              (row) => row.pk === `EXEC#${intentId}` && String(row.sk).startsWith('COMPOSE#'),
            );
          const composerCalls = () => agentcoreMock.commandCalls(InvokeAgentRuntimeCommand);

          // The same request on a platform draft reaches the composer.
          const platform = JSON.parse((await createIntent(sub, projectId)).body);
          expect((await compose(platform.id)).statusCode).toBe(202);
          expect(composeRows(platform.id)).toHaveLength(1);
          expect(composerCalls()).toHaveLength(1);

          const { id } = JSON.parse((await createNative(sub, projectId)).body);
          const before = structuredClone(metaOf(id));
          for (const body of [
            {},
            { instructions: 'Skip the design stages' },
            { reportKey: `compose-reports/${id}/report.json` },
            { mode: 'inflight' },
          ]) {
            const res = await compose(id, body);
            expect(res.statusCode).toBe(409);
            expect(JSON.parse(res.body).code).toBe('not_supported_for_native');
          }
          expect(metaOf(id)).toEqual(before);
          expect(composeRows(id)).toHaveLength(0);
          expect(composerCalls()).toHaveLength(1);
        } finally {
          delete process.env.AGENTCORE_RUNTIME_ARN;
        }
      });
    });

    // A native draft starts once. The orchestrator loop then prepares its
    // workspace and runs turns of the coding CLI; none of that is here.
    describe('start', () => {
      const RUNTIME = {
        runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/native',
        runtimeEndpoint: 'revision_r_3',
      };
      const FORK = { provider: 'github', repository: 'acme/aidlc-fork' };
      const PUBLIC = { repository: 'https://example.com/acme/public', ref: '' };
      // A setting of the space as the space settings store it.
      const SETTING = { id: 'aidlc', settings: { ...FORK, ref: 'v3', plugins: [PUBLIC] } };
      const start = (sub, projectId, intentId, body = { agentCli: 'claude' }) =>
        request(sub, projectId, intentId, 'POST', '/start', { body: JSON.stringify(body) });
      // What the runtime answers to `capabilities`.
      const runtimeAnswers = (answer) =>
        agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
          response: { transformToString: async () => JSON.stringify(answer) },
        });
      const runtimeCalls = () =>
        agentcoreMock.commandCalls(InvokeAgentRuntimeCommand).map((call) => call.args[0].input);
      // A native draft in a space with a runtime of its own.
      const seedDraft = async (over = {}) => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        const { id } = JSON.parse((await createNative(sub, projectId, over)).body);
        setStatus(id, { environment: RUNTIME });
        return { sub, projectId, id };
      };
      const saveMethodology = (projectId, stored) =>
        g
          .V()
          .has('Project', 'id', projectId)
          .property(gremlin.process.cardinality.single, 'native_methodology', stored)
          .next();
      const lambdaAnswer = (body, more = {}) => ({
        StatusCode: 200,
        Payload: Buffer.from(JSON.stringify(body)),
        ...more,
      });
      // The source-control service, answering for the connections of SETTING.
      const connectionsAre = (...connections) => {
        const asked = [];
        methodologyStatusHandler = (payload) => {
          asked.push(payload);
          return lambdaAnswer({ ok: true, connections });
        };
        return asked;
      };
      const connection = (fields = {}) => ({
        ...FORK,
        authType: 'github-app',
        status: 'active',
        invalidReason: null,
        verifiedAt: '2026-12-03T10:00:00.000Z',
        ...fields,
      });
      // A refusal writes nothing and hands nothing to the orchestrator.
      const expectRefused = (res, statusCode, code) => {
        expect(JSON.parse(res.body).code, res.body).toBe(code);
        expect(res.statusCode).toBe(statusCode);
        expect(orchestratorInvokes()).toHaveLength(0);
      };

      it('captures what the turns run with and hands the intent to the orchestrator once', async () => {
        const { sub, projectId, id } = await seedDraft();
        const asked = connectionsAre();

        const res = await start(sub, projectId, id);

        expect(res.statusCode).toBe(202);
        expect(JSON.parse(res.body)).toMatchObject({
          id,
          engine: 'native',
          status: 'CREATED',
          agentCli: 'claude',
          credentialSource: 'platform',
        });
        const meta = metaOf(id);
        expect(meta).toMatchObject({
          engine: 'native',
          status: 'CREATED',
          agentCli: 'claude',
          credentialBinding: { provider: 'bedrock', source: 'platform' },
          agentSandbox: { enabled: false, version: null },
          mcpServersByTier: { global: {}, project: {} },
          // A space that set nothing: the default methodology with its default settings.
          nativeMethodology: { id: 'aidlc', settings: null },
          startedBy: sub,
          failureReason: null,
          failure: null,
        });
        const invokes = orchestratorInvokes().map((call) => call.args[0].input);
        expect(invokes).toHaveLength(1);
        expect(invokes[0].InvocationType).toBe('Event');
        expect(invokes[0].DurableExecutionName).toMatch(new RegExp(`^intent-${id}-[0-9a-f]{16}$`));
        expect(meta.durableExecutionName).toBe(invokes[0].DurableExecutionName);
        // The launch names itself to its loop: the durable execution on the
        // row, which is the one the invocation is made under.
        expect(JSON.parse(Buffer.from(invokes[0].Payload).toString())).toEqual({
          action: 'start',
          intentId: id,
          executionId: id,
          durableExecutionName: meta.durableExecutionName,
        });
        // Without a sandbox policy a start asks the runtime nothing.
        expect(runtimeCalls()).toEqual([]);
        // The default methodology names no repository of a provider.
        expect(asked).toEqual([]);

        // It starts once.
        const again = await start(sub, projectId, id);
        expect(again.statusCode).toBe(409);
        expect(JSON.parse(again.body).code).toBe('native_restart_unavailable');
        expect(orchestratorInvokes()).toHaveLength(1);
        expect(runtimeCalls()).toEqual([]);
      });

      it('captures the methodology the space saved, once its repositories are connected', async () => {
        const { sub, projectId, id } = await seedDraft();
        await saveMethodology(projectId, JSON.stringify(SETTING));
        const asked = connectionsAre(connection());

        const res = await start(sub, projectId, id);

        expect(res.statusCode).toBe(202);
        expect(metaOf(id).nativeMethodology).toEqual(SETTING);
        // One question, for the setting as it is captured.
        expect(asked).toEqual([{ action: 'methodology-status', projectId, setting: SETTING }]);
        expect(orchestratorInvokes()).toHaveLength(1);

        // The intent keeps what it captured when the space changes its setting.
        await saveMethodology(projectId, '');
        expect(metaOf(id).nativeMethodology).toEqual(SETTING);
      });

      it('captures the sandbox policy that is switched on, once the runtime enforces it', async () => {
        const { sub, projectId, id } = await seedDraft();
        const settings = {
          network: { strictAllowlist: true, allowedDomains: ['example.com'], deniedDomains: [] },
          filesystem: { disabled: true, allowWrite: [], denyRead: [], denyWrite: [] },
        };
        procStore.set(keyOf('SETTINGS#SANDBOX', 'CURRENT'), {
          enabled: true,
          applied: { version: 9, settings },
        });
        const before = structuredClone(metaOf(id));

        // A runtime that does not enforce a sandbox.
        runtimeAnswers({ ok: true });
        const refused = await start(sub, projectId, id);
        expectRefused(refused, 409, 'AGENT_SANDBOX_RUNTIME_UNSUPPORTED');
        expect(metaOf(id)).toEqual(before);

        runtimeAnswers({ ok: true, sandboxEnforcement: true });
        expect((await start(sub, projectId, id)).statusCode).toBe(202);
        expect(metaOf(id).agentSandbox).toEqual({ enabled: true, version: 9, settings });
      });

      it.each(['CREATED', 'RUNNING', 'WAITING', 'SUCCEEDED', 'CANCELLED'])(
        'refuses an intent that is %s, before it reads the flag',
        async (status) => {
          const { sub, projectId, id } = await seedDraft();
          setStatus(id, { status });
          const before = structuredClone(metaOf(id));
          const reads = flagReads().length;

          const res = await start(sub, projectId, id);

          expectRefused(res, 409, 'native_restart_unavailable');
          expect(JSON.parse(res.body).error).toBe(`Intent is ${status}, cannot start`);
          expect(metaOf(id)).toEqual(before);
          expect(flagReads()).toHaveLength(reads);
          expect(agentcoreMock.calls()).toHaveLength(0);
        },
      );

      it('refuses a draft that is not complete, as a platform draft', async () => {
        const { sub, projectId, id } = await seedDraft();
        setStatus(id, {
          pendingAttachmentUploads: [
            { attachmentId: 'a1', expiresAt: new Date(Date.now() + 60_000).toISOString() },
          ],
        });
        let before = structuredClone(metaOf(id));
        const uploading = await start(sub, projectId, id);
        expect(uploading.statusCode).toBe(409);
        expect(JSON.parse(uploading.body).error).toMatch(/uploads are still being processed/);
        expect(metaOf(id)).toEqual(before);

        setStatus(id, { pendingAttachmentUploads: [], prompt: null });
        before = structuredClone(metaOf(id));
        const promptless = await start(sub, projectId, id);
        expect(promptless.statusCode).toBe(400);
        expect(JSON.parse(promptless.body).error).toMatch(/no prompt/);
        expect(metaOf(id)).toEqual(before);
        expect(orchestratorInvokes()).toHaveLength(0);
        expect(agentcoreMock.calls()).toHaveLength(0);
      });

      it.each([
        ['composedGrid', { build: 'EXECUTE' }],
        ['skipStageIds', ['build']],
        ['skipStageIds', []],
        ['composedGrid', null],
      ])('refuses the plan input %s of a platform start', async (field, value) => {
        const { sub, projectId, id } = await seedDraft();
        const before = structuredClone(metaOf(id));

        const res = await start(sub, projectId, id, { agentCli: 'claude', [field]: value });

        expectRefused(res, 400, 'native_input_not_supported');
        expect(JSON.parse(res.body).fields).toEqual([field]);
        expect(metaOf(id)).toEqual(before);
        expect(agentcoreMock.calls()).toHaveLength(0);
      });

      it.each([
        ['no CLI', {}, 'agent_cli_required'],
        ['a blank CLI', { agentCli: '  ' }, 'agent_cli_required'],
        ['a CLI that is not a string', { agentCli: ['claude'] }, 'agent_cli_required'],
        ['a body that is no object', null, 'agent_cli_required'],
        ['a CLI a native turn does not run', { agentCli: 'kiro' }, 'native_cli_unsupported'],
        ['a CLI the platform does not know', { agentCli: 'cursor' }, 'native_cli_unsupported'],
      ])('refuses a start with %s', async (_label, body, code) => {
        const { sub, projectId, id } = await seedDraft();
        const before = structuredClone(metaOf(id));

        const res = await start(sub, projectId, id, body);

        expectRefused(res, 400, code);
        if (code === 'native_cli_unsupported') {
          expect(JSON.parse(res.body).error).toBe(
            `A native intent does not run the CLI "${body.agentCli}"`,
          );
        }
        expect(metaOf(id)).toEqual(before);
        expect(agentcoreMock.calls()).toHaveLength(0);
      });

      it('refuses a CLI the Admin disabled, where a platform start refuses it', async () => {
        const { sub, projectId, id } = await seedDraft();
        ssmMock
          .on(GetParameterCommand, { Name: '/collab/dev/disabled-clis' })
          .resolves({ Parameter: { Value: '["claude"]' } });
        const before = structuredClone(metaOf(id));

        const res = await start(sub, projectId, id);

        expectRefused(res, 400, 'agent_cli_disabled');
        expect(metaOf(id)).toEqual(before);
        expect(agentcoreMock.calls()).toHaveLength(0);
      });

      it('refuses a start without a credential for the CLI', async () => {
        const { sub, projectId, id } = await seedDraft();
        credentialMetadataHandler = () => ({ ok: true, bindings: {} });
        const before = structuredClone(metaOf(id));

        const res = await start(sub, projectId, id);

        expectRefused(res, 409, 'agent_credential_required');
        expect(metaOf(id)).toEqual(before);
        expect(agentcoreMock.calls()).toHaveLength(0);
      });

      it.each([
        ['is no JSON', '{"id":"aidlc","settings":{"repository":"acme/secret-fork"'],
        ['names a methodology the platform does not know', JSON.stringify({ id: 'other' })],
        [
          'no longer passes the rules',
          JSON.stringify({ id: 'aidlc', settings: { repository: 'http://example.com/acme/x' } }),
        ],
      ])(
        'refuses a space whose stored setting %s, and starts nothing on the default',
        async (_label, stored) => {
          const { sub, projectId, id } = await seedDraft();
          await saveMethodology(projectId, stored);
          const asked = connectionsAre();
          const before = structuredClone(metaOf(id));

          const res = await start(sub, projectId, id);

          expectRefused(res, 409, 'native_methodology_setting_invalid');
          // Nothing of the stored value comes back.
          expect(res.body).not.toMatch(/acme|example\.com|other/);
          expect(metaOf(id)).toEqual(before);
          expect(asked).toEqual([]);
          expect(agentcoreMock.calls()).toHaveLength(0);
        },
      );

      it('refuses while a repository of the space is not ready, as a platform start', async () => {
        const { sub, projectId, id } = await seedDraft();
        await saveMethodology(projectId, JSON.stringify(SETTING));
        const asked = connectionsAre(connection());
        sourceControlValidationResponse = {
          ready: false,
          repositories: [
            {
              provider: 'github',
              repo: 'owner/repo',
              authType: null,
              ready: false,
              code: 'UNBOUND',
            },
          ],
        };
        const before = structuredClone(metaOf(id));

        const res = await start(sub, projectId, id);

        expectRefused(res, 409, 'SOURCE_CONTROL_NOT_READY');
        expect(JSON.parse(res.body).repositories).toEqual([
          expect.objectContaining({ repo: 'owner/repo', code: 'UNBOUND' }),
        ]);
        expect(metaOf(id)).toEqual(before);
        // The repositories of the space come first.
        expect(asked).toEqual([]);
        expect(agentcoreMock.calls()).toHaveLength(0);
      });

      it.each([
        [
          'has no connection',
          {
            authType: null,
            status: 'unbound',
            invalidReason: 'binding_required',
            verifiedAt: null,
          },
          'binding_required',
          'The space has no connection for this repository.',
        ],
        [
          'has a connection whose member left the space',
          { authType: 'github-oauth', status: 'invalid', invalidReason: 'delegator_removed' },
          'delegator_removed',
          'The member whose identity the connection used has left the space.',
        ],
        [
          'has a connection that is not valid for a reason without words of its own',
          { status: 'invalid', invalidReason: 'provider_forbidden' },
          'provider_forbidden',
          'The repository could not be read through this connection. It may not exist, or the connection may not reach it.',
        ],
        [
          'has a connection that is not valid and gives no reason',
          { status: 'invalid', invalidReason: null },
          'credential_invalid',
          'The repository could not be read through this connection. It may not exist, or the connection may not reach it.',
        ],
      ])(
        'refuses while a repository of the methodology %s',
        async (_label, fields, code, message) => {
          const { sub, projectId, id } = await seedDraft();
          await saveMethodology(projectId, JSON.stringify(SETTING));
          connectionsAre(connection(fields));
          const before = structuredClone(metaOf(id));

          const res = await start(sub, projectId, id);

          expectRefused(res, 409, 'native_methodology_source_not_connected');
          expect(JSON.parse(res.body)).toEqual({
            error:
              'A repository of the methodology has no valid connection. An Owner has to save the methodology setting of the space again.',
            code: 'native_methodology_source_not_connected',
            // The field of the setting, a code and fixed words: no name of a repository.
            issues: [{ path: 'settings.repository', code, message }],
          });
          expect(res.body).not.toMatch(/acme|fork/i);
          expect(metaOf(id)).toEqual(before);
          expect(agentcoreMock.calls()).toHaveLength(0);
        },
      );

      it('names every repository of the methodology that is not connected', async () => {
        const { sub, projectId, id } = await seedDraft();
        const plugin = { provider: 'gitlab', repository: 'acme/rules' };
        const setting = {
          id: 'aidlc',
          settings: { ...FORK, ref: '', plugins: [PUBLIC, { ...plugin, ref: '' }] },
        };
        await saveMethodology(projectId, JSON.stringify(setting));
        connectionsAre(
          connection({ status: 'invalid', invalidReason: 'github_app_uninstalled' }),
          connection({
            ...plugin,
            authType: null,
            status: 'unbound',
            invalidReason: 'binding_required',
          }),
        );

        const res = await start(sub, projectId, id);

        expectRefused(res, 409, 'native_methodology_source_not_connected');
        expect(JSON.parse(res.body).issues.map(({ path, code }) => [path, code])).toEqual([
          ['settings.repository', 'github_app_uninstalled'],
          ['settings.plugins[1].repository', 'binding_required'],
        ]);
      });

      it.each([
        ['cannot be invoked', () => Promise.reject(new Error('ServiceException'))],
        [
          'fails',
          () => ({ StatusCode: 200, FunctionError: 'Unhandled', Payload: Buffer.from('{}') }),
        ],
        [
          'answers that it could not read',
          () => ({
            StatusCode: 200,
            Payload: Buffer.from(
              JSON.stringify({ ok: false, code: 'SOURCE_CONTROL_OPERATION_FAILED' }),
            ),
          }),
        ],
        [
          'answers without connections',
          () => ({ StatusCode: 200, Payload: Buffer.from(JSON.stringify({ ok: true })) }),
        ],
        [
          'answers that it failed, and names a connection all the same',
          () => ({
            StatusCode: 200,
            Payload: Buffer.from(
              JSON.stringify({
                ok: false,
                connections: [{ ...FORK, authType: 'github-app', status: 'active' }],
              }),
            ),
          }),
        ],
        [
          'answers for fewer repositories than the setting names',
          () => ({
            StatusCode: 200,
            Payload: Buffer.from(JSON.stringify({ ok: true, connections: [] })),
          }),
        ],
        [
          'does not know the question',
          () => ({
            StatusCode: 200,
            Payload: Buffer.from(JSON.stringify({ statusCode: 401, body: '{}' })),
          }),
        ],
      ])('refuses while the source-control service %s', async (_label, answer) => {
        const { sub, projectId, id } = await seedDraft();
        await saveMethodology(projectId, JSON.stringify(SETTING));
        methodologyStatusHandler = answer;
        const before = structuredClone(metaOf(id));

        const res = await start(sub, projectId, id);

        expectRefused(res, 503, 'native_methodology_connection_unavailable');
        expect(JSON.parse(res.body).error).toBe(
          'The connections of the methodology could not be checked',
        );
        expect(metaOf(id)).toEqual(before);
        expect(agentcoreMock.calls()).toHaveLength(0);
      });

      it('refuses MCP settings that cannot be launched, as a platform start', async () => {
        const { sub, projectId, id } = await seedDraft();
        await g
          .V()
          .has('Project', 'id', projectId)
          .property(
            gremlin.process.cardinality.single,
            'custom_mcp_servers',
            JSON.stringify({ tool: { type: 'http', url: 'http://legacy.example/mcp' } }),
          )
          .next();
        const before = structuredClone(metaOf(id));

        const res = await start(sub, projectId, id);

        expectRefused(res, 400, 'mcp_config_error');
        expect(metaOf(id)).toEqual(before);
        expect(agentcoreMock.calls()).toHaveLength(0);
      });

      // Only the runtime knows whether it has the workspace storage, and it
      // says so when the loop prepares the workspace: the intent then fails
      // with `native_storage_unavailable`. A start does not ask.
      it.each([
        ['reports no workspace storage', RUNTIME, { ok: true, nativeWorkspace: false }],
        [
          'is on the Instances compute type',
          { ...RUNTIME, capacityProviderArn: 'arn:aws:cp/1' },
          { ok: true },
        ],
      ])(
        'starts in a space whose runtime %s, without asking it',
        async (_label, environment, answer) => {
          const { sub, projectId, id } = await seedDraft();
          setStatus(id, { environment });
          runtimeAnswers(answer);

          const res = await start(sub, projectId, id);

          expect(res.statusCode).toBe(202);
          expect(metaOf(id).status).toBe('CREATED');
          expect(orchestratorInvokes()).toHaveLength(1);
          expect(runtimeCalls()).toEqual([]);
        },
      );

      it('fences a loop that began although the hand-off threw, so the draft stays a draft', async () => {
        const { sub, projectId, id } = await seedDraft();
        // The invoke fails for the caller, and the orchestrator took it all the
        // same: its loop has claimed the run by the time of the rollback.
        lambdaMock.on(InvokeCommand, { FunctionName: 'orchestrator-test' }).callsFakeOnce(() => {
          setStatus(id, { orchestratorRunId: 'run-early' });
          throw new Error('invoke timed out');
        });

        expect((await start(sub, projectId, id)).statusCode).toBe(500);

        // Every write of that loop is conditional on the id it claimed.
        expect(metaOf(id).status).toBe('DRAFT');
        expect(metaOf(id).orchestratorRunId).toBeNull();
      });

      it('goes back to a draft that follows its space when the orchestrator cannot be invoked', async () => {
        const { sub, projectId, id } = await seedDraft();
        await saveMethodology(projectId, JSON.stringify(SETTING));
        connectionsAre(connection());
        lambdaMock
          .on(InvokeCommand, { FunctionName: 'orchestrator-test' })
          .rejectsOnce(new Error('invoke failed'));

        const failed = await start(sub, projectId, id);

        expect(failed.statusCode).toBe(500);
        const meta = metaOf(id);
        expect(meta).toMatchObject({
          status: 'DRAFT',
          agentCli: null,
          credentialBinding: null,
          agentSandbox: null,
        });
        expect(meta).not.toHaveProperty('nativeMethodology');
        expect(JSON.parse((await request(sub, projectId, id, 'GET')).body).intent).toMatchObject({
          status: 'DRAFT',
          agentCli: null,
          credentialSource: null,
        });

        // The space changes its setting; the retry captures the new one.
        await saveMethodology(projectId, '');
        expect((await start(sub, projectId, id)).statusCode).toBe(202);
        expect(metaOf(id)).toMatchObject({
          status: 'CREATED',
          agentCli: 'claude',
          nativeMethodology: { id: 'aidlc', settings: null },
        });
        expect(orchestratorInvokes()).toHaveLength(2);
      });

      it('leaves the start of a platform draft as it was', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        await saveMethodology(projectId, '{not json');
        const { id } = JSON.parse((await createIntent(sub, projectId)).body);

        // No flag and no methodology: neither is asked.
        setNativeFlag('disabled');
        const res = await start(sub, projectId, id, { agentCli: 'kiro', skipStageIds: [] });

        expect(res.statusCode).toBe(202);
        expect(metaOf(id)).toMatchObject({ status: 'CREATED', agentCli: 'kiro' });
        expect(metaOf(id)).not.toHaveProperty('nativeMethodology');
        expect(agentcoreMock.calls()).toHaveLength(0);
        expect(orchestratorInvokes()).toHaveLength(1);
        // Its event names no launch: the stage engine claims as it did.
        const [invoke] = orchestratorInvokes().map((call) => call.args[0].input);
        expect(JSON.parse(Buffer.from(invoke.Payload).toString())).toStrictEqual({
          action: 'start',
          intentId: id,
          executionId: id,
        });
        expect(invoke.DurableExecutionName).toBe(metaOf(id).durableExecutionName);
      });

      // Resume: a member starts an intent again that failed, or that was
      // started and never picked up. The request brings nothing, and the
      // intent keeps what its first start captured; its methodology it keeps
      // from the install on, and follows its space until then.
      describe('of an intent that was started before (resume)', () => {
        const FAILED_AT = '2026-12-08T09:20:00.000Z';
        const FAILURE = {
          failureReason: 'cli_nonzero_exit: exit code 1',
          failure: { code: 'cli_nonzero_exit', message: 'exit code 1' },
        };
        // What the runtime recorded on the row while the run that failed
        // prepared the workspace and ran its turns.
        const RECORDS = {
          nativeWorkspace: {
            repos: [{ repo: 'owner/repo', startCommit: 'a'.repeat(40) }],
            preparedAt: '2026-12-08T09:01:00.000Z',
          },
          nativeInstall: {
            id: 'aidlc',
            version: '2.11.5',
            sources: [
              {
                repository: 'https://github.com/awslabs/aidlc-workflows',
                ref: 'v2.11.5',
                commit: 'b'.repeat(40),
              },
            ],
            installedAt: '2026-12-08T09:02:00.000Z',
          },
          nativeConversation: {
            cli: 'claude',
            sessionId: 'conversation-of-the-run-that-failed',
            usageTotals: {},
          },
          nativeBegun: true,
        };
        // What a resume keeps exactly as it was; the methodology from its
        // install on, which RECORDS holds.
        const KEPT = [
          'orchestratorRunId',
          'agentCli',
          'credentialBinding',
          'agentSandbox',
          'nativeMethodology',
          'nativeWorkspace',
          'nativeInstall',
          'nativeConversation',
          'nativeBegun',
        ];
        // The attributes a launch writes on a row that is not a draft.
        const LAUNCHED = [
          'durableExecutionName',
          'orchestratorExpiresAt',
          'orchestratorStartedAt',
          'status',
          'updatedAt',
        ];
        // The attributes that differ between two reads of the row. The index
        // projections follow the status, and are left out.
        const changedFields = (before, after) =>
          [...new Set([...Object.keys(before), ...Object.keys(after)])]
            .filter((field) => !/^GSI\d/.test(field))
            .filter((field) => !isDeepStrictEqual(before[field], after[field]))
            .toSorted();
        const member = async (projectId, role = 'member') => {
          const sub = `u-${randomUUID()}`;
          await seedMembership(projectId, sub, role);
          return sub;
        };
        const invoked = () =>
          orchestratorInvokes().map((call) => ({
            ...call.args[0].input,
            Payload: JSON.parse(Buffer.from(call.args[0].input.Payload).toString()),
          }));
        // A first start through the handler. `arrange` sets up the space
        // before it; the start itself is not what a test of a resume counts.
        const seedStarted = async ({ arrange = async () => {} } = {}) => {
          const seeded = await seedDraft();
          await arrange(seeded);
          const first = await start(seeded.sub, seeded.projectId, seeded.id);
          expect(first.statusCode, first.body).toBe(202);
          lambdaMock.resetHistory();
          agentcoreMock.resetHistory();
          return seeded;
        };
        // The row as the loop and the runtime leave it when a turn fails.
        // `without` names what that run had not recorded yet.
        const seedFailed = async ({ row = {}, without = [], arrange } = {}) => {
          const seeded = await seedStarted({ arrange });
          setStatus(seeded.id, {
            status: 'FAILED',
            orchestratorRunId: 'run-failed',
            orchestratorStartedAt: '2026-12-08T09:00:01.000Z',
            orchestratorExpiresAt: '2027-12-09T09:00:01.000Z',
            completedAt: FAILED_AT,
            updatedAt: FAILED_AT,
            ...FAILURE,
            ...RECORDS,
            ...row,
          });
          for (const field of without) delete metaOf(seeded.id)[field];
          return seeded;
        };
        const INSTALL_DUE = ['nativeInstall', 'nativeConversation', 'nativeBegun'];
        const unreachable = () => {
          const asked = [];
          methodologyStatusHandler = (payload) => {
            asked.push(payload);
            return Promise.reject(new Error('ServiceException'));
          };
          return asked;
        };
        const notConnected = (fields = {}) =>
          connectionsAre(
            connection({ status: 'invalid', invalidReason: 'provider_forbidden', ...fields }),
          );
        const repositoriesNotReady = () => {
          sourceControlValidationResponse = {
            ready: false,
            repositories: [
              {
                provider: 'github',
                repo: 'owner/repo',
                authType: null,
                ready: false,
                code: 'UNBOUND',
              },
            ],
          };
        };
        const MINUTE = 60 * 1000;
        const ago = (ms, from = Date.now()) => new Date(from - ms).toISOString();
        const expectBeingStarted = (res) => {
          expectRefused(res, 409, 'native_restart_unavailable');
          expect(JSON.parse(res.body).error).toBe('Intent is CREATED, cannot start');
        };
        const SANDBOX = {
          enabled: true,
          version: 9,
          settings: {
            network: { strictAllowlist: true, allowedDomains: ['example.com'], deniedDomains: [] },
            filesystem: { disabled: true, allowWrite: [], denyRead: [], denyWrite: [] },
          },
        };
        const mcpServers = (projectId, stored) =>
          g
            .V()
            .has('Project', 'id', projectId)
            .property(gremlin.process.cardinality.single, 'custom_mcp_servers', stored)
            .next();
        let grantRecorder = null;
        afterEach(() => {
          grantRecorder?.restore();
          grantRecorder = null;
        });
        // What stands against a start, in the order a start looks at it, which
        // is the same for a first start and for a resume. `arrange` puts one
        // of them in the way and `clear` takes it away again. The stored
        // setting of the space is looked at before the repositories of the
        // space; it cannot be invalid and name a repository at once, so it has
        // tests of its own.
        const OBSTACLES = [
          {
            name: 'an input that a native intent does not take',
            refusal: [400, 'native_input_not_supported'],
            arrange: () => ({ skipStageIds: [] }),
            clear: () => ({ skipStageIds: undefined }),
          },
          {
            name: 'a repository of the space that is not ready',
            refusal: [409, 'SOURCE_CONTROL_NOT_READY'],
            arrange: () => repositoriesNotReady(),
            clear: () => {
              sourceControlValidationResponse = { ready: true, repositories: [] };
            },
          },
          {
            name: 'a repository of the methodology without a valid connection',
            refusal: [409, 'native_methodology_source_not_connected'],
            arrange: async ({ projectId }) => {
              await saveMethodology(projectId, JSON.stringify(SETTING));
              notConnected();
            },
            clear: () => {
              connectionsAre(connection());
            },
          },
          {
            name: 'MCP settings that cannot be launched',
            refusal: [400, 'mcp_config_error'],
            // A first start reads the settings of the space. A resume keeps
            // the servers it captured, and reads the settings where those are
            // no longer valid.
            arrange: async ({ projectId, id }) => {
              const servers = { tool: { type: 'http', url: 'http://legacy.example/mcp' } };
              await mcpServers(projectId, JSON.stringify(servers));
              if (metaOf(id).status !== 'DRAFT') {
                setStatus(id, { mcpServersByTier: { global: {}, project: servers } });
              }
            },
            clear: async ({ projectId }) => {
              await mcpServers(projectId, '');
            },
          },
          {
            name: 'a sandbox policy that the runtime does not enforce',
            refusal: [409, 'AGENT_SANDBOX_RUNTIME_UNSUPPORTED'],
            // A first start reads the policy of the platform, and a resume
            // the one that the first start captured on the row.
            arrange: ({ id }) => {
              procStore.set(keyOf('SETTINGS#SANDBOX', 'CURRENT'), {
                enabled: true,
                applied: { version: SANDBOX.version, settings: SANDBOX.settings },
              });
              if (metaOf(id).status !== 'DRAFT') setStatus(id, { agentSandbox: SANDBOX });
              runtimeAnswers({ ok: true });
            },
            clear: () => {
              runtimeAnswers({ ok: true, sandboxEnforcement: true });
            },
          },
          {
            name: 'a grant retirement that cannot be written',
            refusal: [503, 'grant_retirement_unavailable'],
            arrange: ({ id }) => {
              metaOf(id).pendingGrantRetirements = new Set(['jti-unretired']);
              grantRecorder = recordGrantRetirement({ failGrantsWith: new Error('down') });
            },
            clear: () => {
              grantRecorder.restore();
              grantRecorder = recordGrantRetirement();
            },
          },
        ];
        // The orchestrator, invoked with an event that Start sent, on the
        // table of this suite: the loop of a native intent, whose prepare the
        // runtime refuses, so that a loop that claims ends there.
        const runLoop = async (event) => {
          const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
          const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
          const steps = [];
          const runtime = vi.fn(async () => ({ ok: false, reason: 'native_storage_unavailable' }));
          const stopSession = vi.fn(async () => ({ stopped: true }));
          try {
            const result = await runOrchestrator(
              event,
              {
                logger: { info() {}, error() {}, debug() {}, warn() {} },
                step: async (name, fn) => {
                  steps.push(name);
                  return fn();
                },
                createCallback: async (name) => [new Promise(() => {}), `cb-${name}`],
              },
              {
                store: createProcessStore({ ddb: doc, tableName: 'v2-proc-test' }),
                loadPlan: async () => {
                  throw new Error('a native execution loads no stage plan');
                },
                invokeRuntime: runtime,
                stopSession,
                broadcast: async () => {},
              },
            );
            return { result, steps, runtime, stopSession };
          } finally {
            doc.destroy();
          }
        };
        const rowsOf = (intentId) =>
          structuredClone([...procStore.values()].filter((row) => row.pk === `EXEC#${intentId}`));
        // A first start that no loop claimed for five minutes, with the event
        // of its launch.
        const seedNeverPickedUp = async () => {
          const seeded = await seedDraft();
          expect((await start(seeded.sub, seeded.projectId, seeded.id)).statusCode).toBe(202);
          const [first] = invoked();
          setStatus(seeded.id, { updatedAt: ago(5 * MINUTE) });
          lambdaMock.resetHistory();
          agentcoreMock.resetHistory();
          return { ...seeded, first: first.Payload };
        };
        // A platform intent that failed.
        const seedFailedPlatform = async () => {
          const sub = `u-${randomUUID()}`;
          const projectId = await seedV2Project(sub);
          const { id } = JSON.parse((await createIntent(sub, projectId)).body);
          const first = await start(sub, projectId, id, { agentCli: 'kiro' });
          expect(first.statusCode, first.body).toBe(202);
          setStatus(id, { status: 'FAILED', orchestratorRunId: 'run-failed', ...FAILURE });
          lambdaMock.resetHistory();
          return { sub, projectId, id };
        };
        // What happens between the read of the row and what the next start
        // does with it: a start reads the flag after the row, and before it
        // closes or writes anything.
        const afterTheRead = (act) => {
          let acted = false;
          ssmMock.on(GetParameterCommand, { Name: FLAG }).callsFake(async () => {
            if (!acted) {
              acted = true;
              await act();
            }
            return { Parameter: { Value: 'enabled' } };
          });
        };
        // The durable execution that the launch of another request names.
        const otherLaunch = (intentId) => `intent-${intentId}-${'0'.repeat(16)}`;

        // One request after another, each with one obstacle less: what a
        // start refuses for shows the order in which it looks.
        it.each([
          ['a first start', () => seedDraft(), { agentCli: 'claude' }],
          ['a resume', () => seedFailed({ without: INSTALL_DUE }), {}],
        ])(
          'looks at what stands against %s in one order, and writes nothing until all of it is cleared',
          async (_label, seed, body) => {
            const seeded = await seed();
            const { sub, projectId, id } = seeded;
            let sent = { ...body };
            for (const obstacle of OBSTACLES) {
              sent = { ...sent, ...(await obstacle.arrange(seeded)) };
            }
            const before = structuredClone(metaOf(id));

            const refusals = [];
            for (const obstacle of OBSTACLES) {
              const res = await start(sub, projectId, id, sent);
              refusals.push([res.statusCode, JSON.parse(res.body).code]);
              expect(metaOf(id), obstacle.name).toEqual(before);
              expect(orchestratorInvokes(), obstacle.name).toHaveLength(0);
              sent = { ...sent, ...(await obstacle.clear(seeded)) };
            }

            expect(refusals).toEqual(OBSTACLES.map((obstacle) => obstacle.refusal));
            // Nothing is left in the way.
            const res = await start(sub, projectId, id, sent);
            expect(res.statusCode, res.body).toBe(202);
            expect(metaOf(id).status).toBe('CREATED');
            expect(orchestratorInvokes()).toHaveLength(1);
          },
        );

        it('starts a failed intent again for the member who asks, and keeps what its first start captured', async () => {
          const { sub, projectId, id } = await seedFailed();
          const resumer = await member(projectId);
          const before = structuredClone(metaOf(id));
          expect(before).toMatchObject({
            startedBy: sub,
            agentCli: 'claude',
            credentialBinding: { provider: 'bedrock', source: 'platform' },
            agentSandbox: { enabled: false, version: null },
            nativeMethodology: { id: 'aidlc', settings: null },
          });

          const res = await start(resumer, projectId, id, {});

          expect(res.statusCode).toBe(202);
          expect(JSON.parse(res.body)).toMatchObject({
            id,
            engine: 'native',
            status: 'CREATED',
            agentCli: 'claude',
            credentialSource: 'platform',
          });
          const meta = metaOf(id);
          expect(meta).toMatchObject({
            status: 'CREATED',
            failureReason: null,
            failure: null,
            startedBy: resumer,
            starterName: `${resumer}@x`,
            starterEmail: `${resumer}@x`,
            orchestratorStartedAt: null,
            // The run that failed stays named: the loop reads from it that
            // this start is a resume.
            orchestratorRunId: 'run-failed',
          });
          expect(meta.durableExecutionName).toMatch(new RegExp(`^intent-${id}-[0-9a-f]{16}$`));
          expect(meta.durableExecutionName).not.toBe(before.durableExecutionName);
          for (const field of KEPT) {
            expect(before[field], field).toBeDefined();
            expect(meta[field], field).toEqual(before[field]);
          }
          // The launch, the failure and the member: nothing else is written.
          expect(changedFields(before, meta)).toEqual(
            [
              ...LAUNCHED,
              'failure',
              'failureReason',
              'startedBy',
              'starterEmail',
              'starterName',
            ].toSorted(),
          );
          // The launch names itself to its loop, as a first start does.
          expect(invoked()).toEqual([
            expect.objectContaining({
              Payload: {
                action: 'start',
                intentId: id,
                executionId: id,
                durableExecutionName: meta.durableExecutionName,
              },
              InvocationType: 'Event',
              DurableExecutionName: meta.durableExecutionName,
            }),
          ]);
          // The request brings nothing, so nothing is asked of the runtime.
          expect(runtimeCalls()).toEqual([]);
        });

        it.each([
          ['no body', undefined],
          ['a body that is no object', null],
          ['a blank CLI', { agentCli: '  ' }],
          ['the CLI it runs with', { agentCli: 'claude' }],
          ['another CLI', { agentCli: 'kiro' }],
        ])(
          'needs no CLI in the request: with %s it keeps the one of its first start',
          async (_label, body) => {
            const { sub, projectId, id } = await seedFailed();
            const before = structuredClone(metaOf(id));

            const res =
              body === undefined
                ? await request(sub, projectId, id, 'POST', '/start')
                : await start(sub, projectId, id, body);

            expect(res.statusCode, res.body).toBe(202);
            expect(JSON.parse(res.body)).toMatchObject({
              status: 'CREATED',
              agentCli: 'claude',
              credentialSource: 'platform',
            });
            for (const field of KEPT) expect(metaOf(id)[field], field).toEqual(before[field]);
            expect(changedFields(before, metaOf(id))).toEqual(
              [...LAUNCHED, 'failure', 'failureReason'].toSorted(),
            );
            expect(orchestratorInvokes()).toHaveLength(1);
          },
        );

        it('is resumed once: a second start finds an intent that is being started', async () => {
          const { sub, projectId, id } = await seedFailed();

          expect((await start(sub, projectId, id, {})).statusCode).toBe(202);
          const launched = structuredClone(metaOf(id));
          const again = await start(sub, projectId, id, {});

          expect(again.statusCode).toBe(409);
          expect(JSON.parse(again.body)).toEqual({
            error: 'Intent is CREATED, cannot start',
            code: 'native_restart_unavailable',
          });
          expect(metaOf(id)).toEqual(launched);
          expect(orchestratorInvokes()).toHaveLength(1);
        });

        it('launches nothing when another member resumed it between the read and the launch', async () => {
          const { sub, projectId, id } = await seedFailed();
          let launched;
          // The launch of the other request lands first.
          beforeMetaUpdate = () => {
            beforeMetaUpdate = null;
            setStatus(id, {
              status: 'CREATED',
              failureReason: null,
              failure: null,
              orchestratorStartedAt: null,
              startedBy: 'u-other',
              updatedAt: new Date().toISOString(),
            });
            launched = structuredClone(metaOf(id));
          };

          const res = await start(sub, projectId, id, {});

          expect(res.statusCode).toBe(409);
          expect(JSON.parse(res.body)).toEqual({
            error: 'Intent changed while starting — refresh and retry',
          });
          expect(launched).toMatchObject({ status: 'CREATED', startedBy: 'u-other' });
          expect(metaOf(id)).toEqual(launched);
          expect(orchestratorInvokes()).toHaveLength(0);
        });

        describe('refusals', () => {
          it('refuses while native execution is switched off', async () => {
            const { sub, projectId, id } = await seedFailed();
            setNativeFlag('disabled');
            const before = structuredClone(metaOf(id));

            const res = await start(sub, projectId, id, {});

            expectRefused(res, 409, 'native_execution_disabled');
            expect(JSON.parse(res.body).error).toBe('Native execution is disabled');
            expect(metaOf(id)).toEqual(before);
            expect(agentcoreMock.calls()).toHaveLength(0);
          });

          it.each([
            ['skipStageIds', ['build']],
            ['skipStageIds', []],
            ['composedGrid', { build: 'EXECUTE' }],
            ['composedGrid', null],
          ])('refuses the plan input %s of a platform start', async (field, value) => {
            const { sub, projectId, id } = await seedFailed();
            const before = structuredClone(metaOf(id));

            const res = await start(sub, projectId, id, { [field]: value });

            expectRefused(res, 400, 'native_input_not_supported');
            expect(JSON.parse(res.body).fields).toEqual([field]);
            expect(metaOf(id)).toEqual(before);
            expect(agentcoreMock.calls()).toHaveLength(0);
          });

          it('refuses while a repository of the space is not ready', async () => {
            const { sub, projectId, id } = await seedFailed();
            sourceControlValidationResponse = {
              ready: false,
              repositories: [
                {
                  provider: 'github',
                  repo: 'owner/repo',
                  authType: null,
                  ready: false,
                  code: 'UNBOUND',
                },
              ],
            };
            const before = structuredClone(metaOf(id));

            const res = await start(sub, projectId, id, {});

            expectRefused(res, 409, 'SOURCE_CONTROL_NOT_READY');
            expect(JSON.parse(res.body).repositories).toEqual([
              expect.objectContaining({ repo: 'owner/repo', code: 'UNBOUND' }),
            ]);
            expect(metaOf(id)).toEqual(before);
            expect(agentcoreMock.calls()).toHaveLength(0);
          });

          it('refuses a Viewer and whoever is no member of the space, as for a first start', async () => {
            const { sub, projectId, id } = await seedFailed();
            const draft = JSON.parse((await createNative(sub, projectId)).body);
            const viewer = await member(projectId, 'viewer');
            const stranger = `u-${randomUUID()}`;
            const neighbour = `u-${randomUUID()}`;
            const elsewhere = await seedV2Project(neighbour);
            const before = structuredClone(metaOf(id));

            const answers = [];
            for (const [who, space] of [
              [viewer, projectId],
              [stranger, projectId],
              // A member of another space: through the space of the intent,
              // and through their own.
              [neighbour, projectId],
              [neighbour, elsewhere],
            ]) {
              const refused = await start(who, space, id, {});
              const first = await start(who, space, draft.id);
              expect(refused.statusCode).toBe(first.statusCode);
              expect(refused.body).toBe(first.body);
              answers.push(refused.statusCode);
            }

            expect(answers).toEqual([403, 403, 403, 404]);
            expect(metaOf(id)).toEqual(before);
            expect(metaOf(draft.id).status).toBe('DRAFT');
            expect(orchestratorInvokes()).toHaveLength(0);
          });
        });

        // The policy an intent runs under is the one its first start captured.
        describe('the sandbox policy', () => {
          const CAPTURED = SANDBOX;
          const { settings } = SANDBOX;
          const policyNow = (policy) => procStore.set(keyOf('SETTINGS#SANDBOX', 'CURRENT'), policy);

          it('refuses a policy on the row that the runtime does not enforce, whatever the settings say now', async () => {
            const { sub, projectId, id } = await seedFailed({ row: { agentSandbox: CAPTURED } });
            // Switched off since: the intent still runs under what it captured.
            policyNow({ enabled: false });
            runtimeAnswers({ ok: true });
            const before = structuredClone(metaOf(id));

            const res = await start(sub, projectId, id, {});

            expectRefused(res, 409, 'AGENT_SANDBOX_RUNTIME_UNSUPPORTED');
            expect(metaOf(id)).toEqual(before);
            expect(runtimeCalls()).toHaveLength(1);
          });

          it('resumes under the policy on the row once the runtime enforces it', async () => {
            const { sub, projectId, id } = await seedFailed({ row: { agentSandbox: CAPTURED } });
            // A newer policy was applied since.
            policyNow({
              enabled: true,
              applied: {
                version: 10,
                settings: { ...settings, network: { strictAllowlist: false } },
              },
            });
            runtimeAnswers({ ok: true, sandboxEnforcement: true });

            const res = await start(sub, projectId, id, {});

            expect(res.statusCode, res.body).toBe(202);
            expect(metaOf(id).agentSandbox).toEqual(CAPTURED);
            expect(runtimeCalls()).toHaveLength(1);
            expect(orchestratorInvokes()).toHaveLength(1);
          });

          it('asks the runtime nothing for an intent that captured no policy, also when one is on now', async () => {
            const { sub, projectId, id } = await seedFailed();
            const before = structuredClone(metaOf(id).agentSandbox);
            expect(before).toMatchObject({ enabled: false, version: null });
            policyNow({ enabled: true, applied: { version: 9, settings } });
            // A runtime that does not enforce a sandbox.
            runtimeAnswers({ ok: true });

            const res = await start(sub, projectId, id, {});

            expect(res.statusCode, res.body).toBe(202);
            expect(metaOf(id).agentSandbox).toEqual(before);
            expect(runtimeCalls()).toEqual([]);
          });
        });

        // An intent follows its space until its methodology is installed. A
        // resume whose install is still due takes the setting of the space as
        // it is at that moment, with the checks of a first start, in the
        // place of what the first start captured. Once the install is
        // recorded the intent keeps its methodology: neither the setting nor
        // a connection is read.
        describe('the methodology of its space', () => {
          const DEFAULT = { id: 'aidlc', settings: null };
          // What the space saves after the first start of the intent.
          const NEXT_FORK = { provider: 'github', repository: 'acme/aidlc-fork-next' };
          const NEXT = { id: 'aidlc', settings: { ...NEXT_FORK, ref: 'v4', plugins: [] } };
          // An intent that captured a methodology with a repository of a provider.
          const withFork = async ({ projectId }) => {
            await saveMethodology(projectId, JSON.stringify(SETTING));
            connectionsAre(connection());
          };
          // Started long enough ago that no loop will claim the launch.
          const neverPickedUp = (id, row = {}) =>
            setStatus(id, {
              status: 'CREATED',
              orchestratorStartedAt: null,
              failureReason: null,
              failure: null,
              ...row,
              updatedAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
            });

          describe('while the install is still due', () => {
            it.each([
              ['another setting than its first start captured', withFork, NEXT, NEXT_FORK],
              ['a setting where its first start captured the default', undefined, SETTING, FORK],
            ])(
              'captures the setting of the space as it is now: %s',
              async (_label, arrange, saved, repository) => {
                const { sub, projectId, id } = await seedFailed({ arrange, without: INSTALL_DUE });
                await saveMethodology(projectId, JSON.stringify(saved));
                const asked = connectionsAre(connection(repository));
                const before = structuredClone(metaOf(id));
                expect(before.nativeMethodology).toEqual(arrange ? SETTING : DEFAULT);

                const res = await start(sub, projectId, id, {});

                expect(res.statusCode, res.body).toBe(202);
                // One question, for the setting of the space and not for the
                // one on the row.
                expect(asked).toEqual([
                  { action: 'methodology-status', projectId, setting: saved },
                ]);
                const meta = metaOf(id);
                expect(meta.nativeMethodology).toEqual(saved);
                expect(changedFields(before, meta)).toEqual(
                  [...LAUNCHED, 'failure', 'failureReason', 'nativeMethodology'].toSorted(),
                );
                expect(orchestratorInvokes()).toHaveLength(1);
              },
            );

            it.each([
              ['set nothing', { row: { nativeMethodology: SETTING } }, async () => {}],
              [
                'took its setting back',
                { arrange: withFork },
                ({ projectId }) => saveMethodology(projectId, ''),
              ],
            ])('captures the default for a space that %s', async (_label, seed, since) => {
              const seeded = await seedFailed({ ...seed, without: INSTALL_DUE });
              const { sub, projectId, id } = seeded;
              await since(seeded);
              expect(metaOf(id).nativeMethodology).toEqual(SETTING);
              // The repository the intent captured is not asked about.
              const asked = unreachable();

              const res = await start(sub, projectId, id, {});

              expect(res.statusCode, res.body).toBe(202);
              expect(metaOf(id).nativeMethodology).toEqual(DEFAULT);
              expect(asked).toEqual([]);
              expect(orchestratorInvokes()).toHaveLength(1);
            });

            it('asks nothing for a methodology that names no repository of a provider', async () => {
              const { sub, projectId, id } = await seedFailed({ without: INSTALL_DUE });
              const asked = unreachable();

              expect((await start(sub, projectId, id, {})).statusCode).toBe(202);

              expect(metaOf(id).nativeMethodology).toEqual(DEFAULT);
              expect(asked).toEqual([]);
            });

            it('captures it for an intent that was started and never picked up', async () => {
              const { sub, projectId, id } = await seedStarted({ arrange: withFork });
              neverPickedUp(id);
              await saveMethodology(projectId, JSON.stringify(NEXT));
              const asked = connectionsAre(connection(NEXT_FORK));
              const before = structuredClone(metaOf(id));
              expect(before).toMatchObject({ status: 'CREATED', nativeMethodology: SETTING });
              expect(before).not.toHaveProperty('nativeInstall');

              const res = await start(sub, projectId, id, {});

              expect(res.statusCode, res.body).toBe(202);
              expect(asked).toEqual([{ action: 'methodology-status', projectId, setting: NEXT }]);
              expect(metaOf(id)).toMatchObject({ status: 'CREATED', nativeMethodology: NEXT });
              expect(orchestratorInvokes()).toHaveLength(1);
            });

            it.each([
              ['is no JSON', '{"id":"aidlc","settings":{"repository":"acme/secret-fork"'],
              ['names a methodology the platform does not know', JSON.stringify({ id: 'other' })],
              [
                'no longer passes the rules',
                JSON.stringify({
                  id: 'aidlc',
                  settings: { repository: 'http://example.com/acme/x' },
                }),
              ],
            ])(
              'refuses a space whose stored setting %s, and resumes nothing on what the intent captured',
              async (_label, stored) => {
                const { sub, projectId, id } = await seedFailed({
                  arrange: withFork,
                  without: INSTALL_DUE,
                });
                await saveMethodology(projectId, stored);
                const asked = connectionsAre(connection());
                const before = structuredClone(metaOf(id));

                const res = await start(sub, projectId, id, {});

                expectRefused(res, 409, 'native_methodology_setting_invalid');
                expect(JSON.parse(res.body).error).toBe(
                  'The methodology setting of this space is not valid. An Owner has to save it again in the space settings.',
                );
                // Nothing of the stored value comes back.
                expect(res.body).not.toMatch(/acme|example\.com|other/);
                expect(metaOf(id)).toEqual(before);
                expect(asked).toEqual([]);
                expect(agentcoreMock.calls()).toHaveLength(0);
              },
            );

            // The space saved the fork after the first start, which captured
            // the default: only the setting of the space names a repository
            // of a provider.
            it('refuses while a repository of the setting of the space has no valid connection', async () => {
              const { sub, projectId, id } = await seedFailed({ without: INSTALL_DUE });
              await saveMethodology(projectId, JSON.stringify(SETTING));
              const asked = notConnected();
              const before = structuredClone(metaOf(id));
              expect(before.nativeMethodology).toEqual(DEFAULT);

              const res = await start(sub, projectId, id, {});

              expectRefused(res, 409, 'native_methodology_source_not_connected');
              expect(JSON.parse(res.body).issues).toEqual([
                {
                  path: 'settings.repository',
                  code: 'provider_forbidden',
                  message:
                    'The repository could not be read through this connection. It may not exist, or the connection may not reach it.',
                },
              ]);
              expect(res.body).not.toMatch(/acme|fork/i);
              expect(asked).toEqual([
                { action: 'methodology-status', projectId, setting: SETTING },
              ]);
              expect(metaOf(id)).toEqual(before);
              expect(agentcoreMock.calls()).toHaveLength(0);
            });

            it('refuses while the source-control service cannot be reached for the setting of the space', async () => {
              const { sub, projectId, id } = await seedFailed({ without: INSTALL_DUE });
              await saveMethodology(projectId, JSON.stringify(SETTING));
              const asked = unreachable();
              const before = structuredClone(metaOf(id));

              const res = await start(sub, projectId, id, {});

              expectRefused(res, 503, 'native_methodology_connection_unavailable');
              expect(JSON.parse(res.body).error).toBe(
                'The connections of the methodology could not be checked',
              );
              expect(asked).toEqual([
                { action: 'methodology-status', projectId, setting: SETTING },
              ]);
              expect(metaOf(id)).toEqual(before);
              expect(agentcoreMock.calls()).toHaveLength(0);
            });

            // The order of the refusals is the one of a first start: what the
            // request brings, then the stored setting of the space, then the
            // repositories of the space, then the connections of the
            // methodology.
            it('refuses an input a native intent does not take before it reads the setting of the space', async () => {
              const { sub, projectId, id } = await seedFailed({ without: INSTALL_DUE });
              await saveMethodology(projectId, '{not json');
              const before = structuredClone(metaOf(id));

              const res = await start(sub, projectId, id, { skipStageIds: [] });

              expectRefused(res, 400, 'native_input_not_supported');
              expect(JSON.parse(res.body).fields).toEqual(['skipStageIds']);
              expect(metaOf(id)).toEqual(before);
            });

            it('refuses for a stored setting that is not valid before it looks at the repositories of the space', async () => {
              const { sub, projectId, id } = await seedFailed({ without: INSTALL_DUE });
              await saveMethodology(projectId, '{not json');
              repositoriesNotReady();
              const before = structuredClone(metaOf(id));

              const res = await start(sub, projectId, id, {});

              expectRefused(res, 409, 'native_methodology_setting_invalid');
              expect(JSON.parse(res.body)).not.toHaveProperty('repositories');
              expect(metaOf(id)).toEqual(before);

              // The same request with the methodology in order.
              await saveMethodology(projectId, '');
              expectRefused(await start(sub, projectId, id, {}), 409, 'SOURCE_CONTROL_NOT_READY');
              expect(metaOf(id)).toEqual(before);
            });

            it.each([
              [
                'a repository of the methodology without a valid connection',
                notConnected,
                409,
                'native_methodology_source_not_connected',
              ],
              [
                'connections that cannot be checked',
                unreachable,
                503,
                'native_methodology_connection_unavailable',
              ],
            ])(
              'looks at the repositories of the space before it refuses for %s',
              async (_label, arrange, statusCode, code) => {
                const { sub, projectId, id } = await seedFailed({ without: INSTALL_DUE });
                await saveMethodology(projectId, JSON.stringify(SETTING));
                const asked = arrange();
                repositoriesNotReady();
                const before = structuredClone(metaOf(id));

                const res = await start(sub, projectId, id, {});

                // The repositories of the space come first, and no connection
                // of the methodology has been asked for by then.
                expectRefused(res, 409, 'SOURCE_CONTROL_NOT_READY');
                expect(JSON.parse(res.body).repositories).toEqual([
                  expect.objectContaining({ repo: 'owner/repo', code: 'UNBOUND' }),
                ]);
                expect(JSON.parse(res.body)).not.toHaveProperty('issues');
                expect(asked).toEqual([]);
                expect(metaOf(id)).toEqual(before);

                // The same request with the repositories of the space ready.
                sourceControlValidationResponse = { ready: true, repositories: [] };
                expectRefused(await start(sub, projectId, id, {}), statusCode, code);
                expect(asked).toEqual([
                  { action: 'methodology-status', projectId, setting: SETTING },
                ]);
                expect(metaOf(id)).toEqual(before);
              },
            );

            it.each([
              ['the methodology the row held', []],
              ['no methodology where the row held none', ['nativeMethodology']],
            ])('when the hand-off fails, puts back %s', async (_label, absent) => {
              const { sub, projectId, id } = await seedFailed({
                arrange: withFork,
                without: [...INSTALL_DUE, ...absent],
              });
              const resumer = await member(projectId);
              await saveMethodology(projectId, JSON.stringify(NEXT));
              connectionsAre(connection(NEXT_FORK));
              const before = structuredClone(metaOf(id));
              let handedOff;
              lambdaMock
                .on(InvokeCommand, { FunctionName: 'orchestrator-test' })
                .callsFakeOnce(() => {
                  handedOff = structuredClone(metaOf(id));
                  throw new Error('invoke failed');
                });

              const res = await start(resumer, projectId, id, {});

              expect(res.statusCode).toBe(500);
              // The launch had captured the setting of the space.
              expect(handedOff).toMatchObject({
                status: 'CREATED',
                startedBy: resumer,
                nativeMethodology: NEXT,
              });
              const meta = metaOf(id);
              expect(meta).toMatchObject({
                status: 'FAILED',
                ...FAILURE,
                orchestratorRunId: 'run-failed',
                startedBy: sub,
              });
              expect(Object.hasOwn(meta, 'nativeMethodology')).toBe(absent.length === 0);
              expect(meta.nativeMethodology).toEqual(before.nativeMethodology);
              // Nothing of the launch that was taken back is left.
              expect(changedFields(before, meta)).toEqual(['updatedAt']);

              // The next start captures the setting of the space again.
              expect((await start(resumer, projectId, id, {})).statusCode).toBe(202);
              expect(metaOf(id)).toMatchObject({ status: 'CREATED', nativeMethodology: NEXT });
            });

            // The session of the run that ended can still hold a job of it.
            it('launches nothing when the install is recorded between the read and the launch', async () => {
              const { sub, projectId, id } = await seedFailed({
                arrange: withFork,
                without: INSTALL_DUE,
              });
              await saveMethodology(projectId, JSON.stringify(NEXT));
              connectionsAre(connection(NEXT_FORK));
              let recorded;
              beforeMetaUpdate = () => {
                beforeMetaUpdate = null;
                setStatus(id, { nativeInstall: RECORDS.nativeInstall });
                recorded = structuredClone(metaOf(id));
              };

              const res = await start(sub, projectId, id, {});

              expect(res.statusCode).toBe(409);
              expect(JSON.parse(res.body)).toEqual({
                error: 'Intent changed while starting — refresh and retry',
              });
              expect(recorded).toMatchObject({ status: 'FAILED', nativeMethodology: SETTING });
              expect(metaOf(id)).toEqual(recorded);
              expect(orchestratorInvokes()).toHaveLength(0);

              // The next start finds the install, and keeps the methodology.
              expect((await start(sub, projectId, id, {})).statusCode).toBe(202);
              expect(metaOf(id)).toMatchObject({ status: 'CREATED', nativeMethodology: SETTING });
            });
          });

          describe('once the install is recorded', () => {
            it.each([
              ['a repository has no valid connection', notConnected],
              ['the source-control service cannot be reached', unreachable],
            ])('asks for no connection, also when %s', async (_label, arrange) => {
              const { sub, projectId, id } = await seedFailed({ arrange: withFork });
              expect(metaOf(id)).toMatchObject({
                nativeMethodology: SETTING,
                nativeInstall: RECORDS.nativeInstall,
              });
              const asked = arrange();

              const res = await start(sub, projectId, id, {});

              expect(res.statusCode, res.body).toBe(202);
              expect(asked).toEqual([]);
              expect(metaOf(id).status).toBe('CREATED');
              expect(orchestratorInvokes()).toHaveLength(1);
            });

            it.each([
              [
                'saved another setting',
                (projectId) => saveMethodology(projectId, JSON.stringify(NEXT)),
              ],
              ['took its setting back', (projectId) => saveMethodology(projectId, '')],
              [
                'holds a stored setting that is no longer valid',
                (projectId) => saveMethodology(projectId, '{not json'),
              ],
            ])(
              'keeps the methodology it was installed with when the space %s since',
              async (_label, change) => {
                const { sub, projectId, id } = await seedFailed({ arrange: withFork });
                await change(projectId);
                const asked = unreachable();
                const before = structuredClone(metaOf(id));
                expect(before).toMatchObject({
                  nativeMethodology: SETTING,
                  nativeInstall: RECORDS.nativeInstall,
                });

                const res = await start(sub, projectId, id, {});

                expect(res.statusCode, res.body).toBe(202);
                expect(asked).toEqual([]);
                const meta = metaOf(id);
                expect(meta.nativeMethodology).toEqual(SETTING);
                expect(changedFields(before, meta)).toEqual(
                  [...LAUNCHED, 'failure', 'failureReason'].toSorted(),
                );
                expect(orchestratorInvokes()).toHaveLength(1);
              },
            );

            it('keeps it for an intent whose resume was never picked up', async () => {
              const { sub, projectId, id } = await seedFailed({ arrange: withFork });
              neverPickedUp(id);
              await saveMethodology(projectId, JSON.stringify(NEXT));
              const asked = unreachable();
              expect(metaOf(id)).toMatchObject({
                status: 'CREATED',
                nativeInstall: RECORDS.nativeInstall,
              });

              const res = await start(sub, projectId, id, {});

              expect(res.statusCode, res.body).toBe(202);
              expect(asked).toEqual([]);
              expect(metaOf(id)).toMatchObject({ status: 'CREATED', nativeMethodology: SETTING });
              expect(orchestratorInvokes()).toHaveLength(1);
            });

            it('puts the row back with the methodology it held when the hand-off fails', async () => {
              const { sub, projectId, id } = await seedFailed({ arrange: withFork });
              await saveMethodology(projectId, JSON.stringify(NEXT));
              const before = structuredClone(metaOf(id));
              let handedOff;
              lambdaMock
                .on(InvokeCommand, { FunctionName: 'orchestrator-test' })
                .callsFakeOnce(() => {
                  handedOff = structuredClone(metaOf(id));
                  throw new Error('invoke failed');
                });

              expect((await start(sub, projectId, id, {})).statusCode).toBe(500);

              expect(handedOff).toMatchObject({ status: 'CREATED', nativeMethodology: SETTING });
              expect(metaOf(id)).toMatchObject({
                status: 'FAILED',
                ...FAILURE,
                nativeMethodology: SETTING,
                nativeInstall: before.nativeInstall,
              });
            });
          });
        });

        // A start hands the intent to the orchestrator, whose loop claims it
        // within seconds. One that no loop has claimed for a minute was never
        // picked up, and is started again as a failed one is.
        describe('an intent that is being started', () => {
          it.each([
            ['a moment ago', 1000],
            ['ten minutes ago', 10 * MINUTE],
          ])(
            'refuses one whose launch a run claimed %s, before it reads the flag',
            async (_label, since) => {
              const { sub, projectId, id } = await seedStarted();
              setStatus(id, {
                orchestratorRunId: 'run-live',
                orchestratorStartedAt: ago(since),
                updatedAt: ago(since),
              });
              const before = structuredClone(metaOf(id));
              const reads = flagReads().length;

              const res = await start(sub, projectId, id, {});

              expectBeingStarted(res);
              expect(metaOf(id)).toEqual(before);
              expect(flagReads()).toHaveLength(reads);
              expect(agentcoreMock.calls()).toHaveLength(0);
            },
          );

          it('refuses one that no run has claimed until a minute has passed, and starts it again after', async () => {
            const { projectId, id } = await seedStarted();
            const resumer = await member(projectId);
            const at = Date.now();
            setStatus(id, { updatedAt: ago(MINUTE, at) });
            const before = structuredClone(metaOf(id));
            expect(before).toMatchObject({ status: 'CREATED', orchestratorStartedAt: null });
            const reads = flagReads().length;
            const clock = vi.spyOn(Date, 'now');
            try {
              // Just under a minute, and the minute to the millisecond: the
              // second click on Start, or a loop that is about to claim.
              for (const now of [at - 1, at]) {
                clock.mockReturnValue(now);
                expectBeingStarted(await start(resumer, projectId, id, {}));
                expect(metaOf(id)).toEqual(before);
                expect(flagReads()).toHaveLength(reads);
              }

              // Just over a minute: started and never picked up.
              clock.mockReturnValue(at + 1);
              const res = await start(resumer, projectId, id, {});

              expect(res.statusCode, res.body).toBe(202);
            } finally {
              clock.mockRestore();
            }
            const meta = metaOf(id);
            expect(meta).toMatchObject({
              status: 'CREATED',
              startedBy: resumer,
              starterName: `${resumer}@x`,
              orchestratorStartedAt: null,
            });
            expect(meta.durableExecutionName).not.toBe(before.durableExecutionName);
            for (const field of [
              'agentCli',
              'credentialBinding',
              'agentSandbox',
              'nativeMethodology',
            ]) {
              expect(meta[field], field).toEqual(before[field]);
            }
            // The second launch names itself: the loop of the first one, if
            // it wakes up after all, finds a row that names another launch.
            expect(invoked()).toEqual([
              expect.objectContaining({
                Payload: {
                  action: 'start',
                  intentId: id,
                  executionId: id,
                  durableExecutionName: meta.durableExecutionName,
                },
                DurableExecutionName: meta.durableExecutionName,
              }),
            ]);
            expect(flagReads().length).toBeGreaterThan(reads);
          });

          it('starts one again whose row never held a time of a claim', async () => {
            const { sub, projectId, id } = await seedStarted();
            setStatus(id, { updatedAt: ago(5 * MINUTE) });
            delete metaOf(id).orchestratorStartedAt;

            expect((await start(sub, projectId, id, {})).statusCode).toBe(202);

            expect(metaOf(id)).toMatchObject({ status: 'CREATED', orchestratorStartedAt: null });
            expect(orchestratorInvokes()).toHaveLength(1);
          });

          it('launches nothing when a run claims it between the read and the launch', async () => {
            const { sub, projectId, id } = await seedStarted();
            setStatus(id, { updatedAt: ago(5 * MINUTE) });
            let claimed;
            // The loop of the first start arrives late, after this request
            // read the row as never picked up.
            beforeMetaUpdate = () => {
              beforeMetaUpdate = null;
              setStatus(id, {
                orchestratorRunId: 'run-late',
                orchestratorStartedAt: ago(0),
                updatedAt: ago(0),
              });
              claimed = structuredClone(metaOf(id));
            };

            const res = await start(sub, projectId, id, {});

            expect(res.statusCode).toBe(409);
            expect(JSON.parse(res.body)).toEqual({
              error: 'Intent changed while starting — refresh and retry',
            });
            expect(claimed).toMatchObject({ status: 'CREATED', orchestratorRunId: 'run-late' });
            // The row stays the one of the loop that claimed it.
            expect(metaOf(id)).toEqual(claimed);
            expect(orchestratorInvokes()).toHaveLength(0);
          });

          // The start is for the launch that the request read: once the row
          // names another one, the intent is in that launch, claimed or not.
          it('launches nothing when another start of it landed between the read and the launch', async () => {
            const { sub, projectId, id } = await seedStarted();
            setStatus(id, { updatedAt: ago(5 * MINUTE) });
            const read = structuredClone(metaOf(id));
            let launched;
            // The launch of the other request lands first, and no loop has
            // claimed it yet.
            beforeMetaUpdate = () => {
              beforeMetaUpdate = null;
              setStatus(id, {
                durableExecutionName: otherLaunch(id),
                startedBy: 'u-other',
                updatedAt: ago(0),
              });
              launched = structuredClone(metaOf(id));
            };

            const res = await start(sub, projectId, id, {});

            expect(res.statusCode).toBe(409);
            expect(JSON.parse(res.body)).toEqual({
              error: 'Intent changed while starting — refresh and retry',
            });
            expect(launched).toMatchObject({
              status: 'CREATED',
              startedBy: 'u-other',
              durableExecutionName: otherLaunch(id),
              orchestratorStartedAt: null,
            });
            expect(launched.durableExecutionName).not.toBe(read.durableExecutionName);
            expect(metaOf(id)).toEqual(launched);
            expect(orchestratorInvokes()).toHaveLength(0);
          });
        });

        describe('a hand-off that fails', () => {
          // The durable execution of the launch before, as the stamp after its
          // hand-off recorded it.
          const FIRST_ARN =
            'arn:aws:lambda:eu-west-1:123:function:orchestrator-test:1/durable-execution/first';
          // The hand-off of the next start fails. Returns the row as it was
          // handed off.
          const failHandOff = (id) => {
            const seen = {};
            lambdaMock
              .on(InvokeCommand, { FunctionName: 'orchestrator-test' })
              .callsFakeOnce(() => {
                seen.handedOff = structuredClone(metaOf(id));
                throw new Error('invoke failed');
              });
            return seen;
          };
          // The answer to a request that failed says the same for every
          // error; what the handler logs with it is the error it answered for.
          let logged;
          beforeEach(async () => {
            const { Logger } = await import('@aws-lambda-powertools/logger');
            logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
          });
          afterEach(() => logged.mockRestore());
          const answeredFor = () =>
            logged.mock.calls
              .filter(([message]) => message === 'intents handler error')
              .map(([, error]) => error);
          const expectFailed = (res) => {
            expect(res.statusCode).toBe(500);
            expect(JSON.parse(res.body)).toEqual({ error: 'Internal server error' });
          };
          // Every start of a native intent, and what it sends.
          const STARTS = [
            ['the first start of a draft', () => seedDraft(), { agentCli: 'claude' }],
            ['the resume of a failed intent', () => seedFailed(), {}],
            ['the start of an intent that was never picked up', () => seedNeverPickedUp(), {}],
          ];
          // What can become of the row while a hand-off is in doubt.
          const MEANWHILE = [
            [
              'names the launch of another start',
              (id) =>
                setStatus(id, {
                  durableExecutionName: otherLaunch(id),
                  startedBy: 'u-other',
                  updatedAt: ago(0),
                }),
            ],
            [
              'is running in the loop that began all the same',
              (id) =>
                setStatus(id, {
                  status: 'RUNNING',
                  orchestratorRunId: 'run-early',
                  orchestratorStartedAt: ago(0),
                  updatedAt: ago(0),
                }),
            ],
          ];
          const isRowOf = (id, key) => key?.pk === `EXEC#${id}` && key?.sk === 'META';
          // The table refuses the next write of the row of the intent. A
          // write that brings a credential binding is a transaction.
          const failNextWriteOfRow = (id, error) => {
            let armed = true;
            const refuse = (keys) => {
              if (!armed || !keys.some((key) => isRowOf(id, key))) return;
              armed = false;
              throw error;
            };
            beforeMetaUpdate = (input) => refuse([input.Key]);
            ddbMock.on(TransactWriteCommand).callsFake(async (input) => {
              refuse((input.TransactItems ?? []).map((item) => item.Update?.Key));
              return procTransact(input);
            });
          };
          // The writes of the row that are conditional on its status, which
          // are the launch and its rollback, with what else they ask of the
          // row: the launch it names, and that no loop has claimed it.
          const statusWrites = (id) =>
            ddbMock
              .calls()
              .map((call) => call.args[0])
              .flatMap((command) => {
                if (command instanceof UpdateCommand) return [command.input];
                if (!(command instanceof TransactWriteCommand)) return [];
                return command.input.TransactItems.map((item) => item.Update).filter(Boolean);
              })
              .filter((input) => isRowOf(id, input.Key))
              .filter((input) => input.ExpressionAttributeValues?.[':fromStatus'])
              .map((input) => ({
                from: input.ExpressionAttributeValues[':fromStatus'],
                to: input.ExpressionAttributeValues[':status'],
                ofLaunch: input.ExpressionAttributeValues[':ifDen'] ?? null,
                unclaimed: input.ConditionExpression.includes('orchestratorStartedAt'),
              }));

          it('puts the failed intent back as the member read it, with the launch it was in, and takes the next start', async () => {
            const { sub, projectId, id } = await seedFailed({
              row: { durableExecutionArn: FIRST_ARN },
            });
            const resumer = await member(projectId);
            const before = structuredClone(metaOf(id));
            // What a first start answers when its hand-off fails.
            const draft = JSON.parse((await createNative(sub, projectId)).body);
            setStatus(draft.id, { environment: RUNTIME });
            lambdaMock
              .on(InvokeCommand, { FunctionName: 'orchestrator-test' })
              .rejectsOnce(new Error('invoke failed'));
            const first = await start(sub, projectId, draft.id);
            expect(first.statusCode).toBe(500);
            lambdaMock.resetHistory();

            const seen = failHandOff(id);
            const res = await start(resumer, projectId, id, {});

            expect(res.statusCode).toBe(first.statusCode);
            expect(res.body).toBe(first.body);
            // The launch that was handed off: another durable execution,
            // which no loop had claimed.
            expect(seen.handedOff).toMatchObject({
              status: 'CREATED',
              startedBy: resumer,
              durableExecutionArn: null,
              orchestratorStartedAt: null,
              orchestratorExpiresAt: null,
            });
            expect(seen.handedOff.durableExecutionName).toMatch(
              new RegExp(`^intent-${id}-[0-9a-f]{16}$`),
            );
            expect(seen.handedOff.durableExecutionName).not.toBe(before.durableExecutionName);
            expect(invoked().map((call) => call.Payload.durableExecutionName)).toEqual([
              seen.handedOff.durableExecutionName,
            ]);

            const meta = metaOf(id);
            expect(meta).toMatchObject({
              status: 'FAILED',
              ...FAILURE,
              orchestratorRunId: 'run-failed',
              startedBy: sub,
              starterName: `${sub}@x`,
              starterEmail: `${sub}@x`,
            });
            for (const field of KEPT) expect(meta[field], field).toEqual(before[field]);
            // The launch is put back as well: the durable execution that the
            // row named, and the claim of the run that failed.
            for (const field of [
              'durableExecutionName',
              'durableExecutionArn',
              'orchestratorStartedAt',
              'orchestratorExpiresAt',
            ]) {
              expect(before[field], field).toEqual(expect.any(String));
              expect(meta[field], field).toBe(before[field]);
            }
            // Nothing differs but the time of the write.
            expect(changedFields(before, meta)).toEqual(['updatedAt']);
            expect(
              JSON.parse((await request(sub, projectId, id, 'GET')).body).intent,
            ).toMatchObject({
              status: 'FAILED',
              failureReason: FAILURE.failureReason,
            });

            // The next start resumes it, in a launch of its own.
            expect((await start(resumer, projectId, id, {})).statusCode).toBe(202);
            expect(metaOf(id)).toMatchObject({
              status: 'CREATED',
              startedBy: resumer,
              orchestratorRunId: 'run-failed',
              failure: null,
            });
            expect(orchestratorInvokes()).toHaveLength(2);
            const names = invoked().map((call) => call.Payload.durableExecutionName);
            expect(names[1]).toBe(metaOf(id).durableExecutionName);
            expect(new Set([before.durableExecutionName, ...names]).size).toBe(3);
          });

          // An intent that was started and never picked up is launched again,
          // and the hand-off of that launch fails. The row has to go back to
          // the first launch whole: left with the name of the second one, or
          // with a claim on it, nothing could claim it and no start would
          // take it.
          it('puts an intent that was never picked up back as it was: being started, unclaimed, and naming its first launch', async () => {
            const { sub, projectId, id } = await seedStarted();
            const resumer = await member(projectId);
            setStatus(id, { updatedAt: ago(5 * MINUTE), durableExecutionArn: FIRST_ARN });
            const before = structuredClone(metaOf(id));
            expect(before).toMatchObject({
              status: 'CREATED',
              startedBy: sub,
              orchestratorStartedAt: null,
              orchestratorExpiresAt: null,
            });
            expect(before.orchestratorRunId ?? null).toBeNull();

            const seen = failHandOff(id);
            expect((await start(resumer, projectId, id, {})).statusCode).toBe(500);

            expect(seen.handedOff).toMatchObject({
              status: 'CREATED',
              startedBy: resumer,
              durableExecutionArn: null,
            });
            expect(seen.handedOff.durableExecutionName).not.toBe(before.durableExecutionName);
            const meta = structuredClone(metaOf(id));
            expect(meta).toMatchObject({
              status: 'CREATED',
              startedBy: sub,
              durableExecutionName: before.durableExecutionName,
              durableExecutionArn: FIRST_ARN,
              orchestratorStartedAt: null,
              orchestratorExpiresAt: null,
            });
            expect(meta.orchestratorRunId ?? null).toBeNull();
            expect(changedFields(before, meta)).toEqual(['updatedAt']);
            // The rollback is a write of this moment, so the minute begins
            // again: not at once, and then Start takes the intent.
            expect(Date.parse(meta.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));
            const clock = vi.spyOn(Date, 'now');
            try {
              clock.mockReturnValue(Date.parse(meta.updatedAt) + MINUTE);
              const early = await start(resumer, projectId, id, {});
              expect(early.statusCode).toBe(409);
              expect(JSON.parse(early.body)).toEqual({
                error: 'Intent is CREATED, cannot start',
                code: 'native_restart_unavailable',
              });
              expect(metaOf(id)).toEqual(meta);
              expect(orchestratorInvokes()).toHaveLength(1);

              clock.mockReturnValue(Date.parse(meta.updatedAt) + MINUTE + 1);
              const res = await start(resumer, projectId, id, {});
              expect(res.statusCode, res.body).toBe(202);
            } finally {
              clock.mockRestore();
            }
            const launched = metaOf(id);
            expect(launched).toMatchObject({
              status: 'CREATED',
              startedBy: resumer,
              orchestratorStartedAt: null,
            });
            expect(
              new Set([
                before.durableExecutionName,
                seen.handedOff.durableExecutionName,
                launched.durableExecutionName,
              ]).size,
            ).toBe(3);
            // The hand-off that failed, and the one of this launch.
            expect(invoked().map((call) => call.Payload.durableExecutionName)).toEqual([
              seen.handedOff.durableExecutionName,
              launched.durableExecutionName,
            ]);
          });

          it('fences a loop that began although the hand-off threw: the row names the run that failed again', async () => {
            const { sub, projectId, id } = await seedFailed();
            // The invoke fails for the caller, and the orchestrator took it
            // all the same: its loop has claimed the launch by the rollback.
            lambdaMock
              .on(InvokeCommand, { FunctionName: 'orchestrator-test' })
              .callsFakeOnce(() => {
                setStatus(id, {
                  orchestratorRunId: 'run-early',
                  orchestratorStartedAt: new Date().toISOString(),
                });
                throw new Error('invoke timed out');
              });

            expect((await start(sub, projectId, id, {})).statusCode).toBe(500);

            // Every write of that loop is conditional on the id it claimed.
            expect(metaOf(id)).toMatchObject({
              status: 'FAILED',
              ...FAILURE,
              orchestratorRunId: 'run-failed',
            });
          });

          // A native intent can be started again while a hand-off is in
          // doubt, and the loop of that hand-off can have begun all the same.
          // A hand-off that fails takes back the launch of its own request
          // and nothing else.
          it.each(
            STARTS.flatMap(([kind, seed, body]) =>
              MEANWHILE.map(([what, write]) => [kind, what, seed, body, write]),
            ),
          )(
            'takes nothing back after %s when the row %s by then, and answers with the error of the hand-off',
            async (_kind, _what, seed, body, write) => {
              const { sub, projectId, id } = await seed();
              const handOff = new Error('invoke failed');
              let left;
              lambdaMock
                .on(InvokeCommand, { FunctionName: 'orchestrator-test' })
                .callsFakeOnce(() => {
                  write(id);
                  left = rowsOf(id);
                  throw handOff;
                });

              const res = await start(sub, projectId, id, body);

              expectFailed(res);
              expect(answeredFor()).toHaveLength(1);
              expect(answeredFor()[0]).toBe(handOff);
              expect(rowsOf(id)).toEqual(left);
              expect(orchestratorInvokes()).toHaveLength(1);
            },
          );

          it.each(STARTS)(
            'answers with the error of the rollback when the launch of %s cannot be taken back, and Start takes the intent a minute later',
            async (_kind, seed, body) => {
              const { sub, projectId, id } = await seed();
              const down = Object.assign(new Error('table down'), { name: 'InternalServerError' });
              let handedOff;
              lambdaMock
                .on(InvokeCommand, { FunctionName: 'orchestrator-test' })
                .callsFakeOnce(() => {
                  handedOff = structuredClone(metaOf(id));
                  // The next write of the row is the rollback.
                  failNextWriteOfRow(id, down);
                  throw new Error('invoke failed');
                });

              const res = await start(sub, projectId, id, body);

              expectFailed(res);
              expect(answeredFor()).toHaveLength(1);
              expect(answeredFor()[0]).toBe(down);
              // The launch stays on the row, and no loop comes for it.
              expect(handedOff).toMatchObject({ status: 'CREATED', orchestratorStartedAt: null });
              expect(metaOf(id)).toEqual(handedOff);

              const clock = vi.spyOn(Date, 'now');
              try {
                clock.mockReturnValue(Date.parse(handedOff.updatedAt) + MINUTE + 1);
                const again = await start(sub, projectId, id, {});
                expect(again.statusCode, again.body).toBe(202);
              } finally {
                clock.mockRestore();
              }
              expect(invoked().map((call) => call.Payload.durableExecutionName)).toEqual([
                handedOff.durableExecutionName,
                metaOf(id).durableExecutionName,
              ]);
              expect(metaOf(id).durableExecutionName).not.toBe(handedOff.durableExecutionName);
            },
          );

          // What the launch write and the rollback write ask of the row,
          // beside its status.
          it.each([
            [
              'the first start of a native draft',
              () => seedDraft(),
              { agentCli: 'claude' },
              // The status is the condition of the launch.
              () => ({ ofLaunch: null, unclaimed: false }),
              // The rollback is for the launch that this request wrote.
              (handedOff) => handedOff.durableExecutionName,
            ],
            [
              'the resume of a failed native intent',
              () => seedFailed(),
              {},
              () => ({ ofLaunch: null, unclaimed: false }),
              (handedOff) => handedOff.durableExecutionName,
            ],
            [
              'the start of a native intent that was never picked up',
              () => seedNeverPickedUp(),
              {},
              // The launch that the request read, which no loop has claimed.
              (read) => ({ ofLaunch: read.durableExecutionName, unclaimed: true }),
              (handedOff) => handedOff.durableExecutionName,
            ],
            [
              'the restart of a failed platform intent',
              () => seedFailedPlatform(),
              {},
              () => ({ ofLaunch: null, unclaimed: false }),
              // As before: the status alone.
              () => null,
            ],
          ])(
            'writes the launch and the rollback of %s on their conditions',
            async (_kind, seed, body, launchAsks, rollbackOfLaunch) => {
              const { sub, projectId, id } = await seed();
              const read = structuredClone(metaOf(id));
              expect(read.durableExecutionName ?? null).toEqual(
                read.status === 'DRAFT' ? null : expect.any(String),
              );
              const seen = failHandOff(id);
              ddbMock.resetHistory();

              expectFailed(await start(sub, projectId, id, body));

              expect(seen.handedOff.durableExecutionName).not.toBe(read.durableExecutionName);
              expect(statusWrites(id)).toEqual([
                { from: read.status, to: 'CREATED', ...launchAsks(read) },
                {
                  from: 'CREATED',
                  to: read.status,
                  ofLaunch: rollbackOfLaunch(seen.handedOff),
                  unclaimed: false,
                },
              ]);
              expect(metaOf(id).status).toBe(read.status);
            },
          );

          it('answers for a platform intent as before when its rollback finds a row that has moved on: with the failure of the rollback', async () => {
            const { sub, projectId, id } = await seedFailedPlatform();
            let left;
            lambdaMock
              .on(InvokeCommand, { FunctionName: 'orchestrator-test' })
              .callsFakeOnce(() => {
                // The run began all the same.
                setStatus(id, { status: 'RUNNING', orchestratorRunId: 'run-early' });
                left = rowsOf(id);
                throw new Error('invoke failed');
              });

            const res = await start(sub, projectId, id, {});

            expectFailed(res);
            expect(answeredFor()).toHaveLength(1);
            expect(answeredFor()[0]).toMatchObject({ name: 'ConditionalCheckFailedException' });
            expect(rowsOf(id)).toEqual(left);
          });
        });

        // A run can end while it waits at a gate: its durable execution
        // expired, or the watchdog found it gone. Nothing answers that gate
        // any more, and the run that follows asks again. A resume closes it
        // as Cancel closes one, before it writes its launch: the gates of
        // the run that the request read on the row, and of no other run.
        describe('the gates that the run before left pending', () => {
          const LEFT = 'left-pending';
          const REPLY = { answers: [{ selectedOptions: [], freeText: 'Take the small plan.' }] };
          const gateRow = (id, humanTaskId) =>
            procStore.get(keyOf(`EXEC#${id}`, `HUMAN#${humanTaskId}`));
          // The callbacks that were told something, and what.
          const told = () =>
            lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand).map((call) => ({
              CallbackId: call.args[0].input.CallbackId,
              Result: JSON.parse(Buffer.from(call.args[0].input.Result).toString()),
            }));
          const gateWrites = () =>
            ddbMock
              .commandCalls(UpdateCommand)
              .map((call) => call.args[0].input.Key?.sk)
              .filter((sk) => String(sk).startsWith('HUMAN#'))
              .toSorted();
          // A failed intent whose run ended while it waited at a question.
          const seedLeftWaiting = async (options) => {
            const seeded = await seedFailed(options);
            seedGate(seeded.id, LEFT, { stageInstanceId: null, callbackId: 'cb-left' });
            Object.assign(gateRow(seeded.id, LEFT), {
              orchestratorRunId: 'run-failed',
              questions: JSON.stringify([
                { text: 'Which plan do you want?', type: 'single', options: [] },
              ]),
            });
            return seeded;
          };
          const gatesOnPage = async (sub, projectId, id) =>
            JSON.parse((await request(sub, projectId, id, 'GET')).body)
              .gates.map(({ humanTaskId, status }) => ({ humanTaskId, status }))
              .toSorted((a, b) => a.humanTaskId.localeCompare(b.humanTaskId));
          // What a loop leaves when it has claimed the intent, run a turn and
          // asked: the intent waits at the gate of its run.
          const loopAsks = (id, runId) => {
            const humanTaskId = `eg-native-gate-0-${runId}`;
            setStatus(id, {
              status: 'WAITING',
              orchestratorRunId: runId,
              orchestratorStartedAt: ago(0),
              pendingHumanTaskId: humanTaskId,
              updatedAt: ago(0),
            });
            seedGate(id, humanTaskId, { stageInstanceId: null, callbackId: `cb-${runId}` });
            Object.assign(gateRow(id, humanTaskId), {
              orchestratorRunId: runId,
              questions: JSON.stringify([
                { text: 'Which plan do you want?', type: 'single', options: [] },
              ]),
            });
            return humanTaskId;
          };
          const CHANGED = { error: 'Intent changed while starting — refresh and retry' };

          it('closes those of the run that failed as Cancel does, before the launch is written, and leaves the gate of another run, an answered and a closed gate alone', async () => {
            const { projectId, id } = await seedLeftWaiting();
            const resumer = await member(projectId);
            // A gate of the run that failed that was never bound to a
            // callback, a gate that another run opened, one that a member
            // answered, and one that an earlier cancel closed.
            seedGate(id, 'left-unbound', { stageInstanceId: null });
            gateRow(id, 'left-unbound').orchestratorRunId = 'run-failed';
            seedGate(id, 'asked-by-another-run', {
              stageInstanceId: null,
              callbackId: 'cb-another-run',
            });
            gateRow(id, 'asked-by-another-run').orchestratorRunId = 'run-other';
            seedGate(id, 'answered-before', {
              stageInstanceId: null,
              status: 'answered',
              callbackId: 'cb-answered',
            });
            Object.assign(gateRow(id, 'answered-before'), {
              answer: REPLY,
              answeredBy: 'u-earlier',
            });
            seedGate(id, 'closed-before', {
              stageInstanceId: null,
              status: 'superseded',
              callbackId: 'cb-closed',
            });
            Object.assign(gateRow(id, 'closed-before'), {
              supersededBy: 'cancelled by Mia Member',
              supersededAt: '2026-12-08T09:10:00.000Z',
            });
            const kept = structuredClone({
              another: gateRow(id, 'asked-by-another-run'),
              answered: gateRow(id, 'answered-before'),
              closed: gateRow(id, 'closed-before'),
            });
            // What the gates are by the time the launch is written.
            let atLaunch = null;
            beforeMetaUpdate = (input) => {
              if (input.ExpressionAttributeValues?.[':status'] !== 'CREATED') return;
              atLaunch ??= {
                gates: [LEFT, 'left-unbound'].map((gate) => gateRow(id, gate).status),
                intent: metaOf(id).status,
                told: told().length,
              };
            };
            ddbMock.resetHistory();

            const res = await start(resumer, projectId, id, {});

            expect(res.statusCode, res.body).toBe(202);
            const reason = `resumed by ${resumer}@x`;
            for (const gate of [LEFT, 'left-unbound']) {
              expect(gateRow(id, gate), gate).toMatchObject({
                status: 'superseded',
                supersededBy: reason,
                answer: null,
              });
              expect(gateRow(id, gate).supersededAt, gate).toEqual(expect.any(String));
            }
            expect(atLaunch).toEqual({
              gates: ['superseded', 'superseded'],
              intent: 'FAILED',
              told: 1,
            });
            // Only the pending gates of the run that failed were written at all.
            expect(gateWrites()).toEqual([`HUMAN#${LEFT}`, 'HUMAN#left-unbound'].toSorted());
            expect(gateRow(id, 'asked-by-another-run')).toEqual(kept.another);
            expect(kept.another).toMatchObject({ status: 'pending', answer: null });
            expect(gateRow(id, 'answered-before')).toEqual(kept.answered);
            expect(gateRow(id, 'closed-before')).toEqual(kept.closed);
            // The callback of the gate of that run that had one is told why,
            // as a cancel tells it, and no other callback.
            expect(told()).toEqual([
              { CallbackId: 'cb-left', Result: { cancelled: true, reason } },
            ]);
            expect(metaOf(id)).toMatchObject({ status: 'CREATED', startedBy: resumer });
            expect(orchestratorInvokes()).toHaveLength(1);
          });

          // The row of a resume whose loop never came is being started, and
          // still names the run that failed.
          it('closes a gate of the run that failed that is still pending when the resumed intent was never picked up and is started again', async () => {
            const { sub, projectId, id } = await seedFailed();
            expect((await start(sub, projectId, id, {})).statusCode).toBe(202);
            setStatus(id, { updatedAt: ago(5 * MINUTE) });
            expect(metaOf(id)).toMatchObject({
              status: 'CREATED',
              orchestratorRunId: 'run-failed',
              orchestratorStartedAt: null,
            });
            // A gate that the first resume could not close.
            seedGate(id, LEFT, { stageInstanceId: null, callbackId: 'cb-left' });
            gateRow(id, LEFT).orchestratorRunId = 'run-failed';
            lambdaMock.resetHistory();

            const res = await start(sub, projectId, id, {});

            expect(res.statusCode, res.body).toBe(202);
            const reason = `resumed by ${sub}@x`;
            expect(gateRow(id, LEFT)).toMatchObject({ status: 'superseded', supersededBy: reason });
            expect(told()).toEqual([
              { CallbackId: 'cb-left', Result: { cancelled: true, reason } },
            ]);
            expect(orchestratorInvokes()).toHaveLength(1);
          });

          // An intent that was never picked up names no run, so no gate is
          // one of the run before. The loop of its first launch can come
          // after all while a start is on its way: it claims, runs a turn and
          // asks. The gate is the one of a live run.
          it('closes no gate for an intent that names no run: the loop that came after all and asked keeps its gate, and the start is refused', async () => {
            const { sub, projectId, id } = await seedNeverPickedUp();
            expect(metaOf(id).orchestratorRunId ?? null).toBeNull();
            const live = {};
            afterTheRead(() => {
              live.gate = loopAsks(id, 'run-late');
              live.rows = rowsOf(id);
            });
            ddbMock.resetHistory();

            const res = await start(sub, projectId, id, {});

            expect(res.statusCode).toBe(409);
            expect(JSON.parse(res.body)).toEqual(CHANGED);
            // Everything is as that run left it.
            expect(rowsOf(id)).toEqual(live.rows);
            expect(gateRow(id, live.gate)).toMatchObject({ status: 'pending', answer: null });
            expect(metaOf(id)).toMatchObject({
              status: 'WAITING',
              orchestratorRunId: 'run-late',
              pendingHumanTaskId: live.gate,
            });
            expect(gateWrites()).toEqual([]);
            expect(told()).toEqual([]);
            expect(orchestratorInvokes()).toHaveLength(0);

            // The member answers the question of that run.
            const answered = await answerGate(sub, projectId, id, live.gate, { answer: REPLY });
            expect(answered.statusCode, answered.body).toBe(200);
            expect(told()).toEqual([{ CallbackId: 'cb-run-late', Result: { answer: REPLY } }]);
          });

          // Two members resume a failed intent. The launch of the other one
          // lands after this request read the row, its loop claims, runs a
          // turn and asks, all before this request closes the gates of the
          // run it read.
          it('closes no gate of the run of another resume that asked between the read and the launch', async () => {
            const { sub, projectId, id } = await seedLeftWaiting();
            const live = {};
            afterTheRead(() => {
              // The other resume closed the gate that was left pending.
              Object.assign(gateRow(id, LEFT), {
                status: 'superseded',
                supersededBy: 'resumed by Mia Member',
                supersededAt: '2026-12-08T09:30:00.000Z',
              });
              setStatus(id, {
                failureReason: null,
                failure: null,
                startedBy: 'u-other',
                durableExecutionName: otherLaunch(id),
              });
              live.gate = loopAsks(id, 'run-other');
              live.rows = rowsOf(id);
            });
            ddbMock.resetHistory();

            const res = await start(sub, projectId, id, {});

            expect(res.statusCode).toBe(409);
            expect(JSON.parse(res.body)).toEqual(CHANGED);
            expect(rowsOf(id)).toEqual(live.rows);
            expect(gateRow(id, live.gate)).toMatchObject({
              status: 'pending',
              answer: null,
              orchestratorRunId: 'run-other',
            });
            expect(gateWrites()).toEqual([]);
            expect(told()).toEqual([]);
            expect(orchestratorInvokes()).toHaveLength(0);
          });

          it('closes no gate when a platform intent is started again, as before', async () => {
            const { sub, projectId, id } = await seedFailedPlatform();
            seedGate(id, LEFT, { callbackId: 'cb-left' });
            gateRow(id, LEFT).orchestratorRunId = 'run-failed';
            const before = structuredClone(gateRow(id, LEFT));
            ddbMock.resetHistory();

            const res = await start(sub, projectId, id, {});

            expect(res.statusCode, res.body).toBe(202);
            expect(metaOf(id)).toMatchObject({
              status: 'CREATED',
              orchestratorRunId: 'run-failed',
            });
            expect(gateRow(id, LEFT)).toEqual(before);
            expect(before).toMatchObject({ status: 'pending', answer: null });
            expect(gateWrites()).toEqual([]);
            expect(told()).toEqual([]);
          });

          it('lists no pending gate of the run before on the page of the intent', async () => {
            const { sub, projectId, id } = await seedLeftWaiting();
            seedGate(id, 'answered-before', { stageInstanceId: null, status: 'answered' });
            expect(await gatesOnPage(sub, projectId, id)).toEqual([
              { humanTaskId: 'answered-before', status: 'answered' },
              { humanTaskId: LEFT, status: 'pending' },
            ]);

            expect((await start(sub, projectId, id, {})).statusCode).toBe(202);

            expect(await gatesOnPage(sub, projectId, id)).toEqual([
              { humanTaskId: 'answered-before', status: 'answered' },
              { humanTaskId: LEFT, status: 'superseded' },
            ]);
            const page = JSON.parse((await request(sub, projectId, id, 'GET')).body);
            expect(page.intent).toMatchObject({ status: 'CREATED' });
            expect(page.gates.find((gate) => gate.humanTaskId === LEFT)).toMatchObject({
              status: 'superseded',
              answer: null,
              resumeAvailable: false,
            });
          });

          it.each([
            [
              'its durable execution is gone',
              Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' }),
            ],
            [
              'the callback has timed out',
              Object.assign(new Error('timed out'), { name: 'CallbackTimeoutException' }),
            ],
            ['the service cannot be reached', new Error('socket hang up')],
          ])(
            'resumes all the same when the callback of a gate cannot be told: %s',
            async (_label, error) => {
              const { sub, projectId, id } = await seedLeftWaiting();
              lambdaMock.on(SendDurableExecutionCallbackSuccessCommand).rejects(error);

              const res = await start(sub, projectId, id, {});

              expect(res.statusCode, res.body).toBe(202);
              expect(told().map((sent) => sent.CallbackId)).toEqual(['cb-left']);
              expect(gateRow(id, LEFT)).toMatchObject({
                status: 'superseded',
                supersededBy: `resumed by ${sub}@x`,
              });
              expect(metaOf(id)).toMatchObject({
                status: 'CREATED',
                failure: null,
                orchestratorRunId: 'run-failed',
              });
              expect(orchestratorInvokes()).toHaveLength(1);
            },
          );

          // The write that closes a gate can fail: the table throttles, or it
          // does not answer. A gate that is left pending would stay on the
          // page beside the question of the run that follows, and no answer
          // to it is taken, so such a resume launches nothing.
          describe('when the write that closes one fails', () => {
            const NOT_CLOSED = {
              error:
                'A question of the run before could not be closed; the intent was not resumed. Try again.',
              code: 'native_resume_gate_not_closed',
            };
            // The next `times` writes of each of these gates fail.
            const failWritesOf = (gates, times) => {
              const left = new Map(gates.map((gate) => [`HUMAN#${gate}`, times]));
              beforeUpdate = (input) => {
                const remaining = left.get(input.Key?.sk) ?? 0;
                if (remaining === 0) return;
                left.set(input.Key.sk, remaining - 1);
                throw Object.assign(new Error('The level of configured throughput was exceeded'), {
                  name: 'ProvisionedThroughputExceededException',
                });
              };
            };
            const expectNotResumed = (res) => {
              expect(res.statusCode, res.body).toBe(503);
              expect(JSON.parse(res.body)).toEqual(NOT_CLOSED);
              expect(orchestratorInvokes()).toHaveLength(0);
            };

            it('refuses the resume for as long as it fails and changes nothing, and resumes with the request whose write lands', async () => {
              const { sub, projectId, id } = await seedLeftWaiting();
              const before = rowsOf(id);
              failWritesOf([LEFT], 2);

              for (const attempt of [1, 2]) {
                ddbMock.resetHistory();
                expectNotResumed(await start(sub, projectId, id, {}));
                // The write was tried, and nothing of the intent has changed:
                // it is failed with its reason, and the gate is pending.
                expect(gateWrites(), `attempt ${attempt}`).toEqual([`HUMAN#${LEFT}`]);
                expect(rowsOf(id), `attempt ${attempt}`).toEqual(before);
                expect(told()).toEqual([]);
              }
              expect(metaOf(id)).toMatchObject({
                status: 'FAILED',
                orchestratorRunId: 'run-failed',
              });
              expect(gateRow(id, LEFT)).toMatchObject({ status: 'pending', answer: null });

              const res = await start(sub, projectId, id, {});

              expect(res.statusCode, res.body).toBe(202);
              const reason = `resumed by ${sub}@x`;
              expect(gateRow(id, LEFT)).toMatchObject({
                status: 'superseded',
                supersededBy: reason,
              });
              expect(told()).toEqual([
                { CallbackId: 'cb-left', Result: { cancelled: true, reason } },
              ]);
              expect(metaOf(id)).toMatchObject({ status: 'CREATED', failure: null });
              expect(orchestratorInvokes()).toHaveLength(1);
            });

            it('keeps closed what it could close, and the next request closes the rest and resumes', async () => {
              const { sub, projectId, id } = await seedLeftWaiting();
              seedGate(id, 'left-second', { stageInstanceId: null, callbackId: 'cb-second' });
              gateRow(id, 'left-second').orchestratorRunId = 'run-failed';
              const failed = structuredClone(metaOf(id));
              failWritesOf(['left-second'], 1);

              expectNotResumed(await start(sub, projectId, id, {}));

              const reason = `resumed by ${sub}@x`;
              const closed = structuredClone(gateRow(id, LEFT));
              expect(closed).toMatchObject({ status: 'superseded', supersededBy: reason });
              expect(gateRow(id, 'left-second')).toMatchObject({ status: 'pending', answer: null });
              expect(metaOf(id)).toEqual(failed);
              expect(told()).toEqual([
                { CallbackId: 'cb-left', Result: { cancelled: true, reason } },
              ]);
              ddbMock.resetHistory();

              const res = await start(sub, projectId, id, {});

              expect(res.statusCode, res.body).toBe(202);
              // Only the gate that was left is written, and only its callback
              // is told now.
              expect(gateWrites()).toEqual(['HUMAN#left-second']);
              expect(gateRow(id, LEFT)).toEqual(closed);
              expect(gateRow(id, 'left-second')).toMatchObject({
                status: 'superseded',
                supersededBy: reason,
              });
              expect(told()).toEqual([
                { CallbackId: 'cb-left', Result: { cancelled: true, reason } },
                { CallbackId: 'cb-second', Result: { cancelled: true, reason } },
              ]);
              expect(metaOf(id)).toMatchObject({ status: 'CREATED', failure: null });
              expect(orchestratorInvokes()).toHaveLength(1);
            });

            // The write of a gate is conditional on a gate that is pending. A
            // gate that is no longer pending when the write arrives needs
            // none: the condition refuses it, and that is no failure.
            it.each([
              ['answered', { answer: REPLY, answeredBy: 'u-earlier' }],
              ['closed', { supersededBy: 'cancelled by Mia Member' }],
            ])(
              'resumes when the gate was %s between the read and the write',
              async (label, fields) => {
                const { sub, projectId, id } = await seedLeftWaiting();
                const status = label === 'answered' ? 'answered' : 'superseded';
                beforeUpdate = (input) => {
                  if (input.Key?.sk !== `HUMAN#${LEFT}`) return;
                  Object.assign(gateRow(id, LEFT), { status, ...fields });
                };

                const res = await start(sub, projectId, id, {});

                expect(res.statusCode, res.body).toBe(202);
                expect(gateRow(id, LEFT)).toMatchObject({ status, ...fields });
                expect(gateRow(id, LEFT)).not.toHaveProperty('supersededBy', `resumed by ${sub}@x`);
                // Its callback is told nothing by this request.
                expect(told()).toEqual([]);
                expect(metaOf(id)).toMatchObject({ status: 'CREATED', failure: null });
                expect(orchestratorInvokes()).toHaveLength(1);
              },
            );
          });

          it('refuses an answer that is sent to such a gate afterwards, as for any gate that is not pending', async () => {
            const { sub, projectId, id } = await seedLeftWaiting();
            seedGate(id, 'answered-before', { stageInstanceId: null, status: 'answered' });
            Object.assign(gateRow(id, 'answered-before'), {
              questions: gateRow(id, LEFT).questions,
              answer: REPLY,
            });
            expect((await start(sub, projectId, id, {})).statusCode).toBe(202);
            const closed = structuredClone(gateRow(id, LEFT));
            const launched = structuredClone(metaOf(id));

            const late = await answerGate(sub, projectId, id, LEFT, { answer: REPLY });
            const again = await answerGate(sub, projectId, id, 'answered-before', {
              answer: REPLY,
            });

            expect(late.statusCode).toBe(409);
            expect(JSON.parse(late.body)).toEqual({
              error: 'Gate already answered or not pending',
            });
            expect(late.statusCode).toBe(again.statusCode);
            expect(late.body).toBe(again.body);
            expect(gateRow(id, LEFT)).toEqual(closed);
            expect(metaOf(id)).toEqual(launched);
            // The one callback that was told is the one the resume told.
            expect(told()).toEqual([
              {
                CallbackId: 'cb-left',
                Result: { cancelled: true, reason: `resumed by ${sub}@x` },
              },
            ]);
          });

          it.each([
            [
              'native execution is switched off',
              {
                refusal: [409, 'native_execution_disabled'],
                arrange: () => {
                  setNativeFlag('disabled');
                },
              },
            ],
            [
              'a stored setting of the space that is not valid',
              {
                refusal: [409, 'native_methodology_setting_invalid'],
                arrange: async ({ projectId }) => {
                  await saveMethodology(projectId, '{not json');
                },
              },
            ],
            ...OBSTACLES.map((obstacle) => [obstacle.name, obstacle]),
          ])('closes none while the resume is refused for %s', async (_label, obstacle) => {
            const seeded = await seedLeftWaiting({ without: INSTALL_DUE });
            const { sub, projectId, id } = seeded;
            const body = (await obstacle.arrange(seeded)) ?? {};
            const before = rowsOf(id);
            ddbMock.resetHistory();

            const res = await start(sub, projectId, id, body);

            expectRefused(res, ...obstacle.refusal);
            expect(rowsOf(id)).toEqual(before);
            expect(gateRow(id, LEFT)).toMatchObject({ status: 'pending', answer: null });
            expect(gateWrites()).toEqual([]);
            expect(told()).toEqual([]);
          });
        });

        // The event of a launch, given to the orchestrator as Start sent it:
        // the loop claims the launch that the event names, and no other.
        describe('the loop that a launch invokes', () => {
          const REFUSED = { ok: false, reason: 'native_storage_unavailable', detail: null };
          const retired = (id) => ({ ok: false, reason: 'retired', intentId: id });

          it.each([
            ['a first start', seedDraft, { agentCli: 'claude' }],
            ['a resume', seedFailed, {}],
          ])(
            'lets the loop of %s claim the launch it was invoked for',
            async (_label, seed, body) => {
              const { sub, projectId, id } = await seed();
              const before = structuredClone(metaOf(id));
              expect((await start(sub, projectId, id, body)).statusCode).toBe(202);
              const { Payload } = invoked().at(-1);
              expect(Payload.durableExecutionName).toBe(metaOf(id).durableExecutionName);

              const loop = await runLoop(Payload);

              expect(loop.result).toEqual(REFUSED);
              expect(loop.steps.slice(0, 2)).toEqual(['load-meta', 'native-claim']);
              expect(loop.runtime).toHaveBeenCalledOnce();
              const meta = metaOf(id);
              expect(meta).toMatchObject({
                status: 'FAILED',
                failure: { code: 'native_storage_unavailable' },
                durableExecutionName: Payload.durableExecutionName,
              });
              expect(meta.orchestratorRunId).toMatch(/^run-/);
              expect(meta.orchestratorRunId).not.toBe(before.orchestratorRunId ?? null);
              expect(meta.orchestratorStartedAt).toEqual(expect.any(String));
            },
          );

          it('retires the loop of the first launch, which writes nothing, once the intent was launched again; the loop of that launch claims it', async () => {
            const { sub, projectId, id, first } = await seedNeverPickedUp();
            expect((await start(sub, projectId, id, {})).statusCode).toBe(202);
            expect(orchestratorInvokes()).toHaveLength(1);
            const second = invoked().at(-1).Payload;
            expect(second.durableExecutionName).not.toBe(first.durableExecutionName);
            const launched = rowsOf(id);
            expect(metaOf(id)).toMatchObject({
              status: 'CREATED',
              durableExecutionName: second.durableExecutionName,
              orchestratorStartedAt: null,
            });

            // The execution of the first launch wakes up after all.
            const late = await runLoop(first);

            expect(late.result).toEqual(retired(id));
            expect(late.steps).toEqual(['load-meta', 'native-claim']);
            expect(late.runtime).not.toHaveBeenCalled();
            expect(late.stopSession).not.toHaveBeenCalled();
            expect(rowsOf(id)).toEqual(launched);

            // The execution of the second launch finds the intent as Start
            // left it.
            const own = await runLoop(second);
            expect(own.result).toEqual(REFUSED);
            expect(own.runtime).toHaveBeenCalledOnce();
            expect(metaOf(id)).toMatchObject({
              status: 'FAILED',
              durableExecutionName: second.durableExecutionName,
            });
            expect(metaOf(id).orchestratorRunId).toMatch(/^run-/);
          });

          // The hand-off of the second launch fails. Whether the loop of the
          // first launch wakes up before the rollback or after it, the intent
          // is left to a loop or to the next start.
          it('retires the loop of the first launch while the row names a launch whose hand-off fails, and leaves a row that Start takes again', async () => {
            const { sub, projectId, id, first } = await seedNeverPickedUp();
            const seen = {};
            lambdaMock
              .on(InvokeCommand, { FunctionName: 'orchestrator-test' })
              .callsFakeOnce(async () => {
                // Between the write of the launch and its rollback.
                seen.handedOff = rowsOf(id);
                seen.late = await runLoop(first);
                seen.after = rowsOf(id);
                throw new Error('invoke failed');
              });

            expect((await start(sub, projectId, id, {})).statusCode).toBe(500);

            expect(seen.late.result).toEqual(retired(id));
            expect(seen.late.steps).toEqual(['load-meta', 'native-claim']);
            expect(seen.late.runtime).not.toHaveBeenCalled();
            expect(seen.after).toEqual(seen.handedOff);
            // No claim is left on the row: it is being started, and names the
            // first launch again.
            const back = structuredClone(metaOf(id));
            expect(back).toMatchObject({
              status: 'CREATED',
              durableExecutionName: first.durableExecutionName,
              orchestratorStartedAt: null,
            });
            expect(back.orchestratorRunId ?? null).toBeNull();

            // A minute later Start takes it, and the loop of that launch runs.
            const clock = vi.spyOn(Date, 'now');
            try {
              clock.mockReturnValue(Date.parse(back.updatedAt) + MINUTE + 1);
              const res = await start(sub, projectId, id, {});
              expect(res.statusCode, res.body).toBe(202);
            } finally {
              clock.mockRestore();
            }
            const third = invoked().at(-1).Payload;
            expect(third.durableExecutionName).toBe(metaOf(id).durableExecutionName);
            expect(third.durableExecutionName).not.toBe(first.durableExecutionName);
            const own = await runLoop(third);
            expect(own.result).toEqual(REFUSED);
            expect(own.runtime).toHaveBeenCalledOnce();
            expect(metaOf(id).orchestratorRunId).toMatch(/^run-/);
          });

          it('lets the loop of the first launch claim the intent after the hand-off of a second launch failed', async () => {
            const { sub, projectId, id, first } = await seedNeverPickedUp();
            let second;
            lambdaMock
              .on(InvokeCommand, { FunctionName: 'orchestrator-test' })
              .callsFakeOnce((input) => {
                second = JSON.parse(Buffer.from(input.Payload).toString());
                throw new Error('invoke failed');
              });
            expect((await start(sub, projectId, id, {})).statusCode).toBe(500);
            expect(second.durableExecutionName).not.toBe(first.durableExecutionName);
            const back = rowsOf(id);

            // The execution of the launch whose hand-off threw began all the
            // same: the row does not name it any more.
            const stray = await runLoop(second);
            expect(stray.result).toEqual(retired(id));
            expect(stray.steps).toEqual(['load-meta', 'native-claim']);
            expect(rowsOf(id)).toEqual(back);

            // The execution of the first launch wakes up, and the intent is its.
            const own = await runLoop(first);
            expect(own.result).toEqual(REFUSED);
            expect(own.runtime).toHaveBeenCalledOnce();
            expect(metaOf(id)).toMatchObject({
              status: 'FAILED',
              durableExecutionName: first.durableExecutionName,
              failure: { code: 'native_storage_unavailable' },
            });
            expect(metaOf(id).orchestratorRunId).toMatch(/^run-/);
          });

          // Two members start an intent again that was never picked up. This
          // request reads the row, then the request of the other member reads
          // it, launches and is answered. A launch of this request would be a
          // second one, and its rollback would put the row back into the
          // launch that it read, which is no longer the one of the intent.
          it('refuses the start that read the row before another start of it landed, and leaves the intent to the loop of that start', async () => {
            const { sub, projectId, id, first } = await seedNeverPickedUp();
            const other = await member(projectId);
            // Only the first hand-off from here on succeeds.
            let handOffs = 0;
            lambdaMock.on(InvokeCommand, { FunctionName: 'orchestrator-test' }).callsFake(() => {
              handOffs += 1;
              if (handOffs > 1) throw new Error('invoke failed');
              return { StatusCode: 202 };
            });
            const landed = {};
            afterTheRead(async () => {
              landed.answer = await start(other, projectId, id, {});
              landed.rows = rowsOf(id);
            });

            const res = await start(sub, projectId, id, {});

            expect(landed.answer.statusCode, landed.answer.body).toBe(202);
            expect(res.statusCode).toBe(409);
            expect(JSON.parse(res.body)).toEqual({
              error: 'Intent changed while starting — refresh and retry',
            });
            // One launch, which is the one of the other member.
            expect(handOffs).toBe(1);
            expect(invoked()).toHaveLength(1);
            const launch = invoked()[0].Payload;
            expect(launch.durableExecutionName).not.toBe(first.durableExecutionName);
            expect(rowsOf(id)).toEqual(landed.rows);
            expect(metaOf(id)).toMatchObject({
              status: 'CREATED',
              startedBy: other,
              durableExecutionName: launch.durableExecutionName,
              orchestratorStartedAt: null,
            });

            // The loop of that launch finds the intent as its start left it.
            const own = await runLoop(launch);
            expect(own.result).toEqual(REFUSED);
            expect(own.runtime).toHaveBeenCalledOnce();
            expect(metaOf(id)).toMatchObject({
              status: 'FAILED',
              durableExecutionName: launch.durableExecutionName,
              failure: { code: 'native_storage_unavailable' },
            });
          });

          // The hand-off of a launch is in doubt for so long that the intent
          // is started once more, and then it fails. The rollback of the
          // launch that failed leaves the intent in the launch it names now.
          it('leaves the intent to the launch that the row names by the time a hand-off fails: the loop of that launch claims it', async () => {
            const { sub, projectId, id, first } = await seedNeverPickedUp();
            const seen = {};
            lambdaMock
              .on(InvokeCommand, { FunctionName: 'orchestrator-test' })
              .callsFakeOnce((input) => {
                seen.failed = JSON.parse(Buffer.from(input.Payload).toString());
                setStatus(id, {
                  durableExecutionName: otherLaunch(id),
                  startedBy: 'u-other',
                  updatedAt: ago(0),
                });
                seen.rows = rowsOf(id);
                throw new Error('invoke failed');
              });

            expect((await start(sub, projectId, id, {})).statusCode).toBe(500);

            expect(seen.failed.durableExecutionName).not.toBe(first.durableExecutionName);
            expect(rowsOf(id)).toEqual(seen.rows);
            // Neither the first launch nor the one whose hand-off failed is
            // the launch of the intent any more.
            for (const event of [first, seen.failed]) {
              const stray = await runLoop(event);
              expect(stray.result).toEqual(retired(id));
              expect(stray.steps).toEqual(['load-meta', 'native-claim']);
              expect(stray.runtime).not.toHaveBeenCalled();
            }
            expect(rowsOf(id)).toEqual(seen.rows);

            const own = await runLoop({ ...seen.failed, durableExecutionName: otherLaunch(id) });
            expect(own.result).toEqual(REFUSED);
            expect(own.runtime).toHaveBeenCalledOnce();
            expect(metaOf(id)).toMatchObject({
              status: 'FAILED',
              durableExecutionName: otherLaunch(id),
              failure: { code: 'native_storage_unavailable' },
            });
            expect(metaOf(id).orchestratorRunId).toMatch(/^run-/);
          });

          it('writes the ARN of a hand-off that is answered late onto no other launch: the watchdog leaves the run of that launch alone', async () => {
            const { sub, projectId, id } = await seedNeverPickedUp();
            const other = await member(projectId);
            const arnOf = (name) =>
              `arn:aws:lambda:eu-west-1:123:function:orchestrator-test:1/durable-execution/${name}`;
            const seen = {};
            let handOffs = 0;
            const clock = vi.spyOn(Date, 'now');
            const began = Date.now();
            clock.mockReturnValue(began);
            lambdaMock
              .on(InvokeCommand, { FunctionName: 'orchestrator-test' })
              .callsFake(async (input) => {
                handOffs += 1;
                if (handOffs > 1) return { StatusCode: 202, DurableExecutionArn: arnOf('other') };
                // The hand-off of this start is in doubt for more than a minute, and
                // another member starts the intent again meanwhile.
                seen.slow = JSON.parse(Buffer.from(input.Payload).toString());
                clock.mockReturnValue(began + MINUTE + 1000);
                seen.other = await start(other, projectId, id, {});
                seen.afterOther = structuredClone(metaOf(id));
                // Then the service answers the first hand-off after all.
                return { StatusCode: 202, DurableExecutionArn: arnOf('slow') };
              });
            let res;
            try {
              res = await start(sub, projectId, id, {});
            } finally {
              clock.mockRestore();
            }
            expect(res.statusCode).toBe(202);
            expect(seen.other.statusCode).toBe(202);

            // The row names the launch of the other member, with the ARN of that launch.
            expect(seen.afterOther.durableExecutionArn).toBe(arnOf('other'));
            expect(seen.afterOther.durableExecutionName).not.toBe(seen.slow.durableExecutionName);
            expect(metaOf(id).durableExecutionName).toBe(seen.afterOther.durableExecutionName);
            expect(metaOf(id).durableExecutionArn).toBe(arnOf('other'));

            // The loop of the slow launch is retired, and the loop of the other one
            // runs: the row as a live loop leaves it.
            expect((await runLoop(seen.slow)).result).toMatchObject({
              ok: false,
              reason: 'retired',
            });
            setStatus(id, {
              status: 'RUNNING',
              orchestratorRunId: 'run-other',
              orchestratorStartedAt: new Date().toISOString(),
              orchestratorExpiresAt: new Date(Date.now() + 3600e3).toISOString(),
            });
            recordGrantRetirement();
            // The execution of the slow launch has returned; the one of the other runs.
            lambdaMock.on(GetDurableExecutionCommand).callsFake((input) => ({
              Status: input.DurableExecutionArn === arnOf('slow') ? 'SUCCEEDED' : 'RUNNING',
            }));
            await handler({
              action: 'repair-durable-executions',
              candidates: [structuredClone(metaOf(id))],
            });
            expect(metaOf(id)).toMatchObject({ status: 'RUNNING', orchestratorRunId: 'run-other' });
            expect(metaOf(id).failureReason ?? null).toBeNull();
          });
        });

        // A run that failed may have ended on a grant it could not retire.
        describe('grant retirements the run that failed left pending', () => {
          let recorder = null;
          afterEach(() => {
            recorder?.restore();
            recorder = null;
          });
          const seedPending = () =>
            seedFailed({ row: { pendingGrantRetirements: new Set(['jti-unretired']) } });

          it('retires them before the launch', async () => {
            const { sub, projectId, id } = await seedPending();
            recorder = recordGrantRetirement();
            // What is retired by the time the launch is first written.
            let retiredAtLaunch = null;
            beforeMetaUpdate = (input) => {
              if (input.ExpressionAttributeValues?.[':status'] !== 'CREATED') return;
              retiredAtLaunch ??= recorder.grantRetirements.map((retired) => retired.pk);
            };

            const res = await start(sub, projectId, id, {});

            expect(res.statusCode, res.body).toBe(202);
            expect(recorder.grantRetirements).toEqual([
              expect.objectContaining({
                pk: 'GRANT#jti-unretired',
                executionId: id,
                outcome: 'pending_retry',
              }),
            ]);
            expect(retiredAtLaunch).toEqual(['GRANT#jti-unretired']);
            expect(metaOf(id).pendingGrantRetirements).toBeUndefined();
            expect(metaOf(id)).toMatchObject({
              status: 'CREATED',
              orchestratorRunId: 'run-failed',
            });
            expect(orchestratorInvokes()).toHaveLength(1);
          });

          it('answers 503 while one cannot be retired, and launches nothing', async () => {
            const { sub, projectId, id } = await seedPending();
            recorder = recordGrantRetirement({ failGrantsWith: new Error('down') });
            const before = structuredClone(metaOf(id));

            const res = await start(sub, projectId, id, {});

            expectRefused(res, 503, 'grant_retirement_unavailable');
            expect(metaOf(id)).toEqual(before);
          });

          it('retires one that was recorded after the read, then launches', async () => {
            const { sub, projectId, id } = await seedFailed();
            recorder = recordGrantRetirement();
            let injected = false;
            beforeMetaUpdate = (input) => {
              if (injected || !input.ConditionExpression?.includes('pendingGrantRetirements'))
                return;
              injected = true;
              metaOf(id).pendingGrantRetirements = new Set(['jti-late']);
            };

            const res = await start(sub, projectId, id, {});

            expect(res.statusCode, res.body).toBe(202);
            expect(injected).toBe(true);
            expect(recorder.grantRetirements.map((retired) => retired.pk)).toEqual([
              'GRANT#jti-late',
            ]);
            expect(metaOf(id).pendingGrantRetirements).toBeUndefined();
            expect(metaOf(id).status).toBe('CREATED');
            expect(orchestratorInvokes()).toHaveLength(1);
          });
        });

        it('leaves the restart of a platform intent as it was: no flag, no methodology, no minute', async () => {
          const sub = `u-${randomUUID()}`;
          const projectId = await seedV2Project(sub);
          const { id } = JSON.parse((await createIntent(sub, projectId)).body);
          expect((await start(sub, projectId, id, { agentCli: 'kiro' })).statusCode).toBe(202);
          setStatus(id, { status: 'FAILED', orchestratorRunId: 'run-failed', ...FAILURE });
          // Nothing a native start needs is in order, and none of it is asked.
          setNativeFlag('disabled');
          await saveMethodology(projectId, JSON.stringify(SETTING));
          const asked = connectionsAre(
            connection({ status: 'invalid', invalidReason: 'provider_forbidden' }),
          );
          const reads = flagReads().length;

          const res = await start(sub, projectId, id, {});

          expect(res.statusCode, res.body).toBe(202);
          expect(metaOf(id)).toMatchObject({
            status: 'CREATED',
            agentCli: 'kiro',
            failureReason: null,
            failure: null,
            orchestratorStartedAt: null,
          });
          expect(metaOf(id)).not.toHaveProperty('nativeMethodology');
          expect(orchestratorInvokes()).toHaveLength(2);

          // A platform intent that is being started is started again at once.
          expect((await start(sub, projectId, id, {})).statusCode).toBe(202);
          expect(orchestratorInvokes()).toHaveLength(3);
          // No event of a platform launch names its durable execution.
          for (const { Payload } of invoked()) {
            expect(Payload).toStrictEqual({ action: 'start', intentId: id, executionId: id });
          }
          expect(flagReads()).toHaveLength(reads);
          expect(asked).toEqual([]);
          expect(agentcoreMock.calls()).toHaveLength(0);
        });
      });
    });

    // Cancel during a turn: the coding CLI runs in the intent's runtime
    // session, and the orchestrator loop is awake.
    describe('cancel', () => {
      const RUNTIME = {
        runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/native',
        runtimeEndpoint: 'revision_r_3',
      };
      const cancel = (sub, projectId, intentId) =>
        request(sub, projectId, intentId, 'POST', '/cancel');
      const running = async (create = createNative) => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        const { id } = JSON.parse((await create(sub, projectId)).body);
        setStatus(id, { status: 'RUNNING', orchestratorRunId: 'run-7', environment: RUNTIME });
        return { sub, projectId, id };
      };
      const eventsOf = (intentId) =>
        [...procStore.values()].filter(
          (row) => row.pk === `EXEC#${intentId}` && String(row.sk).startsWith('EVENT#'),
        );
      const eventTypesOf = (intentId) =>
        eventsOf(intentId).map((event) => event.eventType ?? event.type);
      // What the row and the timeline hold in the moment the session is stopped.
      const seenAtStop = (intentId) => {
        const seen = [];
        agentcoreMock.on(StopRuntimeSessionCommand).callsFake(async () => {
          seen.push({ meta: structuredClone(metaOf(intentId)), events: eventTypesOf(intentId) });
          return {};
        });
        return seen;
      };

      it('cancels a native intent during a turn: stops its session and fences its loop', async () => {
        const { sub, projectId, id } = await running();

        const res = await cancel(sub, projectId, id);

        expect(res.statusCode).toBe(200);
        expect(JSON.parse(res.body)).toMatchObject({ id, engine: 'native', status: 'CANCELLED' });
        const meta = metaOf(id);
        expect(meta.status).toBe('CANCELLED');
        expect(meta.completedAt).toEqual(expect.any(String));
        // Every write of the loop is conditional on this id.
        expect(meta.orchestratorRunId).toBeNull();
        // Stopping the session is what stops the CLI.
        const stops = agentcoreMock
          .commandCalls(StopRuntimeSessionCommand)
          .map((call) => call.args[0].input);
        expect(stops).toHaveLength(1);
        expect(stops[0]).toMatchObject({
          agentRuntimeArn: RUNTIME.runtimeArn,
          qualifier: RUNTIME.runtimeEndpoint,
          runtimeSessionId: intentSessionIdFor(id),
        });
        // A native prepare pushes no branch, so none is cleaned up.
        expect(orchestratorInvokes()).toHaveLength(0);
        expect(eventsOf(id).map((event) => event.eventType ?? event.type)).toContain(
          'v2.execution.cancelled',
        );
      });

      // Stopping a session takes seconds in a deployment. What dies with it
      // reports meanwhile, and the loop writes that as the failure of the run
      // for as long as the row names its run.
      it('fences the loop of a native intent before it stops the session', async () => {
        const { sub, projectId, id } = await running();
        const stops = seenAtStop(id);

        const res = await cancel(sub, projectId, id);

        expect(res.statusCode).toBe(200);
        expect(stops).toHaveLength(1);
        expect(stops[0].meta).toMatchObject({ status: 'CANCELLED', orchestratorRunId: null });
        expect(stops[0].events).toContain('v2.execution.cancelled');
      });

      it('takes the run id off a native intent that is cancelled while it waits', async () => {
        const { sub, projectId, id } = await running();
        setStatus(id, { status: 'WAITING', pendingHumanTaskId: 'native-question' });
        seedGate(id, 'native-question', { stageInstanceId: null, callbackId: 'cb-native' });

        const res = await cancel(sub, projectId, id);

        expect(res.statusCode).toBe(200);
        expect(metaOf(id)).toMatchObject({ status: 'CANCELLED', pendingHumanTaskId: null });
        expect(metaOf(id).orchestratorRunId).toBeNull();
        expect(procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#native-question')).status).toBe(
          'superseded',
        );
        const woken = lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand);
        expect(woken.map((call) => call.args[0].input.CallbackId)).toEqual(['cb-native']);
        expect(orchestratorInvokes()).toHaveLength(0);
      });

      it('still cancels a native intent whose run fails between the read and the write', async () => {
        const { sub, projectId, id } = await running();
        // The turn fails, and the loop writes it, before the CANCELLED write.
        beforeMetaUpdate = () => {
          beforeMetaUpdate = null;
          setStatus(id, { status: 'FAILED', failureReason: 'native_turn_failed' });
        };

        const res = await cancel(sub, projectId, id);

        expect(res.statusCode).toBe(200);
        expect(metaOf(id).status).toBe('CANCELLED');
        expect(metaOf(id).orchestratorRunId).toBeNull();
      });

      it('still cancels a native intent whose turn ends at a question between the read and the write', async () => {
        const { sub, projectId, id } = await running();
        // The loop opens the gate of the turn's question before the CANCELLED write.
        beforeMetaUpdate = () => {
          beforeMetaUpdate = null;
          setStatus(id, { status: 'WAITING', pendingHumanTaskId: 'native-question' });
          seedGate(id, 'native-question', { stageInstanceId: null, callbackId: 'cb-late' });
        };

        const res = await cancel(sub, projectId, id);

        expect(res.statusCode).toBe(200);
        expect(metaOf(id)).toMatchObject({ status: 'CANCELLED', pendingHumanTaskId: null });
        expect(metaOf(id).orchestratorRunId).toBeNull();
        // The gate that came in between is retired with the run.
        expect(procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#native-question')).status).toBe(
          'superseded',
        );
        const woken = lambdaMock.commandCalls(SendDurableExecutionCallbackSuccessCommand);
        expect(woken.map((call) => call.args[0].input.CallbackId)).toEqual(['cb-late']);
      });

      it('still cancels a native intent whose answer starts a turn between the read and the write', async () => {
        const { sub, projectId, id } = await running();
        setStatus(id, { status: 'WAITING', pendingHumanTaskId: 'native-question' });
        seedGate(id, 'native-question', { stageInstanceId: null, status: 'answered' });
        // The loop takes the answer and marks the intent running again.
        beforeMetaUpdate = () => {
          beforeMetaUpdate = null;
          setStatus(id, { status: 'RUNNING', pendingHumanTaskId: null });
        };

        const res = await cancel(sub, projectId, id);

        expect(res.statusCode).toBe(200);
        expect(metaOf(id).status).toBe('CANCELLED');
        expect(metaOf(id).orchestratorRunId).toBeNull();
      });

      it('stops the session after the write that finishes a cancel which lost against the loop', async () => {
        const { sub, projectId, id } = await running();
        setStatus(id, { status: 'WAITING', pendingHumanTaskId: 'native-question' });
        seedGate(id, 'native-question', { stageInstanceId: null, status: 'answered' });
        beforeMetaUpdate = () => {
          beforeMetaUpdate = null;
          setStatus(id, { status: 'RUNNING', pendingHumanTaskId: null });
        };
        const stops = seenAtStop(id);

        const res = await cancel(sub, projectId, id);

        expect(res.statusCode).toBe(200);
        // The turn that the answer started is the one the stop ends.
        expect(stops).toHaveLength(1);
        expect(stops[0].meta).toMatchObject({ status: 'CANCELLED', orchestratorRunId: null });
      });

      it('leaves a platform intent that moved on meanwhile refused, as before', async () => {
        const { sub, projectId, id } = await running(createIntent);
        setStatus(id, { status: 'WAITING' });
        beforeMetaUpdate = () => {
          beforeMetaUpdate = null;
          setStatus(id, { status: 'RUNNING' });
        };

        const res = await cancel(sub, projectId, id);

        expect(res.statusCode).toBe(409);
        expect(JSON.parse(res.body)).toEqual({ error: 'Intent is RUNNING, cannot cancel' });
        expect(metaOf(id)).toMatchObject({ status: 'RUNNING', orchestratorRunId: 'run-7' });
      });

      it.each([
        ['another run took the intent over', { status: 'FAILED', orchestratorRunId: 'run-8' }],
        ['the intent ended', { status: 'SUCCEEDED' }],
      ])('does not cancel a native intent when %s meanwhile', async (_label, patch) => {
        const { sub, projectId, id } = await running();
        beforeMetaUpdate = () => {
          beforeMetaUpdate = null;
          setStatus(id, patch);
        };

        const res = await cancel(sub, projectId, id);

        expect(res.statusCode).toBe(409);
        expect(metaOf(id)).toMatchObject({ orchestratorRunId: 'run-7', ...patch });
        // The session is the intent's, so it may serve the run that took over.
        expect(agentcoreMock.commandCalls(StopRuntimeSessionCommand)).toHaveLength(0);
      });

      it.each(['DRAFT', 'SUCCEEDED', 'CANCELLED'])(
        'does not cancel a native intent that is %s',
        async (status) => {
          const { sub, projectId, id } = await running();
          setStatus(id, { status });
          const before = structuredClone(metaOf(id));

          const res = await cancel(sub, projectId, id);

          expect(res.statusCode).toBe(409);
          expect(JSON.parse(res.body).error).toBe(`Intent is ${status}, cannot cancel`);
          expect(metaOf(id)).toEqual(before);
          expect(agentcoreMock.calls()).toHaveLength(0);
        },
      );

      it('still refuses to cancel a platform intent while it is running', async () => {
        const { sub, projectId, id } = await running(createIntent);
        const before = structuredClone(metaOf(id));

        const res = await cancel(sub, projectId, id);

        expect(res.statusCode).toBe(409);
        expect(JSON.parse(res.body)).toEqual({ error: 'Intent is RUNNING, cannot cancel' });
        expect(metaOf(id)).toEqual(before);
        expect(agentcoreMock.calls()).toHaveLength(0);
      });

      it('leaves the cancel of a parked platform intent as it was', async () => {
        const { sub, projectId, id } = await running(createIntent);
        setStatus(id, { status: 'WAITING' });
        const stops = seenAtStop(id);

        const res = await cancel(sub, projectId, id);

        expect(res.statusCode).toBe(200);
        // Its session is stopped first: no agent runs in it.
        expect(stops.map((stop) => stop.meta.status)).toEqual(['WAITING']);
        // The run id stays, and the orchestrator is asked to clean up branches.
        expect(metaOf(id)).toMatchObject({ status: 'CANCELLED', orchestratorRunId: 'run-7' });
        const cleanups = orchestratorInvokes().map((call) =>
          JSON.parse(Buffer.from(call.args[0].input.Payload).toString()),
        );
        expect(cleanups).toEqual([
          expect.objectContaining({ action: 'cleanup-branches', intentId: id, runId: 'run-7' }),
        ]);
      });
    });

    // The answer to the question of a turn starts the next turn.
    describe('the answer to a question', () => {
      const GATE = 'native-question';
      const REPLY = { answers: [{ selectedOptions: [], freeText: 'Take the small plan.' }] };
      // A native intent waiting at the question of a turn, as the loop leaves it.
      const waiting = async () => {
        const owner = `u-${randomUUID()}`;
        const projectId = await seedV2Project(owner);
        const { id } = JSON.parse((await createNative(owner, projectId)).body);
        setStatus(id, { status: 'WAITING', pendingHumanTaskId: GATE, orchestratorRunId: 'run-7' });
        seedGate(id, GATE, { stageInstanceId: null, callbackId: 'cb-native' });
        const gateKey = keyOf(`EXEC#${id}`, `HUMAN#${GATE}`);
        // A question without options: the answer is free text.
        procStore.get(gateKey).questions = JSON.stringify([
          { text: 'Which plan do you want?', type: 'single', options: [] },
        ]);
        return { owner, projectId, id, gateKey };
      };
      const callbacks = () =>
        lambdaMock
          .commandCalls(SendDurableExecutionCallbackSuccessCommand)
          .map((call) => call.args[0].input);
      const expectStillPending = (gateKey, before) => {
        expect(procStore.get(gateKey)).toEqual(before);
        expect(procStore.get(gateKey)).toMatchObject({ status: 'pending', answer: null });
        expect(callbacks()).toHaveLength(0);
      };

      it('records a free-text answer with the member who gave it and completes the callback of the gate', async () => {
        const { owner, projectId, id, gateKey } = await waiting();
        const member = `u-${randomUUID()}`;
        await seedMembership(projectId, member, 'member');

        const res = await answerGate(member, projectId, id, GATE, { answer: REPLY });

        expect(res.statusCode).toBe(200);
        expect(JSON.parse(res.body)).toMatchObject({ status: 'answered', answer: REPLY });
        expect(procStore.get(gateKey)).toMatchObject({
          status: 'answered',
          answer: REPLY,
          answeredBy: member,
          answeredByName: `${member}@x`,
        });
        expect(procStore.get(gateKey).answeredBy).not.toBe(owner);
        // One answer, one callback: the loop starts one turn from it.
        const sent = callbacks();
        expect(sent).toHaveLength(1);
        expect(sent[0].CallbackId).toBe('cb-native');
        expect(JSON.parse(Buffer.from(sent[0].Result).toString())).toEqual({ answer: REPLY });

        // A second submit finds the gate answered and completes nothing.
        const again = await answerGate(owner, projectId, id, GATE, { answer: REPLY });
        expect(again.statusCode).toBe(409);
        expect(procStore.get(gateKey).answeredBy).toBe(member);
        expect(callbacks()).toHaveLength(1);
      });

      it('takes no answer while native execution is switched off, and leaves the gate pending', async () => {
        const { owner, projectId, id, gateKey } = await waiting();
        const viewer = `u-${randomUUID()}`;
        await seedMembership(projectId, viewer, 'viewer');
        const before = structuredClone(procStore.get(gateKey));
        setNativeFlag('disabled');

        const res = await answerGate(owner, projectId, id, GATE, { answer: REPLY });

        expect(res.statusCode).toBe(409);
        expect(JSON.parse(res.body)).toEqual({
          error: 'Native execution is disabled',
          code: 'native_execution_disabled',
        });
        expectStillPending(gateKey, before);
        expect(metaOf(id).status).toBe('WAITING');
        // Who may answer is decided first, whatever the flag says.
        const reads = flagReads().length;
        for (const sub of [viewer, `stranger-${randomUUID()}`]) {
          expect((await answerGate(sub, projectId, id, GATE, { answer: REPLY })).statusCode).toBe(
            403,
          );
        }
        expect(flagReads()).toHaveLength(reads);

        // Switched on again, the same gate takes the answer.
        setNativeFlag('enabled');
        expect((await answerGate(owner, projectId, id, GATE, { answer: REPLY })).statusCode).toBe(
          200,
        );
        expect(callbacks()).toHaveLength(1);
      });

      it('takes no note to the agent beside the answer', async () => {
        const { owner, projectId, id, gateKey } = await waiting();
        const before = structuredClone(procStore.get(gateKey));

        const res = await answerGate(owner, projectId, id, GATE, {
          answer: REPLY,
          steering: 'Use the other repository.',
        });

        expect(res.statusCode).toBe(409);
        expect(JSON.parse(res.body)).toEqual({
          error: 'A note to the agent is not supported for a native intent',
          code: 'not_supported_for_native',
        });
        expectStillPending(gateKey, before);
        expect(
          [...procStore.values()].filter(
            (row) => row.pk === `EXEC#${id}` && String(row.sk).startsWith('STEER#'),
          ),
        ).toEqual([]);

        // A blank note is none.
        const blank = await answerGate(owner, projectId, id, GATE, {
          answer: REPLY,
          steering: '   ',
        });
        expect(blank.statusCode).toBe(200);
      });

      it.each(['approved', 'rejected'])('takes no answer with the status %s', async (status) => {
        const { owner, projectId, id, gateKey } = await waiting();
        const before = structuredClone(procStore.get(gateKey));

        const res = await answerGate(owner, projectId, id, GATE, { status, answer: REPLY });

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body).code).toBe('invalid_gate_status');
        expect(JSON.parse(res.body).error).toMatch(/must be answered/);
        expectStillPending(gateKey, before);
      });

      it.each([
        ['no answer', undefined],
        ['an answer in the form of a stage decision', { decision: 'approve' }],
        ['a reply without words', { answers: [{ selectedOptions: [], freeText: '   ' }] }],
        ['an option the question does not have', { answers: [{ selectedOptions: [0] }] }],
        ['more answers than questions', { answers: [REPLY.answers[0], REPLY.answers[0]] }],
      ])('takes no answer that a turn cannot be given: %s', async (_label, answer) => {
        const { owner, projectId, id, gateKey } = await waiting();
        const before = structuredClone(procStore.get(gateKey));

        const res = await answerGate(owner, projectId, id, GATE, { answer });

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body).code).toBe('native_answer_invalid');
        expectStillPending(gateKey, before);
      });

      // The size of an answer is the rule of every gate and comes first: 64 KiB
      // of stored JSON, which is less than a turn takes as a reply.
      it.each([
        ['a turn could be given', 70_000],
        ['is too long for a turn as well', 100_001],
      ])('takes no reply over the size of an answer, one that %s', async (_label, letters) => {
        const { owner, projectId, id, gateKey } = await waiting();
        const before = structuredClone(procStore.get(gateKey));

        const res = await answerGate(owner, projectId, id, GATE, {
          answer: { answers: [{ selectedOptions: [], freeText: 'x'.repeat(letters) }] },
        });

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body).code).toBe('gate_answer_too_large');
        expectStillPending(gateKey, before);
      });

      it('takes a reply just under the size of an answer', async () => {
        const { owner, projectId, id, gateKey } = await waiting();
        const reply = 'x'.repeat(65_000);

        const res = await answerGate(owner, projectId, id, GATE, {
          answer: { answers: [{ selectedOptions: [], freeText: reply }] },
        });

        expect(res.statusCode).toBe(200);
        expect(procStore.get(gateKey)).toMatchObject({
          status: 'answered',
          answer: { answers: [{ selectedOptions: [], freeText: reply }] },
        });
      });

      // The questions a turn reported, each with its choices, below what it said.
      describe('to the questions a turn reported', () => {
        const SAID = '# Requirements are captured\n\n| Topic | Questions |\n|---|---|';
        const QUESTIONS = [
          {
            text: 'Q1. Which scene?',
            type: 'single',
            options: [
              { label: 'A', description: 'Daytime skyline' },
              { label: 'B', description: 'Night skyline' },
            ],
          },
          {
            text: 'Q2. Which extras?',
            type: 'multi',
            options: [{ label: 'Best score' }, { label: 'Pause' }, { label: 'Start screen' }],
          },
          { text: 'Q3. What is it called?', type: 'single', options: [] },
        ];
        const PICKS = {
          answers: [
            { selectedOptions: [1] },
            { selectedOptions: [0, 2], freeText: 'and a mute key' },
            { selectedOptions: [], freeText: 'Skyline Flap' },
          ],
        };
        const asked = async () => {
          const at = await waiting();
          Object.assign(procStore.get(at.gateKey), {
            questions: JSON.stringify(QUESTIONS),
            message: SAID,
          });
          return at;
        };

        it('records the picks and the text for each of them, and completes the callback once', async () => {
          const { owner, projectId, id, gateKey } = await asked();
          const member = `u-${randomUUID()}`;
          await seedMembership(projectId, member, 'member');

          const res = await answerGate(member, projectId, id, GATE, { answer: PICKS });

          expect(res.statusCode).toBe(200);
          expect(JSON.parse(res.body)).toMatchObject({
            status: 'answered',
            answer: PICKS,
            message: SAID,
          });
          expect(procStore.get(gateKey)).toMatchObject({
            status: 'answered',
            answer: PICKS,
            answeredBy: member,
          });
          const sent = callbacks();
          expect(sent).toHaveLength(1);
          expect(JSON.parse(Buffer.from(sent[0].Result).toString())).toEqual({ answer: PICKS });
          expect((await answerGate(owner, projectId, id, GATE, { answer: PICKS })).statusCode).toBe(
            409,
          );
          expect(callbacks()).toHaveLength(1);
        });

        it('keeps what it read of an answer and nothing else that came with it', async () => {
          const { owner, projectId, id, gateKey } = await asked();
          // Four times this is within the size of an answer, which comes first.
          const padding = 'x'.repeat(15_000);

          const res = await answerGate(owner, projectId, id, GATE, {
            answer: {
              answers: [
                { selectedOptions: [1, 1], freeText: '', note: padding },
                { selectedOptions: [2, 0, 2], freeText: `  and a mute key${' '.repeat(15_000)}` },
                { freeText: 'Skyline Flap\n', selectedOptions: [], extra: [padding] },
              ],
              padding,
            },
          });

          expect(res.statusCode).toBe(200);
          const kept = {
            answers: [
              { selectedOptions: [1] },
              { selectedOptions: [2, 0], freeText: 'and a mute key' },
              { selectedOptions: [], freeText: 'Skyline Flap' },
            ],
          };
          expect(procStore.get(gateKey).answer).toEqual(kept);
          expect(JSON.parse(res.body).answer).toEqual(kept);
          expect(JSON.parse(Buffer.from(callbacks()[0].Result).toString())).toEqual({
            answer: kept,
          });
        });

        it.each([
          ['an answer for some of them', { answers: PICKS.answers.slice(0, 2) }],
          [
            'two choices where one can be taken',
            { answers: [{ selectedOptions: [0, 1] }, PICKS.answers[1], PICKS.answers[2]] },
          ],
          [
            'a choice of another question',
            { answers: [{ selectedOptions: [2] }, PICKS.answers[1], PICKS.answers[2]] },
          ],
          [
            'a choice for a question that has none',
            { answers: [PICKS.answers[0], PICKS.answers[1], { selectedOptions: [0] }] },
          ],
          [
            'one of them left without a choice and without a text',
            {
              answers: [PICKS.answers[0], { selectedOptions: [], freeText: ' ' }, PICKS.answers[2]],
            },
          ],
        ])('takes no answer with %s, and leaves the gate pending', async (_label, answer) => {
          const { owner, projectId, id, gateKey } = await asked();
          const before = structuredClone(procStore.get(gateKey));

          const res = await answerGate(owner, projectId, id, GATE, { answer });

          expect(res.statusCode).toBe(400);
          expect(JSON.parse(res.body)).toEqual({
            error:
              'The answer does not fit the questions: answer each of them with one of its options or with a reply',
            code: 'native_answer_invalid',
          });
          expectStillPending(gateKey, before);
        });

        it('lets neither a viewer nor a non-member answer them', async () => {
          const { projectId, id, gateKey } = await asked();
          const viewer = `u-${randomUUID()}`;
          await seedMembership(projectId, viewer, 'viewer');
          const before = structuredClone(procStore.get(gateKey));

          for (const sub of [viewer, `stranger-${randomUUID()}`]) {
            const res = await answerGate(sub, projectId, id, GATE, { answer: PICKS });
            expect(res.statusCode).toBe(403);
          }
          expectStillPending(gateKey, before);
        });

        // The page saves the draft of an answer while members write it. The
        // gate holds it beside what the turn said until the answer is given.
        it('saves the draft of an answer to them, and takes the answer after it', async () => {
          const { owner, projectId, id, gateKey } = await asked();
          const draft = {
            answers: [
              { selectedOptions: [1] },
              { selectedOptions: [0, 2], freeText: 'and a mute' },
              { selectedOptions: [] },
            ],
          };
          const save = (body) =>
            handler({
              httpMethod: 'PUT',
              path: `/projects/${projectId}/intents/${id}/gates/${GATE}/draft`,
              pathParameters: { projectId, intentId: id, humanTaskId: GATE },
              body: JSON.stringify(body),
              ...claims(owner),
            });

          const saved = await save(draft);

          expect(saved.statusCode).toBe(200);
          expect(JSON.parse(saved.body)).toMatchObject({
            status: 'pending',
            message: SAID,
            draftAnswer: draft,
          });
          expect(JSON.parse(JSON.parse(saved.body).questions)).toEqual(QUESTIONS);
          expect(procStore.get(gateKey)).toMatchObject({ status: 'pending', draftAnswer: draft });
          expect(callbacks()).toHaveLength(0);
          // One entry for each question, as for the answer.
          expect((await save({ answers: draft.answers.slice(0, 2) })).statusCode).toBe(400);
          expect(procStore.get(gateKey).draftAnswer).toEqual(draft);

          const res = await answerGate(owner, projectId, id, GATE, { answer: PICKS });

          expect(res.statusCode).toBe(200);
          expect(JSON.parse(res.body)).toMatchObject({ answer: PICKS, draftAnswer: null });
          expect(callbacks()).toHaveLength(1);
        });

        it('shows the gate on the page of the intent with what the turn said beside its questions', async () => {
          const { owner, projectId, id } = await asked();
          seedGate(id, 'h-platform', { stageInstanceId: null });

          const res = await handler({
            httpMethod: 'GET',
            path: `/projects/${projectId}/intents/${id}`,
            pathParameters: { projectId, intentId: id },
            ...claims(owner),
          });

          expect(res.statusCode).toBe(200);
          const { gates } = JSON.parse(res.body);
          const gate = gates.find((row) => row.humanTaskId === GATE);
          expect(gate).toMatchObject({ kind: 'question', status: 'pending', message: SAID });
          expect(JSON.parse(gate.questions)).toEqual(QUESTIONS);
          // A gate that was written without a message has none.
          expect(gates.find((row) => row.humanTaskId === 'h-platform')).not.toHaveProperty(
            'message',
          );
        });
      });

      it('leaves the answer to a gate of a platform intent as it was', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        const { id } = JSON.parse((await createIntent(sub, projectId)).body);
        setStatus(id, { status: 'WAITING', pendingHumanTaskId: 'h1' });
        seedGate(id, 'h1', { callbackId: 'cb-h1' });
        setNativeFlag('disabled');
        const reads = flagReads().length;

        // The flag is not read, and an answer of any form with a status is taken.
        const res = await answerGate(sub, projectId, id, 'h1', {
          status: 'approved',
          answer: { decision: 'approve' },
        });

        expect(res.statusCode).toBe(200);
        expect(flagReads()).toHaveLength(reads);
        expect(callbacks().map((input) => input.CallbackId)).toEqual(['cb-h1']);
        // What it keeps is the answer as it was sent.
        expect(procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#h1')).answer).toEqual({
          decision: 'approve',
        });
      });

      it('keeps the answer to the questions of a platform intent as it was sent, to the last space', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        const { id } = JSON.parse((await createIntent(sub, projectId)).body);
        setStatus(id, { status: 'WAITING', pendingHumanTaskId: 'h1' });
        // A question gate of a stage agent, in the shape a native gate has.
        seedGate(id, 'h1', { callbackId: 'cb-h1' });
        // What the read form of a native answer would change: a choice sent
        // twice, the space around a text, and what came beside them.
        const sent = {
          answers: [{ selectedOptions: [0, 0], freeText: '  with a note \n', comment: 'kept' }],
          source: 'editor',
        };

        const res = await answerGate(sub, projectId, id, 'h1', { answer: sent });

        expect(res.statusCode).toBe(200);
        expect(JSON.parse(res.body).answer).toEqual(sent);
        expect(procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#h1')).answer).toEqual(sent);
        expect(JSON.parse(Buffer.from(callbacks()[0].Result).toString())).toEqual({ answer: sent });
      });
    });

    describe('authorization', () => {
      it('refuses a native create from someone who is not a member', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        const before = structuredClone([...procStore]);

        const res = await createNative(`stranger-${randomUUID()}`, projectId);

        expect(res.statusCode).toBe(403);
        expect([...procStore]).toEqual(before);
        expect(flagReads()).toHaveLength(0);
      });

      it('refuses a native create from a viewer', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        const viewer = `viewer-${randomUUID()}`;
        await seedMembership(projectId, viewer, 'viewer');

        const res = await createNative(viewer, projectId);

        expect(res.statusCode).toBe(403);
        expect(JSON.parse(res.body).code).toBe('SPACE_WRITE_FORBIDDEN');
      });

      it('refuses a viewer who changes the model of a native draft', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        const { id } = JSON.parse((await createNative(sub, projectId)).body);
        const viewer = `viewer-${randomUUID()}`;
        await seedMembership(projectId, viewer, 'viewer');
        const before = structuredClone(metaOf(id));

        const res = await patchDraft(viewer, projectId, id, {
          cliModels: { claude: 'us.anthropic.claude-sonnet-4-6' },
        });

        expect(res.statusCode).toBe(403);
        expect(JSON.parse(res.body).code).toBe('SPACE_WRITE_FORBIDDEN');
        expect(metaOf(id)).toEqual(before);
      });

      it('lets only an Owner or a Member of the space start a native draft', async () => {
        const owner = `u-${randomUUID()}`;
        const projectId = await seedV2Project(owner);
        const otherProjectId = await seedV2Project(owner);
        const member = `u-${randomUUID()}`;
        const viewer = `viewer-${randomUUID()}`;
        await seedMembership(projectId, member, 'member');
        await seedMembership(projectId, viewer, 'viewer');
        const { id } = JSON.parse((await createNative(owner, projectId)).body);
        const before = structuredClone(metaOf(id));
        const reads = flagReads().length;
        const start = (sub, space = projectId) =>
          request(sub, space, id, 'POST', '/start', {
            body: JSON.stringify({ agentCli: 'claude' }),
          });

        const asViewer = await start(viewer);
        expect(asViewer.statusCode).toBe(403);
        expect(JSON.parse(asViewer.body).code).toBe('SPACE_WRITE_FORBIDDEN');
        expect((await start(`stranger-${randomUUID()}`)).statusCode).toBe(403);
        // An intent of another space is not found there.
        expect((await start(owner, otherProjectId)).statusCode).toBe(404);
        expect(metaOf(id)).toEqual(before);
        expect(flagReads()).toHaveLength(reads);
        expect(orchestratorInvokes()).toHaveLength(0);
        expect(agentcoreMock.calls()).toHaveLength(0);

        // The same request from a Member starts it.
        expect((await start(member)).statusCode).toBe(202);
        expect(metaOf(id)).toMatchObject({ status: 'CREATED', startedBy: member });
      });

      it('hides a native draft from a non-member and from another space', async () => {
        const sub = `u-${randomUUID()}`;
        const projectId = await seedV2Project(sub);
        const otherProjectId = await seedV2Project(sub);
        const { id } = JSON.parse((await createNative(sub, projectId)).body);
        const stranger = `stranger-${randomUUID()}`;
        const before = structuredClone(metaOf(id));

        expect((await request(stranger, projectId, id, 'GET')).statusCode).toBe(403);
        expect((await patchDraft(stranger, projectId, id, { title: 'X' })).statusCode).toBe(403);
        expect(
          (await patchDraft(stranger, projectId, id, { cliModels: { claude: null } })).statusCode,
        ).toBe(403);
        expect((await request(stranger, projectId, id, 'POST', '/start')).statusCode).toBe(403);
        expect((await request(sub, otherProjectId, id, 'GET')).statusCode).toBe(404);
        expect((await patchDraft(sub, otherProjectId, id, { title: 'X' })).statusCode).toBe(404);
        expect((await request(sub, otherProjectId, id, 'POST', '/start')).statusCode).toBe(404);
        expect(metaOf(id)).toEqual(before);
      });
    });
  });
});

describe('files supplied with a human answer', () => {
  const enableGateAttachments = (intentId) => {
    const meta = procStore.get(keyOf(`EXEC#${intentId}`, 'META'));
    meta.orchestratorRunId ||= 'attachment-run';
    meta.gateAttachmentsRunId = meta.orchestratorRunId;
    for (const gate of procStore.values()) {
      if (gate.pk !== `EXEC#${intentId}` || !gate.sk.startsWith('HUMAN#') || !gate.stageInstanceId)
        continue;
      const stageKey = keyOf(gate.pk, `STAGE#${gate.stageInstanceId}`);
      gate.createdAt ??= new Date().toISOString();
      if (!procStore.has(stageKey))
        procStore.set(stageKey, {
          pk: gate.pk,
          sk: `STAGE#${gate.stageInstanceId}`,
          stageInstanceId: gate.stageInstanceId,
          attempt: 0,
          startedAt: gate.createdAt,
        });
    }
  };
  it.each(
    ['pending', 'answered', 'superseded'].flatMap((gateStatus) =>
      [false, true].map((steering) => ({ gateStatus, steering })),
    ),
  )(
    'reports a revision race as retryable only while the gate is pending ($gateStatus, steering: $steering)',
    async ({ gateStatus, steering }) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const { id } = JSON.parse((await createIntent(sub, projectId)).body);
      seedGate(id, 'h1');
      const metaKey = keyOf(`EXEC#${id}`, 'META');
      const gateKey = keyOf(`EXEC#${id}`, 'HUMAN#h1');
      const file = {
        attachmentId: 'a1',
        humanTaskId: 'h1',
        uploadedBy: sub,
        uploadedAt: new Date().toISOString(),
        s3VersionId: 'v1',
      };
      Object.assign(procStore.get(metaKey), {
        status: 'WAITING',
        attachmentRevision: 0,
        pendingGateAttachments: [file],
      });
      enableGateAttachments(id);
      let raced = false;
      ddbMock.on(TransactWriteCommand).callsFake(async (input) => {
        if (input.TransactItems.some((item) => item.Update?.Key.sk === 'HUMAN#h1')) {
          // Land another attachment write after the handler read META and
          // before DynamoDB evaluates the answer transaction's conditions.
          if (!raced) {
            procStore.get(metaKey).attachmentRevision++;
            procStore.get(gateKey).status = gateStatus;
            raced = true;
          }
          const failed = input.TransactItems.some(
            ({ Update }) =>
              Update?.ConditionExpression &&
              !conditionCheckPasses(Update, procStore.get(keyOf(Update.Key.pk, Update.Key.sk))),
          );
          if (failed) {
            throw Object.assign(new Error('transaction cancelled'), {
              name: 'TransactionCanceledException',
              CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
            });
          }
        }
        return procTransact(input);
      });
      const answer = {
        answer: { freeText: 'Use this design' },
        attachmentIds: [file.attachmentId],
        ...(steering ? { steering: 'Use the attached spec' } : {}),
      };
      const result = await answerGate(sub, projectId, id, 'h1', answer);
      expect(result.statusCode).toBe(409);
      expect(procStore.get(metaKey).answerAttachments).toBeUndefined();
      expect(procStore.get(metaKey).pendingGateAttachments).toEqual([file]);
      expect([...procStore.values()].filter((row) => row.sk?.startsWith('STEER#'))).toEqual([]);
      if (gateStatus === 'pending') {
        expect(JSON.parse(result.body)).toMatchObject({
          code: 'gate_answer_conflict',
          retryable: true,
        });
        expect((await answerGate(sub, projectId, id, 'h1', answer)).statusCode).toBe(200);
        expect(procStore.get(gateKey).status).toBe('answered');
        expect(procStore.get(metaKey).answerAttachments).toEqual([{ ...file, stageAttempt: 0 }]);
      } else {
        expect(JSON.parse(result.body)).toEqual({ error: 'Gate already answered or not pending' });
      }
    },
  );
  it('cannot exceed the intent limit when a delayed upload finishes after its reservation expired', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { id } = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(id, 'h1');
    const meta = procStore.get(keyOf(`EXEC#${id}`, 'META'));
    meta.status = 'WAITING';
    meta.pendingGateAttachments = Array.from({ length: 50 }, (_, index) => ({
      attachmentId: `existing-${index}`,
      size: 1,
      uploadedAt: new Date().toISOString(),
    }));
    const key = `intent-attachments/staging/${id}/late.pdf`;
    meta.pendingAttachmentUploads = [
      {
        attachmentId: 'late',
        filename: 'late.pdf',
        mimeType: 'application/pdf',
        size: 42,
        humanTaskId: 'h1',
        orchestratorRunId: null,
        s3Key: key,
        uploadedBy: sub,
        expiresAt: '2000-01-01T00:00:00Z',
      },
    ];
    s3Mock.on(HeadObjectCommand).resolves({
      ContentType: 'application/pdf',
      ContentLength: 42,
      VersionId: 'staged',
    });
    await expect(
      handler({
        source: 'aws.s3',
        detail: {
          bucket: { name: 'artifacts-test' },
          object: { key, 'version-id': 'staged' },
        },
      }),
    ).rejects.toThrow('Maximum 50 attachments per intent');
    expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(0);
  });
  const reserve = (sub, projectId, intentId, humanTaskId, name = sub, questionIndex) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${projectId}/intents/${intentId}/attachments/upload`,
      pathParameters: { projectId, intentId },
      ...claims(sub),
      requestContext: { authorizer: { claims: { sub, name } } },
      body: JSON.stringify({
        humanTaskId,
        questionIndex,
        attachments: [{ filename: 'design.pdf', mimeType: 'application/pdf', size: 42 }],
      }),
    });
  const list = (sub, projectId, intentId, queryStringParameters) =>
    handler({
      httpMethod: 'GET',
      path: `/projects/${projectId}/intents/${intentId}/attachments`,
      pathParameters: { projectId, intentId },
      queryStringParameters,
      ...claims(sub),
    });
  it.each([null, '2026-12-01T12:00:00Z'])(
    'reclaims old answer quota, preserves other lanes, and keeps historical downloads after a reset (%s)',
    async (startedAt) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const { id } = JSON.parse((await createIntent(sub, projectId)).body);
      seedGate(id, 'h1');
      seedGate(id, 'old-gate', { status: 'answered', stageInstanceId: 'old-stage' });
      seedGate(id, 'sibling-gate', { status: 'answered', stageInstanceId: 'sibling-stage' });
      for (const [stageInstanceId, start] of [
        ['si-req', '2026-12-01T10:00:00Z'],
        ['sibling-stage', '2026-12-01T10:00:00Z'],
        ['old-stage', startedAt],
      ]) {
        procStore.set(keyOf(`EXEC#${id}`, `STAGE#${stageInstanceId}`), {
          pk: `EXEC#${id}`,
          sk: `STAGE#${stageInstanceId}`,
          stageInstanceId,
          startedAt: start,
        });
      }
      for (const humanTaskId of ['h1', 'old-gate', 'sibling-gate'])
        procStore.get(keyOf(`EXEC#${id}`, `HUMAN#${humanTaskId}`)).createdAt =
          '2026-12-01T10:30:00Z';
      const descriptor = {
        filename: 'design.pdf',
        mimeType: 'application/pdf',
        s3Key: `intent-attachments/committed/${id}/old.pdf`,
        s3VersionId: 'saved-version',
        size: 1,
      };
      const original = { ...descriptor, attachmentId: 'original' };
      const sibling = { ...descriptor, attachmentId: 'sibling', humanTaskId: 'sibling-gate' };
      const oldFiles = Array.from({ length: 5 }, (_, index) => ({
        ...descriptor,
        attachmentId: `old-${index}`,
        humanTaskId: 'old-gate',
        size: 5 * 1024 * 1024,
      }));
      const metaKey = keyOf(`EXEC#${id}`, 'META');
      Object.assign(procStore.get(metaKey), {
        status: 'WAITING',
        attachments: [original],
        answerAttachments: [...oldFiles, sibling],
      });
      procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#old-gate')).attachments = oldFiles;
      procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#sibling-gate')).attachments = [sibling];
      enableGateAttachments(id);

      const detail = await handler({
        httpMethod: 'GET',
        path: `/projects/${projectId}/intents/${id}`,
        pathParameters: { projectId, intentId: id },
        ...claims(sub),
      });
      expect(JSON.parse(detail.body).intent.attachments.map((file) => file.attachmentId)).toEqual([
        'original',
        'sibling',
      ]);
      expect(JSON.parse((await list(sub, projectId, id)).body).attachments).toEqual([
        original,
        sibling,
      ]);
      const reserved = await reserve(sub, projectId, id, 'h1');
      expect(reserved.statusCode).toBe(200);
      const upload = JSON.parse(reserved.body).uploads[0];
      expect(procStore.get(metaKey).answerAttachments).toEqual([sibling]);

      // A delayed S3 notification can be the first write after a reset too.
      procStore.get(metaKey).answerAttachments = [...oldFiles, sibling];
      s3Mock
        .on(HeadObjectCommand)
        .resolves({ ContentType: 'application/pdf', ContentLength: 42, VersionId: 'staged' });
      s3Mock.on(CopyObjectCommand).resolves({ VersionId: 'committed' });
      s3Mock.on(DeleteObjectCommand).resolves({});
      await handler({
        source: 'aws.s3',
        detail: {
          bucket: { name: 'artifacts-test' },
          object: { key: upload.s3Key, 'version-id': 'staged' },
        },
      });
      expect(procStore.get(metaKey).answerAttachments).toEqual([sibling]);
      const [file] = procStore.get(metaKey).pendingGateAttachments;

      // Answering an already uploaded question must perform the same pruning.
      procStore.get(metaKey).answerAttachments = [...oldFiles, sibling];
      expect(
        (
          await answerGate(sub, projectId, id, 'h1', {
            answer: 'Use the new file',
            attachmentIds: [file.attachmentId],
          })
        ).statusCode,
      ).toBe(200);
      expect(procStore.get(metaKey).answerAttachments).toEqual([
        sibling,
        { ...file, stageAttempt: 0 },
      ]);
      expect(procStore.get(metaKey).attachments).toEqual([original]);
      expect(procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#old-gate')).attachments).toEqual(oldFiles);
      const download = await list(sub, projectId, id, { download: 'old-0' });
      expect(download.statusCode).toBe(200);
      expect(new URL(JSON.parse(download.body).url).searchParams.get('versionId')).toBe(
        'saved-version',
      );
      expect((await list('outsider', projectId, id, { download: 'old-0' })).statusCode).toBe(403);
      const otherProject = await seedV2Project(sub);
      expect((await list(sub, otherProject, id, { download: 'old-0' })).statusCode).toBe(404);
    },
  );
  it.each([null, false, ''])(
    'refuses an invalid gate ID instead of allocating draft uploads (%j)',
    async (humanTaskId) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const { id } = JSON.parse((await createIntent(sub, projectId)).body);
      const metaKey = keyOf(`EXEC#${id}`, 'META');
      const before = structuredClone(procStore.get(metaKey));

      const result = await reserve(sub, projectId, id, humanTaskId);

      expect(result.statusCode).toBe(409);
      expect(JSON.parse(result.body).error).toBe('Gate is no longer pending');
      expect(procStore.get(metaKey)).toEqual(before);
    },
  );
  it('releases a superseded gate’s pending-file quota while preserving a current question', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { id } = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(id, 'h1');
    seedGate(id, 'old-gate', { status: 'superseded', stageInstanceId: 'old-stage' });
    const oldFiles = Array.from({ length: 5 }, (_, index) => ({
      attachmentId: `old-${index}`,
      humanTaskId: 'old-gate',
      s3Key: `intent-attachments/committed/${id}/old-${index}.pdf`,
      s3VersionId: 'old-version',
      uploadedAt: new Date().toISOString(),
      size: 5 * 1024 * 1024,
    }));
    const current = { ...oldFiles[0], attachmentId: 'current', humanTaskId: 'h1', size: 1 };
    const metaKey = keyOf(`EXEC#${id}`, 'META');
    Object.assign(procStore.get(metaKey), {
      status: 'WAITING',
      pendingGateAttachments: [...oldFiles, current],
    });
    enableGateAttachments(id);
    s3Mock.on(ListObjectVersionsCommand).rejects(new Error('S3 unavailable'));
    const result = await reserve(sub, projectId, id, 'h1');
    expect(result.statusCode).toBe(200);
    expect(procStore.get(metaKey).pendingGateAttachments).toEqual([current]);
    expect(procStore.get(metaKey).pendingAttachmentDeletions).toEqual(oldFiles);
  });
  it.each(['section', 'loop-back'])(
    'keeps %s answer files in the current run’s quota and prunes them only after a new run',
    async (kind) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const { id } = JSON.parse((await createIntent(sub, projectId)).body);
      seedGate(id, 'h1');
      seedGate(id, 'saved-gate', {
        status: 'answered',
        stageInstanceId: kind === 'section' ? null : 'review-stage',
      });
      const savedGate = procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#saved-gate'));
      Object.assign(savedGate, {
        createdAt: '2026-12-01T10:00:00Z',
        orchestratorRunId: 'run1',
        ...(kind === 'loop-back'
          ? { loopBackTarget: 'build', answer: { decision: 'loop-back' } }
          : {}),
      });
      const files = Array.from({ length: 5 }, (_, index) => ({
        attachmentId: `saved-${index}`,
        humanTaskId: 'saved-gate',
        filename: 'design.pdf',
        mimeType: 'application/pdf',
        s3Key: `intent-attachments/committed/${id}/saved-${index}.pdf`,
        s3VersionId: 'saved-version',
        size: 5 * 1024 * 1024,
      }));
      savedGate.attachments = files;
      const metaKey = keyOf(`EXEC#${id}`, 'META');
      Object.assign(procStore.get(metaKey), {
        status: 'WAITING',
        orchestratorRunId: 'run1',
        answerAttachments: files,
      });
      enableGateAttachments(id);
      expect(JSON.parse((await list(sub, projectId, id)).body).attachments).toEqual(files);
      expect((await reserve(sub, projectId, id, 'h1')).statusCode).toBe(400);
      expect(procStore.get(metaKey).answerAttachments).toEqual(files);

      procStore.get(metaKey).orchestratorRunId = 'run2';
      enableGateAttachments(id);
      expect((await reserve(sub, projectId, id, 'h1')).statusCode).toBe(200);
      expect(procStore.get(metaKey).answerAttachments).toEqual([]);
      const download = await list(sub, projectId, id, { download: 'saved-0' });
      expect(download.statusCode).toBe(200);
      expect(new URL(JSON.parse(download.body).url).searchParams.get('versionId')).toBe(
        'saved-version',
      );
    },
  );
  it.each([null, '2026-12-01T10:00:00Z'])(
    'preserves accepted files when a pre-agent gate or lost conversation starts fresh (%s)',
    async (startedAt) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const { id } = JSON.parse((await createIntent(sub, projectId)).body);
      seedGate(id, 'h1');
      enableGateAttachments(id);
      const stage = procStore.get(keyOf(`EXEC#${id}`, 'STAGE#si-req'));
      Object.assign(stage, { attempt: 3, startedAt });
      const file = {
        attachmentId: 'answer-file',
        humanTaskId: 'h1',
        uploadedAt: new Date().toISOString(),
        s3VersionId: 'saved-version',
        size: 1,
      };
      const metaKey = keyOf(`EXEC#${id}`, 'META');
      Object.assign(procStore.get(metaKey), {
        status: 'WAITING',
        pendingGateAttachments: [file],
      });
      expect(
        (
          await answerGate(sub, projectId, id, 'h1', {
            answer: 'Continue with this file',
            attachmentIds: [file.attachmentId],
          })
        ).statusCode,
      ).toBe(200);
      const accepted = { ...file, stageAttempt: 3 };
      expect(procStore.get(metaKey).answerAttachments).toEqual([accepted]);
      // The worker starts a fresh conversation without resetting the stage attempt.
      stage.startedAt = '2027-01-01T00:00:00Z';
      expect(JSON.parse((await list(sub, projectId, id)).body).attachments).toEqual([accepted]);
      // A real reset increments the attempt even before the new conversation starts.
      Object.assign(stage, { attempt: 4, startedAt: null });
      expect(JSON.parse((await list(sub, projectId, id)).body).attachments).toEqual([]);
    },
  );
  it.each([-1, 1, 0.5, '0', false])(
    'rejects an invalid question position before reserving storage (%j)',
    async (questionIndex) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const { id } = JSON.parse((await createIntent(sub, projectId)).body);
      seedGate(id, 'h1', { questions: JSON.stringify([{ text: 'Architecture?' }]) });
      enableGateAttachments(id);
      const before = structuredClone(procStore.get(keyOf(`EXEC#${id}`, 'META')));
      expect((await reserve(sub, projectId, id, 'h1', sub, questionIndex)).statusCode).toBe(400);
      expect(procStore.get(keyOf(`EXEC#${id}`, 'META'))).toEqual(before);
    },
  );
  it.each([undefined, null, 'retired-run'])(
    'rejects unsupported uploads and file answers before saving (%s)',
    async (confirmation) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const { id } = JSON.parse((await createIntent(sub, projectId)).body);
      seedGate(id, 'h1');
      const meta = procStore.get(keyOf(`EXEC#${id}`, 'META'));
      Object.assign(meta, {
        status: 'WAITING',
        orchestratorRunId: 'active-run',
        gateAttachmentsRunId: confirmation,
        pendingGateAttachments: [
          {
            attachmentId: 'a1',
            humanTaskId: 'h1',
            filename: 'design.pdf',
            uploadedAt: new Date().toISOString(),
            s3Key: `intent-attachments/committed/${id}/a1.pdf`,
            s3VersionId: 'v1',
          },
        ],
      });
      const before = structuredClone(meta);
      const upload = await reserve(sub, projectId, id, 'h1');
      expect(upload.statusCode).toBe(409);
      expect(JSON.parse(upload.body).code).toBe('gate_attachments_unsupported');
      const answer = await answerGate(sub, projectId, id, 'h1', {
        answer: 'Use this file',
        attachmentIds: ['a1'],
      });
      expect(answer.statusCode).toBe(409);
      expect(JSON.parse(answer.body).code).toBe('gate_attachments_unsupported');
      expect(procStore.get(keyOf(`EXEC#${id}`, 'META'))).toEqual(before);
      expect(procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#h1')).status).toBe('pending');
      const detail = await handler({
        httpMethod: 'GET',
        path: `/projects/${projectId}/intents/${id}`,
        pathParameters: { projectId, intentId: id },
        ...claims(sub),
      });
      expect(JSON.parse(detail.body).intent.gateAttachmentsSupported).toBe(false);
      expect(
        (await answerGate(sub, projectId, id, 'h1', { answer: 'Continue without files' }))
          .statusCode,
      ).toBe(200);
    },
  );
  it('shares uploads from two collaborators, accepts them from a third, and tombstones late files', async () => {
    const a = `a-${randomUUID()}`,
      b = `b-${randomUUID()}`,
      c = `c-${randomUUID()}`;
    const projectId = await seedV2Project(a);
    await seedMembership(projectId, b, 'owner');
    await seedMembership(projectId, c, 'owner');
    const { id } = JSON.parse((await createIntent(a, projectId)).body);
    seedGate(id, 'h1', {
      questions: JSON.stringify([{ text: 'Architecture?' }, { text: 'Availability?' }]),
    });
    const metaKey = keyOf(`EXEC#${id}`, 'META');
    procStore.get(metaKey).status = 'WAITING';
    enableGateAttachments(id);
    s3Mock
      .on(HeadObjectCommand)
      .resolves({ ContentType: 'application/pdf', ContentLength: 42, VersionId: 'staged' });
    s3Mock.on(CopyObjectCommand).resolves({ VersionId: 'committed' });
    s3Mock.on(DeleteObjectCommand).resolves({});
    for (const [user, name, questionIndex] of [
      [a, 'Ada', 0],
      [b, 'Ben', null],
    ]) {
      const reserved = await reserve(user, projectId, id, 'h1', name, questionIndex);
      expect(reserved.statusCode).toBe(200);
      const upload = JSON.parse(reserved.body).uploads[0];
      await handler({
        source: 'aws.s3',
        detail: {
          bucket: { name: 'artifacts-test' },
          object: { key: upload.s3Key, 'version-id': 'staged' },
        },
      });
    }
    const files = JSON.parse(
      (await list(c, projectId, id, { humanTaskId: 'h1' })).body,
    ).attachments;
    expect(files.map((file) => file.uploadedByName)).toEqual(['Ada', 'Ben']);
    expect(files.map((file) => file.questionIndex)).toEqual([0, null]);
    const late = { ...files[0], attachmentId: 'late', s3Key: 'late' };
    procStore.get(metaKey).pendingGateAttachments.push(late);
    expect(
      (
        await answerGate(c, projectId, id, 'h1', {
          answer: 'Thanks',
          attachmentIds: files.map((file) => file.attachmentId),
        })
      ).statusCode,
    ).toBe(200);
    expect(procStore.get(metaKey).answerAttachments).toEqual(
      files.map((file) => ({ ...file, stageAttempt: 0 })),
    );
    expect(procStore.get(metaKey).pendingGateAttachments).toEqual([]);
    expect(procStore.get(metaKey).pendingAttachmentDeletions).toContainEqual(late);
    expect(
      procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#h1')).attachments.map((file) => file.uploadedByName),
    ).toEqual(['Ada', 'Ben']);
  });
  it('lets another decision maker remove a gate file but refuses readers, other projects and closed gates', async () => {
    const a = `a-${randomUUID()}`,
      b = `b-${randomUUID()}`,
      reader = `r-${randomUUID()}`;
    const projectId = await seedV2Project(a);
    await seedMembership(projectId, b, 'owner');
    await seedMembership(projectId, reader, 'viewer');
    const { id } = JSON.parse((await createIntent(a, projectId)).body);
    seedGate(id, 'h1');
    const meta = procStore.get(keyOf(`EXEC#${id}`, 'META'));
    meta.pendingGateAttachments = [
      {
        attachmentId: 'a1',
        humanTaskId: 'h1',
        uploadedBy: a,
        s3Key: 'ready',
        uploadedAt: new Date().toISOString(),
      },
    ];
    const remove = (user, project = projectId) =>
      handler({
        httpMethod: 'DELETE',
        path: `/projects/${project}/intents/${id}/attachments/a1`,
        pathParameters: { projectId: project, intentId: id },
        queryStringParameters: { humanTaskId: 'h1', attachmentRevision: '0' },
        ...claims(user),
      });
    expect((await remove(reader)).statusCode).toBe(403);
    const other = await seedV2Project(b);
    expect([403, 404]).toContain((await remove(b, other)).statusCode);
    expect((await remove(b)).statusCode).toBe(200);
    expect(procStore.get(keyOf(`EXEC#${id}`, 'META')).pendingGateAttachments).toEqual([]);
    procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#h1')).status = 'answered';
    expect((await remove(b)).statusCode).toBe(409);
  });
  const seedGateFiles = async (attachmentRevision, attachmentIds) => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { id } = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(id, 'h1');
    const metaKey = keyOf(`EXEC#${id}`, 'META');
    const gateFile = (attachmentId) => ({
      attachmentId,
      humanTaskId: 'h1',
      uploadedBy: sub,
      s3Key: `intent-attachments/committed/${id}/${attachmentId}.pdf`,
      uploadedAt: new Date().toISOString(),
    });
    Object.assign(procStore.get(metaKey), {
      attachmentRevision,
      pendingGateAttachments: attachmentIds.map(gateFile),
    });
    const remove = (attachmentId, revision) =>
      handler({
        httpMethod: 'DELETE',
        path: `/projects/${projectId}/intents/${id}/attachments/${attachmentId}`,
        pathParameters: { projectId, intentId: id },
        queryStringParameters: { humanTaskId: 'h1', attachmentRevision: String(revision) },
        ...claims(sub),
      });
    return { id, metaKey, gateFile, remove };
  };
  const gateFileIds = (metaKey) =>
    procStore.get(metaKey).pendingGateAttachments.map((file) => file.attachmentId);
  it('409s a gate file removal when another removal lands between the read and the write', async () => {
    const { id, metaKey, gateFile, remove } = await seedGateFiles(5, ['keep', 'gone']);
    // The route's access check and then the handler read revision 5; right
    // after the handler's read, another collaborator removes "gone" and the
    // stored revision becomes 6, the one this caller named.
    let consistentReads = 0;
    ddbMock.on(GetCommand, { Key: { pk: `EXEC#${id}`, sk: 'META' } }).callsFake(async (input) => {
      const read = structuredClone(procStore.get(metaKey));
      if (input.ConsistentRead) consistentReads += 1;
      if (consistentReads === 2) {
        procStore.set(metaKey, {
          ...read,
          pendingGateAttachments: [gateFile('keep')],
          attachmentRevision: 6,
        });
      }
      return { Item: read };
    });

    const res = await remove('keep', 6);

    expect(res.statusCode).toBe(409);
    // The other removal is not undone.
    expect(gateFileIds(metaKey)).toEqual(['keep']);
    expect(procStore.get(metaKey).attachmentRevision).toBe(6);
  });
  it('removes a gate file from the latest list, not from a stale replica read', async () => {
    const { id, metaKey, gateFile, remove } = await seedGateFiles(5, ['keep', 'gone']);
    // Another collaborator already removed "gone" (revision 6). A replica
    // that has not caught up still serves revision 5 with both files.
    const stale = structuredClone(procStore.get(metaKey));
    Object.assign(procStore.get(metaKey), {
      attachmentRevision: 6,
      pendingGateAttachments: [gateFile('keep')],
    });
    ddbMock.on(GetCommand, { Key: { pk: `EXEC#${id}`, sk: 'META' } }).callsFake(async (input) => ({
      Item: input.ConsistentRead ? structuredClone(procStore.get(metaKey)) : stale,
    }));

    const res = await remove('keep', 6);

    expect(res.statusCode).toBe(200);
    // The earlier removal of "gone" is not undone.
    expect(procStore.get(metaKey).pendingGateAttachments).toEqual([]);
    expect(procStore.get(metaKey).attachmentRevision).toBe(7);
  });
  it('conditions a gate file removal on the revision it read and on a pending gate', async () => {
    const { id, metaKey, remove } = await seedGateFiles(5, ['keep', 'other']);
    // The general process-store fake does not evaluate ConditionCheck items:
    // check the conditions the write carries, then reject it as DynamoDB
    // would when a writer lands between the read and the write.
    ddbMock.on(TransactWriteCommand).callsFake(async (input) => {
      const update = input.TransactItems.find((item) => item.Update).Update;
      expect(update.ExpressionAttributeValues[':ifAttachmentRevision']).toBe(5);
      expect(input.TransactItems).toContainEqual({
        ConditionCheck: expect.objectContaining({
          Key: { pk: `EXEC#${id}`, sk: 'HUMAN#h1' },
          ConditionExpression: '#status = :pending',
        }),
      });
      throw Object.assign(new Error('transaction cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
      });
    });

    const res = await remove('keep', 5);

    expect(res.statusCode).toBe(409);
    expect(gateFileIds(metaKey)).toEqual(['keep', 'other']);
    expect(procStore.get(metaKey).attachmentRevision).toBe(5);
  });
  it.each(['pendingGateAttachments', 'pendingAttachmentDeletions'])(
    'cannot remove another gate’s file from %s',
    async (field) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const { id } = JSON.parse((await createIntent(sub, projectId)).body);
      seedGate(id, 'h1');
      const metaKey = keyOf(`EXEC#${id}`, 'META');
      Object.assign(procStore.get(metaKey), {
        status: 'WAITING',
        [field]: [
          {
            attachmentId: 'other-file',
            humanTaskId: 'h2',
            s3Key: `intent-attachments/committed/${id}/other-file.pdf`,
            s3VersionId: 'v1',
            uploadedAt: new Date().toISOString(),
          },
        ],
      });
      const before = structuredClone(procStore.get(metaKey));

      const result = await handler({
        httpMethod: 'DELETE',
        path: `/projects/${projectId}/intents/${id}/attachments/other-file`,
        pathParameters: { projectId, intentId: id },
        queryStringParameters: { humanTaskId: 'h1', attachmentRevision: '0' },
        ...claims(sub),
      });

      expect(result.statusCode).toBe(404);
      expect(procStore.get(metaKey)).toEqual(before);
      expect(s3Mock.commandCalls(ListObjectVersionsCommand)).toHaveLength(0);
    },
  );
  it('retries the gate file purge after its metadata was already removed', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { id } = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(id, 'h1');
    const metaKey = keyOf(`EXEC#${id}`, 'META');
    const s3Key = `intent-attachments/committed/${id}/removed-file.pdf`;
    Object.assign(procStore.get(metaKey), {
      status: 'WAITING',
      attachmentRevision: 1,
      pendingGateAttachments: [],
      pendingAttachmentDeletions: [
        { attachmentId: 'removed-file', humanTaskId: 'h1', s3Key, s3VersionId: 'v1' },
      ],
    });

    const result = await handler({
      httpMethod: 'DELETE',
      path: `/projects/${projectId}/intents/${id}/attachments/removed-file`,
      pathParameters: { projectId, intentId: id },
      queryStringParameters: { humanTaskId: 'h1', attachmentRevision: '0' },
      ...claims(sub),
    });

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ attachments: [], attachmentRevision: 1 });
    expect(procStore.get(metaKey).pendingAttachmentDeletions).toEqual([]);
    expect(s3Mock.commandCalls(ListObjectVersionsCommand)[0].args[0].input).toMatchObject({
      Prefix: s3Key,
    });
  });
  it('rejects expired downloads when cleanup loses a revision race and retries cleanup on the next list', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { id } = JSON.parse((await createIntent(sub, projectId)).body);
    const metaKey = keyOf(`EXEC#${id}`, 'META');
    const expired = {
      attachmentId: 'expired',
      humanTaskId: 'h1',
      uploadedBy: sub,
      uploadedAt: '2000-01-01T00:00:00Z',
      s3Key: `intent-attachments/committed/${id}/expired.pdf`,
      s3VersionId: 'v1',
    };
    Object.assign(procStore.get(metaKey), {
      attachmentRevision: 0,
      pendingGateAttachments: [expired],
    });
    beforeMetaUpdate = () => {
      procStore.get(metaKey).attachmentRevision++;
      beforeMetaUpdate = null;
    };
    expect((await list(sub, projectId, id, { download: expired.attachmentId })).statusCode).toBe(
      404,
    );
    expect(procStore.get(metaKey).pendingGateAttachments).toEqual([expired]);
    expect(s3Mock.commandCalls(ListObjectVersionsCommand)).toHaveLength(0);

    const retry = await list(sub, projectId, id, { humanTaskId: 'h1' });
    expect(retry.statusCode).toBe(200);
    expect(JSON.parse(retry.body).attachments).toEqual([]);
    expect(procStore.get(metaKey).pendingGateAttachments).toEqual([]);
    expect(procStore.get(metaKey).pendingAttachmentDeletions).toEqual([]);
  });
  it('allows authorized downloads before submission but keeps uploads out of agent inputs until accepted', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { id } = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(id, 'h1');
    procStore.get(keyOf(`EXEC#${id}`, 'META')).status = 'WAITING';
    enableGateAttachments(id);
    const reserved = await reserve(sub, projectId, id, 'h1');
    expect(reserved.statusCode).toBe(200);
    const upload = JSON.parse(reserved.body).uploads[0];
    s3Mock.on(HeadObjectCommand).resolves({
      ContentType: 'application/pdf',
      ContentLength: 42,
      VersionId: 'staged',
    });
    s3Mock.on(CopyObjectCommand).resolves({ VersionId: 'committed' });
    s3Mock.on(DeleteObjectCommand).resolves({});
    await handler({
      source: 'aws.s3',
      detail: {
        bucket: { name: 'artifacts-test' },
        object: { key: upload.s3Key, 'version-id': 'staged' },
      },
    });
    const metaKey = keyOf(`EXEC#${id}`, 'META');
    expect(procStore.get(metaKey).attachments).toEqual([]);
    expect(
      JSON.parse((await list(sub, projectId, id, { humanTaskId: 'h1' })).body).attachments,
    ).toEqual([
      expect.objectContaining({ attachmentId: upload.attachmentId, s3VersionId: 'committed' }),
    ]);
    const pendingDownload = await list(sub, projectId, id, { download: upload.attachmentId });
    expect(pendingDownload.statusCode).toBe(200);
    expect(JSON.parse(pendingDownload.body).url).toContain('versionId=committed');
    expect(
      (await list('outsider', projectId, id, { download: upload.attachmentId })).statusCode,
    ).toBe(403);
    const otherProject = await seedV2Project(sub);
    expect((await list(sub, otherProject, id, { download: upload.attachmentId })).statusCode).toBe(
      404,
    );
    expect(
      (
        await answerGate(sub, projectId, id, 'h1', {
          answer: { freeText: 'Use this design' },
          attachmentIds: [upload.attachmentId],
        })
      ).statusCode,
    ).toBe(200);
    const meta = procStore.get(metaKey);
    expect(meta.attachments).toEqual([]);
    expect(meta.answerAttachments).toEqual([expect.objectContaining({ s3VersionId: 'committed' })]);
    expect(procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#h1')).attachments).toEqual(
      meta.answerAttachments,
    );
    // Previously accepted files remain downloadable even when support is no
    // longer confirmed for this execution (for example, after a relaunch).
    meta.gateAttachmentsRunId = null;
    const download = await list(sub, projectId, id, { download: upload.attachmentId });
    expect(download.statusCode).toBe(200);
    expect(JSON.parse(download.body).url).toContain('versionId=committed');
    expect(
      (await list('outsider', projectId, id, { download: upload.attachmentId })).statusCode,
    ).toBe(403);
  });
  it.each([
    ['pendingGateAttachments', 'image/png', 'image/png', 'inline'],
    ['pendingGateAttachments', 'image/jpeg', 'image/jpeg', 'inline'],
    ['pendingGateAttachments', 'image/webp', 'image/webp', 'inline'],
    ['pendingGateAttachments', 'image/svg+xml', 'image/svg+xml', 'attachment'],
    ['pendingGateAttachments', 'text/html', 'application/octet-stream', 'attachment'],
    ['pendingGateAttachments', 'application/pdf', 'application/octet-stream', 'attachment'],
    ['attachments', 'image/png', 'image/png', 'inline'],
    ['answerAttachments', 'image/png', 'image/png', 'inline'],
    ['attachments', 'image/svg+xml', 'image/svg+xml', 'attachment'],
    ['answerAttachments', 'image/svg+xml', 'image/svg+xml', 'attachment'],
  ])(
    'serves %s %s with the permitted content disposition',
    async (field, mimeType, contentType, disposition) => {
      const sub = `u-${randomUUID()}`;
      const projectId = await seedV2Project(sub);
      const { id } = JSON.parse((await createIntent(sub, projectId)).body);
      const file = {
        attachmentId: 'a1',
        humanTaskId: 'h1',
        questionIndex: 0,
        filename: "reference's diagram",
        mimeType,
        uploadedAt: new Date().toISOString(),
        s3Key: `intent-attachments/committed/${id}/a1`,
        s3VersionId: 'immutable-version',
      };
      procStore.get(keyOf(`EXEC#${id}`, 'META'))[field] = [file];
      const result = await list(sub, projectId, id, { download: 'a1', preview: 'true' });
      expect(result.statusCode).toBe(200);
      const url = new URL(JSON.parse(result.body).url);
      expect(decodeURIComponent(url.pathname)).toContain(file.s3Key);
      expect(url.searchParams.get('versionId')).toBe(file.s3VersionId);
      expect(url.searchParams.get('response-content-type')).toBe(contentType);
      expect(url.searchParams.get('response-content-disposition')).toBe(
        `${disposition}; filename*=UTF-8''reference%27s%20diagram`,
      );
      expect(url.searchParams.get('response-cache-control')).toBe('private, no-store');
      expect(url.searchParams.get('X-Amz-Expires')).toBe('300');

      const download = await list(sub, projectId, id, { download: 'a1' });
      const downloadUrl = new URL(JSON.parse(download.body).url);
      expect(downloadUrl.searchParams.get('response-content-type')).toBe(
        'application/octet-stream',
      );
      expect(downloadUrl.searchParams.get('response-content-disposition')).toMatch(/^attachment;/);
    },
  );
  it('does not expose unfinished or deleted gate uploads through download or preview', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { id } = JSON.parse((await createIntent(sub, projectId)).body);
    const file = {
      attachmentId: 'a1',
      humanTaskId: 'h1',
      filename: 'design.png',
      mimeType: 'image/png',
      uploadedAt: new Date().toISOString(),
      s3Key: `intent-attachments/staging/${id}/a1.png`,
    };
    const meta = procStore.get(keyOf(`EXEC#${id}`, 'META'));
    meta.pendingAttachmentUploads = [file];
    meta.pendingGateAttachments = [file]; // Missing a committed immutable version.
    for (const download of ['a1', 'removed']) {
      expect((await list(sub, projectId, id, { download, preview: 'true' })).statusCode).toBe(404);
    }
  });
  it('rejects another gate’s file, pending files, duplicate IDs and closed gates', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = await seedV2Project(sub);
    const { id } = JSON.parse((await createIntent(sub, projectId)).body);
    seedGate(id, 'h1');
    const meta = procStore.get(keyOf(`EXEC#${id}`, 'META'));
    meta.pendingGateAttachments = [
      {
        attachmentId: 'a1',
        humanTaskId: 'h2',
        uploadedBy: sub,
        uploadedAt: new Date().toISOString(),
        s3VersionId: 'v1',
      },
    ];
    for (const attachmentIds of [['a1'], ['pending'], ['a1', 'a1']]) {
      expect(
        (await answerGate(sub, projectId, id, 'h1', { attachmentIds })).statusCode,
      ).toBeGreaterThanOrEqual(400);
      expect(procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#h1')).status).toBe('pending');
    }
    expect((await reserve('outsider', projectId, id, 'h1')).statusCode).toBe(403);
    procStore.get(keyOf(`EXEC#${id}`, 'HUMAN#h1')).status = 'superseded';
    expect((await reserve(sub, projectId, id, 'h1')).statusCode).toBe(409);
  });
});
