import { DEFAULT_TENANT, SYSTEM_TENANT } from '../../tenant.js';
import { validateId, validateName, validatePhaseNode } from '../../workflows.js';
import {
  phaseAttributes,
  placementAttributes,
  ruleRefInputFailure,
  resolvedRuleFailure,
} from '../../workflow-authoring.js';
import {
  DEFAULT_STAGE_PERMISSIONS,
  generateStagePolicies,
  assertWorkflowItemSize,
} from '../../stage-responsibilities.js';
import {
  PlatformError,
  requireFields,
  requireIdentifier,
  conditionalFailure,
} from '../contracts.js';
import { transaction } from './database.js';
import {
  CATALOG_JSON_LIMIT,
  catalogDigest,
  catalogVersion,
  checkedCatalogRecord,
  catalogRows,
  lockCatalogAuthor,
  requireCatalogAuthor,
} from './catalog-records.js';

const fail = (message, code = 'INVALID_WORKFLOW_INPUT', status = 400) => {
  throw new PlatformError(code, message, status);
};
const inputFields = {
  create: ['id', 'slug', 'name', 'objective', 'basedOn', 'defaultScope'],
  update: ['name', 'objective', 'defaultScope', 'status', 'applyDefaultPermissions'],
  delete: [],
  phases: ['phases'],
  'add-placement': [
    'stageId',
    'stageTenant',
    'pinnedVersion',
    'phasePath',
    'order',
    'scopeMembership',
    'permissions',
  ],
  'update-placement': [
    'stageId',
    'stageTenant',
    'pinnedVersion',
    'phasePath',
    'order',
    'scopeMembership',
    'permissions',
  ],
  'remove-placement': [],
  'add-scope': ['scopeId', 'scopeTenant'],
  'scope-membership': ['stageIds', 'scopeTenant'],
  'remove-scope': [],
  'add-rule': ['ruleId', 'layer', 'ruleTenant'],
  'remove-rule': [],
};
const idOf = (id) => {
  const error = validateId(id);
  if (error) fail(error);
  return id;
};
const ownerOf = (owner) => {
  if (![DEFAULT_TENANT, SYSTEM_TENANT].includes(owner))
    fail('References must name default or SYSTEM');
  return owner;
};
const validatePure = (operation) => {
  try {
    return operation();
  } catch (error) {
    if (error.statusCode === 400 && !(error instanceof PlatformError))
      throw new PlatformError(error.code ?? 'INVALID_WORKFLOW_INPUT', error.message, 400, {
        cause: error,
      });
    throw error;
  }
};
const snapshotOf = (record) => {
  if (!record || record.deletedAt) return null;
  const { authoringDefinition: _authoring, ...snapshot } = record;
  return snapshot;
};
const definitionOf = (record) => {
  const snapshot = snapshotOf(record);
  if (!snapshot) return null;
  const definition = record.authoringDefinition ?? snapshot;
  if (
    (definition.workflowId ?? definition.id) !== (snapshot.workflowId ?? snapshot.id) ||
    definition.workflowVersion !== snapshot.workflowVersion ||
    !['placements', 'phases', 'scopeRefs', 'ruleRefs'].every((key) =>
      Array.isArray(definition[key]),
    )
  )
    fail(
      'Workflow authoring definition does not match its publication',
      'CATALOG_INTEGRITY_FAILED',
      502,
    );
  return definition;
};

