import { SYSTEM_TENANT } from './tenant.js';
import { BUSINESS_ROLES } from './business-roles.js';
import { DEFAULT_STAGE_PERMISSIONS } from './stage-responsibility-defaults.js';

const INTERNAL_BLOCK_KEYS = new Set(['pk', 'sk', 'GSI1PK', 'GSI1SK', 'bodyRef', 'scriptRef']);
export const blockToApi = (item) => ({
  ...Object.fromEntries(Object.entries(item).filter(([key]) => !INTERNAL_BLOCK_KEYS.has(key))),
  id: item.blockId,
  hasBody: Boolean(item.bodyRef),
  bodyBytes: item.bodyRef?.bytes ?? 0,
  hasScript: Boolean(item.scriptRef),
  scriptBytes: item.scriptRef?.bytes ?? 0,
  readOnly: item.tenantId === SYSTEM_TENANT,
});
export const workflowMetaToApi = (item) => ({
  id: item.workflowId,
  workflowId: item.workflowId,
  name: item.name,
  objective: item.objective ?? '',
  cedarPolicies: item.cedarPolicies ?? null,
  owner: item.tenantId,
  basedOn: item.basedOn ?? null,
  defaultScope: item.defaultScope ?? null,
  status: item.status ?? 'DRAFT',
  version: item.version ?? 1,
  readOnly: item.tenantId === SYSTEM_TENANT,
  createdAt: item.createdAt,
  updatedAt: item.updatedAt,
});
export const phaseToApi = (item) => ({
  phaseId: item.phaseId,
  name: item.name ?? item.phaseId,
  kind: item.kind,
  path: item.path,
  parentPath: item.parentPath ?? null,
  order: item.order,
});
export const placementToApi = (item) => ({
  stageId: item.stageId,
  stageTenant: item.stageTenant,
  pinnedVersion: item.pinnedVersion ?? null,
  phasePath: item.phasePath ?? null,
  order: item.order ?? 0,
  scopeMembership: item.scopeMembership ?? {},
  permissions: item.permissions ?? null,
});
export const scopeRefToApi = (item) => ({ scopeId: item.scopeId, scopeTenant: item.scopeTenant });
export const ruleRefToApi = (item) => ({
  ruleId: item.ruleId,
  layer: item.layer,
  ruleTenant: item.ruleTenant ?? SYSTEM_TENANT,
});
export const workflowCompositionToApi = (
  owner,
  { meta, phases, placements, scopeRefs, ruleRefs },
) => ({
  ...(meta ? workflowMetaToApi(meta) : {}),
  owner,
  readOnly: owner === SYSTEM_TENANT,
  phases: phases.map(phaseToApi).toSorted((a, b) => a.path.localeCompare(b.path)),
  placements: placements.map(placementToApi).toSorted((a, b) => a.order - b.order),
  needsDefaultResponsibilities:
    !meta?.cedarPolicies ||
    placements.some(
      (item) => item.permissions === undefined && !!DEFAULT_STAGE_PERMISSIONS[item.stageId],
    ),
  businessRoles: BUSINESS_ROLES,
  scopeRefs: scopeRefs.map(scopeRefToApi).toSorted((a, b) => a.scopeId.localeCompare(b.scopeId)),
  ruleRefs: ruleRefs
    .map(ruleRefToApi)
    .toSorted((a, b) => a.layer.localeCompare(b.layer) || a.ruleId.localeCompare(b.ruleId)),
});

const RELEASE_BLOCK_INTERNAL_KEYS = new Set([...INTERNAL_BLOCK_KEYS, 'body', 'script', 'type']);
export const releaseBlockToApi = (block, type, releaseId) => ({
  ...Object.fromEntries(
    Object.entries(block).filter(([key]) => !RELEASE_BLOCK_INTERNAL_KEYS.has(key)),
  ),
  id: block.id ?? block.blockId,
  blockId: block.blockId ?? block.id,
  blockType: type,
  tenantId: SYSTEM_TENANT,
  version: Number(block.version ?? 1),
  readOnly: true,
  hasBody: Boolean(block.bodyRef),
  bodyBytes: block.bodyRef?.bytes ?? 0,
  hasScript: Boolean(block.scriptRef),
  scriptBytes: block.scriptRef?.bytes ?? 0,
  source: 'release',
  releaseId,
});

export const releaseWorkflowToApi = (workflow, releaseId) =>
  workflow
    ? {
        id: workflow.id ?? workflow.workflowId,
        workflowId: workflow.workflowId ?? workflow.id,
        name: workflow.name ?? workflow.id ?? workflow.workflowId,
        objective: workflow.objective ?? '',
        cedarPolicies: workflow.cedarPolicies ?? null,
        workflowVersion: Number(workflow.workflowVersion ?? 1),
        readOnly: true,
        phases: workflow.phases ?? [],
        placements: (workflow.placements ?? []).map((placement) => ({
          stageId: placement.stageId,
          phasePath: placement.phasePath ?? null,
          order: placement.order ?? 0,
          scopeMembership: placement.scopeMembership ?? {},
          permissions: placement.permissions ?? null,
        })),
        scopeRefs: (workflow.scopeRefs ?? []).map((ref) => ({ scopeId: ref.scopeId })),
        ruleRefs: (workflow.ruleRefs ?? []).map((ref) => ({
          ruleId: ref.ruleId,
          layer: ref.layer,
        })),
        source: 'release',
        releaseId,
      }
    : null;
