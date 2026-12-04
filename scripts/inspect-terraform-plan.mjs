#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const planPath = process.argv[2];
if (!planPath) {
  console.error(
    'Usage: inspect-terraform-plan.mjs <terraform-plan.json> [--deletion-protection-only]',
  );
  process.exit(2);
}

const plan = JSON.parse(readFileSync(planPath, 'utf8'));
const mode = process.argv[3];
const deletionProtectionOnly = mode === '--deletion-protection-only';
if (mode && !deletionProtectionOnly) {
  console.error(`Unknown plan inspection mode: ${mode}`);
  process.exit(2);
}

const protectedTypes = new Set([
  'aws_cognito_user_pool',
  'aws_neptune_cluster',
  'aws_neptune_cluster_instance',
  'aws_s3_bucket',
  'aws_dynamodb_table',
]);

// Set by an operator who has decided to remove protected resources: the
// comma-separated addresses of the resources this plan may destroy. Naming them
// binds the decision to what the operator read, so a later plan that destroys
// one more resource is refused again. An address with a comma in an instance
// key cannot be named and stays refused.
const OVERRIDE = 'AIDLC_ALLOW_DESTROY';
const named = new Set(
  (process.env[OVERRIDE] || '')
    .split(',')
    .map((address) => address.trim())
    .filter(Boolean),
);

const expectedRetirement = (change) => {
  if (change.type !== 'aws_dynamodb_table') return false;
  return /agent[_-]?pool/i.test(change.address);
};

const destructive = (change) => change.change?.actions?.includes('delete');

// The grant retirement table only holds markers for grants of a Gateway that is
// being turned off; disabling enable_mcp_gateway always deletes it. A replace
// (delete + create) is still refused: it would drop markers of live grants.
const gatewayGrantRetirementsOff = (change) =>
  change.type === 'aws_dynamodb_table' &&
  /aws_dynamodb_table\.gateway_grant_retirements(\[\d+\])?$/.test(change.address) &&
  isDeepStrictEqual(change.change?.actions, ['delete']);

// Attribute and enabled/disabled values per resource type. Cognito uses an
// ACTIVE/INACTIVE string rather than a boolean.
const protectionSettings = {
  aws_dynamodb_table: { attribute: 'deletion_protection_enabled', enabled: true, disabled: false },
  aws_neptune_cluster: { attribute: 'deletion_protection', enabled: true, disabled: false },
  aws_cognito_user_pool: {
    attribute: 'deletion_protection',
    enabled: 'ACTIVE',
    disabled: 'INACTIVE',
  },
};

const onlyDisablesDeletionProtection = (change) => {
  if (!isDeepStrictEqual(change.change?.actions, ['update'])) return false;

  const settings = protectionSettings[change.type];
  if (!settings) return false;
  const { attribute, enabled, disabled } = settings;
  const before = structuredClone(change.change.before);
  const after = structuredClone(change.change.after);
  if (before?.[attribute] !== enabled || after?.[attribute] !== disabled) return false;
  delete before[attribute];
  delete after[attribute];
  return isDeepStrictEqual(before, after);
};

if (deletionProtectionOnly) {
  const rejectedPreparationChanges = (plan.resource_changes || []).filter((change) => {
    const actions = change.change?.actions || [];
    if (actions.every((action) => action === 'no-op' || action === 'read')) return false;
    return !onlyDisablesDeletionProtection(change);
  });

  if (rejectedPreparationChanges.length) {
    console.error(
      'Refusing Terraform teardown preparation: plan contains changes other than disabling deletion protection on existing resources:',
    );
    for (const change of rejectedPreparationChanges) {
      console.error(`  - ${change.address} (${(change.change?.actions || []).join(', ')})`);
    }
    process.exit(1);
  }

  console.log('Terraform deletion-protection-only check passed.');
  process.exit(0);
}

const rejected = (plan.resource_changes || []).filter(
  (change) =>
    destructive(change) &&
    protectedTypes.has(change.type) &&
    !expectedRetirement(change) &&
    !gatewayGrantRetirementsOff(change),
);
for (const change of (plan.resource_changes || []).filter(gatewayGrantRetirementsOff)) {
  console.log(`Allowed Gateway grant retirement table removal: ${change.address}`);
}
const expected = (plan.resource_changes || []).filter(
  (change) => destructive(change) && expectedRetirement(change),
);

for (const change of expected) {
  console.log(`Allowed retired v1 resource removal: ${change.address}`);
}
if (rejected.length) {
  const allowed = rejected.every((change) => named.has(change.address));
  const log = allowed ? console.log : console.error;
  log(
    allowed
      ? `${OVERRIDE} names these protected persistent resources; they will be destroyed:`
      : 'Refusing Terraform plan: protected persistent resources would be destroyed:',
  );
  for (const change of rejected) {
    const unnamed = named.size && !named.has(change.address) ? `, not named in ${OVERRIDE}` : '';
    log(`  - ${change.address} (${change.change.actions.join(', ')}${unnamed})`);
  }
  if (!allowed) {
    const addresses = [...new Set(rejected.map((change) => change.address))].join(',');
    console.error(`To destroy them on purpose, set ${OVERRIDE}='${addresses}' for this run.`);
    process.exit(1);
  }
}

// A class change on the cluster's only instance restarts it, during the apply
// or at the next maintenance window, and every plan repeats it until then.
for (const change of plan.resource_changes || []) {
  if (change.type !== 'aws_neptune_cluster_instance') continue;
  if (!isDeepStrictEqual(change.change?.actions, ['update'])) continue;
  const { before, after, after_unknown: afterUnknown } = change.change;
  if (!afterUnknown?.instance_class && before?.instance_class === after?.instance_class) continue;
  const target = afterUnknown?.instance_class ? 'a class known after apply' : after?.instance_class;
  const when = after?.apply_immediately ? 'during this apply' : 'at the next maintenance window';
  console.warn(
    `Warning: ${change.address} changes from ${before?.instance_class} to ${target}; the graph database restarts ${when} and is unavailable for several minutes.`,
  );
}

if (!rejected.length) console.log('Terraform plan destruction check passed.');
