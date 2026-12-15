import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  appCredentialRef,
  bindingCommitter,
  bindingKeyFor,
  canonicalRepo,
  getBinding,
  invalidateBindingsByCredentialRef,
  invalidateBindingsForError,
  invalidationReasonForError,
  loggableErrorCode,
  oauthCredentialRef,
  prepareBinding,
  roleCredentialRef,
  replaceProjectBindings,
  sanitizeBinding,
} from '../source-control-bindings.js';
import { ProviderError } from '../git-providers/errors.js';
import { oauth as azureOAuth } from '../git-providers/azure-devops-oauth.js';

describe('typed provider error codes', () => {
  // A provider error's code must survive the source-control boundary, which
  // reports only allowlisted `error.code` values.
  it.each([
    'PULL_REQUEST_REPLAYED',
    'DRAFT_UNSUPPORTED',
    'PR_LOOKUP_TRUNCATED',
    'MERGE_STATUS_UNKNOWN',
  ])('%s reaches callers instead of the generic fallback', (code) => {
    const error = new ProviderError(409, 'typed failure', { code });
    expect(error.code).toBe(code);
    expect(loggableErrorCode(error, 'SOURCE_CONTROL_OPERATION_FAILED')).toBe(code);
    // A 409 conflict never invalidates a binding.
    expect(invalidationReasonForError(error)).toBeNull();
  });

  it('leaves untyped provider errors without a code', () => {
    const error = new ProviderError(502, 'upstream failure', { action: 'GetBranch' });
    expect(error.code).toBeUndefined();
    expect(loggableErrorCode(error, 'SOURCE_CONTROL_OPERATION_FAILED')).toBe(
      'SOURCE_CONTROL_OPERATION_FAILED',
    );
  });
});

const ddbMock = mockClient(DynamoDBDocumentClient);
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

