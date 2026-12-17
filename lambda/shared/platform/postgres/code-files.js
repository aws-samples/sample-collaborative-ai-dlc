import { createHash, randomUUID } from 'node:crypto';
import { CODE_FILE_BATCH } from '../../engine-data/code-file-schema.js';
import {
  codeFileIdentity,
  scopedCodeFileIdentity,
  traceabilitySlug,
  normalizeWorkspacePath,
} from '../../code-file-contract.js';
import { canonicalJson } from '../../workflow-checkpoint.js';
import {
  artifactAliases,
  artifactLogicalKeyFromRow,
  selectCurrentArtifactHeads,
} from '../../artifact-identity.js';
import { REGISTRY, sha256 } from '../../artifact-extractors.js';
import { artifactProjection } from './derivations.js';
import { readArtifactEntries } from './artifact-rows.js';
import { readUnitProjection } from './unit-projection.js';
import { lockKnowledgeScope } from './knowledge-scope.js';
import { transaction } from './database.js';
import {
  PlatformError,
  requireFields,
  requireIdentifier,
  conditionalFailure,
} from '../contracts.js';
import { codeFileGraphNode } from '../../knowledge-graph-dto.js';

const MAX_BYTES = 16 * 1024 * 1024;
const keys = (scope) => [scope.projectId, scope.intentId];
export const codeMetadataHash = (metadata) =>
  createHash('sha256').update(canonicalJson(metadata)).digest('hex');
const fileSlot = (metadata) =>
  codeMetadataHash([metadata.repository, metadata.unit_slug, metadata.file_path]);
const HASH = /^[a-f0-9]{64}$/;
const fail = () => {
  throw new PlatformError(
    'CODE_FILE_INTEGRITY_FAILED',
    'Stored file metadata failed its integrity check',
    502,
  );
};
export function validateCodeFileRecord(scope, data) {
  requireFields(data, [
    'id',
    'storageId',
    'slotKey',
    'revision',
    'metadata',
    'metadataHash',
    'writeHash',
    'ownerHash',
    'createdAt',
    'updatedAt',
    'supersededAt',
    'restartId',
    'restartReason',
    'archivedBy',
  ]);
  const metadata = data.metadata;
  requireFields(metadata, [
    'project_id',
    'intent_id',
    'repository',
    'commit_ref',
    'file_path',
    'unit_slug',
    'stage_instance_id',
    'stage_attempt',
    'section_index',
    'source_run_id',
    'summary',
    'file_kind',
    'traceability_source',
    'evidence',
    'unresolvedEvidenceIds',
  ]);
  if (
    metadata.project_id !== scope.projectId ||
    metadata.intent_id !== scope.intentId ||
    !Number.isSafeInteger(data.revision) ||
    data.revision < 1 ||
    !HASH.test(data.writeHash ?? '') ||
    !HASH.test(data.ownerHash ?? '') ||
    typeof data.createdAt !== 'string' ||
    typeof data.updatedAt !== 'string' ||
    !Number.isFinite(Date.parse(data.createdAt)) ||
    !Number.isFinite(Date.parse(data.updatedAt)) ||
    (data.supersededAt != null &&
      (typeof data.supersededAt !== 'string' || !Number.isFinite(Date.parse(data.supersededAt))))
  )
    fail();
  const parsed = CODE_FILE_BATCH.safeParse({
    repository: metadata.repository,
    commitRef: metadata.commit_ref,
    stageInstanceId: metadata.stage_instance_id,
    ...(metadata.unit_slug ? { unitSlug: metadata.unit_slug } : {}),
    files: [
      {
        filePath: metadata.file_path,
        fileKind: metadata.file_kind,
        summary: metadata.summary,
        traceabilitySource: metadata.traceability_source,
        evidenceIds: metadata.unresolvedEvidenceIds,
      },
    ],
  });
  if (
    !parsed.success ||
    typeof metadata.unit_slug !== 'string' ||
    !Number.isSafeInteger(metadata.stage_attempt) ||
    metadata.stage_attempt < 0 ||
    (metadata.section_index != null &&
      (!Number.isSafeInteger(metadata.section_index) || metadata.section_index < 0)) ||
    !Array.isArray(metadata.evidence) ||
    metadata.evidence.length > 30000 ||
    !Array.isArray(metadata.unresolvedEvidenceIds) ||
    new Set(metadata.unresolvedEvidenceIds).size !== metadata.unresolvedEvidenceIds.length ||
    normalizeWorkspacePath(metadata.file_path) !== metadata.file_path
  )
    fail();
  requireIdentifier(metadata.stage_instance_id, 'stageInstanceId');
  requireIdentifier(metadata.repository, 'repository');
  requireIdentifier(metadata.commit_ref, 'commitRef');
  if (metadata.unit_slug) requireIdentifier(metadata.unit_slug, 'unitSlug');
  requireIdentifier(metadata.source_run_id, 'sourceRunId');
  const identity = {
    intentId: scope.intentId,
    repository: metadata.repository,
    commitRef: metadata.commit_ref,
    filePath: metadata.file_path,
  };
  if (
    data.id !== codeFileIdentity(identity) ||
    data.slotKey !== fileSlot(metadata) ||
    data.storageId !== scopedCodeFileIdentity(identity, metadata.unit_slug) ||
    data.metadataHash !== codeMetadataHash(metadata)
  )
    fail();
  const seen = new Set();
  for (const pin of metadata.evidence) {
    requireFields(
      pin,
      pin?.kind === 'unit'
        ? ['kind', 'id', 'planHash', 'unit']
        : ['kind', 'id', 'artifactId', 'sourceRevision', 'sourceHash'],
    );
    if (
      typeof pin.id !== 'string' ||
      !pin.id ||
      pin.id.length > 4096 ||
      !['artifact', 'item', 'unit'].includes(pin.kind) ||
      seen.has(canonicalJson(pin))
    )
      fail();
    seen.add(canonicalJson(pin));
    if (pin.kind === 'unit') {
      requireFields(pin.unit, ['slug', 'dependsOn']);
      requireIdentifier(pin.unit.slug, 'unit slug');
      if (
        pin.id !== `unit:${scope.intentId}:${pin.unit.slug}` ||
        !HASH.test(pin.planHash ?? '') ||
        !Array.isArray(pin.unit.dependsOn) ||
        pin.unit.dependsOn.some((slug) => typeof slug !== 'string')
      )
        fail();
    } else {
      requireIdentifier(pin.artifactId, 'artifactId');
      if (
        !Number.isSafeInteger(pin.sourceRevision) ||
        pin.sourceRevision < 1 ||
        !HASH.test(pin.sourceHash ?? '')
      )
        fail();
    }
  }
}
const limit = () => {
  throw new PlatformError(
    'CODE_GRAPH_LIMIT',
    'File traceability exceeds its bounded record, edge or byte limit',
    413,
  );
};

