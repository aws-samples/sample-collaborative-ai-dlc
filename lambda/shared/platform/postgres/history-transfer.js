import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '../../workflow-checkpoint.js';
import { LEARNING_LAYERS } from '../../knowledge-contract.js';
import { normalizeRequestMessage } from '../../access-request-contract.js';
import { requiredScopeForYjsDoc } from '../../realtime-token.js';
import { validateReleaseManifest } from '../../aidlc-release-contract.js';
import { SUPPORT_STATES, RELEASE_CHANNELS } from '../../release-registry-contract.js';
import { artifactSnapshotHash, artifactLogicalKeyFromRow } from '../../artifact-identity.js';
import { artifactRow } from './artifacts.js';
import { artifactProjection } from './derivations.js';
import { validateCodeFileRecord } from './code-files.js';
import {
  processSourceHash,
  processSourceSnapshot,
  validateProcessSnapshot,
} from './process-graph.js';
import { validateAttachmentDescriptor } from '../../attachment-validation.js';
import { isDiscussionAttachmentId } from '../../discussion-attachment-contract.js';
import {
  executionPlatform,
  PlatformError,
  requireFields,
  requireIdentifier,
  normalizeIdentityProfile,
} from '../contracts.js';
import { transaction, verifyDatabase } from './database.js';

const FORMAT = 'aidlc-postgres-history';
const VERSION = 1;
const MAX_ROWS = 100_000;
const MAX_DATA_BYTES = 32 * 1024 * 1024;
const MAX_BLOB_BYTES = 32 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const ARCHIVE_REF = /^archive:sha256:([a-f0-9]{64})$/;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const corpusKey = (row) => JSON.stringify([row.project_id, row.kind, row.record_id]);
const codeKey = (row) => JSON.stringify([row.project_id, row.intent_id, row.code_file_id]);
const influenceKey = (row) =>
  JSON.stringify([row.project_id, row.intent_id, row.source_kind, row.source_key, row.source_hash]);
const json = (value) => JSON.parse(JSON.stringify(value));
const selectColumns = (table, columns) =>
  columns
    .map((column) =>
      (table === 'platform_users' && column === 'created_at') ||
      (table === 'document_scopes' && column === 'deleted_at') ||
      (table === 'discussion_files' && column === 'cleanup_after')
        ? `${column}::text AS ${column}`
        : column,
    )
    .join(',');
const tables = [
  [
    'users',
    'platform_users',
    ['user_id', 'issuer', 'subject', 'deletion', 'created_at', 'profile', 'profile_issued_at'],
  ],
  ['projects', 'knowledge_projects', ['project_id', 'data']],
  ['membershipScopes', 'membership_scopes', ['space_id', 'stage_role_override']],
  ['memberships', 'memberships', ['space_id', 'user_id', 'role', 'data']],
  ['accessRequests', 'space_access_requests', ['space_id', 'requester_id', 'data']],
  ['membershipAudits', 'membership_audits', ['change_id', 'space_id', 'timestamp', 'data']],
  ['intents', 'knowledge_intents', ['project_id', 'intent_id', 'data']],
  ['executions', 'executions', ['execution_id', 'project_id', 'status', 'started_at', 'data']],
  ['processRecords', 'process_records', ['execution_id', 'record_key', 'data']],
  [
    'projectKnowledge',
    'project_knowledge',
    ['project_id', 'kind', 'record_id', 'revision', 'digest', 'request_hash', 'data'],
  ],
  [
    'projectKnowledgeVersions',
    'project_knowledge_versions',
    ['project_id', 'kind', 'record_id', 'revision', 'digest', 'request_hash', 'data'],
  ],
  ['artifacts', 'artifact_heads', ['project_id', 'intent_id', 'artifact_id', 'revision', 'data']],
  [
    'artifactVersions',
    'artifact_versions',
    ['project_id', 'intent_id', 'artifact_id', 'revision', 'data'],
  ],
  ['codeFiles', 'code_file_heads', ['project_id', 'intent_id', 'code_file_id', 'revision', 'data']],
  [
    'codeFileVersions',
    'code_file_versions',
    ['project_id', 'intent_id', 'code_file_id', 'revision', 'data'],
  ],
  [
    'influenceSources',
    'influence_sources',
    ['project_id', 'intent_id', 'source_kind', 'source_key', 'source_hash', 'data'],
  ],
  [
    'artifactInfluences',
    'artifact_influences',
    [
      'project_id',
      'intent_id',
      'source_kind',
      'source_key',
      'source_hash',
      'target_id',
      'target_revision',
      'target_hash',
      'data',
    ],
  ],
  [
    'derivations',
    'artifact_derivations',
    ['project_id', 'intent_id', 'artifact_id', 'source_revision', 'source_hash', 'data'],
  ],
  [
    'derivedNodes',
    'artifact_derived_nodes',
    [
      'project_id',
      'intent_id',
      'artifact_id',
      'source_revision',
      'node_id',
      'label',
      'slug',
      'position',
      'data',
    ],
  ],
  [
    'derivedCitations',
    'artifact_derived_citations',
    ['project_id', 'intent_id', 'artifact_id', 'source_revision', 'cited_type'],
  ],
  [
    'artifactEdges',
    'knowledge_edges',
    ['project_id', 'intent_id', 'source_id', 'target_id', 'relation', 'provenance'],
  ],
  [
    'artifactCheckpoints',
    'artifact_checkpoints',
    ['project_id', 'intent_id', 'artifact_id', 'version_id', 'snapshot_hash', 'data'],
  ],
  ['catalogVersions', 'catalog_versions', ['tenant_id', 'block_id', 'version', 'digest', 'data']],
  [
    'libraryBlocks',
    'library_blocks',
    ['tenant_id', 'type', 'block_id', 'version', 'digest', 'data'],
  ],
  [
    'libraryWorkflows',
    'library_workflows',
    ['tenant_id', 'workflow_id', 'version', 'digest', 'data'],
  ],
  ['catalogObjects', 'catalog_objects', ['object_key', 'digest', 'bytes', 'blob_ref']],
  [
    'catalogReleases',
    'catalog_releases',
    ['manifest_key', 'release_id', 'importer_revision', 'digest', 'data'],
  ],
  [
    'releaseRegistryVersions',
    'release_registry_versions',
    ['release_id', 'revision', 'manifest_key', 'data', 'digest', 'historical_only'],
  ],
  [
    'releaseChannelVersions',
    'release_channel_versions',
    ['channel', 'revision', 'data', 'digest', 'historical_only'],
  ],
  [
    'discussions',
    'discussions',
    [
      'discussion_id',
      'project_id',
      'intent_id',
      'entity_type',
      'entity_id',
      'question_index',
      'data',
    ],
  ],
  [
    'messages',
    'discussion_messages',
    [
      'discussion_id',
      'message_id',
      'created_at',
      'updated_at',
      'payload_hash',
      'data',
      'request_hash',
    ],
  ],
  [
    'discussionFiles',
    'discussion_files',
    [
      'project_id',
      'intent_id',
      'discussion_id',
      'attachment_id',
      'version_id',
      'uploaded_by',
      'cleanup_after',
      'data',
    ],
  ],
  [
    'fileLinks',
    'discussion_file_links',
    ['discussion_id', 'message_id', 'attachment_id', 'version_id'],
  ],
  [
    'artifactLinks',
    'discussion_artifact_links',
    ['discussion_id', 'message_id', 'project_id', 'intent_id', 'artifact_id', 'version_id'],
  ],
  [
    'readCursors',
    'discussion_reads',
    ['discussion_id', 'user_id', 'last_read_at', 'last_message_id'],
  ],
  ['documentScopes', 'document_scopes', ['scope_id', 'deleted_at']],
  ['documents', 'document_leases', ['document_id', 'scope_id', 'data']],
];
const omitted = Object.freeze({
  platform_role_claims: 'Application role claims must be refreshed at target sign-in.',
  copilot_user_connections: 'Per-user Copilot authorization must be repeated.',
  copilot_oauth_requests: 'Consent requests and PKCE state are not portable.',
  gateway_retirements: 'Invocation grants and their authority are not transferred.',
  workflow_outbox: 'Durable signals stay with their source workflow host.',
  application_events: 'Refresh hints are not historical business state.',
  collaboration_members: 'Live collaboration membership is not transferable.',
  auth_inventory_references: 'Credential inventory is rebuilt after reauthorization.',
  auth_scope_activity: 'Credential inventory is rebuilt after reauthorization.',
  history_imports: 'Prior import receipts are not new jobs.',
});
const authorityNames = new Set([
  'callbackid',
  'stagecallbackid',
  'token',
  'accesstoken',
  'refreshtoken',
  'authorization',
  'password',
  'clientsecret',
  'apikey',
  'privatekey',
  'credentiallease',
  'invocationgrant',
  'gatewaygrant',
  'doctoken',
  'uploadurl',
  'downloadurl',
  'sastoken',
]);
const fail = (message, code = 'INVALID_HISTORY_BUNDLE', status = 400) => {
  throw new PlatformError(code, message, status);
};
const equal = (actual, expected, label) => {
  if (actual !== expected) fail(`Inconsistent ${label}`);
};
const walkControl = (value, visit, path = [], depth = 0) => {
  if (depth > 64) fail('History control data is too deeply nested');
  if (!value || typeof value !== 'object') return;
  for (const key of Object.keys(value)) {
    if (authorityNames.has(key.toLowerCase().replaceAll(/[_-]/g, '')))
      visit(value, key, [...path, key]);
    else walkControl(value[key], visit, [...path, key], depth + 1);
  }
};
const blobLocations = (datasets) => [
  ...datasets.catalogObjects.map((row) => ({
    object: row,
    key: 'blob_ref',
    scope: { projectId: 'platform-catalog', intentId: 'immutable-objects' },
  })),
  ...datasets.documents
    .filter((row) => row.data.snapshotKey)
    .map((row) => ({
      object: row.data,
      key: 'snapshotKey',
      scope: { projectId: 'collaboration', intentId: row.scope_id },
    })),
  ...(datasets.discussionFiles ?? [])
    .filter((row) => row.data.blobRef)
    .map((row) => ({
      object: row.data,
      key: 'blobRef',
      objectId: row.data.storageObjectId,
      scope: { projectId: row.project_id, intentId: row.intent_id },
    })),
];
const digestOf = (bundle) =>
  hash(
    canonicalJson({
      format: bundle.format,
      version: bundle.version,
      source: bundle.source,
      datasets: bundle.datasets,
      omissions: bundle.omissions,
      redactions: bundle.redactions,
      blobs: bundle.blobs.map(({ sha256, bytes }) => ({ sha256, bytes })),
    }),
  );

