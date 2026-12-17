import { SYSTEM_TENANT } from './tenant.js';
import { RULE_LAYERS } from './blocks.js';
import { DEFAULT_STAGE_PERMISSIONS } from './stage-responsibility-defaults.js';
import { normalizeStagePermissions } from './business-roles.js';
import { inapplicableReason } from './compile.js';

export const phaseAttributes = (node) => ({
  phaseId: node.phaseId,
  name: typeof node.name === 'string' ? node.name : node.phaseId,
  kind: node.kind ?? 'phase',
  path: node.path,
  parentPath: node.path.includes('.') ? node.path.split('.').slice(0, -1).join('.') : null,
  order: Number(node.path.split('.').at(-1)),
});

export const placementAttributes = (stageId, input) => ({
  stageId,
  stageTenant: input.stageTenant ?? SYSTEM_TENANT,
  pinnedVersion: input.pinnedVersion ?? null,
  phasePath: input.phasePath ?? null,
  order: typeof input.order === 'number' ? input.order : 0,
  permissions:
    input.permissions === undefined
      ? (DEFAULT_STAGE_PERMISSIONS[stageId] ?? null)
      : input.permissions === null
        ? null
        : normalizeStagePermissions(input.permissions),
  scopeMembership:
    input.scopeMembership && typeof input.scopeMembership === 'object' ? input.scopeMembership : {},
});

const validLayers = new Set(RULE_LAYERS);
export const ruleRefInputFailure = (input, tenant) => {
  if (input === undefined) return { status: 400, body: { error: 'Invalid JSON body' } };
  if (typeof input.ruleId !== 'string' || !input.ruleId)
    return { status: 400, body: { error: 'ruleId is required' } };
  if (!validLayers.has(input.layer))
    return { status: 400, body: { error: `layer must be one of ${[...validLayers].join(', ')}` } };
  if (input.ruleTenant != null && input.ruleTenant !== SYSTEM_TENANT && input.ruleTenant !== tenant)
    return {
      status: 400,
      body: {
        error: `ruleTenant must be ${SYSTEM_TENANT} or ${tenant}`,
        code: 'invalid_rule_tenant',
      },
    };
  return null;
};

const inapplicableErrors = {
  layer_unset: (id) => `Rule '${id}' has no layer; set the rule block's layer before attaching it`,
  layer_unsupported: (id, rule) =>
    `Rule '${id}' has layer '${rule.layer}', which runs do not apply; set one of ${[...validLayers].filter((layer) => layer !== 'stage').join(', ')}`,
  stage_layer: () =>
    'Stage-layer rules are not applied to runs yet; attach a rule of another layer',
  phase_unset: (id) =>
    `Phase rule '${id}' has no phase; set the rule block's phase before attaching it`,
};
const inapplicableFailure = (rule, id, reason) => ({
  status: 400,
  body: { error: inapplicableErrors[reason](id, rule), code: `rule_${reason}` },
});

export const resolvedRuleFailure = (rule, id, layer, libraryReleaseId) => {
  if (!rule)
    return {
      status: 400,
      body: {
        error: `No rule block '${id}' exists in the rule library${libraryReleaseId ? ' or the release in use' : ''}`,
        code: 'rule_not_found',
      },
    };
  const reason = inapplicableReason(rule);
  if (reason === 'layer_unset' || reason === 'layer_unsupported')
    return inapplicableFailure(rule, id, reason);
  if (rule.layer !== layer)
    return {
      status: 400,
      body: {
        error: `Rule '${id}' is a ${rule.layer}-layer rule; attach it at layer '${rule.layer}'`,
        code: 'rule_layer_mismatch',
      },
    };
  return reason ? inapplicableFailure(rule, id, reason) : null;
};