async function readFiles(db, scope, { current = false, ids = null } = {}) {
  const where = `project_id=$1 AND intent_id=$2
    AND ($3::boolean=false OR COALESCE(data->>'supersededAt','')='')
    AND ($4::text[] IS NULL OR code_file_id=ANY($4))`;
  const params = [...keys(scope), current, ids];
  const total = (
    await db.query(
      `SELECT count(*) AS count,COALESCE(sum(octet_length(data::text)),0) AS bytes
     FROM code_file_heads WHERE ${where}`,
      params,
    )
  ).rows[0];
  if (Number(total.count) > 10000 || Number(total.bytes) > MAX_BYTES) limit();
  const rows = (
    await db.query(
      `SELECT code_file_id,revision,data FROM code_file_heads WHERE ${where}
     ORDER BY code_file_id LIMIT 10001`,
      params,
    )
  ).rows;
  for (const row of rows) {
    validateCodeFileRecord(scope, row.data);
    if (row.data.storageId !== row.code_file_id || row.data.revision !== row.revision)
      throw new PlatformError(
        'CODE_FILE_INTEGRITY_FAILED',
        'Stored file metadata failed its integrity check',
        502,
      );
  }
  return rows.map((row) => row.data);
}

async function archiveIds(db, scope, ids, { now, restartId, reason, actor }) {
  if (!ids.length) return 0;
  const result = await db.query(
    `WITH changed AS (
       UPDATE code_file_heads SET revision=revision+1,
         data=data || jsonb_build_object('revision',revision+1,'supersededAt',$4::text,
           'updatedAt',$4::text,'restartId',$5::text,'restartReason',$6::text,'archivedBy',$7::text)
       WHERE project_id=$1 AND intent_id=$2 AND code_file_id=ANY($3::text[])
         AND COALESCE(data->>'supersededAt','')=''
       RETURNING project_id,intent_id,code_file_id,revision,data
     ) INSERT INTO code_file_versions(project_id,intent_id,code_file_id,revision,data)
       SELECT project_id,intent_id,code_file_id,revision,data FROM changed`,
    [...keys(scope), ids, now, restartId ?? null, reason ?? null, actor ?? null],
  );
  return result.rowCount;
}