/** Validate without opening a database or redeeming any source credential. */
export function validateHistoryBundle(bundle) {
  requireFields(bundle, [
    'format',
    'version',
    'source',
    'datasets',
    'blobs',
    'omissions',
    'redactions',
    'digest',
  ]);
  if (bundle.format !== FORMAT || bundle.version !== VERSION || !HASH.test(bundle.digest ?? ''))
    fail('Unsupported history bundle format or version');
  requireFields(bundle.source, ['provider', 'exportedAt', 'schema']);
  if (
    !['local', 'azure'].includes(bundle.source.provider) ||
    !Number.isFinite(Date.parse(bundle.source.exportedAt))
  )
    fail('Only explicit PostgreSQL source profiles are supported');
  if (!Array.isArray(bundle.source.schema) || !bundle.source.schema.length)
    fail('Source schema history is required');
  for (const [index, migration] of bundle.source.schema.entries()) {
    requireFields(migration, ['version', 'checksum']);
    if (migration.version !== index + 1 || !HASH.test(migration.checksum ?? ''))
      fail('Invalid source migration history');
  }
  if (!Array.isArray(bundle.redactions) || !Array.isArray(bundle.blobs))
    fail('Invalid history manifest');
  for (const redaction of bundle.redactions) {
    requireFields(redaction, ['dataset', 'row', 'path']);
    if (
      !['executions', 'processRecords', 'catalogReleases'].includes(redaction.dataset) ||
      !Number.isSafeInteger(redaction.row) ||
      redaction.row < 0 ||
      !Array.isArray(redaction.path) ||
      !redaction.path.length ||
      redaction.path.some((key) => typeof key !== 'string')
    )
      fail('Invalid authority-redaction record');
  }
  requireFields(bundle.omissions, Object.keys(omitted));
  requireFields(
    bundle.datasets,
    tables.map(([name]) => name),
  );
  let rows = 0;
  for (const [name, , columns] of tables) {
    const records = bundle.datasets[name];
    if (
      records === undefined &&
      ((name === 'artifactCheckpoints' && bundle.source.schema.length < 6) ||
        (['discussionFiles', 'fileLinks', 'artifactLinks'].includes(name) &&
          bundle.source.schema.length < 7) ||
        (['derivations', 'derivedNodes', 'derivedCitations'].includes(name) &&
          bundle.source.schema.length < 10) ||
        (['projectKnowledge', 'projectKnowledgeVersions'].includes(name) &&
          bundle.source.schema.length < 13) ||
        (name === 'accessRequests' && bundle.source.schema.length < 14) ||
        (['codeFiles', 'codeFileVersions'].includes(name) && bundle.source.schema.length < 15) ||
        (['influenceSources', 'artifactInfluences'].includes(name) &&
          bundle.source.schema.length < 16) ||
        (['releaseRegistryVersions', 'releaseChannelVersions'].includes(name) &&
          bundle.source.schema.length < 17))
    )
      continue;
    if (!Array.isArray(records)) fail(`Missing ${name} dataset`);
    rows += records.length;
    for (const record of records) {
      requireFields(record, columns);
      const optional = (
        name === 'membershipScopes' && bundle.source.schema.length < 9
          ? ['stage_role_override']
          : name === 'users' && bundle.source.schema.length < 8
            ? ['profile', 'profile_issued_at']
            : name === 'messages' && bundle.source.schema.length < 7
              ? ['request_hash']
              : []
      ).filter((field) => !Object.hasOwn(record, field)).length;
      if (Object.keys(record).length !== columns.length - optional)
        fail(`Incomplete ${name} record`);
    }
  }
  if (rows > MAX_ROWS || Buffer.byteLength(JSON.stringify(bundle.datasets)) > MAX_DATA_BYTES)
    fail('Historical data exceeds the bounded transfer limit', 'HISTORY_SIZE_LIMIT', 413);
  const d = bundle.datasets;
  for (const user of d.users) {
    requireIdentifier(user.user_id, 'userId');
    if (typeof user.created_at !== 'string' || !Number.isFinite(Date.parse(user.created_at)))
      fail('Invalid identity creation timestamp');
    if (user.deletion) {
      const marker = user.deletion;
      if (
        marker.state !== 'deleted' ||
        !Number.isFinite(Date.parse(marker.startedAt)) ||
        !Number.isFinite(Date.parse(marker.completedAt)) ||
        ![marker.membershipsRemoved, marker.requestsRemoved].every(
          (count) => Number.isSafeInteger(count) && count >= 0,
        )
      )
        fail('Finish pending user deletion before transferring history');
      for (const field of ['operationId', 'actorId', 'completedBy'])
        requireIdentifier(marker[field], `retirement ${field}`);
    }
    normalizeIdentityProfile(user.profile);
    const issuedAt = user.profile_issued_at === undefined ? 0 : user.profile_issued_at;
    if (
      !['string', 'number'].includes(typeof issuedAt) ||
      !/^\d+$/.test(String(issuedAt)) ||
      !Number.isSafeInteger(Number(issuedAt))
    )
      fail('Invalid profile claim timestamp');
  }
  const retiredUsers = new Set(d.users.filter((user) => user.deletion).map((user) => user.user_id));
  for (const row of d.membershipScopes) {
    requireIdentifier(row.space_id, 'membership scope');
    if (
      row.stage_role_override !== undefined &&
      row.stage_role_override !== null &&
      typeof row.stage_role_override !== 'boolean'
    )
      fail('Invalid stage-role enforcement policy');
  }
  for (const row of d.projects) equal(row.data?.id, row.project_id, 'project identity');
  for (const row of d.memberships) {
    equal(row.data?.userId, row.user_id, 'membership identity');
    equal(row.data?.membershipRole, row.role, 'membership role');
    equal(row.data?.pk, `SPACE#${row.space_id}`, 'membership scope');
    if (row.data.accessGeneration !== undefined)
      requireIdentifier(row.data.accessGeneration, 'membership access generation');
    if (retiredUsers.has(row.user_id)) fail('A retired user cannot retain space membership');
  }
  const directoryProjects = new Map(d.projects.map((row) => [row.project_id, row.data]));
  const directoryUsers = new Set(d.users.map((row) => row.user_id));
  const directoryMembers = new Set(
    d.memberships.map((row) => JSON.stringify([row.space_id, row.user_id])),
  );
  const requests = new Set();
  for (const row of d.accessRequests ?? []) {
    const key = JSON.stringify([row.space_id, row.requester_id]);
    const data = row.data;
    requireFields(data, ['pk', 'sk', 'spaceId', 'requesterId', 'email', 'message', 'createdAt']);
    equal(data.pk, `SPACE#${row.space_id}`, 'access request key');
    equal(data.sk, `REQUEST#${row.requester_id}`, 'access request key');
    equal(data.spaceId, row.space_id, 'access request space');
    equal(data.requesterId, row.requester_id, 'access request identity');
    const message = normalizeRequestMessage(data.message);
    if (
      requests.has(key) ||
      directoryMembers.has(key) ||
      !directoryUsers.has(row.requester_id) ||
      retiredUsers.has(row.requester_id) ||
      directoryProjects.get(row.space_id)?.discoverable !== true ||
      !message.valid ||
      message.value !== data.message ||
      typeof data.email !== 'string' ||
      !Number.isFinite(Date.parse(data.createdAt))
    )
      fail('Invalid pending access request');
    normalizeIdentityProfile({ email: data.email });
    requests.add(key);
  }
  for (const row of d.intents) {
    equal(row.data?.id, row.intent_id, 'intent identity');
    equal(row.data?.projectId, row.project_id, 'intent scope');
  }
  for (const row of d.executions) {
    equal(row.data?.executionId, row.execution_id, 'execution identity');
    equal(row.data?.intentId, row.execution_id, 'intent/execution identity');
    equal(row.data?.projectId, row.project_id, 'execution scope');
    equal(row.data?.status, row.status, 'execution status');
    if (!['DRAFT', 'SUCCEEDED', 'FAILED', 'CANCELLED'].includes(row.status))
      fail(
        'Active executions must remain on their source host',
        'ACTIVE_EXECUTION_NOT_PORTABLE',
        409,
      );
    executionPlatform(row.data);
  }
  for (const row of d.processRecords) {
    equal(row.data?.executionId, row.execution_id, 'process scope');
    equal(row.data?.sk, row.record_key, 'process record key');
  }
  for (const row of [...d.executions, ...d.processRecords])
    walkControl(row.data, () =>
      fail('Invocation authority must be removed from historical control records'),
    );
  const projects = new Set(d.projects.map((row) => row.project_id));
  const intents = new Map(d.intents.map((row) => [row.intent_id, row]));
  const executions = new Map(d.executions.map((row) => [row.execution_id, row]));
  const corpusHeads = new Map();
  const corpusVersions = new Map();
  for (const [corpusRows, heads] of [
    [d.projectKnowledge ?? [], true],
    [d.projectKnowledgeVersions ?? [], false],
  ]) {
    for (const row of corpusRows) {
      const data = row.data;
      if (!projects.has(row.project_id) || !['TeamKnowledge', 'LearningRule'].includes(row.kind))
        fail('Invalid project knowledge scope or kind');
      requireIdentifier(row.record_id, 'project knowledge identity');
      equal(data?.id, row.record_id, 'project knowledge identity');
      equal(data.project_id, row.project_id, 'project knowledge scope');
      equal(data.label, row.kind, 'project knowledge kind');
      equal(data.revision, row.revision, 'project knowledge revision');
      if (
        !Number.isSafeInteger(row.revision) ||
        row.revision < 1 ||
        !HASH.test(row.request_hash ?? '') ||
        typeof data.title !== 'string' ||
        Buffer.byteLength(data.title) > 2000 ||
        typeof data.content !== 'string' ||
        Buffer.byteLength(data.content) > 64 * 1024 ||
        !Number.isFinite(Date.parse(data.created_at)) ||
        (row.kind === 'TeamKnowledge' && (data.tier !== 'team' || !data.agent_ref)) ||
        (row.kind === 'LearningRule' && (!LEARNING_LAYERS.includes(data.layer) || !data.pairing))
      )
        fail('Invalid project knowledge content or metadata');
      requireIdentifier(data.created_by_intent_id, 'knowledge source intent');
      requireIdentifier(data.created_by_execution_id, 'knowledge source execution');
      if (typeof data.created_by_stage_instance_id !== 'string')
        fail('Invalid project knowledge stage provenance');
      const sourceIntent = intents.get(data.created_by_intent_id);
      const sourceExecution = executions.get(data.created_by_execution_id);
      // Deleting an intent does not delete its project-wide learnings.
      if (sourceIntent) equal(sourceIntent.project_id, row.project_id, 'knowledge source space');
      if (sourceExecution) {
        equal(sourceExecution.project_id, row.project_id, 'knowledge source execution space');
        equal(sourceExecution.data.intentId, data.created_by_intent_id, 'knowledge source intent');
      }
      equal(hash(canonicalJson(data)), row.digest, 'project knowledge checksum');
      const key = corpusKey(row);
      if (heads) {
        if (corpusHeads.has(key)) fail('Duplicate project knowledge head');
        corpusHeads.set(key, row);
      } else {
        if (!corpusVersions.has(key)) corpusVersions.set(key, []);
        corpusVersions.get(key).push(row);
      }
    }
  }
  equal(corpusHeads.size, corpusVersions.size, 'project knowledge history closure');
  for (const [key, head] of corpusHeads) {
    const versions = corpusVersions.get(key)?.toSorted((a, b) => a.revision - b.revision);
    if (
      !versions ||
      versions.length !== head.revision ||
      versions.some((row, index) => row.revision !== index + 1)
    )
      fail('Incomplete project knowledge history');
    equal(canonicalJson(versions.at(-1)), canonicalJson(head), 'project knowledge current version');
  }
  for (const row of [...d.artifacts, ...d.artifactVersions]) {
    equal(row.data?.storageId ?? row.data?.id, row.artifact_id, 'artifact identity');
    equal(row.data?.revision, row.revision, 'artifact revision');
    if (typeof row.data.content !== 'string') fail('Canonical artifact text is required');
    equal(hash(row.data.content), row.data.contentHash, 'artifact checksum');
    if (row.data.provenance?.projectId !== undefined)
      equal(row.data.provenance.projectId, row.project_id, 'artifact provenance space');
    if (row.data.provenance?.intentId !== undefined)
      equal(row.data.provenance.intentId, row.intent_id, 'artifact provenance intent');
  }
  const projectionKey = (row, revision = row.source_revision) =>
    JSON.stringify([row.project_id, row.intent_id, row.artifact_id, revision]);
  const canonicalVersions = new Map(
    d.artifactVersions.map((row) => [projectionKey(row, row.revision), row]),
  );
  const codeHeads = new Map(),
    codeVersions = new Map(),
    codeItems = new Map(),
    currentFileSlots = new Set();
  for (const [records, heads] of [
    [d.codeFiles ?? [], true],
    [d.codeFileVersions ?? [], false],
  ]) {
    for (const row of records) {
      const scope = { projectId: row.project_id, intentId: row.intent_id };
      validateCodeFileRecord(scope, row.data);
      equal(row.data.storageId, row.code_file_id, 'file identity');
      equal(row.data.revision, row.revision, 'file metadata revision');
      equal(intents.get(row.intent_id)?.project_id, row.project_id, 'file metadata scope');
      for (const pin of row.data.metadata.evidence.filter((evidence) => evidence.kind !== 'unit')) {
        const key = JSON.stringify([
          row.project_id,
          row.intent_id,
          pin.artifactId,
          pin.sourceRevision,
        ]);
        const source = canonicalVersions.get(key);
        if (!source || source.data.contentHash !== pin.sourceHash)
          fail('File evidence must name an immutable source artifact revision');
        const logicalKey = artifactLogicalKeyFromRow(artifactRow(scope, source.data));
        if (pin.kind === 'artifact') equal(pin.id, logicalKey, 'file artifact evidence');
        else {
          if (!codeItems.has(key))
            codeItems.set(
              key,
              new Set(
                artifactProjection(
                  scope,
                  {
                    ...source.data,
                    storageId: pin.artifactId,
                    logicalKey,
                  },
                  bundle.source.exportedAt,
                )
                  .nodes.filter((node) => node.label !== 'Section')
                  .map((node) => node.id),
              ),
            );
          if (!codeItems.get(key).has(pin.id))
            fail('File item evidence is absent from its canonical source');
        }
      }
      const key = codeKey(row);
      if (heads) {
        if (codeHeads.has(key)) fail('Duplicate file metadata head');
        if (!row.data.supersededAt) {
          const slot = JSON.stringify([row.project_id, row.intent_id, row.data.slotKey]);
          if (currentFileSlots.has(slot))
            fail('More than one current file revision occupies a unit path');
          currentFileSlots.add(slot);
        }
        codeHeads.set(key, row);
      } else {
        if (!codeVersions.has(key)) codeVersions.set(key, []);
        codeVersions.get(key).push(row);
      }
    }
  }
  equal(codeHeads.size, codeVersions.size, 'file metadata history closure');
  for (const [key, head] of codeHeads) {
    const versions = codeVersions.get(key)?.toSorted((a, b) => a.revision - b.revision);
    if (
      !versions ||
      versions.length !== head.revision ||
      versions.some((row, index) => row.revision !== index + 1)
    )
      fail('Incomplete file metadata history');
    equal(canonicalJson(versions.at(-1)), canonicalJson(head), 'file metadata current version');
  }
  const processRows = new Map(
    d.processRecords.map((row) => [JSON.stringify([row.execution_id, row.record_key]), row.data]),
  );
  const influenceSources = new Map();
  for (const row of d.influenceSources ?? []) {
    const scope = { projectId: row.project_id, intentId: row.intent_id };
    const control = processRows.get(JSON.stringify([row.intent_id, row.source_key]));
    const key = influenceKey(row);
    if (!control || influenceSources.has(key)) fail('Invalid or duplicated influence source');
    validateProcessSnapshot(scope, row.data);
    equal(row.data.sourceKind, row.source_kind, 'influence source kind');
    equal(processSourceHash(row.data), row.source_hash, 'influence source checksum');
    equal(intents.get(row.intent_id)?.project_id, row.project_id, 'influence source scope');
    const expectedKey =
      row.source_kind === 'question'
        ? `HUMAN#${row.data.id}`
        : `STEER#${row.data.createdAt}#${row.data.id}`;
    equal(row.source_key, expectedKey, 'influence source identity');
    if (row.source_kind === 'question' && control.kind !== 'question')
      fail('Influence source must be a recorded question');
    equal(
      processSourceHash(processSourceSnapshot(scope, row.source_kind, control)),
      row.source_hash,
      'canonical influence input',
    );
    influenceSources.set(key, row);
  }
  const influences = new Set();
  for (const row of d.artifactInfluences ?? []) {
    const sourceKey = influenceKey(row);
    const key = JSON.stringify([sourceKey, row.target_id, row.target_revision]);
    const target = canonicalVersions.get(
      JSON.stringify([row.project_id, row.intent_id, row.target_id, row.target_revision]),
    );
    if (
      influences.has(key) ||
      !influenceSources.has(sourceKey) ||
      !target ||
      target.data.contentHash !== row.target_hash
    )
      fail('Influence must name an immutable source and target revision');
    requireFields(row.data, ['stageInstanceId', 'orchestratorRunId', 'ownerHash', 'createdAt']);
    requireIdentifier(row.data.stageInstanceId, 'influence stage');
    requireIdentifier(row.data.orchestratorRunId, 'influence run');
    equal(
      row.data.stageInstanceId,
      target.data.provenance?.stageInstanceId,
      'influence target ownership',
    );
    if (
      !HASH.test(row.data.ownerHash ?? '') ||
      typeof row.data.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(row.data.createdAt))
    )
      fail('Invalid influence recording stamp');
    influences.add(key);
  }
  const projections = new Map(),
    expectedNodes = new Map(),
    expectedCitations = new Set();
  const projectionGroups = new Map();
  for (const row of d.derivations ?? []) {
    const key = projectionKey(row),
      source = canonicalVersions.get(key);
    if (projections.has(key) || !source || source.data.contentHash !== row.source_hash)
      fail('Derivation must name one immutable canonical artifact revision');
    requireFields(row.data, ['formatVersion', 'createdAt', 'result']);
    if (row.data.formatVersion !== 1 || !Number.isFinite(Date.parse(row.data.createdAt)))
      fail('Unsupported derivation format or timestamp');
    const scope = { projectId: row.project_id, intentId: row.intent_id };
    const logicalKey = artifactLogicalKeyFromRow(artifactRow(scope, source.data));
    const expected = artifactProjection(
      scope,
      {
        ...source.data,
        storageId: row.artifact_id,
        logicalKey,
      },
      row.data.createdAt,
    );
    requireFields(row.data.result, ['artifactId', 'sections', 'items', 'citations', 'superseded']);
    equal(row.data.result.artifactId, logicalKey, 'projection artifact identity');
    equal(
      row.data.result.sections,
      expected.nodes.filter((node) => node.label === 'Section').length,
      'projection section count',
    );
    equal(
      row.data.result.items,
      expected.nodes.filter((node) => node.label !== 'Section').length,
      'projection item count',
    );
    equal(row.data.result.citations, expected.citations.length, 'projection citation count');
    projections.set(key, expected);
    const group = JSON.stringify([row.project_id, row.intent_id, row.artifact_id]);
    if (!projectionGroups.has(group)) projectionGroups.set(group, []);
    projectionGroups.get(group).push(row);
    for (const node of expected.nodes) expectedNodes.set(JSON.stringify([key, node.id]), node);
    for (const type of expected.citations) expectedCitations.add(JSON.stringify([key, type]));
  }
  for (const versions of projectionGroups.values()) {
    let previous = new Set();
    for (const row of versions.toSorted((a, b) => a.source_revision - b.source_revision)) {
      const next = new Set(projections.get(projectionKey(row)).nodes.map((node) => node.id));
      equal(
        row.data.result.superseded,
        [...previous].filter((id) => !next.has(id)).length,
        'projection supersession count',
      );
      previous = next;
    }
  }
  const actualNodes = new Set();
  for (const row of d.derivedNodes ?? []) {
    const key = JSON.stringify([projectionKey(row), row.node_id]);
    const expected = expectedNodes.get(key);
    if (actualNodes.has(key) || !expected || canonicalJson(row.data) !== canonicalJson(expected))
      fail('Derived node does not match its canonical source');
    equal(row.label, expected.label, 'derived label');
    equal(row.slug, expected.slug, 'derived slug');
    equal(row.position, expected.order, 'derived position');
    actualNodes.add(key);
  }
  equal(actualNodes.size, expectedNodes.size, 'derived node closure');
  const actualCitations = new Set();
  for (const row of d.derivedCitations ?? []) {
    const key = JSON.stringify([projectionKey(row), row.cited_type]);
    if (actualCitations.has(key) || !expectedCitations.has(key))
      fail('Citation does not match its canonical source');
    actualCitations.add(key);
  }
  equal(actualCitations.size, expectedCitations.size, 'derived citation closure');
  for (const row of d.artifactCheckpoints ?? []) {
    equal(row.data?.storageId ?? row.data?.id, row.artifact_id, 'checkpoint artifact identity');
    equal(row.data?.versionId, row.version_id, 'checkpoint version');
    equal(
      artifactSnapshotHash(
        artifactRow({ projectId: row.project_id, intentId: row.intent_id }, row.data),
      ),
      row.snapshot_hash,
      'checkpoint checksum',
    );
  }
  for (const row of [...d.catalogVersions, ...d.libraryBlocks, ...d.libraryWorkflows])
    equal(hash(canonicalJson(row.data)), row.digest, 'catalog checksum');
  for (const row of d.libraryBlocks) {
    equal(row.data?.id, row.block_id, 'block identity');
    equal(row.data?.tenantId, row.tenant_id, 'block owner');
    equal(row.data?.type, row.type, 'block type');
    equal(row.data?.version, row.version, 'block version');
  }
  for (const row of d.libraryWorkflows) {
    equal(row.data?.workflowId ?? row.data?.id, row.workflow_id, 'workflow identity');
    equal(row.data?.workflowVersion, row.version, 'workflow version');
  }
  const discussions = new Map(d.discussions.map((row) => [row.discussion_id, row]));
  for (const row of d.discussions) {
    equal(row.data?.id, row.discussion_id, 'discussion identity');
    equal(row.data?.sprintId, row.intent_id, 'discussion scope');
    equal(row.data?.entityId, row.entity_id, 'discussion anchor');
    equal(row.data?.entityType, row.entity_type, 'discussion anchor type');
  }
  for (const row of d.messages) {
    equal(row.data?.id, row.message_id, 'message identity');
    equal(row.data?.discussionId, row.discussion_id, 'message thread');
    equal(row.data?.sprintId, discussions.get(row.discussion_id)?.intent_id, 'message scope');
    if (row.request_hash != null && !HASH.test(row.request_hash))
      fail('Invalid message request hash');
  }
  const files = new Map();
  const reservations = new Set();
  for (const row of d.discussionFiles ?? []) {
    const file = row.data;
    equal(file?.attachmentId, row.attachment_id, 'file identity');
    equal(file?.versionId, row.version_id, 'file version');
    equal(file?.uploadedBy, row.uploaded_by, 'file owner');
    equal(file?.projectId, row.project_id, 'file space');
    equal(file?.intentId, row.intent_id, 'file intent');
    equal(file?.discussionId, row.discussion_id, 'file discussion');
    equal(discussions.get(row.discussion_id)?.project_id, row.project_id, 'file parent space');
    equal(discussions.get(row.discussion_id)?.intent_id, row.intent_id, 'file parent intent');
    if (
      !isDiscussionAttachmentId(file.attachmentId) ||
      validateAttachmentDescriptor(file).error ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(file.storageObjectId ?? '') ||
      !['ready', 'removed'].includes(file.status)
    )
      fail(
        'Finish or cancel pending file uploads before transferring history',
        'FILE_UPLOAD_NOT_PORTABLE',
        409,
      );
    if (file.status === 'removed' && (file.blobRef || row.cleanup_after))
      fail('Finish file cleanup before transferring history', 'FILE_CLEANUP_NOT_PORTABLE', 409);
    if (file.status === 'ready' && (!file.blobRef || !HASH.test(file.expectedHash ?? '')))
      fail('Ready files require immutable content references');
    const reservation = JSON.stringify([row.project_id, row.intent_id, file.storageObjectId]);
    if (reservations.has(reservation))
      fail('File reservations must have distinct physical object identities');
    reservations.add(reservation);
    files.set(JSON.stringify([row.discussion_id, row.attachment_id]), row);
  }
  const messages = new Map(
    d.messages.map((row) => [JSON.stringify([row.discussion_id, row.message_id]), row]),
  );
  const fileClaims = new Set();
  const publishedFiles = new Set();
  for (const link of d.fileLinks ?? []) {
    const key = JSON.stringify([link.discussion_id, link.attachment_id]);
    const file = files.get(key);
    const message = messages.get(JSON.stringify([link.discussion_id, link.message_id]))?.data;
    if (
      !file ||
      file.data.status !== 'ready' ||
      file.version_id !== link.version_id ||
      !message ||
      message.redacted ||
      !message.attachments?.some(
        (ref) =>
          ref.kind === 'file' &&
          ref.attachmentId === link.attachment_id &&
          ref.versionId === link.version_id,
      )
    )
      fail('Invalid published file claim');
    publishedFiles.add(key);
    fileClaims.add(
      JSON.stringify([link.discussion_id, link.message_id, link.attachment_id, link.version_id]),
    );
  }
  for (const [key, row] of files) {
    if (row.data.status === 'ready' && Boolean(row.data.published) !== publishedFiles.has(key))
      fail('File publication state does not match its message claims');
  }
  const checkpoints = new Map(
    (d.artifactCheckpoints ?? []).map((row) => [
      JSON.stringify([row.project_id, row.intent_id, row.artifact_id, row.version_id]),
      row,
    ]),
  );
  const artifactClaims = new Set();
  for (const link of d.artifactLinks ?? []) {
    const pin = checkpoints.get(
      JSON.stringify([link.project_id, link.intent_id, link.artifact_id, link.version_id]),
    );
    const parent = discussions.get(link.discussion_id);
    const message = messages.get(JSON.stringify([link.discussion_id, link.message_id]))?.data;
    if (
      !pin ||
      parent?.project_id !== link.project_id ||
      parent?.intent_id !== link.intent_id ||
      !message ||
      message.redacted ||
      !message.attachments?.some(
        (ref) =>
          ref.kind === 'artifact' &&
          ref.artifactId === pin.data.id &&
          ref.versionId === link.version_id &&
          (!ref.logicalKey || ref.logicalKey === pin.data.logicalKey),
      )
    )
      fail('Invalid published artifact claim');
    artifactClaims.add(
      JSON.stringify([link.discussion_id, link.message_id, pin.data.id, link.version_id]),
    );
  }
  for (const row of d.messages)
    for (const ref of row.data.attachments ?? []) {
      const claims =
        ref.kind === 'file' ? fileClaims : ref.kind === 'artifact' ? artifactClaims : null;
      if (
        !claims?.has(
          JSON.stringify([
            row.discussion_id,
            row.message_id,
            ref.attachmentId ?? ref.artifactId,
            ref.versionId,
          ]),
        )
      )
        fail('Message attachment is missing its immutable claim');
    }
  for (const row of d.documents) {
    equal(row.data?.documentId, row.document_id, 'document identity');
    const scope = requiredScopeForYjsDoc(row.document_id);
    if (!scope) fail('Unrecognized document scope');
    equal(row.scope_id, `scope#${scope}`, 'document scope');
    for (const field of ['ownerId', 'ownerAddress', 'leaseToken', 'leaseUntil'])
      if (row.data[field] !== undefined) fail('Live document ownership cannot be imported');
  }
  const blobs = new Map();
  let bytes = 0;
  for (const entry of bundle.blobs) {
    requireFields(entry, ['sha256', 'bytes', 'base64']);
    if (
      !HASH.test(entry.sha256) ||
      blobs.has(entry.sha256) ||
      !Number.isSafeInteger(entry.bytes) ||
      entry.bytes < 0 ||
      entry.bytes > MAX_BLOB_BYTES ||
      typeof entry.base64 !== 'string' ||
      entry.base64.length > Math.ceil(entry.bytes / 3) * 4
    )
      fail('Invalid or duplicate blob entry');
    const content = Buffer.from(entry.base64, 'base64');
    if (
      content.toString('base64') !== entry.base64 ||
      content.length !== entry.bytes ||
      hash(content) !== entry.sha256
    )
      fail('Blob checksum or encoding mismatch');
    bytes += content.length;
    if (bytes > MAX_BLOB_BYTES)
      fail('Blob data exceeds the bounded transfer limit', 'HISTORY_SIZE_LIMIT', 413);
    blobs.set(entry.sha256, content);
  }
  const used = new Set();
  for (const { object, key } of blobLocations(d)) {
    const digest = typeof object[key] === 'string' && ARCHIVE_REF.exec(object[key])?.[1];
    if (!digest || !blobs.has(digest)) fail('Missing portable blob content');
    used.add(digest);
  }
  if (used.size !== blobs.size) fail('Unreferenced blob data is not permitted');
  const objects = new Map(d.catalogObjects.map((row) => [row.object_key, row]));
  for (const row of d.catalogObjects) {
    const digest = ARCHIVE_REF.exec(row.blob_ref)[1];
    equal(digest, row.digest, 'catalog object digest');
    equal(blobs.get(digest).length, Number(row.bytes), 'catalog object size');
  }
  for (const row of d.discussionFiles ?? [])
    if (row.data.blobRef) {
      const digest = ARCHIVE_REF.exec(row.data.blobRef)[1];
      equal(digest, row.data.expectedHash, 'file checksum');
      equal(blobs.get(digest).length, row.data.size, 'file byte length');
    }
  const releaseManifests = new Map();
  for (const row of d.catalogReleases) {
    const object = objects.get(row.manifest_key);
    if (!object) fail('Release publication marker has no manifest');
    const manifest = validateReleaseManifest(JSON.parse(blobs.get(object.digest).toString('utf8')));
    equal(row.digest, manifest.closureDigest, 'release registration');
    equal(row.release_id, manifest.releaseId, 'release identity');
    if (row.data.custom && row.data.runnable) fail('Custom release promotion is not portable');
    releaseManifests.set(row.manifest_key, manifest);
  }
  const registryVersions = new Set(),
    registryIds = new Set();
  const checkReleasePointer = (pointer, releaseId, sourceSha) => {
    const manifest = releaseManifests.get(pointer?.manifestKey);
    if (!manifest) fail('Registry decision has no published closure');
    equal(manifest.releaseId, releaseId, 'registry release');
    equal(manifest.sourceSha, sourceSha, 'registry source');
    equal(manifest.importerRevision, pointer.importerRevision, 'registry importer revision');
    equal(manifest.closureDigest, pointer.closureDigest, 'registry closure digest');
    equal(manifest.catalog.key, pointer.catalogKey, 'registry catalog');
  };
  for (const row of d.releaseRegistryVersions ?? []) {
    const key = JSON.stringify([row.release_id, row.revision]);
    if (
      registryVersions.has(key) ||
      !Number.isInteger(row.revision) ||
      row.revision < 1 ||
      row.revision > 2147483647 ||
      row.historical_only !== true ||
      !SUPPORT_STATES.includes(row.data?.supportState) ||
      ['runnable', 'visible', 'structurallyValid'].some(
        (field) => typeof row.data[field] !== 'boolean',
      ) ||
      (row.data.importerHistory !== undefined && !Array.isArray(row.data.importerHistory))
    )
      fail('Invalid historical release decision');
    equal(hash(canonicalJson(row.data)), row.digest, 'registry decision checksum');
    equal(row.release_id, row.data.releaseId, 'registry identity');
    equal(row.revision, row.data.revision, 'registry revision');
    equal(row.manifest_key, row.data.manifestKey, 'registry manifest');
    checkReleasePointer(row.data, row.release_id, row.data.sourceSha);
    for (const entry of row.data.importerHistory ?? []) {
      checkReleasePointer(entry.from, row.release_id, row.data.sourceSha);
      checkReleasePointer(entry.to, row.release_id, row.data.sourceSha);
    }
    registryVersions.add(key);
    registryIds.add(row.release_id);
  }
  const channelVersions = new Set();
  for (const row of d.releaseChannelVersions ?? []) {
    const key = JSON.stringify([row.channel, row.revision]);
    if (
      channelVersions.has(key) ||
      !RELEASE_CHANNELS.includes(row.channel) ||
      !Number.isInteger(row.revision) ||
      row.revision < 1 ||
      row.revision > 2147483647 ||
      row.historical_only !== true ||
      (row.data?.releaseId !== null && !registryIds.has(row.data?.releaseId))
    )
      fail('Invalid historical release channel');
    equal(hash(canonicalJson(row.data)), row.digest, 'channel decision checksum');
    equal(row.channel, row.data.channel, 'channel identity');
    equal(row.revision, row.data.revision, 'channel revision');
    channelVersions.add(key);
  }
  equal(digestOf(bundle), bundle.digest, 'bundle digest');
  return { rows, blobBytes: bytes, blobs };
}

