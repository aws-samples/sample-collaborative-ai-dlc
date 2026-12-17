import { createProcessStore } from '../v2-process-store.js';
import { createMembershipStore } from '../space-membership.js';
import { AWS_CURRENT_BINDING, PlatformError } from './contracts.js';

export function createAwsPlatform({ ddb, processTable, accessTable, auditTable, clock, ids } = {}) {
  if (!ddb || !processTable || !accessTable || !auditTable)
    throw new PlatformError(
      'PLATFORM_CONFIGURATION_REQUIRED',
      'AWS stores require an explicit client and table names',
    );
  return Object.freeze({
    provider: 'aws',
    binding: AWS_CURRENT_BINDING,
    capabilities: Object.freeze(['execution.aws-v1', 'membership.aws-v1']),
    execution: createProcessStore({ ddb, tableName: processTable, clock, ids }),
    membership: createMembershipStore({ ddb, accessTable, auditTable, now: clock }),
  });
}