export async function supersedeCodeFiles(db, scope, { stageInstanceIds, ...stamp }) {
  const current = await readFiles(db, scope, { current: true });
  return archiveIds(
    db,
    scope,
    current
      .filter((row) => stageInstanceIds.includes(row.metadata.stage_instance_id))
      .map((row) => row.storageId),
    stamp,
  );
}

async function evidenceSources(db, scope, unitProjection, now) {
  const entries = await readArtifactEntries(db, scope, true);
  const current = selectCurrentArtifactHeads(
    entries.map((entry) => entry.view),
    scope.intentId,
  );
  const byStorage = new Map(entries.map((entry) => [entry.artifact_id, entry.data]));
  const sources = [];
  for (const head of current) {
    const data = byStorage.get(head.vertexId);
    if (typeof data.content !== 'string' || sha256(data.content) !== data.contentHash)
      throw new PlatformError(
        'ARTIFACT_INTEGRITY_FAILED',
        'File evidence source does not match its canonical checksum',
        502,
      );
    const logicalKey = artifactLogicalKeyFromRow(head);
    const pin = {
      artifactId: head.vertexId,
      sourceRevision: data.revision,
      sourceHash: data.contentHash,
    };
    sources.push({
      id: logicalKey,
      aliases: [data.id, ...artifactAliases(head)],
      pin: { kind: 'artifact', id: logicalKey, ...pin },
    });
    if (Object.hasOwn(REGISTRY, data.artifactType)) {
      const projection = artifactProjection(
        scope,
        {
          ...data,
          storageId: head.vertexId,
          logicalKey,
        },
        now,
      );
      for (const node of projection.nodes.filter((candidate) => candidate.label !== 'Section'))
        sources.push({
          id: node.id,
          slug: node.slug,
          pin: { kind: 'item', id: node.id, ...pin },
        });
    }
    if (sources.length > 10000) limit();
  }
  for (const unit of unitProjection.units)
    sources.push({
      id: unit.id,
      slug: unit.slug,
      pin: {
        kind: 'unit',
        id: unit.id,
        planHash: unitProjection.sourceDigest,
        unit: { slug: unit.slug, dependsOn: unit.dependsOn },
      },
    });
  if (sources.length > 10000) limit();
  const resolve = new Map();
  return (reference) => {
    if (!resolve.has(reference)) {
      const exact = sources.filter(
        (source) => source.id === reference || source.aliases?.includes(reference),
      );
      if (new Set(exact.map((source) => source.pin.artifactId).filter(Boolean)).size > 1)
        throw new PlatformError(
          'AMBIGUOUS_CODE_EVIDENCE',
          'Use an unambiguous artifact or item identity for file evidence',
          409,
        );
      const matched = exact.length
        ? exact
        : sources.filter((source) => source.slug && source.slug === traceabilitySlug(reference));
      const byId = new Map();
      for (const source of matched) {
        const previous = byId.get(source.id);
        if (previous && previous.pin.artifactId !== source.pin.artifactId)
          throw new PlatformError(
            'AMBIGUOUS_CODE_EVIDENCE',
            'File evidence matches conflicting canonical sources',
            409,
          );
        byId.set(source.id, source);
      }
      resolve.set(reference, [
        ...new Map(matched.map((source) => [canonicalJson(source.pin), source.pin])).values(),
      ]);
    }
    return resolve.get(reference);
  };
}