describe('source-control bindings', () => {
  beforeEach(() => {
    ddbMock.reset();
    vi.stubEnv('SOURCE_CONTROL_BINDINGS_TABLE', 'bindings');
  });

  it('canonicalizes repository URLs and builds opaque credential references', () => {
    expect(canonicalRepo('github', 'https://github.com/Acme/API.git')).toBe('acme/api');
    // Bitbucket uses the same workspace/repo two-segment shape as GitHub's owner/repo.
    expect(canonicalRepo('bitbucket', 'https://bitbucket.org/Acme/API.git')).toBe('acme/api');
    expect(bindingKeyFor('bitbucket', 'Acme/API')).toBe('bitbucket#acme/api');
    expect(bindingKeyFor('gitlab', 'Group/Sub/Repo')).toBe('gitlab#group/sub/repo');
    expect(oauthCredentialRef('github', 'user-1')).toBe('oauth#github#user-1');
    expect(appCredentialRef('1234')).toBe('github-app#1234');
  });

  it('looks up a project-scoped repository binding consistently', async () => {
    ddbMock.on(GetCommand).resolves({ Item: { projectId: 'p1', status: 'active' } });
    expect(await getBinding(ddb, 'p1', 'github', 'Acme/API')).toMatchObject({
      projectId: 'p1',
    });
    expect(ddbMock.commandCalls(GetCommand)[0].args[0].input).toMatchObject({
      TableName: 'bindings',
      Key: { projectId: 'p1', bindingKey: 'github#acme/api' },
      ConsistentRead: true,
    });
  });

  it('atomically replaces all bindings and deletes stale repositories', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        { projectId: 'p1', bindingKey: 'github#acme/old' },
        { projectId: 'p1', bindingKey: 'github#acme/api' },
      ],
    });
    ddbMock.on(TransactWriteCommand).resolves({});

    const saved = await replaceProjectBindings(
      ddb,
      'p1',
      [
        {
          provider: 'github',
          repo: 'Acme/API',
          authType: 'github-oauth',
          credentialRef: oauthCredentialRef('github', 'u1'),
          connectionUserId: 'u1',
          capabilities: { contents: 'write' },
        },
      ],
      { actor: 'u1', now: '2026-07-20T10:00:00.000Z' },
    );

    expect(saved[0]).not.toHaveProperty('parameterName');
    const tx = ddbMock.commandCalls(TransactWriteCommand)[0].args[0].input.TransactItems;
    expect(tx).toHaveLength(2);
    expect(tx[0].Put.Item).toMatchObject({
      projectId: 'p1',
      bindingKey: 'github#acme/api',
      credentialBindingKey: 'p1#github#acme/api',
      status: 'active',
    });
    expect(tx[1].Delete.Key).toEqual({
      projectId: 'p1',
      bindingKey: 'github#acme/old',
    });
  });

  it('invalidates every binding that depends on a disconnected credential', async () => {
    ddbMock.on(QueryCommand).resolvesOnce({
      Items: [
        { projectId: 'p1', bindingKey: 'github#acme/a' },
        { projectId: 'p2', bindingKey: 'github#acme/b' },
      ],
    });
    ddbMock.on(UpdateCommand).resolves({});

    expect(
      await invalidateBindingsByCredentialRef(
        ddb,
        oauthCredentialRef('github', 'u1'),
        'oauth_disconnected',
        { actor: 'u1', now: '2026-07-20T10:00:00.000Z' },
      ),
    ).toBe(2);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(2);
    expect(ddbMock.commandCalls(UpdateCommand)[0].args[0].input).not.toHaveProperty(
      'credentialRef',
    );
  });

  it.each([
    ['invalid_grant', 400, 2],
    ['interaction_required', 400, 2],
    ['consent_required', 400, 2],
    ['invalid_client', 401, 0],
    ['temporarily_unavailable', 503, 0],
  ])(
    'handles Entra refresh error %s (HTTP %i) across dependent spaces',
    async (error, status, expectedCount) => {
      const credentialRef = oauthCredentialRef('azure-devops', 'owner');
      const bindings = ['space-a', 'space-b'].map((projectId) => ({
        projectId,
        bindingKey: 'azure-devops#repo',
        credentialRef,
      }));
      ddbMock
        .on(QueryCommand, {
          ExpressionAttributeValues: { ':credentialRef': credentialRef },
        })
        .resolves({ Items: bindings });
      ddbMock.on(UpdateCommand).resolves({});

      const refresh = azureOAuth.refreshAccessToken({
        tenant: '00000000-0000-0000-0000-000000000001',
        clientId: 'test-app',
        clientSecret: 'test-key',
        refreshToken: 'test-refresh',
        fetchImpl: async () => Response.json({ error }, { status }),
      });
      await expect(refresh).rejects.toBeInstanceOf(ProviderError);
      const count = await refresh.catch((err) => invalidateBindingsForError(ddb, bindings[0], err));
      expect(count).toBe(expectedCount);
      const updates = ddbMock.commandCalls(UpdateCommand).map((call) => call.args[0].input);
      expect(updates.map((update) => update.Key.projectId)).toEqual(
        expectedCount ? ['space-a', 'space-b'] : [],
      );
      for (const update of updates)
        expect(update.ExpressionAttributeValues[':reason']).toBe('oauth_refresh_failed');
    },
  );

  it('never exposes credential references or user ids in member views', () => {
    const binding = {
      provider: 'github',
      repo: 'acme/api',
      authType: 'github-oauth',
      credentialRef: 'oauth#github#secret-user-id',
      connectionUserId: 'secret-user-id',
      connectionDisplayName: 'Owner',
      status: 'active',
      capabilities: { contents: 'write' },
    };
    const member = sanitizeBinding(binding);
    expect(JSON.stringify(member)).not.toContain('secret-user-id');
    expect(member).not.toHaveProperty('credentialRef');
    expect(sanitizeBinding(binding, { privileged: true }).delegatedBy).toBe('Owner');
  });

  it('never exposes the CodeCommit external ID, even to privileged callers', () => {
    const binding = {
      provider: 'codecommit',
      repo: 'arn:aws:codecommit:eu-west-1:123456789012:demo',
      authType: 'codecommit-role',
      credentialRef:
        'codecommit-role#arn:aws:iam::123456789012:role/r#aidlc:0f8fad5b-d9cb-469f-a165-70867728950e',
      roleArn: 'arn:aws:iam::123456789012:role/r',
      externalId: 'aidlc:0f8fad5b-d9cb-469f-a165-70867728950e',
      region: 'eu-west-1',
      status: 'active',
    };
    for (const view of [sanitizeBinding(binding), sanitizeBinding(binding, { privileged: true })]) {
      expect(view).not.toHaveProperty('externalId');
      expect(view).not.toHaveProperty('credentialRef');
      expect(JSON.stringify(view)).not.toContain('0f8fad5b');
    }
    expect(sanitizeBinding(binding, { privileged: true }).roleArn).toBe(binding.roleArn);
  });

  describe('error-scoped invalidation', () => {
    const ROLE = 'arn:aws:iam::123456789012:role/aidlc-codecommit-access';
    const EXT_A = 'aidlc:0f8fad5b-d9cb-469f-a165-70867728950e';
    const EXT_B = 'aidlc:7c9e6679-7425-40de-944b-e07fc1f90ae7';
    const binding = {
      projectId: 'p1',
      bindingKey: 'codecommit#arn:aws:codecommit:eu-west-1:123456789012:a',
      credentialRef: roleCredentialRef(ROLE, EXT_A),
      authType: 'codecommit-role',
    };

    it('keys the credential on the role and the external ID', () => {
      expect(roleCredentialRef(ROLE, EXT_A)).toBe(`codecommit-role#${ROLE}#${EXT_A}`);
      // Two users trusting the same role are two credentials.
      expect(roleCredentialRef(ROLE, EXT_A)).not.toBe(roleCredentialRef(ROLE, EXT_B));
      expect(() => roleCredentialRef(ROLE)).toThrow();
      expect(() => roleCredentialRef(undefined, EXT_A)).toThrow();
    });
    const denied = (code) => Object.assign(new Error('x'), { code });

    it('maps each error to the invalidation it calls for', () => {
      expect(invalidationReasonForError(denied('ROLE_ASSUMPTION_DENIED'))).toBe(
        'codecommit_role_denied',
      );
      expect(invalidationReasonForError(denied('ROLE_ASSUMPTION_FAILED'))).toBeNull();
      expect(invalidationReasonForError(denied('SESSION_POLICY_INVALID'))).toBeNull();
      expect(invalidationReasonForError({ status: 403, extra: { scope: 'operation' } })).toBeNull();
      expect(invalidationReasonForError({ status: 403, extra: {} })).toBe('provider_forbidden');
      expect(invalidationReasonForError({ status: 401 })).toBe('provider_unauthorized');
    });

    it('invalidates every binding on a refused role', async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [
          { projectId: 'p1', bindingKey: binding.bindingKey },
          { projectId: 'p2', bindingKey: 'codecommit#arn:aws:codecommit:eu-west-2:123456789012:b' },
        ],
      });
      ddbMock.on(UpdateCommand).resolves({});
      expect(await invalidateBindingsForError(ddb, binding, denied('ROLE_ASSUMPTION_DENIED'))).toBe(
        2,
      );
      const query = ddbMock.commandCalls(QueryCommand)[0].args[0].input;
      // Only the refused pair is looked up: another user's binding on the same
      // role (external ID B) is never part of the fan-out.
      expect(query.ExpressionAttributeValues[':credentialRef']).toBe(
        roleCredentialRef(ROLE, EXT_A),
      );
      expect(query.ExpressionAttributeValues[':credentialRef']).not.toBe(
        roleCredentialRef(ROLE, EXT_B),
      );
      const reasons = ddbMock
        .commandCalls(UpdateCommand)
        .map((call) => call.args[0].input.ExpressionAttributeValues[':reason']);
      expect(reasons).toEqual(['codecommit_role_denied', 'codecommit_role_denied']);
    });

    it('leaves the binding active for a PR-scoped denial or a transient STS failure', async () => {
      ddbMock.on(UpdateCommand).resolves({});
      for (const error of [
        { status: 403, extra: { scope: 'operation' } },
        denied('ROLE_ASSUMPTION_FAILED'),
        denied('SESSION_POLICY_INVALID'),
      ]) {
        expect(await invalidateBindingsForError(ddb, binding, error)).toBe(0);
      }
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
    });

    it('invalidates only the failing binding for a repository-level denial', async () => {
      ddbMock.on(UpdateCommand).resolves({});
      expect(await invalidateBindingsForError(ddb, binding, { status: 403, extra: {} })).toBe(1);
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
      expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1);
    });

    // Issue #531: a refused PLATFORM binding (its external ID is the
    // per-deployment CODECOMMIT_EXTERNAL_ID) is the admin's broken trust, not
    // the space owner's — it invalidates nothing and recovers once the admin
    // fixes the trust. Legacy per-user bindings (another external ID) keep the
    // credentialRef fan-out.
    describe('platform vs legacy on a refused role (#531)', () => {
      let savedEnv;
      beforeEach(() => {
        savedEnv = process.env.CODECOMMIT_EXTERNAL_ID;
        process.env.CODECOMMIT_EXTERNAL_ID = EXT_A;
      });
      afterEach(() => {
        if (savedEnv === undefined) delete process.env.CODECOMMIT_EXTERNAL_ID;
        else process.env.CODECOMMIT_EXTERNAL_ID = savedEnv;
      });

      it('does not invalidate a platform binding and reads/writes nothing', async () => {
        ddbMock.on(UpdateCommand).resolves({});
        ddbMock.on(QueryCommand).resolves({ Items: [] });
        // binding.externalId is the platform value.
        const platformBinding = { ...binding, externalId: EXT_A };
        expect(
          await invalidateBindingsForError(ddb, platformBinding, denied('ROLE_ASSUMPTION_DENIED')),
        ).toBe(0);
        expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
        expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
      });

      it('still invalidates a legacy per-user binding by its credentialRef', async () => {
        ddbMock.on(QueryCommand).resolves({
          Items: [
            { projectId: 'p1', bindingKey: binding.bindingKey },
            {
              projectId: 'p2',
              bindingKey: 'codecommit#arn:aws:codecommit:eu-west-2:123456789012:b',
            },
          ],
        });
        ddbMock.on(UpdateCommand).resolves({});
        // A legacy binding carries external ID B, not the platform value A.
        const legacyBinding = {
          ...binding,
          externalId: EXT_B,
          credentialRef: roleCredentialRef(ROLE, EXT_B),
        };
        expect(
          await invalidateBindingsForError(ddb, legacyBinding, denied('ROLE_ASSUMPTION_DENIED')),
        ).toBe(2);
        const query = ddbMock.commandCalls(QueryCommand)[0].args[0].input;
        expect(query.ExpressionAttributeValues[':credentialRef']).toBe(
          roleCredentialRef(ROLE, EXT_B),
        );
      });
    });
  });
});

