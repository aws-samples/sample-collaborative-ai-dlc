import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';
import { AGENT_CREDENTIAL_METADATA_ACTIONS } from '../../shared/agent-credentials.js';
import { createAgentConnectionRepository } from '../../shared/agent-connection-repository.js';
import { createAgentAuthChangeService } from '../../shared/agent-auth-changes.js';
import { connectionBinding } from '../../shared/agent-binding-selection.js';
import { normalizeConnection } from '../../shared/agent-auth-contracts.js';
import { TEST_CONNECTION_MODE } from '../../shared/test/helpers/auth-modes.js';
import {
  cleanup,
  createAuthTable,
  ddb,
  requireDynamoDbLocal,
} from '../../shared/test/helpers/auth-table.js';
import { inspectAgentCredentialMetadata } from '../index.js';

// A connection mode that is available without any real provider.
vi.mock('../../shared/agent-auth-modes.js', async (importOriginal) =>
  (await import('../../shared/test/helpers/auth-modes.js')).withAuthModes(importOriginal),
);

const ssmMock = mockClient(SSMClient);
const ssm = new SSMClient({});

beforeAll(requireDynamoDbLocal);
afterAll(cleanup);
beforeEach(() => ssmMock.reset());

// The key revisions exist so a caller can tell one stored value of a key from
// the next. A provider that runs on a connection is not using its stored key:
// its binding carries the connection's own revisions, and a revision of the
// unused key would change the caller's cache key for nothing.
describe('key revisions next to connection bindings', () => {
  it('reports no key revision for a provider that runs on a connection', async () => {
    const tableName = await createAuthTable();
    const repository = createAgentConnectionRepository({ ddb, tableName });
    await repository.initializeInventory();
    const changes = createAgentAuthChangeService({ repository });
    const platform = normalizeConnection({
      id: 'test-platform',
      revision: 1,
      mode: TEST_CONNECTION_MODE.id,
      backend: 'bedrock',
      mechanism: 'oauth-machine',
      source: 'platform',
      configuration: { region: 'eu-west-1' },
    });
    const review = await changes.preview(
      { kind: 'connection-create', select: true, connection: platform },
      'admin',
    );
    await changes.apply(review.id, 'admin');
    // Both platform keys are still stored, each with a revision.
    ssmMock.on(GetParametersCommand).callsFake((input) => ({
      Parameters: (input.Names ?? [])
        .filter((Name) => ['/app/dev/bedrock-bearer-token', '/app/dev/kiro-api-key'].includes(Name))
        .map((Name) => ({
          Name,
          Value: `secret:${Name}`,
          Version: 2,
          LastModifiedDate: new Date(1_700_000_000_000),
        })),
    }));

    const result = await inspectAgentCredentialMetadata(
      {
        action: AGENT_CREDENTIAL_METADATA_ACTIONS.RESOLVE_EFFECTIVE_BINDINGS,
        projectId: 'p-1',
        userId: 'u-1',
      },
      {
        ssmClient: ssm,
        ddbClient: ddb,
        env: { AGENT_SETTINGS_SSM_PREFIX: '/app/dev', V2_PROCESS_TABLE: tableName },
      },
    );

    expect(result.bindings).toEqual({
      bedrock: connectionBinding(platform, 1),
      kiro: { provider: 'kiro', source: 'platform' },
    });
    expect(result.bindings.bedrock.version).toBe(2);
    expect(result.revisions).toEqual({ kiro: '2:1700000000000' });
    expect(JSON.stringify(result)).not.toContain('secret:');
  });
});