export function createPostgresCodeFiles(
  pool,
  { binding, clock = () => new Date().toISOString(), ids = randomUUID } = {},
) {
  return Object.freeze({
    async ingestCodeFiles(scope, input, { ownership } = {}) {
      requireFields(ownership, ['orchestratorRunId', 'stageInstanceId', 'stageCallbackId']);
      for (const name of ['orchestratorRunId', 'stageInstanceId', 'stageCallbackId'])
        requireIdentifier(ownership[name], name);
      const parsed = CODE_FILE_BATCH.safeParse(input);
      if (!parsed.success)
        throw new PlatformError(
          'INVALID_CODE_FILES',
          'File metadata does not match the engine traceability contract',
        );
      const batch = parsed.data;
      requireIdentifier(batch.repository, 'repository');
      requireIdentifier(batch.commitRef, 'commitRef');
      if (Buffer.byteLength(canonicalJson(batch)) > 4 * 1024 * 1024) limit();
      if (new Set(batch.files.map((file) => file.filePath)).size !== batch.files.length)
        throw new PlatformError(
          'DUPLICATE_FILE_PATH',
          'A file path may appear only once in an ingestion batch',
        );
      for (const file of batch.files) {
        if (normalizeWorkspacePath(file.filePath) !== file.filePath)
          throw new PlatformError(
            'INVALID_CODE_FILES',
            'File paths must be canonical repository-relative paths',
          );
        if (file.summary?.includes('\0'))
          throw new PlatformError(
            'INVALID_CODE_FILES',
            'File summaries must not contain null characters',
          );
        for (const ref of file.evidenceIds ?? []) requireIdentifier(ref, 'evidenceId');
      }
      if (
        (scope.executionId && scope.executionId !== scope.intentId) ||
        (scope.stageInstanceId && scope.stageInstanceId !== ownership.stageInstanceId) ||
        (batch.stageInstanceId && batch.stageInstanceId !== ownership.stageInstanceId)
      )
        throw conditionalFailure('File writer scope does not match its owned stage');
      return transaction(pool, async (db) => {
        await lockKnowledgeScope(db, scope, ownership, binding);
        const stage = (
          await db.query(
            'SELECT data FROM process_records WHERE execution_id=$1 AND record_key=$2',
            [scope.intentId, `STAGE#${ownership.stageInstanceId}`],
          )
        ).rows[0]?.data;
        const unitSlug = stage?.unitSlug ?? '';
        if (
          !stage ||
          stage.executionId !== scope.intentId ||
          stage.stageInstanceId !== ownership.stageInstanceId ||
          (batch.unitSlug != null && batch.unitSlug !== unitSlug) ||
          (scope.unitSlug != null && scope.unitSlug !== unitSlug) ||
          (scope.sectionIndex != null && scope.sectionIndex !== stage.sectionIndex)
        )
          throw conditionalFailure('File writer lane does not match its owned stage');
        const references = batch.files.map((file) =>
          scopedCodeFileIdentity(
            {
              intentId: scope.intentId,
              repository: batch.repository,
              commitRef: batch.commitRef,
              filePath: file.filePath,
            },
            unitSlug,
          ),
        );
        const existing = new Map(
          (await readFiles(db, scope, { ids: references })).map((row) => [row.storageId, row]),
        );
        const current = await readFiles(db, scope, { current: true });
        const units = await readUnitProjection(db, scope);
        const now = clock(),
          ownerHash = codeMetadataHash(ownership);
        let resolve = null,
          evidenceEdges = 0,
          changed = 0,
          bytes = 0;
        const unresolved = new Set();
        for (const [index, file] of batch.files.entries()) {
          const storageId = references[index],
            before = existing.get(storageId);
          const writeHash = codeMetadataHash({
            repository: batch.repository,
            commitRef: batch.commitRef,
            file,
            ownerHash,
            unitSlug,
          });
          // A delayed duplicate never makes an already superseded commit current.
          if (before?.writeHash === writeHash) {
            for (const id of before.metadata.unresolvedEvidenceIds) unresolved.add(id);
            continue;
          }
          if (before?.supersededAt && before.ownerHash === ownerHash)
            throw conditionalFailure(
              'A superseded file result cannot be republished by the same stage attempt',
            );
          const pins = new Map(),
            missing = [];
          const unit = units.units.find((candidate) => candidate.slug === unitSlug);
          const implicit = unit
            ? {
                kind: 'unit',
                id: unit.id,
                planHash: units.sourceDigest,
                unit: { slug: unit.slug, dependsOn: unit.dependsOn },
              }
            : null;
          if (implicit) pins.set(canonicalJson(implicit), implicit);
          if (file.evidenceIds?.length && !resolve)
            resolve = await evidenceSources(db, scope, units, now);
          for (const id of new Set(file.evidenceIds ?? [])) {
            const found = resolve(id);
            if (!found.length) {
              missing.push(id);
              unresolved.add(id);
            }
            for (const pin of found) {
              const key = canonicalJson(pin);
              if (!pins.has(key)) {
                pins.set(key, pin);
                evidenceEdges++;
              }
            }
          }
          if (evidenceEdges > 30000) limit();
          const metadata = {
            project_id: scope.projectId,
            intent_id: scope.intentId,
            repository: batch.repository,
            commit_ref: batch.commitRef,
            file_path: file.filePath,
            unit_slug: unitSlug,
            stage_instance_id: ownership.stageInstanceId,
            stage_attempt: stage.attempt ?? 0,
            section_index: stage.sectionIndex ?? null,
            source_run_id: ownership.orchestratorRunId,
            summary: file.summary ?? '',
            file_kind: file.fileKind ?? 'implementation',
            traceability_source: file.traceabilitySource ?? 'git',
            evidence: [...pins.entries()]
              .toSorted(([a], [b]) => a.localeCompare(b))
              .map(([, pin]) => pin),
            unresolvedEvidenceIds: missing.toSorted(),
          };
          bytes += Buffer.byteLength(canonicalJson(metadata));
          if (bytes > MAX_BYTES) limit();
          await archiveIds(
            db,
            scope,
            current
              .filter(
                (row) =>
                  row.storageId !== storageId &&
                  row.metadata.repository === batch.repository &&
                  row.metadata.unit_slug === unitSlug &&
                  row.metadata.file_path === file.filePath,
              )
              .map((row) => row.storageId),
            { now, reason: 'Replaced by a recorded file revision' },
          );
          const data = {
            id: codeFileIdentity({
              intentId: scope.intentId,
              repository: batch.repository,
              commitRef: batch.commitRef,
              filePath: file.filePath,
            }),
            storageId,
            slotKey: fileSlot(metadata),
            revision: (before?.revision ?? 0) + 1,
            metadata,
            metadataHash: codeMetadataHash(metadata),
            writeHash,
            ownerHash,
            createdAt: before?.createdAt ?? now,
            updatedAt: now,
            supersededAt: null,
          };
          validateCodeFileRecord(scope, data);
          await db.query(
            `INSERT INTO code_file_heads(project_id,intent_id,code_file_id,revision,data) VALUES($1,$2,$3,$4,$5)
             ON CONFLICT(project_id,intent_id,code_file_id) DO UPDATE SET revision=EXCLUDED.revision,data=EXCLUDED.data`,
            [...keys(scope), storageId, data.revision, data],
          );
          await db.query(
            'INSERT INTO code_file_versions(project_id,intent_id,code_file_id,revision,data) VALUES($1,$2,$3,$4,$5)',
            [...keys(scope), storageId, data.revision, data],
          );
          changed++;
        }
        if (changed) {
          const eventId = ids();
          await db.query(
            'INSERT INTO application_events(id,project_id,intent_id,payload) VALUES($1,$2,$3,$4)',
            [
              eventId,
              ...keys(scope),
              {
                action: 'knowledge.changed',
                eventId,
                projectId: scope.projectId,
                intentId: scope.intentId,
                refresh: true,
              },
            ],
          );
        }
        return {
          codeFiles: batch.files.length,
          evidenceEdges,
          ...(unresolved.size ? { unresolvedEvidenceIds: [...unresolved].toSorted() } : {}),
        };
      });
    },
  });
}