describe('GitLab platform identity bindings (#1210)', () => {
  const binding = {
    projectId: 'p1',
    provider: 'gitlab',
    repo: 'group/web',
    bindingKey: 'gitlab#group/web',
    authType: 'gitlab-platform',
    credentialRef: 'gitlab-platform#gitlab.com',
    boundByUserId: 'member',
    boundByDisplayName: 'Member Name',
    actorLogin: 'platform-bot',
    actorName: 'Platform Bot',
    actorEmail: '42+platform-bot@users.noreply.gitlab.com',
    status: 'active',
  };

  beforeEach(() => {
    ddbMock.reset();
    vi.stubEnv('SOURCE_CONTROL_BINDINGS_TABLE', 'bindings');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('is a GitLab auth type', () => {
    expect(prepareBinding(binding)).toMatchObject({ authType: 'gitlab-platform' });
    expect(() => prepareBinding({ ...binding, provider: 'github', repo: 'org/repo' })).toThrow(
      'gitlab-platform cannot be used for github',
    );
  });

  it('commits as the identity, which also authors', () => {
    expect(bindingCommitter(binding)).toEqual({
      name: 'Platform Bot',
      email: binding.actorEmail,
      asAuthor: true,
    });
    expect(bindingCommitter({ ...binding, authType: 'gitlab-oauth' })).toEqual({
      name: 'Platform Bot',
      email: binding.actorEmail,
    });
    expect(bindingCommitter({ ...binding, actorEmail: undefined })).toBeNull();
  });

  it('shows who bound it, and the identity as the actor', () => {
    expect(sanitizeBinding(binding, { privileged: true })).toMatchObject({
      authType: 'gitlab-platform',
      boundBy: 'Member Name',
      actor: 'platform-bot',
    });
    expect(sanitizeBinding(binding, { privileged: true }).delegatedBy).toBeUndefined();
    expect(sanitizeBinding(binding).boundBy).toBeUndefined();
  });

  it('is not invalidated by a rejected or missing platform token, only by a lost repository', async () => {
    ddbMock.on(UpdateCommand).resolves({});
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    for (const error of [
      { status: 401 },
      { status: 403, extra: {} },
      Object.assign(new Error('x'), { code: 'BINDING_INVALID' }),
      Object.assign(new Error('x'), { code: 'GITLAB_PLATFORM_NOT_CONFIGURED' }),
    ]) {
      expect(await invalidateBindingsForError(ddb, binding, error)).toBe(0);
    }
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    const lost = Object.assign(new Error('x'), { code: 'INSUFFICIENT_REPOSITORY_ACCESS' });
    expect(await invalidateBindingsForError(ddb, binding, lost)).toBe(1);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1);
  });

  it('logs its configuration error code', () => {
    const error = Object.assign(new Error('x'), { code: 'GITLAB_PLATFORM_NOT_CONFIGURED' });
    expect(loggableErrorCode(error)).toBe('GITLAB_PLATFORM_NOT_CONFIGURED');
  });
});
