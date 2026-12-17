import { createHash, randomUUID } from 'node:crypto';
import {
  artifactAliases,
  artifactLogicalKeyFromRow,
  artifactCollaborationKey,
  artifactSnapshotHash,
  artifactHeadHashes,
  planArtifactHead,
  resolveArtifactGroup,
  selectCanonicalArtifact,
  selectCurrentArtifactHeads,
} from '../../artifact-identity.js';
import { mapArtifactHead, artifactVersionSummary } from '../../artifact-dto.js';
import { readArtifactContentPage } from '../../artifact-content-page.js';
import { canonicalJson } from '../../workflow-checkpoint.js';
import { validateStructuredBlock, REGISTRY } from '../../artifact-extractors.js';
import { compactArtifact } from '../../graph-rows.js';
import { htmlArtifactRefusal } from '../../html-artifact.js';
import { VERSIONED_RELATIONSHIP_EDGES } from '../../artifact-relations.js';
import { editBlockReason } from '../../artifact-impact.js';
import { evaluateStageAccess } from '../../stage-access.js';
import { buildEventRow, buildSteeringRow, isNativeExecution } from '../../v2-process-keys.js';
import { mapSteering } from '../../intent-dto.js';
import {
  collectDownstreamClosure,
  DOWNSTREAM_EDGES,
  CLOSURE_MAX_DEPTH,
  CLOSURE_MAX_NODES,
} from '../../artifact-closure.js';
import {
  PlatformError,
  requireFields,
  requireIdentifier,
  conditionalFailure,
} from '../contracts.js';
import { transaction } from './database.js';
import { requireIntentAccess, requireSpaceAccess } from './access.js';
import { createArtifactDerivations, canonicalCitationEdges } from './derivations.js';
import { readKnowledgeGraph, readUnitProjection, boundedItemEdges } from './graph.js';
import { buildItemCoverage } from '../../artifact-item-graph.js';
import { artifactRow, engineArtifactRow, readArtifactEntries } from './artifact-rows.js';
import { lockKnowledgeScope } from './knowledge-scope.js';
import { supersedeCodeFiles } from './code-files.js';
import { captureQuestionInfluences } from './influence.js';
import { loopBackGateId, loopBackArchiveStages } from '../../engine-data/graph-contract.js';
export { artifactRow } from './artifact-rows.js';

const digest = (content) => createHash('sha256').update(content).digest('hex');
const scoped = ({ projectId, intentId }) => [
  requireIdentifier(projectId, 'projectId'),
  requireIdentifier(intentId, 'intentId'),
];
const reference = (value) => {
  if (
    typeof value !== 'string' ||
    !value ||
    Buffer.byteLength(value) > 2048 ||
    /\p{Cc}/u.test(value)
  )
    throw new PlatformError(
      'INVALID_ARTIFACT_REFERENCE',
      'Artifact reference must contain 1-2048 UTF-8 bytes',
    );
  return value;
};
const contentBody = (content, artifactType) => {
  if (
    typeof content !== 'string' ||
    Buffer.byteLength(content) > 5 * 1024 * 1024 ||
    content.includes('\0')
  )
    throw new PlatformError(
      'INVALID_ARTIFACT_CONTENT',
      'Artifact content must be UTF-8 text no larger than 5 MiB',
    );
  const html = htmlArtifactRefusal(artifactType, content);
  if (html) throw new PlatformError('html_not_allowed', html);
  const structure = validateStructuredBlock({ artifactType, content });
  if (!structure.ok) throw new PlatformError('INVALID_ARTIFACT_STRUCTURE', structure.error);
  return content;
};