export async function readCodeFileGraph(db, scope, { artifacts, items, unitProjection }) {
  const files = await readFiles(db, scope, { current: true });
  const heads = new Map(artifacts.map((artifact) => [artifact.vertexId, artifact]));
  const itemNodes = new Map(items.map((item) => [item.id, item]));
  const unitIds = new Set(unitProjection.units.map((unit) => unit.id));
  const nodes = [],
    edges = [];
  let unresolved = false,
    stale = false;
  for (const file of files) {
    const node = {
      ...codeFileGraphNode({
        ...file.metadata,
        id: file.storageId,
        created_at: file.createdAt,
        updated_at: file.updatedAt,
      }),
      recordedOnly: true,
      unresolvedEvidenceCount: file.metadata.unresolvedEvidenceIds.length,
    };
    unresolved ||= file.metadata.unresolvedEvidenceIds.length > 0;
    for (const pin of file.metadata.evidence) {
      const head = heads.get(pin.artifactId);
      const currentArtifact =
        head &&
        head.content_hash === pin.sourceHash &&
        head.version_count + 1 === pin.sourceRevision;
      const item = itemNodes.get(pin.id);
      const current =
        pin.kind === 'unit'
          ? pin.planHash === unitProjection.sourceDigest && unitIds.has(pin.id)
          : currentArtifact &&
            (pin.kind === 'artifact'
              ? pin.id === artifactLogicalKeyFromRow(head)
              : pin.kind === 'item' &&
                item?.artifact_logical_key === artifactLogicalKeyFromRow(head) &&
                item.source_revision === pin.sourceRevision &&
                item.source_content_hash === pin.sourceHash);
      if (current) {
        if (edges.length === 30000) limit();
        edges.push({ source: pin.id, target: file.storageId, label: 'IMPLEMENTED_BY' });
      } else {
        node.evidenceStale = true;
        stale = true;
      }
    }
    nodes.push(node);
  }
  return {
    nodes,
    edges,
    warnings: [
      ...(unresolved ? ['unresolved-code-evidence'] : []),
      ...(stale ? ['stale-code-evidence'] : []),
    ],
  };
}
