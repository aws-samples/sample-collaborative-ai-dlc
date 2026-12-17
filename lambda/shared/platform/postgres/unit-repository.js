import {
  buildUnitPlanRow,
  buildUnitRow,
  unitKey,
  unitLaneId,
  UNIT_STATES,
  executionTypeStateIndex,
} from '../../v2-process-keys.js';
import { canonicalJson } from '../../workflow-checkpoint.js';
import { PlatformError, requireIdentifier } from '../contracts.js';
import { transaction } from './database.js';

const planSnapshot = (row) =>
  row
    ? Object.fromEntries(
        ['units', 'sourceArtifactId', 'producedByStageInstanceId', 'promotedAt'].map((field) => [
          field,
          row[field],
        ]),
      )
    : null;

export function createUnitRepository({ pool, clock, read, put, lock }) {
  const listUnits = async (executionId, db = pool) =>
    (
      await db.query(
        "SELECT data FROM process_records WHERE execution_id=$1 AND record_key LIKE 'UNIT#%' ORDER BY record_key",
        [requireIdentifier(executionId, 'executionId')],
      )
    ).rows.map((row) => row.data);
  return {
    listUnits: (executionId) => listUnits(executionId),
    getUnitPlan: (executionId) => read(executionId, 'UNITPLAN'),
    async putUnitPlan({ ownership, ...input }) {
      const item = buildUnitPlanRow({ ...input, now: clock() });
      return transaction(pool, async (db) => {
        await lock(db, input.executionId, ownership);
        return put(db, item);
      });
    },
    async getUnit(executionId, sectionIndexOrSlug, maybeSlug) {
      const item = await read(executionId, unitKey(executionId, sectionIndexOrSlug, maybeSlug).sk);
      if (item || maybeSlug === undefined) return item;
      return read(executionId, unitKey(executionId, maybeSlug).sk);
    },
    async syncUnitRows({ executionId, units, batches = [], sectionIndexes = [null], ownership }) {
      if (!Array.isArray(units) || !Array.isArray(batches) || !Array.isArray(sectionIndexes))
        throw new PlatformError(
          'INVALID_UNIT_PLAN',
          'Unit definitions, batches and sections must be arrays',
        );
      const slugs = units.map((unit) => requireIdentifier(unit.slug ?? unit.name, 'unit slug'));
      if (
        new Set(slugs).size !== slugs.length ||
        new Set(sectionIndexes).size !== sectionIndexes.length ||
        batches.some(
          (batch) => !Array.isArray(batch) || batch.some((slug) => typeof slug !== 'string'),
        ) ||
        units.some((unit) => !Array.isArray(unit.dependsOn ?? unit.depends_on ?? []))
      )
        throw new PlatformError(
          'INVALID_UNIT_PLAN',
          'Unit and section identities must be unique; dependencies and batches must be arrays',
        );
      return transaction(pool, async (db) => {
        await lock(db, executionId, ownership);
        const existing = await listUnits(executionId, db);
        const byLane = new Map(
          existing.map((row) => [unitLaneId(row.sectionIndex ?? null, row.slug), row]),
        );
        const result = { created: [], updated: [], preserved: [], orphaned: [] };
        for (const sectionIndex of sectionIndexes.length ? sectionIndexes : [null]) {
          if (sectionIndex !== null && (!Number.isSafeInteger(sectionIndex) || sectionIndex < 0))
            throw new PlatformError('INVALID_SECTION', 'Section index must be null or nonnegative');
          for (const unit of units) {
            const slug = requireIdentifier(unit.slug ?? unit.name, 'unit slug');
            const id = unitLaneId(sectionIndex, slug);
            const row = byLane.get(id);
            const label = sectionIndex == null ? slug : `s${sectionIndex}:${slug}`;
            if (row && !['PENDING', 'READY'].includes(row.state)) {
              result.preserved.push(label);
              continue;
            }
            const index = batches.findIndex((batch) => batch.includes(slug));
            const dependsOn = unit.dependsOn ?? unit.depends_on ?? [];
            const kind = unit.kind ?? null;
            const item = row
              ? {
                  ...row,
                  dependsOn,
                  kind,
                  batchIndex: Math.max(0, index),
                  state: 'PENDING',
                  updatedAt: clock(),
                  ...executionTypeStateIndex({ executionId, type: 'UNIT', state: 'PENDING', id }),
                }
              : buildUnitRow({
                  executionId,
                  sectionIndex,
                  slug,
                  dependsOn,
                  kind,
                  state: 'PENDING',
                  batchIndex: Math.max(0, index),
                  now: clock(),
                });
            await put(db, item);
            result[row ? 'updated' : 'created'].push(label);
          }
        }
        const dag = new Set(units.map((unit) => unit.slug ?? unit.name));
        const sections = new Set(sectionIndexes.map((value) => value ?? null));
        result.orphaned = existing
          .filter((row) => sections.has(row.sectionIndex ?? null) && !dag.has(row.slug))
          .map((row) => (row.sectionIndex == null ? row.slug : `s${row.sectionIndex}:${row.slug}`));
        return result;
      });
    },
    async updateUnitState({
      executionId,
      sectionIndex = null,
      slug,
      state,
      fromStates = null,
      fields = {},
      ifOrchestratorRunId = null,
      ifUnitPlan,
    }) {
      if (!UNIT_STATES.includes(state))
        throw new PlatformError('INVALID_UNIT_STATE', `Invalid unit state: ${state}`);
      if (
        !fields ||
        typeof fields !== 'object' ||
        Array.isArray(fields) ||
        Object.keys(fields).some(
          (field) =>
            !/^[A-Za-z][A-Za-z0-9_]*$/.test(field) ||
            [
              'pk',
              'sk',
              'type',
              'executionId',
              'slug',
              'sectionIndex',
              'state',
              'orchestratorRunId',
              'updatedAt',
              'createdAt',
            ].includes(field) ||
            field.startsWith('GSI'),
        )
      )
        throw new PlatformError(
          'INVALID_UNIT_FIELDS',
          'Unit lifecycle patches cannot replace identity, state or index fields',
        );
      return transaction(pool, async (db) => {
        const meta = await lock(db, executionId);
        if (
          ifOrchestratorRunId &&
          (meta.orchestratorRunId !== ifOrchestratorRunId || meta.status !== 'RUNNING')
        )
          return null;
        if (
          ifUnitPlan !== undefined &&
          canonicalJson(planSnapshot(await read(executionId, 'UNITPLAN', db))) !==
            canonicalJson(planSnapshot(ifUnitPlan))
        )
          return null;
        const row = await read(executionId, unitKey(executionId, sectionIndex, slug).sk, db);
        if (
          !row ||
          (Array.isArray(fromStates) && fromStates.length && !fromStates.includes(row.state))
        )
          return null;
        const next = {
          ...row,
          state,
          updatedAt: clock(),
          ...executionTypeStateIndex({
            executionId,
            type: 'UNIT',
            state,
            id: unitLaneId(sectionIndex, slug),
          }),
        };
        if (state !== 'PR_READY')
          for (const field of [
            'prWaitCallbackId',
            'prWaitRunId',
            'prWaitSnapshot',
            'prWaitBoundAt',
            'prWaitWakeClaimId',
            'prWaitWakeClaimedAt',
            'prWaitWakeClaimExpiresAt',
            'GSI3PK',
            'GSI3SK',
          ])
            delete next[field];
        for (const [field, value] of Object.entries(fields))
          next[field] =
            value === true && ['startedAt', 'mergedAt'].includes(field) ? clock() : value;
        return put(db, next);
      });
    },
  };
}