export async function exportHistory(
  pool,
  blobs,
  { provider, clock = () => new Date().toISOString() },
) {
  if (!['local', 'azure'].includes(provider))
    fail('An explicit PostgreSQL source profile is required');
  await verifyDatabase(pool);
  return transaction(pool, async (db) => {
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const known = new Set([
      'aidlc_schema',
      ...tables.map(([, table]) => table),
      ...Object.keys(omitted),
    ]);
    const actual = (await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public'"))
      .rows;
    if (actual.some((row) => !known.has(row.tablename)))
      fail('The database contains an unported data domain', 'HISTORY_DOMAIN_UNAVAILABLE', 501);
    let rowCount = 0,
      size = 0;
    for (const [, table, columns] of tables) {
      const totals = (
        await db.query(
          `SELECT count(*) AS count,COALESCE(sum(octet_length(row_to_json(t)::text)),0) AS bytes
         FROM (SELECT ${columns.join(',')} FROM ${table}) t`,
        )
      ).rows[0];
      rowCount += Number(totals.count);
      size += Number(totals.bytes);
      if (rowCount > MAX_ROWS || size > MAX_DATA_BYTES)
        fail('Historical data exceeds the bounded transfer limit', 'HISTORY_SIZE_LIMIT', 413);
    }
    const bundle = {
      format: FORMAT,
      version: VERSION,
      source: {
        provider,
        exportedAt: clock(),
        schema: (await db.query('SELECT version,checksum FROM aidlc_schema ORDER BY version')).rows,
      },
      datasets: {},
      omissions: {},
      redactions: [],
      blobs: [],
    };
    for (const [name, table, columns] of tables)
      bundle.datasets[name] = json(
        (
          await db.query(
            `SELECT ${selectColumns(table, columns)} FROM ${table} ORDER BY ${columns.join(',')}`,
          )
        ).rows,
      );
    for (const [table, reason] of Object.entries(omitted))
      bundle.omissions[table] = {
        rows: Number((await db.query(`SELECT count(*) FROM ${table}`)).rows[0].count),
        reason,
      };
    for (const name of ['executions', 'processRecords'])
      for (const [index, row] of bundle.datasets[name].entries())
        walkControl(row.data, (object, key, path) => {
          delete object[key];
          bundle.redactions.push({ dataset: name, row: index, path });
        });
    for (const [index, row] of bundle.datasets.catalogReleases.entries()) {
      if (row.data.custom && row.data.runnable) {
        row.data.runnable = false;
        bundle.redactions.push({ dataset: 'catalogReleases', row: index, path: ['runnable'] });
      }
    }
    // Keep decision history without carrying a source deployment's selection
    // or custom-fork promotion authority into another deployment.
    for (const name of ['releaseRegistryVersions', 'releaseChannelVersions'])
      for (const row of bundle.datasets[name]) row.historical_only = true;
    if (
      bundle.datasets.executions.some(
        (row) => !['DRAFT', 'SUCCEEDED', 'FAILED', 'CANCELLED'].includes(row.status),
      )
    )
      fail(
        'Active executions must remain on their source host',
        'ACTIVE_EXECUTION_NOT_PORTABLE',
        409,
      );
    for (const row of bundle.datasets.documents) {
      if (Number(row.data.leaseUntil ?? 0) > Date.parse(bundle.source.exportedAt))
        fail(
          'Stop document writers before transferring their checkpoints',
          'DOCUMENT_WRITER_ACTIVE',
          409,
        );
      for (const field of ['ownerId', 'ownerAddress', 'leaseToken', 'leaseUntil'])
        delete row.data[field];
    }
    for (const row of bundle.datasets.discussionFiles) {
      if (!['ready', 'removed'].includes(row.data.status))
        fail(
          'Finish or cancel pending file uploads before transferring history',
          'FILE_UPLOAD_NOT_PORTABLE',
          409,
        );
      if (row.data.status === 'removed' && (row.data.blobRef || row.cleanup_after))
        fail('Finish file cleanup before transferring history', 'FILE_CLEANUP_NOT_PORTABLE', 409);
    }
    let blobBytes = 0;
    const exported = new Set();
    for (const { object, key, scope } of blobLocations(bundle.datasets)) {
      if (!blobs)
        fail('Blob storage is required to export object references', 'HISTORY_BLOBS_REQUIRED', 503);
      const content = await blobs.get(scope, object[key], {
        maxBytes: MAX_BLOB_BYTES - blobBytes || 1,
      });
      const sha256 = hash(content);
      if (!exported.has(sha256)) {
        blobBytes += content.length;
        if (blobBytes > MAX_BLOB_BYTES)
          fail('Blob transfer limit exceeded', 'HISTORY_SIZE_LIMIT', 413);
        bundle.blobs.push({ sha256, bytes: content.length, base64: content.toString('base64') });
        exported.add(sha256);
      }
      object[key] = `archive:sha256:${sha256}`;
    }
    bundle.blobs.sort((a, b) => a.sha256.localeCompare(b.sha256));
    bundle.digest = digestOf(bundle);
    validateHistoryBundle(bundle);
    return bundle;
  });
}

/** Historical-only import. This is deliberately not durable-host disaster recovery. */
export async function importHistory(
  pool,
  blobs,
  bundle,
  { identities, expectedIssuer, apply = false, clock = () => new Date().toISOString() },
) {
  const checked = validateHistoryBundle(bundle);
  requireIdentifier(expectedIssuer, 'expectedIssuer');
  const issuer = new URL(expectedIssuer);
  if (
    issuer.protocol !== 'https:' ||
    issuer.username ||
    issuer.password ||
    issuer.search ||
    issuer.hash
  )
    fail('The target identity issuer must be explicit HTTPS');
  requireFields(
    identities,
    bundle.datasets.users.map((user) => user.user_id),
  );
  const seen = new Set();
  for (const user of bundle.datasets.users) {
    if (!Object.hasOwn(identities, user.user_id))
      fail('Every application user requires an explicit target identity mapping');
    const target = identities[user.user_id];
    requireFields(target, ['issuer', 'subject']);
    equal(target.issuer, expectedIssuer, 'target identity issuer');
    requireIdentifier(target.subject, 'target subject');
    if (seen.has(target.subject)) fail('Two application users cannot share an external identity');
    seen.add(target.subject);
  }
  const identityDigest = hash(canonicalJson(identities));
  const schema = await verifyDatabase(pool);
  if (
    bundle.source.schema.length > schema.length ||
    bundle.source.schema.some((migration, index) => migration.checksum !== schema[index].checksum)
  )
    fail(
      'Source migration history is not supported by this adapter',
      'HISTORY_SCHEMA_UNSUPPORTED',
      409,
    );
  const existing = (
    await pool.query('SELECT identity_digest,data FROM history_imports WHERE bundle_digest=$1', [
      bundle.digest,
    ])
  ).rows[0];
  if (existing) {
    equal(existing.identity_digest, identityDigest, 'previous import identity mapping');
    return existing.data;
  }
  for (const [, table] of tables)
    if ((await pool.query(`SELECT 1 FROM ${table} LIMIT 1`)).rowCount)
      fail('History import requires an empty target deployment', 'HISTORY_TARGET_NOT_EMPTY', 409);
  const result = {
    bundleDigest: bundle.digest,
    rows: checked.rows,
    blobBytes: checked.blobBytes,
    historicalOnly: true,
    requiresReauthorization: true,
    applied: false,
  };
  if (!apply) return result;
  const datasets = structuredClone(bundle.datasets);
  datasets.artifactCheckpoints ??= [];
  datasets.discussionFiles ??= [];
  datasets.fileLinks ??= [];
  datasets.artifactLinks ??= [];
  datasets.derivations ??= [];
  datasets.derivedNodes ??= [];
  datasets.derivedCitations ??= [];
  datasets.projectKnowledge ??= [];
  datasets.projectKnowledgeVersions ??= [];
  datasets.accessRequests ??= [];
  datasets.codeFiles ??= [];
  datasets.codeFileVersions ??= [];
  datasets.influenceSources ??= [];
  datasets.artifactInfluences ??= [];
  datasets.releaseRegistryVersions ??= [];
  datasets.releaseChannelVersions ??= [];
  for (const row of datasets.messages) row.request_hash ??= null;
  for (const row of datasets.membershipScopes) row.stage_role_override ??= null;
  for (const user of datasets.users) {
    user.profile ??= {};
    // Display data is retained, but source token times cannot prevent a target
    // identity's first verified sign-in from refreshing its own profile.
    user.profile_issued_at = 0;
    Object.assign(user, identities[user.user_id]);
  }
  // Target live admissions must not reuse source realtime routing authority.
  // Historical audit before/after records remain unchanged.
  for (const membership of datasets.memberships) membership.data.accessGeneration = randomUUID();
  const now = clock();
  for (const row of datasets.executions)
    row.data.migration = {
      ...row.data.migration,
      historical: true,
      bundleDigest: bundle.digest,
      importedAt: now,
      sourcePlatform: executionPlatform(row.data),
    };
  // Every logical reference gets an independent target object. Sharing one
  // physical snapshot would let another document's cleanup delete its bytes.
  for (const { object, key, scope, objectId } of blobLocations(datasets)) {
    if (!blobs) fail('Target Blob storage is required', 'HISTORY_BLOBS_REQUIRED', 503);
    const digest = ARCHIVE_REF.exec(object[key])[1];
    const stored = await blobs.put(scope, checked.blobs.get(digest), objectId ? { objectId } : {});
    object[key] = stored.ref;
  }
  for (const row of datasets.discussionFiles.filter((file) => file.data.status === 'removed')) {
    if (!blobs)
      fail(
        'Target Blob storage is required for retired file reservations',
        'HISTORY_BLOBS_REQUIRED',
        503,
      );
    await blobs.retireReservation(
      { projectId: row.project_id, intentId: row.intent_id },
      {
        objectId: row.data.storageObjectId,
        sha256: row.data.expectedHash,
        bytes: row.data.size,
      },
    );
  }
  // On an uncertain failure uploaded candidates remain: deleting them could
  // break a commit whose acknowledgment was lost. Retry the same bundle to
  // reconcile its receipt; source data is never modified.
  return transaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('aidlc.history-import',0))");
    const concurrent = (
      await db.query('SELECT identity_digest,data FROM history_imports WHERE bundle_digest=$1', [
        bundle.digest,
      ])
    ).rows[0];
    if (concurrent) {
      equal(concurrent.identity_digest, identityDigest, 'concurrent import identity mapping');
      return concurrent.data;
    }
    for (const [, table] of tables)
      if ((await db.query(`SELECT 1 FROM ${table} LIMIT 1`)).rowCount)
        fail('Target changed while preparing the import', 'HISTORY_TARGET_NOT_EMPTY', 409);
    for (const [name, table, columns] of tables) {
      const statement = `INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map((_, index) => `$${index + 1}`).join(',')})`;
      for (const row of datasets[name])
        await db.query(
          statement,
          columns.map((column) => row[column]),
        );
    }
    const completed = { ...result, applied: true, importedAt: now };
    await db.query(
      'INSERT INTO history_imports(bundle_digest,identity_digest,data) VALUES($1,$2,$3)',
      [bundle.digest, identityDigest, completed],
    );
    return completed;
  });
}