export function createWorkflowCatalog(
  pool,
  { clock = () => new Date().toISOString(), resolveReleaseRule } = {},
) {
  const latest = async (db, tenantId, workflowId) =>
    checkedCatalogRecord(
      (
        await db.query(
          'SELECT data,digest FROM library_workflows WHERE tenant_id=$1 AND workflow_id=$2 ORDER BY version DESC LIMIT 1',
          [requireIdentifier(tenantId, 'tenantId'), requireIdentifier(workflowId, 'workflowId')],
        )
      ).rows[0],
    );
  const readBlock = async (db, tenantId, type, blockId, version = null) => {
    const row = checkedCatalogRecord(
      (
        await db.query(
          `SELECT data,digest FROM library_blocks WHERE tenant_id=$1 AND type=$2 AND block_id=$3
       ${version == null ? 'ORDER BY version DESC LIMIT 1' : 'AND version=$4'}`,
          [
            ownerOf(tenantId),
            type,
            idOf(blockId),
            ...(version == null ? [] : [catalogVersion(Number(version))]),
          ],
        )
      ).rows[0],
    );
    return row?.deletedAt ? null : row;
  };
  const writeVersion = async ({ tenantId, workflowId, workflowVersion, content }, db = pool) => {
    requireIdentifier(tenantId, 'tenantId');
    requireIdentifier(workflowId, 'workflowId');
    catalogVersion(workflowVersion);
    if (
      (content?.workflowId ?? content?.id) !== workflowId ||
      content.workflowVersion !== workflowVersion ||
      !['placements', 'phases', 'scopeRefs', 'ruleRefs'].every((key) =>
        Array.isArray(content?.[key]),
      )
    )
      fail('Workflow composition must match its immutable identity', 'CATALOG_IDENTITY_MISMATCH');
    const result = await db.query(
      `INSERT INTO library_workflows(tenant_id,workflow_id,version,digest,data) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT(tenant_id,workflow_id,version) DO UPDATE SET digest=library_workflows.digest
       WHERE library_workflows.digest=EXCLUDED.digest RETURNING data,digest`,
      [tenantId, workflowId, workflowVersion, catalogDigest(content), content],
    );
    if (!result.rowCount) throw conditionalFailure('Published workflow versions are immutable');
    return checkedCatalogRecord(result.rows[0]);
  };
  const stageForPlacement = async (db, id, input) => {
    let owner = ownerOf(input.stageTenant ?? DEFAULT_TENANT);
    let stage = await readBlock(db, owner, 'STAGE', id, input.pinnedVersion);
    if (!stage && input.stageTenant === undefined) {
      owner = SYSTEM_TENANT;
      stage = await readBlock(db, owner, 'STAGE', id, input.pinnedVersion);
    }
    if (!stage) fail('Referenced stage version does not exist', 'STAGE_NOT_FOUND', 404);
    return { stage, owner };
  };
  const placementInput = (input) => {
    if (input.pinnedVersion != null) catalogVersion(Number(input.pinnedVersion));
    if (input.stageTenant != null) ownerOf(input.stageTenant);
    if (input.phasePath != null) {
      const error = validatePhaseNode({ phaseId: 'phase', path: input.phasePath });
      if (error) fail(error);
    }
    if (input.order != null && !Number.isFinite(input.order)) fail('order must be a finite number');
    if (input.scopeMembership != null) {
      if (typeof input.scopeMembership !== 'object' || Array.isArray(input.scopeMembership))
        fail('scopeMembership must be an object');
      for (const [scopeId, membership] of Object.entries(input.scopeMembership)) {
        idOf(scopeId);
        if (!['EXECUTE', 'SKIP'].includes(membership))
          fail('Scope membership must be EXECUTE or SKIP');
      }
    }
  };
  const policyFor = (placements) => validatePure(() => generateStagePolicies(placements));

  return Object.freeze({
    putWorkflowVersion: (input) => writeVersion(input),
    async getWorkflowVersion({ tenantId, workflowId, workflowVersion }) {
      const row = (
        await pool.query(
          'SELECT data,digest FROM library_workflows WHERE tenant_id=$1 AND workflow_id=$2 AND version=$3',
          [
            requireIdentifier(tenantId, 'tenantId'),
            requireIdentifier(workflowId, 'workflowId'),
            catalogVersion(workflowVersion),
          ],
        )
      ).rows[0];
      return snapshotOf(checkedCatalogRecord(row));
    },
    latestWorkflowVersion: async ({ tenantId, workflowId }) =>
      snapshotOf(await latest(pool, tenantId, workflowId)),
    getWorkflowDefinition: async ({ tenantId, workflowId }) =>
      definitionOf(await latest(pool, tenantId, workflowId)),
    async hasWorkflowHistory({ tenantId, workflowId }) {
      return (
        (
          await pool.query(
            'SELECT 1 FROM library_workflows WHERE tenant_id=$1 AND workflow_id=$2 LIMIT 1',
            [requireIdentifier(tenantId, 'tenantId'), requireIdentifier(workflowId, 'workflowId')],
          )
        ).rowCount > 0
      );
    },
    async listWorkflows({ tenantId }) {
      return catalogRows(
        await pool.query(
          `WITH latest AS (
          SELECT DISTINCT ON (workflow_id) workflow_id,data,digest FROM library_workflows
          WHERE tenant_id=$1 ORDER BY workflow_id,version DESC
        ), active AS (
          SELECT * FROM latest WHERE COALESCE(data->>'deletedAt','')=''
        ), bounded AS (
          SELECT *,count(*) OVER() AS record_count,sum(octet_length(data::text)) OVER() AS byte_count FROM active
        ) SELECT CASE WHEN record_count<=5000 AND byte_count<=${CATALOG_JSON_LIMIT} THEN data END AS data,
          digest,record_count,byte_count FROM bounded ORDER BY workflow_id LIMIT 5001`,
          [requireIdentifier(tenantId, 'tenantId')],
        ),
      ).map(snapshotOf);
    },
    async changeWorkflow({
      actor,
      action,
      workflowId,
      targetId,
      layer,
      libraryRelease = null,
      input = {},
    }) {
      if (!Object.hasOwn(inputFields, action)) fail('Unknown workflow operation');
      requireFields(input, [...inputFields[action], 'ifVersion']);
      const id = idOf(action === 'create' ? (input.id ?? input.slug) : workflowId);
      if (input.ifVersion !== undefined) catalogVersion(input.ifVersion);
      let releaseRule = null;
      if (libraryRelease !== null) {
        await requireCatalogAuthor(pool, actor);
        if (action !== 'add-rule')
          fail('A release-library selector is only supported when attaching a rule');
        requireIdentifier(libraryRelease, 'libraryRelease');
        const error = ruleRefInputFailure(input, DEFAULT_TENANT);
        if (error) fail(error.body.error, error.body.code, error.status);
        idOf(input.ruleId);
        if (typeof resolveReleaseRule !== 'function')
          fail('Release-library storage is not configured', 'RELEASE_SELECTION_UNAVAILABLE', 501);
        // Resolve immutable bytes before holding the authoring transaction.
        // Its actor and workflow-version checks still run after this read.
        releaseRule = await resolveReleaseRule(libraryRelease, input.ruleId);
      }
      return transaction(pool, async (db) => {
        const userId = await lockCatalogAuthor(db, actor);
        const previous = await latest(db, DEFAULT_TENANT, id);
        const current = definitionOf(previous);
        if (action === 'create' && current) throw conditionalFailure('Workflow already exists');
        if (action === 'create' && (await latest(db, SYSTEM_TENANT, id)))
          fail(
            'Use a new workflow ID when forking the SYSTEM baseline so saved versions cannot be retargeted',
            'WORKFLOW_BASELINE_ID_RESERVED',
            409,
          );
        if (action !== 'create' && !current)
          fail(
            'User-library workflow not found; SYSTEM workflows are read-only',
            'WORKFLOW_NOT_FOUND',
            404,
          );
        if (input.ifVersion !== undefined && previous?.workflowVersion !== input.ifVersion)
          throw conditionalFailure('Workflow version changed');
        const version = catalogVersion((previous?.workflowVersion ?? 0) + 1);
        const now = clock();
        if (action === 'delete') {
          await writeVersion(
            {
              tenantId: DEFAULT_TENANT,
              workflowId: id,
              workflowVersion: version,
              content: {
                ...previous,
                workflowVersion: version,
                deletedAt: now,
                deletedBy: userId,
                updatedAt: now,
              },
            },
            db,
          );
          return { workflow: null };
        }
        let next = current ? structuredClone(current) : null;
        let item = null;
        if (action === 'create') {
          const error = validateName(input.name);
          if (error) fail(error);
          let source = null;
          if (input.basedOn) {
            idOf(input.basedOn);
            source =
              definitionOf(await latest(db, DEFAULT_TENANT, input.basedOn)) ??
              definitionOf(await latest(db, SYSTEM_TENANT, input.basedOn));
            if (!source) fail('basedOn workflow not found');
          }
          next = {
            workflowId: id,
            name: input.name,
            objective: typeof input.objective === 'string' ? input.objective : '',
            basedOn: input.basedOn ?? null,
            defaultScope: input.defaultScope ?? null,
            status: 'DRAFT',
            phases: source?.phases ?? [],
            scopeRefs: source?.scopeRefs ?? [],
            ruleRefs: source?.ruleRefs ?? [],
            placements: (source?.placements ?? []).map((placement) => ({
              ...placement,
              permissions:
                placement.permissions !== undefined
                  ? placement.permissions
                  : (DEFAULT_STAGE_PERMISSIONS[placement.stageId] ?? null),
            })),
            createdAt: now,
            createdBy: userId,
          };
        } else if (action === 'update') {
          if (input.name != null) {
            const error = validateName(input.name);
            if (error) fail(error);
          }
          for (const field of ['objective', 'status'])
            if (input[field] != null && typeof input[field] !== 'string')
              fail(`${field} must be a string`);
          if (
            input.applyDefaultPermissions !== undefined &&
            typeof input.applyDefaultPermissions !== 'boolean'
          )
            fail('applyDefaultPermissions must be a boolean');
          for (const field of ['name', 'objective', 'defaultScope', 'status'])
            if (input[field] != null) next[field] = input[field];
          if (input.applyDefaultPermissions)
            next.placements = next.placements.map((placement) =>
              placement.permissions === undefined
                ? {
                    ...placement,
                    permissions: DEFAULT_STAGE_PERMISSIONS[placement.stageId] ?? null,
                  }
                : placement,
            );
        } else if (action === 'phases') {
          if (!Array.isArray(input.phases)) fail('phases must be an array');
          const keys = new Set();
          next.phases = input.phases.map((node) => {
            const error = validatePhaseNode(node);
            if (error) fail(error);
            const key = `${node.path}:${node.phaseId}`;
            if (keys.has(key)) fail('Phase keys must be distinct');
            keys.add(key);
            return phaseAttributes(node);
          });
        } else if (action.endsWith('placement')) {
          const stageId = idOf(action === 'add-placement' ? input.stageId : targetId);
          const position = next.placements.findIndex((placement) => placement.stageId === stageId);
          if (action === 'add-placement' && position !== -1)
            throw conditionalFailure('Stage already placed');
          if (action !== 'add-placement' && position === -1)
            fail('Placement not found', 'PLACEMENT_NOT_FOUND', 404);
          if (action === 'remove-placement') next.placements.splice(position, 1);
          else {
            placementInput(input);
            if (action === 'add-placement') {
              const { stage, owner } = await stageForPlacement(db, stageId, input);
              const baseline =
                input.scopeMembership == null
                  ? definitionOf(await latest(db, SYSTEM_TENANT, 'aidlc-v2'))
                  : null;
              item = validatePure(() =>
                placementAttributes(stageId, {
                  ...input,
                  stageTenant: owner,
                  scopeMembership:
                    input.scopeMembership ??
                    baseline?.placements.find((placement) => placement.stageId === stageId)
                      ?.scopeMembership ??
                    {},
                  permissions:
                    input.permissions === undefined ? stage.permissions : input.permissions,
                }),
              );
              next.placements.push(item);
            } else {
              const old = next.placements[position];
              const permissions =
                input.permissions === undefined ? old.permissions : input.permissions;
              item = validatePure(() =>
                placementAttributes(stageId, {
                  ...old,
                  ...input,
                  permissions: permissions ?? null,
                }),
              );
              if (permissions === undefined) delete item.permissions;
              next.placements[position] = item;
            }
          }
        } else if (['add-scope', 'remove-scope', 'scope-membership'].includes(action)) {
          const scopeId = idOf(action === 'add-scope' ? input.scopeId : targetId);
          const position = next.scopeRefs.findIndex((scope) => scope.scopeId === scopeId);
          if (input.scopeTenant != null) ownerOf(input.scopeTenant);
          if (action === 'remove-scope') {
            if (position === -1) fail('Scope reference not found', 'SCOPE_NOT_FOUND', 404);
            next.scopeRefs.splice(position, 1);
            next.placements = next.placements.map((placement) => {
              const scopeMembership = { ...placement.scopeMembership };
              delete scopeMembership[scopeId];
              return { ...placement, scopeMembership };
            });
            if (next.defaultScope === scopeId)
              next.defaultScope =
                next.scopeRefs.map((scope) => scope.scopeId).toSorted()[0] ?? null;
          } else {
            item = { scopeId, scopeTenant: input.scopeTenant ?? SYSTEM_TENANT };
            if (action === 'add-scope' && position !== -1) next.scopeRefs[position] = item;
            else if (position === -1) next.scopeRefs.push(item);
            if (action === 'scope-membership') {
              if (!Array.isArray(input.stageIds)) fail('stageIds must be an array');
              const selected = new Set(input.stageIds.map(idOf));
              const placed = new Set(next.placements.map((placement) => placement.stageId));
              if ([...selected].some((stage) => !placed.has(stage)))
                fail('stageIds are not placed in this workflow');
              next.placements = next.placements.map((placement) => ({
                ...placement,
                scopeMembership: {
                  ...placement.scopeMembership,
                  [scopeId]: selected.has(placement.stageId) ? 'EXECUTE' : 'SKIP',
                },
              }));
              next.defaultScope ??= scopeId;
            }
          }
        } else {
          const ruleId = idOf(action === 'add-rule' ? input.ruleId : targetId);
          if (action === 'remove-rule') {
            const position = next.ruleRefs.findIndex(
              (rule) => rule.ruleId === ruleId && rule.layer === layer,
            );
            if (position === -1) fail('Rule reference not found', 'RULE_NOT_FOUND', 404);
            next.ruleRefs.splice(position, 1);
          } else {
            const inputError = ruleRefInputFailure(input, DEFAULT_TENANT);
            if (inputError) fail(inputError.body.error, inputError.body.code, inputError.status);
            if (next.ruleRefs.some((rule) => rule.ruleId === ruleId))
              fail('Rule is already attached to this workflow', 'rule_already_attached', 409);
            const rule =
              (await readBlock(db, DEFAULT_TENANT, 'RULE', ruleId)) ??
              (libraryRelease ? releaseRule : await readBlock(db, SYSTEM_TENANT, 'RULE', ruleId));
            const error = resolvedRuleFailure(rule, ruleId, input.layer, libraryRelease);
            if (error) fail(error.body.error, error.body.code, error.status);
            item = { ruleId, layer: input.layer, ruleTenant: rule.tenantId ?? SYSTEM_TENANT };
            next.ruleRefs.push(item);
          }
        }
        if (next.defaultScope != null) idOf(next.defaultScope);
        Object.assign(next, {
          workflowId: id,
          tenantId: DEFAULT_TENANT,
          workflowVersion: version,
          updatedAt: now,
          updatedBy: userId,
          cedarPolicies: policyFor(next.placements),
        });
        const { placements, phases, scopeRefs, ruleRefs, ...meta } = next;
        validatePure(() =>
          [meta, ...placements, ...phases, ...scopeRefs, ...ruleRefs].forEach(
            assertWorkflowItemSize,
          ),
        );
        const pinned = [];
        for (const placement of placements) {
          const { stage, owner } = await stageForPlacement(db, placement.stageId, placement);
          pinned.push({ ...placement, stageTenant: owner, pinnedVersion: stage.version });
        }
        // Keep authored "follow latest" choices separate from the immutable
        // execution snapshot; both commit in the same versioned record.
        await writeVersion(
          {
            tenantId: DEFAULT_TENANT,
            workflowId: id,
            workflowVersion: version,
            content: { ...next, placements: pinned, authoringDefinition: next },
          },
          db,
        );
        return { workflow: next, item };
      });
    },
  });
}