export function createPostgresArtifactRepository(
  pool,
  { binding, clock = () => new Date().toISOString(), ids = randomUUID, library, roles } = {},
) {
  const derivations = createArtifactDerivations({ clock });
  const entries = readArtifactEntries;
  const groupFor = (all, scope, artifactId) => {
    try {
      return resolveArtifactGroup(
        all.map((row) => row.view),
        scope.intentId,
        reference(artifactId),
      );
    } catch (error) {
      if (error.code === 'ambiguous_artifact')
        throw new PlatformError(error.code, error.message, 409);
      throw error;
    }
  };
  const headFor = (all, scope, artifactId) => {
    const head = selectCanonicalArtifact(groupFor(all, scope, artifactId));
    return all.find((row) => row.artifact_id === head?.vertexId) ?? null;
  };
  const load = async (db, scope, key) =>
    (
      await db.query(
        'SELECT data FROM artifact_heads WHERE project_id=$1 AND intent_id=$2 AND artifact_id=$3',
        [...scoped(scope), key],
      )
    ).rows[0]?.data ?? null;
  const lockScope = (db, scope, ownership) => lockKnowledgeScope(db, scope, ownership, binding);
  const persist = async (db, scope, data, insert = false) => {
    if (insert) {
      await db.query(
        'INSERT INTO artifact_heads(project_id,intent_id,artifact_id,revision,data) VALUES($1,$2,$3,$4,$5)',
        [...scoped(scope), data.storageId, data.revision, data],
      );
    } else {
      await db.query(
        'UPDATE artifact_heads SET revision=$4,data=$5 WHERE project_id=$1 AND intent_id=$2 AND artifact_id=$3',
        [...scoped(scope), data.storageId, data.revision, data],
      );
    }
    await db.query(
      'INSERT INTO artifact_versions(project_id,intent_id,artifact_id,revision,data) VALUES($1,$2,$3,$4,$5)',
      [...scoped(scope), data.storageId, data.revision, data],
    );
    return data;
  };
  const withRead = (run) =>
    transaction(pool, async (db) => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return run(db);
    });
  const currentItems = async (
    db,
    scope,
    { itemType = null, artifactType = null, limit = 10000 } = {},
  ) => {
    const all = await entries(db, scope);
    const active = selectCurrentArtifactHeads(
      all.map((row) => row.view),
      scope.intentId,
    ).filter(
      (row) =>
        (!artifactType || row.artifact_type === artifactType) &&
        Object.hasOwn(REGISTRY, row.artifact_type) &&
        (!itemType || REGISTRY[row.artifact_type].label === itemType),
    );
    return derivations.nodes(
      db,
      scope,
      active.map((row) => row.vertexId),
      {
        label: itemType,
        artifactType,
        limit,
      },
    );
  };
  const viewData = (scope, data, all) => ({
    ...data,
    logicalKey: artifactLogicalKeyFromRow(artifactRow(scope, data)),
    collaborationKey: artifactCollaborationKey(
      all.map((row) => row.view),
      scope.intentId,
      artifactRow(scope, data),
    ),
  });
  const checkpoint = async (db, scope, data, selectedVersionId = null) => {
    if (typeof data.content !== 'string' || digest(data.content) !== data.contentHash)
      throw new PlatformError(
        'ARTIFACT_INTEGRITY_FAILED',
        'Artifact content integrity failed',
        502,
      );
    const row = artifactRow(scope, data);
    const snapshotHash = artifactSnapshotHash(row);
    const versionId = selectedVersionId ?? `${data.id}:sha256:${snapshotHash}`;
    const version = {
      ...data,
      logicalKey: artifactLogicalKeyFromRow(row),
      versionId,
      snapshotHash,
    };
    const saved = await db.query(
      `INSERT INTO artifact_checkpoints(project_id,intent_id,artifact_id,version_id,snapshot_hash,data)
       VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING data`,
      [...scoped(scope), data.storageId ?? data.id, versionId, snapshotHash, version],
    );
    if (saved.rowCount) return version;
    const old = (
      await db.query(
        'SELECT data FROM artifact_checkpoints WHERE project_id=$1 AND intent_id=$2 AND artifact_id=$3 AND version_id=$4',
        [...scoped(scope), data.storageId ?? data.id, versionId],
      )
    ).rows[0].data;
    if (artifactSnapshotHash(artifactRow(scope, old)) !== snapshotHash)
      throw new PlatformError(
        'ARTIFACT_INTEGRITY_FAILED',
        'Immutable artifact checkpoint changed',
        502,
      );
    return old;
  };
  const relationships = async (db, scope, storageId) => {
    const { rows } = await db.query(
      `SELECT e.source_id,e.target_id,e.relation,s.data-'content' AS source,t.data-'content' AS target
       FROM knowledge_edges e JOIN artifact_heads s ON
         s.project_id=e.project_id AND s.intent_id=e.intent_id AND s.artifact_id=e.source_id
       JOIN artifact_heads t ON
         t.project_id=e.project_id AND t.intent_id=e.intent_id AND t.artifact_id=e.target_id
       WHERE e.project_id=$1 AND e.intent_id=$2 AND (e.source_id=$3 OR e.target_id=$3)
       ORDER BY e.source_id,e.target_id,e.relation LIMIT 10001`,
      [...scoped(scope), storageId],
    );
    if (rows.length > 10000)
      throw new PlatformError(
        'ARTIFACT_RELATION_LIMIT',
        'Artifact relationship snapshot exceeds its limit',
        413,
      );
    const all = await entries(db, scope, true);
    const byId = new Map(all.map((row) => [row.artifact_id, row.data]));
    const current = selectCurrentArtifactHeads(
      all.map((row) => row.view),
      scope.intentId,
    );
    const citations = canonicalCitationEdges(current)
      .filter((row) => row.source_id === storageId || row.target_id === storageId)
      .map((row) => ({ ...row, source: byId.get(row.source_id), target: byId.get(row.target_id) }));
    const result = [...rows, ...citations].map((row) => {
      const counterpart = row.source_id === storageId ? row.target : row.source;
      return {
        direction: row.source_id === storageId ? 'out' : 'in',
        edge: row.relation,
        artifactId: counterpart.id,
        logicalKey: artifactLogicalKeyFromRow(artifactRow(scope, counterpart)),
      };
    });
    const unique = [...new Map(result.map((row) => [canonicalJson(row), row])).values()];
    if (unique.length > 10000)
      throw new PlatformError(
        'ARTIFACT_RELATION_LIMIT',
        'Artifact relationship snapshot exceeds its limit',
        413,
      );
    return unique;
  };
  const downstream = async (
    db,
    scope,
    artifactId,
    maxDepth = CLOSURE_MAX_DEPTH,
    maxNodes = CLOSURE_MAX_NODES,
  ) => {
    if (
      !Number.isSafeInteger(maxDepth) ||
      maxDepth < 1 ||
      maxDepth > 32 ||
      !Number.isSafeInteger(maxNodes) ||
      maxNodes < 1 ||
      maxNodes > 10000
    )
      throw new PlatformError(
        'INVALID_TRAVERSAL_LIMIT',
        'Traversal limits must be 1-32 levels and 1-10000 nodes',
      );
    const all = await entries(db, scope, true);
    const head = headFor(all, scope, artifactId);
    if (!head) return [];
    const active = selectCurrentArtifactHeads(
      all.map((row) => row.view),
      scope.intentId,
    );
    const byKey = new Map(active.map((row) => [artifactLogicalKeyFromRow(row), row]));
    const byStorage = new Map(active.map((row) => [row.vertexId, row]));
    const citations = canonicalCitationEdges(active);
    const citationsByTarget = new Map();
    for (const row of citations) {
      if (!citationsByTarget.has(row.target_id)) citationsByTarget.set(row.target_id, []);
      citationsByTarget.get(row.target_id).push(row.source_id);
    }
    return collectDownstreamClosure({
      rootId: artifactLogicalKeyFromRow(head.view),
      maxDepth,
      maxNodes,
      strictLimits: true,
      neighborsOf: async (id) => {
        const selected = byKey.get(id);
        if (!selected) return [];
        const rows = (
          await db.query(
            `SELECT source_id,array_agg(relation ORDER BY relation) AS edges FROM knowledge_edges
           WHERE project_id=$1 AND intent_id=$2 AND target_id=$3 AND relation=ANY($4::text[])
             AND source_id=ANY($6::text[])
           GROUP BY source_id ORDER BY source_id LIMIT $5`,
            [
              ...scoped(scope),
              selected.vertexId,
              DOWNSTREAM_EDGES,
              maxNodes + 1,
              [...byStorage.keys()],
            ],
          )
        ).rows;
        const neighbors = new Map(rows.map((row) => [row.source_id, row]));
        for (const sourceId of citationsByTarget.get(selected.vertexId) ?? []) {
          const row = neighbors.get(sourceId) ?? { source_id: sourceId, edges: [] };
          if (!row.edges.includes('CITES')) row.edges.push('CITES');
          neighbors.set(sourceId, row);
        }
        return [...neighbors.values()]
          .filter((row) => byStorage.has(row.source_id))
          .map((row) => {
            const target = byStorage.get(row.source_id);
            return {
              id: artifactLogicalKeyFromRow(target),
              title: target.title,
              artifactType: target.artifact_type,
              staleSince: target.stale_since ?? null,
              edges: row.edges,
            };
          });
      },
    }).catch((error) => {
      if (error.code === 'GRAPH_TRAVERSAL_LIMIT')
        throw new PlatformError(error.code, error.message, 413);
      throw error;
    });
  };
  const humanArtifact = async (db, scope, artifactId, actor, editing) => {
    requireIdentifier(actor?.userId, 'actor.userId');
    const policy = (
      await db.query(
        'SELECT stage_role_override FROM membership_scopes WHERE space_id=$1 FOR SHARE',
        [requireIdentifier(scope.projectId, 'projectId')],
      )
    ).rows[0];
    const member = await requireSpaceAccess(db, scope.projectId, actor.userId, 'write');
    const meta = await lockScope(db, scope);
    if (!meta) throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found', 404);
    if (editing) {
      const quorumEdits = (
        await db.query(
          "SELECT data FROM process_records WHERE execution_id=$1 AND record_key LIKE 'QEDIT#%'",
          [scope.intentId],
        )
      ).rows.map((row) => row.data);
      const reason = editBlockReason({ meta, quorumEdits });
      if (reason)
        throw new PlatformError(
          reason,
          reason === 'execution_active'
            ? `Intent is ${meta.status}; wait for the stage to park or finish before editing`
            : 'A Quorum edit is in progress for this intent',
          409,
        );
    }
    const all = await entries(db, scope);
    const head = headFor(all, scope, artifactId);
    if (!head) throw new PlatformError('ARTIFACT_NOT_FOUND', 'Artifact not found', 404);
    if (head.data.supersededAt)
      throw new PlatformError(
        'ARTIFACT_SUPERSEDED',
        'Artifact is superseded; use its replacement',
        409,
      );
    if (policy?.stage_role_override !== false && !isNativeExecution(meta)) {
      if (!library)
        throw new PlatformError(
          'CATALOG_UNAVAILABLE',
          'Pinned workflow storage is not configured',
          503,
        );
      const { workflow } = await library.loadLibrary({
        workflowId: meta.workflowId,
        workflowVersion: meta.workflowVersion,
        methodologyPins: meta.methodologyPins,
        methodologyRelease: meta.methodologyRelease,
        aidlcRepoRef: meta.aidlcRepoRef,
      });
      if (!workflow)
        throw new PlatformError('WORKFLOW_UNAVAILABLE', 'Pinned workflow not found', 503);
      const stage = head.data.provenance?.stageInstanceId
        ? (
            await db.query(
              'SELECT data FROM process_records WHERE execution_id=$1 AND record_key=$2',
              [scope.intentId, `STAGE#${head.data.provenance.stageInstanceId}`],
            )
          ).rows[0]?.data
        : null;
      const allowed = await evaluateStageAccess({
        workflow,
        stageIds: [stage?.stageId],
        userId: actor.userId,
        role: member.membershipRole,
        action: 'decide',
        loadMembers: async () => {
          if (!roles)
            throw new PlatformError(
              'ROLE_MAPPING_REQUIRED',
              'Explicit business-role mappings are required',
              503,
            );
          // Scope, memberships, users and claims stay locked through the mutation,
          // including the other members that determine contributor/owner fallback.
          return roles.members(scope.projectId, { db, lock: true });
        },
      });
      if (!allowed)
        throw new PlatformError(
          'STAGE_PERMISSION_DENIED',
          'You do not have permission for this stage',
          403,
        );
    }
    return { meta, all, head, before: await load(db, scope, head.artifact_id) };
  };
  const appendProcess = (db, record) =>
    db.query('INSERT INTO process_records(execution_id,record_key,data) VALUES($1,$2,$3)', [
      record.executionId,
      record.sk,
      record,
    ]);
  const changed = async (db, scope, actor, type, summary, now) => {
    const eventId = ids();
    await appendProcess(
      db,
      buildEventRow({
        executionId: scope.intentId,
        type,
        actor: actor.displayName || actor.userId,
        summary,
        now,
        eventId,
      }),
    );
    await db.query(
      'INSERT INTO application_events(id,project_id,intent_id,payload) VALUES($1,$2,$3,$4)',
      [
        eventId,
        ...scoped(scope),
        {
          action: 'agent.note',
          eventId,
          projectId: scope.projectId,
          intentId: scope.intentId,
          sprintId: scope.intentId,
          noteType: type,
          summary,
        },
      ],
    );
  };

  return Object.freeze({
    async mirrorArtifactDerivations(
      scope,
      { artifactId, logicalKey = null, sourceHash, ownership },
    ) {
      if (!/^[a-f0-9]{64}$/.test(sourceHash ?? ''))
        throw new PlatformError(
          'SOURCE_HASH_REQUIRED',
          'Derivation requires the canonical content hash',
        );
      return transaction(pool, async (db) => {
        await lockScope(db, scope, ownership);
        const all = await entries(db, scope);
        const head = headFor(all, scope, logicalKey ?? artifactId);
        if (!head || head.data.supersededAt)
          throw new PlatformError('ARTIFACT_NOT_FOUND', 'Current artifact not found', 404);
        if (
          logicalKey &&
          ![
            head.data.id,
            artifactLogicalKeyFromRow(head.view),
            ...artifactAliases(head.view),
          ].includes(artifactId)
        )
          throw new PlatformError(
            'ARTIFACT_NOT_FOUND',
            'Artifact ID does not match this logical output',
            404,
          );
        const data = await load(db, scope, head.artifact_id);
        if (data.contentHash !== sourceHash)
          throw new PlatformError(
            'artifact_changed',
            'Artifact changed since it was read for derivation',
            409,
          );
        return derivations.mirror(db, scope, {
          ...data,
          storageId: head.artifact_id,
          logicalKey: artifactLogicalKeyFromRow(head.view),
        });
      });
    },
    async getSections(scope, { artifactId }) {
      return withRead(async (db) => {
        const head = headFor(await entries(db, scope), scope, artifactId);
        if (!head || head.data.supersededAt) return [];
        const nodes = await derivations.nodes(db, scope, [head.artifact_id], {
          sections: true,
          limit: 10000,
        });
        return nodes.map(compactArtifact);
      });
    },
    async getCitationTypes(scope, { artifactId }) {
      return withRead(async (db) => {
        const head = headFor(await entries(db, scope), scope, artifactId);
        if (!head || head.data.supersededAt) return [];
        return derivations.citationTypes(db, scope, {
          ...head.data,
          storageId: head.artifact_id,
        });
      });
    },
    async getSection(scope, { artifactId, heading = null, slug = null }) {
      return withRead(async (db) => {
        const head = headFor(await entries(db, scope), scope, artifactId);
        if (!head || head.data.supersededAt) return null;
        const nodes = await derivations.nodes(db, scope, [head.artifact_id], {
          sections: true,
          limit: 10000,
        });
        return (
          nodes.find(
            (node) => (!heading || node.heading === heading) && (!slug || node.slug === slug),
          ) ?? null
        );
      });
    },
    async getItems(scope, { itemType = null, artifactType = null, limit = 100 } = {}) {
      return withRead(async (db) =>
        (await currentItems(db, scope, { itemType, artifactType, limit })).map(compactArtifact),
      );
    },
    async getCoverage(scope, { unitSlug = null } = {}) {
      if (unitSlug !== null) requireIdentifier(unitSlug, 'unitSlug');
      return withRead(async (db) => buildItemCoverage(await currentItems(db, scope), { unitSlug }));
    },
    async resolveDerivedItemEdges(scope, { ownership } = {}) {
      return transaction(pool, async (db) => {
        await lockScope(db, scope, ownership);
        const items = await currentItems(db, scope);
        const { units } = await readUnitProjection(db, scope);
        return {
          edges: boundedItemEdges(items, units).reduce(
            (total, source) => total + source.links.length,
            0,
          ),
        };
      });
    },
    async getKnowledgeGraph(scope) {
      return withRead(async (db) => {
        const intent = (
          await db.query(
            'SELECT data FROM knowledge_intents WHERE project_id=$1 AND intent_id=$2',
            scoped(scope),
          )
        ).rows[0]?.data;
        if (!intent)
          throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
        const all = await entries(db, scope, true);
        return readKnowledgeGraph(db, scope, {
          intent,
          artifacts: selectCurrentArtifactHeads(
            all.map((row) => row.view),
            scope.intentId,
          ),
          derivations,
        });
      });
    },
    async getArtifactMetadata(scope, { artifactId }) {
      return withRead(async (db) => {
        const all = await entries(db, scope);
        const head = headFor(all, scope, artifactId);
        return head ? viewData(scope, head.data, all) : null;
      });
    },
    async editArtifact(scope, { artifactId, actor, content, ifEditRevision, collaborationEpoch }) {
      if (typeof content !== 'string' || !content.trim())
        throw new PlatformError('INVALID_ARTIFACT_CONTENT', 'content is required');
      if (
        (ifEditRevision !== null && typeof ifEditRevision !== 'string') ||
        (collaborationEpoch !== null && typeof collaborationEpoch !== 'string')
      )
        throw new PlatformError(
          'edit_precondition_required',
          'Read the edit state before saving',
          428,
        );
      return transaction(pool, async (db) => {
        const { meta, all, head, before } = await humanArtifact(db, scope, artifactId, actor, true);
        if ((before.collaborationEpoch ?? null) !== collaborationEpoch)
          throw new PlatformError(
            'artifact_replaced',
            'Artifact content was replaced; reload before editing',
            409,
          );
        if ((before.editRevision ?? null) !== ifEditRevision)
          throw new PlatformError(
            'edit_conflict',
            'Artifact changed while saving; retry from the current document',
            409,
          );
        contentBody(content, before.artifactType);
        const now = clock(),
          reference = artifactLogicalKeyFromRow(head.view);
        const descendants = await downstream(db, scope, reference);
        const { writeHash: _writeHash, ...previous } = before;
        await persist(db, scope, {
          ...previous,
          storageId: head.artifact_id,
          revision: before.revision + 1,
          content,
          contentHash: digest(content),
          editedBy: actor.userId,
          editedByName: actor.displayName ?? '',
          editOrigin: 'human',
          editedAt: now,
          updatedAt: now,
          editRevision: ids(),
          staleSince: null,
          staleReason: null,
          relationships: await relationships(db, scope, head.artifact_id),
        });
        for (const descendant of descendants) {
          const target = headFor(all, scope, descendant.id);
          if (!target) throw conditionalFailure('Downstream artifact changed during editing');
          await db.query(
            'UPDATE artifact_heads SET data=data||$4::jsonb WHERE project_id=$1 AND intent_id=$2 AND artifact_id=$3',
            [
              ...scoped(scope),
              target.artifact_id,
              { staleSince: now, staleReason: `edit:${reference}:${now}` },
            ],
          );
        }
        let steering = null;
        if (meta.status === 'WAITING') {
          steering = buildSteeringRow({
            executionId: scope.intentId,
            steerId: ids(),
            kind: 'artifact-edit',
            now,
            message: `The document "${before.title || reference}" (artifact id: ${reference}) was edited while this run was parked. Re-read it with get_artifact before continuing; its current content overrides anything you read earlier in this conversation.`,
            createdBy: actor.userId,
            createdByName: actor.displayName ?? '',
          });
          await appendProcess(db, steering);
        }
        await changed(
          db,
          scope,
          actor,
          'v2.artifact.edited',
          `${actor.displayName || 'Someone'} edited "${before.title || reference}"` +
            (descendants.length
              ? `; ${descendants.length} downstream artifacts marked possibly stale`
              : ''),
          now,
        );
        return {
          artifactId: reference,
          editedAt: now,
          staleMarked: descendants.map((row) => row.id),
          derived: false,
          steering: steering ? mapSteering(steering) : null,
        };
      });
    },
    async verifyArtifact(scope, { artifactId, actor, note = '' }) {
      if (typeof note !== 'string' || Buffer.byteLength(note) > 32768)
        throw new PlatformError(
          'INVALID_VERIFICATION_NOTE',
          'note must be text no larger than 32 KiB',
        );
      return transaction(pool, async (db) => {
        const { head, before } = await humanArtifact(db, scope, artifactId, actor, false);
        const now = clock(),
          reference = artifactLogicalKeyFromRow(head.view);
        await db.query(
          'UPDATE artifact_heads SET data=data||$4::jsonb WHERE project_id=$1 AND intent_id=$2 AND artifact_id=$3',
          [
            ...scoped(scope),
            head.artifact_id,
            {
              verifiedBy: actor.userId,
              verifiedByName: actor.displayName ?? '',
              verifiedAt: now,
              verifyNote: note,
              staleSince: null,
              staleReason: null,
            },
          ],
        );
        await changed(
          db,
          scope,
          actor,
          'v2.artifact.verified',
          `${actor.displayName || 'Someone'} verified "${before.title || reference}" against the upstream edit`,
          now,
        );
        return { artifactId: reference, verifiedAt: now };
      });
    },
    async getArtifactEditState(scope, artifactId) {
      return withRead(async (db) => {
        const head = headFor(await entries(db, scope), scope, artifactId);
        return head
          ? {
              editRevision: head.data.editRevision ?? null,
              collaborationEpoch: head.data.collaborationEpoch ?? null,
            }
          : null;
      });
    },
    async createArtifact(
      scope,
      { id, title = '', artifactType, content = '', provenance, ownership },
    ) {
      requireIdentifier(id, 'artifactId');
      requireIdentifier(artifactType, 'artifactType');
      if (typeof title !== 'string' || title.length > 4096)
        throw new PlatformError('INVALID_ARTIFACT_TITLE', 'Artifact title must be bounded text');
      if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance))
        throw new PlatformError(
          'PROVENANCE_REQUIRED',
          'Canonical artifacts require trusted provenance',
        );
      if (Buffer.byteLength(canonicalJson(provenance)) > 32768)
        throw new PlatformError(
          'PROVENANCE_LIMIT',
          'Artifact provenance exceeds its byte limit',
          413,
        );
      for (const field of ['stageInstanceId', 'executionId', 'unitSlug', 'repository', 'persona'])
        if (provenance[field] != null) requireIdentifier(provenance[field], field);
      for (const field of ['sectionIndex', 'stageAttempt'])
        if (
          provenance[field] != null &&
          (!Number.isSafeInteger(provenance[field]) || provenance[field] < 0)
        )
          throw new PlatformError('INVALID_PROVENANCE', `${field} must be a non-negative integer`);
      contentBody(content, artifactType);
      return transaction(pool, async (db) => {
        await lockScope(db, scope, ownership);
        const trusted = {
          ...provenance,
          projectId: scope.projectId,
          intentId: scope.intentId,
          ...(ownership
            ? {
                executionId: scope.intentId,
                stageInstanceId: ownership.stageInstanceId,
              }
            : {}),
        };
        const all = await entries(db, scope);
        const { head, logicalKey } = planArtifactHead({
          rows: all.map((row) => row.view),
          id,
          identity: { ...trusted, artifactType },
        });
        reference(logicalKey);
        const before = head ? await load(db, scope, head.vertexId) : null;
        const aliases = new Set(head ? artifactAliases(head) : []);
        if (head && id !== head.id) {
          const collision = all.some(
            (row) =>
              artifactLogicalKeyFromRow(row.view) !== logicalKey &&
              (row.view.id === id || artifactAliases(row.view).includes(id)),
          );
          if (collision)
            throw conditionalFailure('Artifact alias belongs to another logical output');
          aliases.add(id);
        }
        const writeHash = digest(
          canonicalJson({
            id,
            title,
            artifactType,
            content,
            provenance: trusted,
            ownership: ownership ?? null,
          }),
        );
        if (before && !before.supersededAt && before.writeHash === writeHash) return before;
        const now = clock();
        const data = {
          id: head?.id ?? id,
          storageId: head?.vertexId ?? ids(),
          logicalKey,
          aliases: [...aliases],
          title,
          artifactType,
          content,
          provenance: trusted,
          writeHash,
          revision: (before?.revision ?? 0) + 1,
          generation: Math.max(1, Number(before?.generation) || 1) + (before?.supersededAt ? 1 : 0),
          contentHash: digest(content),
          createdAt: now,
          updatedAt: now,
          collaborationEpoch: ids(),
          editRevision: null,
          relationships:
            before && !before.supersededAt ? await relationships(db, scope, head.vertexId) : [],
        };
        if (before?.supersededAt)
          await db.query(
            'DELETE FROM knowledge_edges WHERE project_id=$1 AND intent_id=$2 AND (source_id=$3 OR target_id=$3)',
            [...scoped(scope), data.storageId],
          );
        await persist(db, scope, data, !before);
        await captureQuestionInfluences(db, scope, data, ownership, now);
        return data;
      });
    },
    async readEngineArtifacts(
      scope,
      { artifactType = null, includeContent = false, includeSuperseded = false } = {},
    ) {
      return withRead(async (db) => {
        const all = await entries(db, scope, includeContent);
        const selected = new Set(
          (includeSuperseded
            ? all.map((row) => row.view)
            : selectCurrentArtifactHeads(
                all.map((row) => row.view),
                scope.intentId,
              )
          )
            .filter((row) => artifactType === null || row.artifact_type === artifactType)
            .map((row) => row.vertexId),
        );
        return all
          .filter((row) => selected.has(row.artifact_id))
          .map((row) => ({
            ...engineArtifactRow(scope, row.data),
            ...(!includeContent ? { contentLength: Number(row.content_bytes ?? 0) } : {}),
          }));
      });
    },
    async readCurrentArtifactHeadHashes(scope) {
      return withRead(async (db) =>
        artifactHeadHashes(
          (await entries(db, scope, true)).map((row) => row.view),
          scope.intentId,
        ),
      );
    },
    async getArtifactContent(scope, { artifactId, revision }) {
      if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1))
        throw new PlatformError('INVALID_REVISION', 'Revision must be a positive integer');
      return withRead(async (db) => {
        const all = await entries(db, scope);
        const head = headFor(all, scope, artifactId);
        if (!head) return null;
        const data =
          revision === undefined
            ? await load(db, scope, head.artifact_id)
            : (
                await db.query(
                  'SELECT data FROM artifact_versions WHERE project_id=$1 AND intent_id=$2 AND artifact_id=$3 AND revision=$4',
                  [...scoped(scope), head.artifact_id, revision],
                )
              ).rows[0]?.data;
        return data ? viewData(scope, data, all) : null;
      });
    },
    async readArtifactHeads(scope, { withContent = true } = {}) {
      return withRead(async (db) => {
        const all = await entries(db, scope);
        const heads = selectCurrentArtifactHeads(
          all.map((row) => row.view),
          scope.intentId,
        );
        const result = [];
        let bytes = 0;
        for (const head of heads) {
          const data = withContent
            ? await load(db, scope, head.vertexId)
            : all.find((row) => row.artifact_id === head.vertexId).data;
          bytes += Buffer.byteLength(data.content ?? '');
          if (bytes > 32 * 1024 * 1024)
            throw new PlatformError(
              'ARTIFACT_RESULT_LIMIT',
              'Artifact bodies exceed the bounded read limit',
              413,
            );
          result.push(
            mapArtifactHead(
              artifactRow(scope, data, head.vertexId),
              0,
              artifactCollaborationKey(
                all.map((row) => row.view),
                scope.intentId,
                head,
              ),
            ),
          );
        }
        return result;
      });
    },
    async readArtifactContentsPage(scope, { cursor, ...limits } = {}) {
      let after = null;
      if (cursor) {
        if (typeof cursor !== 'string' || cursor.length > 4096 || !/^[\w-]+$/.test(cursor))
          throw new PlatformError('INVALID_CURSOR', 'Invalid artifact cursor');
        after = Buffer.from(cursor, 'base64url').toString('utf8');
        reference(after);
        if (!after.startsWith(`[${JSON.stringify(scope.intentId)},`))
          throw new PlatformError('INVALID_CURSOR', 'Artifact cursor belongs to another intent');
      }
      return withRead(async (db) => {
        const all = await entries(db, scope);
        const heads = selectCurrentArtifactHeads(
          all.map((row) => row.view),
          scope.intentId,
        ).map((head) => ({
          head,
          logicalKey: artifactLogicalKeyFromRow(head),
        }));
        return readArtifactContentPage({
          ...limits,
          heads,
          after,
          batchSize: 5,
          readContents: async (keys) =>
            new Map(
              (
                await db.query(
                  "SELECT artifact_id,data->>'content' AS content FROM artifact_heads WHERE project_id=$1 AND intent_id=$2 AND artifact_id=ANY($3::text[])",
                  [...scoped(scope), keys],
                )
              ).rows.map((row) => [row.artifact_id, row.content]),
            ),
        });
      });
    },
    async listArtifactVersions(scope, { artifactId }) {
      return withRead(async (db) => {
        const head = headFor(await entries(db, scope), scope, artifactId);
        if (!head) return [];
        const total = (
          await db.query(
            'SELECT count(*) AS count,COALESCE(sum(octet_length(data::text)),0) AS bytes FROM artifact_versions WHERE project_id=$1 AND intent_id=$2 AND artifact_id=$3',
            [...scoped(scope), head.artifact_id],
          )
        ).rows[0];
        if (Number(total.count) > 1000 || Number(total.bytes) > 32 * 1024 * 1024)
          throw new PlatformError(
            'ARTIFACT_HISTORY_LIMIT',
            'Artifact history exceeds the bounded read limit',
            413,
          );
        return (
          await db.query(
            'SELECT data FROM artifact_versions WHERE project_id=$1 AND intent_id=$2 AND artifact_id=$3 ORDER BY revision DESC',
            [...scoped(scope), head.artifact_id],
          )
        ).rows.map((row) => row.data);
      });
    },
    async getArtifactHistory(scope, artifactId, { versionId = null } = {}) {
      if (versionId) reference(versionId);
      return withRead(async (db) => {
        const all = await entries(db, scope);
        const head = headFor(all, scope, artifactId);
        if (!head) return null;
        const data = await load(db, scope, head.artifact_id);
        const values = [
          ...scoped(scope),
          head.artifact_id,
          Boolean(data.supersededAt),
          data.revision,
          versionId,
        ];
        const predicate = `project_id=$1 AND intent_id=$2 AND artifact_id=$3 AND ($4::boolean OR revision<$5)
          AND ($6::text IS NULL OR COALESCE(data->>'versionId',(data->>'id')||':r'||revision::text)=$6)`;
        const total = (
          await db.query(
            `SELECT count(*) AS count,COALESCE(sum(octet_length((data-'content')::text)),0) AS bytes
           FROM artifact_versions WHERE ${predicate}`,
            values,
          )
        ).rows[0];
        if (Number(total.count) > 1000 || Number(total.bytes) > 32 * 1024 * 1024)
          throw new PlatformError(
            'ARTIFACT_HISTORY_LIMIT',
            'Artifact history exceeds the bounded read limit',
            413,
          );
        const rows = (
          await db.query(
            `SELECT ${versionId ? 'data' : "(data-'content')||jsonb_build_object('contentLength',octet_length(data->>'content'))"} AS data
           FROM artifact_versions WHERE ${predicate} ORDER BY revision DESC LIMIT 1001`,
            values,
          )
        ).rows;
        if (rows.length > 1000)
          throw new PlatformError(
            'ARTIFACT_HISTORY_LIMIT',
            'Artifact history exceeds the supported page',
            413,
          );
        return {
          head: artifactRow(scope, data, head.artifact_id),
          logicalKey: artifactLogicalKeyFromRow(head.view),
          versions: rows.map(({ data: version }) => {
            const row = {
              ...artifactRow(scope, version, head.artifact_id),
              artifact_id: version.id,
              id: version.versionId ?? `${version.id}:r${version.revision}`,
            };
            return { row, summary: artifactVersionSummary(row) };
          }),
        };
      });
    },
    async updateArtifact(
      scope,
      {
        artifactId,
        expectedRevision,
        expectedHash,
        content,
        editedBy,
        editedByName,
        editOrigin = 'user',
        ownership,
      },
    ) {
      requireIdentifier(editedBy, 'editedBy');
      if (
        !Number.isSafeInteger(expectedRevision) ||
        expectedRevision < 1 ||
        !/^[a-f0-9]{64}$/.test(expectedHash ?? '')
      )
        throw new PlatformError(
          'ARTIFACT_VERSION_REQUIRED',
          'Artifact edits require the current revision and content hash',
        );
      return transaction(pool, async (db) => {
        await lockScope(db, scope, ownership);
        const head = headFor(await entries(db, scope), scope, artifactId);
        const before = head && (await load(db, scope, head.artifact_id));
        if (
          !before ||
          before.supersededAt ||
          before.revision !== expectedRevision ||
          before.contentHash !== expectedHash
        )
          throw conditionalFailure('Artifact changed or is outside the requested intent');
        contentBody(content, before.artifactType);
        const now = clock();
        const { writeHash: _writeHash, ...previous } = before;
        const data = await persist(db, scope, {
          ...previous,
          storageId: head.artifact_id,
          revision: before.revision + 1,
          content,
          contentHash: digest(content),
          editedBy,
          editedByName,
          editOrigin,
          editedAt: now,
          updatedAt: now,
          editRevision: ids(),
          staleSince: null,
          staleReason: null,
          relationships: await relationships(db, scope, head.artifact_id),
        });
        await captureQuestionInfluences(db, scope, data, ownership, now);
        return data;
      });
    },
    async supersedeArtifacts(
      scope,
      { stageInstanceIds, restartId, reason, actor, ownership, ifLoopBackStageId },
    ) {
      requireIdentifier(restartId, 'restartId');
      if (!Array.isArray(stageInstanceIds) || stageInstanceIds.some((id) => typeof id !== 'string'))
        throw new PlatformError('INVALID_STAGE_IDS', 'Stage instance IDs are required');
      return transaction(pool, async (db) => {
        await lockScope(db, scope, ownership);
        if (ifLoopBackStageId !== undefined) {
          requireIdentifier(ifLoopBackStageId, 'ifLoopBackStageId');
          const gateId = loopBackGateId(restartId);
          if (!ownership || !gateId)
            throw conditionalFailure('Loop-back archival requires an owned stage and gate');
          const gate = (
            await db.query(
              'SELECT data FROM process_records WHERE execution_id=$1 AND record_key=$2',
              [scope.intentId, `HUMAN#${gateId}`],
            )
          ).rows[0]?.data;
          const allowed = loopBackArchiveStages(gate, {
            stageId: ifLoopBackStageId,
            stageInstanceId: ownership.stageInstanceId,
          });
          if (
            !gate?.stageInstanceId ||
            !allowed ||
            !stageInstanceIds.every((id) => allowed.has(id))
          )
            throw conditionalFailure('Loop-back gate or archival scope changed');
          const stages = new Map(
            (
              await db.query(
                'SELECT record_key,data FROM process_records WHERE execution_id=$1 AND record_key=ANY($2::text[])',
                [scope.intentId, [...allowed].map((id) => `STAGE#${id}`)],
              )
            ).rows.map((row) => [row.record_key, row.data]),
          );
          if (
            stages.get(`STAGE#${ownership.stageInstanceId}`)?.stageId !== ifLoopBackStageId ||
            [...allowed].some((id) => {
              const stage = stages.get(`STAGE#${id}`);
              return (
                stage?.executionId !== scope.intentId ||
                stage.stageInstanceId !== id ||
                (stage.unitSlug || null) !== (scope.unitSlug || null) ||
                (stage.sectionIndex ?? null) !== (scope.sectionIndex ?? null)
              );
            })
          )
            throw conditionalFailure('Loop-back stages must belong to the owned lane and section');
        }
        const all = await entries(db, scope);
        const selected = selectCurrentArtifactHeads(
          all.map((row) => row.view),
          scope.intentId,
        ).filter((row) => stageInstanceIds.includes(row.created_by_stage_instance_id));
        const archivedAt = clock();
        const snapshots = [];
        let bytes = 0;
        // Capture relationships before superseding any head changes current citations.
        for (const row of selected) {
          const data = {
            ...(await load(db, scope, row.vertexId)),
            storageId: row.vertexId,
            archivedAt,
            restartId,
            restartReason: reason,
            archivedBy: actor,
            relationships: await relationships(db, scope, row.vertexId),
          };
          bytes += Buffer.byteLength(canonicalJson(data));
          if (bytes > 32 * 1024 * 1024)
            throw new PlatformError(
              'ARTIFACT_RESULT_LIMIT',
              'Artifact archive snapshots exceed the bounded read limit',
              413,
            );
          snapshots.push(data);
        }
        const archived = [];
        for (const data of snapshots) {
          const generation = data.generation ?? 1;
          const version = await checkpoint(db, scope, data, `${data.id}:v${generation}`);
          await persist(db, scope, {
            ...data,
            versionId: version.versionId,
            revision: data.revision + 1,
            supersededAt: archivedAt,
          });
          archived.push({
            artifactId: data.id,
            logicalKey: version.logicalKey,
            versionId: version.versionId,
            generation,
          });
        }
        await supersedeCodeFiles(db, scope, {
          stageInstanceIds,
          now: archivedAt,
          restartId,
          reason,
          actor,
        });
        return archived;
      });
    },
    async pinArtifactReference(scope, input, { actorId } = {}) {
      requireFields(input, ['artifactId', 'versionId', 'logicalKey']);
      if (input.versionId !== undefined) reference(input.versionId);
      return transaction(pool, async (db) => {
        if (actorId) await requireIntentAccess(db, scope, actorId, 'write');
        const all = await entries(db, scope);
        const head = headFor(all, scope, input.logicalKey || input.artifactId);
        if (
          !head ||
          (input.logicalKey &&
            !groupFor(all, scope, input.logicalKey).some(
              (row) =>
                row.id === input.artifactId || artifactAliases(row).includes(input.artifactId),
            ))
        )
          throw new PlatformError('ARTIFACT_NOT_FOUND', 'Artifact not found', 404);
        const current = !input.versionId || input.versionId === 'current';
        let data;
        if (current) data = await load(db, scope, head.artifact_id);
        else {
          const group = groupFor(all, scope, input.logicalKey || input.artifactId).map(
            (row) => row.vertexId,
          );
          const saved = (
            await db.query(
              `SELECT data FROM artifact_checkpoints WHERE project_id=$1 AND intent_id=$2
             AND artifact_id=ANY($3::text[]) AND version_id=$4 LIMIT 2`,
              [...scoped(scope), group, input.versionId],
            )
          ).rows;
          const versions = saved.length
            ? saved
            : (
                await db.query(
                  `SELECT data FROM artifact_versions WHERE project_id=$1 AND intent_id=$2 AND artifact_id=ANY($3::text[])
             AND COALESCE(data->>'versionId',(data->>'id')||':r'||revision::text)=$4 LIMIT 2`,
                  [...scoped(scope), group, input.versionId],
                )
              ).rows;
          if (versions.length !== 1)
            throw new PlatformError(
              'ARTIFACT_VERSION_NOT_FOUND',
              'Select one immutable artifact version',
              404,
            );
          data = versions[0].data;
        }
        if (current && data.supersededAt)
          throw new PlatformError('ARTIFACT_NOT_FOUND', 'Current artifact not found', 404);
        const pinned = await checkpoint(db, scope, data, current ? null : input.versionId);
        return {
          kind: 'artifact',
          artifactId: data.id,
          logicalKey: artifactLogicalKeyFromRow(head.view),
          versionId: pinned.versionId,
          title: data.title || data.id,
          filename: `${data.title || 'artifact'}.md`,
          mimeType: 'text/markdown',
          size: Buffer.byteLength(data.content),
          generation: data.generation ?? 1,
          contentHash: digest(data.content),
        };
      });
    },
    async readArtifactReference(scope, ref) {
      return withRead(async (db) => {
        const all = await entries(db, scope);
        const head = headFor(all, scope, ref.logicalKey || ref.artifactId);
        if (!head) return { available: false, hasNewerVersion: false };
        const group = groupFor(all, scope, ref.logicalKey || ref.artifactId);
        if (
          !group.some(
            (row) => row.id === ref.artifactId || artifactAliases(row).includes(ref.artifactId),
          )
        )
          return { available: false, hasNewerVersion: false };
        const versions = (
          await db.query(
            'SELECT data FROM artifact_checkpoints WHERE project_id=$1 AND intent_id=$2 AND artifact_id=ANY($3::text[]) AND version_id=$4 LIMIT 2',
            [...scoped(scope), group.map((row) => row.vertexId), ref.versionId],
          )
        ).rows;
        if (versions.length !== 1) return { available: false, hasNewerVersion: false };
        const stored = versions[0].data;
        if (artifactSnapshotHash(artifactRow(scope, stored)) !== stored.snapshotHash)
          throw new PlatformError(
            'ARTIFACT_INTEGRITY_FAILED',
            'Artifact checkpoint integrity failed',
            502,
          );
        const current = await load(db, scope, head.artifact_id);
        return {
          kind: 'artifact',
          artifactId: stored.id,
          logicalKey: artifactLogicalKeyFromRow(head.view),
          versionId: ref.versionId,
          title: stored.title,
          filename: `${stored.title || 'artifact'}.md`,
          mimeType: 'text/markdown',
          size: Buffer.byteLength(stored.content),
          contentHash: digest(stored.content),
          generation: stored.generation ?? 1,
          content: stored.content,
          available: true,
          sourceAvailable: !current.supersededAt,
          hasNewerVersion:
            !current.supersededAt &&
            artifactSnapshotHash(artifactRow(scope, current)) !== stored.snapshotHash,
        };
      });
    },
    async getIntentGraph(scope) {
      return withRead(async (db) => {
        const intent = (
          await db.query(
            'SELECT data FROM knowledge_intents WHERE project_id=$1 AND intent_id=$2',
            scoped(scope),
          )
        ).rows[0]?.data;
        if (!intent)
          throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
        const all = await entries(db, scope, true);
        const heads = selectCurrentArtifactHeads(
          all.map((row) => row.view),
          scope.intentId,
        );
        const current = new Map(heads.map((row) => [row.vertexId, row]));
        const edges = (
          await db.query(
            'SELECT source_id,target_id,relation,provenance FROM knowledge_edges WHERE project_id=$1 AND intent_id=$2 ORDER BY source_id,target_id,relation',
            scoped(scope),
          )
        ).rows
          .filter((row) => current.has(row.source_id) && current.has(row.target_id))
          .map((row) => ({
            sourceId: artifactLogicalKeyFromRow(current.get(row.source_id)),
            targetId: artifactLogicalKeyFromRow(current.get(row.target_id)),
            relation: row.relation,
            provenance: row.provenance,
          }));
        return {
          intent,
          artifacts: all.filter((row) => current.has(row.artifact_id)).map((row) => row.data),
          edges,
        };
      });
    },
    async linkArtifacts(scope, { sourceId, targetId, relation, provenance, ownership }) {
      if (
        !VERSIONED_RELATIONSHIP_EDGES.includes(relation) ||
        !provenance ||
        typeof provenance !== 'object' ||
        Array.isArray(provenance)
      )
        throw new PlatformError(
          'INVALID_RELATION',
          'A supported relation and provenance are required',
        );
      return transaction(pool, async (db) => {
        await lockScope(db, scope, ownership);
        const all = await entries(db, scope);
        const source = headFor(all, scope, sourceId),
          target = headFor(all, scope, targetId);
        if (!source || !target || source.data.supersededAt || target.data.supersededAt)
          throw new PlatformError(
            'ARTIFACT_NOT_FOUND',
            'Relationship endpoints must be current artifacts in this intent',
            404,
          );
        await db.query(
          'INSERT INTO knowledge_edges(project_id,intent_id,source_id,target_id,relation,provenance) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
          [...scoped(scope), source.artifact_id, target.artifact_id, relation, provenance],
        );
      });
    },
    async fetchDownstreamClosure(
      scope,
      { artifactId, maxDepth = CLOSURE_MAX_DEPTH, maxNodes = CLOSURE_MAX_NODES },
    ) {
      return withRead((db) => downstream(db, scope, artifactId, maxDepth, maxNodes));
    },
  });
}
