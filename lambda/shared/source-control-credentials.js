import { parseGithubRepo } from './github-instance.js';
import { parseScopes, missingConnectionScopes } from './git-scopes.js';
import { getGitConnection } from './git-connection-store.js';
import {
  discoverGitHubInstallation,
  ensureFreshGitToken,
  getGitHubAppIdentity,
  getInstallationToken,
  validateGitHubAppInstallation,
} from './git-token.js';
import { getGitHubAppConfig } from './github-auth-config.js';
import { getProvider } from './git-providers.js';
import {
  ACTIVE,
  appCredentialRef,
  oauthCredentialRef,
  roleCredentialRef,
} from './source-control-bindings.js';
import {
  GITLAB_PLATFORM_AUTH_TYPE,
  getGitlabPlatformToken,
  gitlabPlatformCredentialRef,
  gitlabPlatformFault,
  gitlabPlatformIdentityConfigured,
  platformIdentityError,
} from './gitlab-platform-identity.js';
import { assumeCodeCommitRole, isCodeCommitRoleArn, roleAccountId } from './codecommit-role.js';
import { getCodeCommitConnection, platformExternalId } from './codecommit-platform-config.js';
import { parseCodeCommitRepo } from './git-providers/codecommit-repo.js';
import { signCodeCommitGitCredential } from './git-providers/codecommit-credential.js';
import { DEFAULT_AUTHOR_NAME, defaultAuthorEmail } from './git-providers/codecommit.js';

const missingScopes = (connection, provider) =>
  missingConnectionScopes(connection?.scope, getProvider(provider).oauth, connection?.instance);

const capabilitiesFor = (provider, access) => ({
  metadata: 'read',
  contents: access.canWrite ? 'write' : access.canRead ? 'read' : 'none',
  pullRequests: access.canWrite ? 'write' : 'read',
  issues: provider === 'azure-devops' ? 'none' : access.canWrite ? 'write' : 'read',
  workflows: access.canWrite ? 'write' : 'none',
  repositoryWrite: Boolean(access.canWrite),
  ...(provider === 'gitlab' ? { accessLevel: access.accessLevel } : {}),
});

// What a GitHub App installation token is asked for when a repository is only
// read. Verifying a read connection mints with the same set as its later use,
// so a connection that verifies is one that can be used.
const GITHUB_APP_READ_PERMISSIONS = Object.freeze({
  contents: 'read',
  metadata: 'read',
  issues: 'read',
  pull_requests: 'read',
});

// `access` is what the binding is verified for. `write` is the binding of a
// repository of the space, which the engine delivers to. `read` is the
// connection of a repository of the methodology, which is only fetched
// (source-control-bindings.js, METHODOLOGY): it asks for no more than read
// access and records no more than that, whatever the credential could do.
const verifyOAuthBinding = async ({
  ddb,
  ssm,
  secrets,
  provider,
  repo,
  userId,
  confirmDelegation,
  actorName = null,
  access: verifiedAccess = 'write',
}) => {
  if (!confirmDelegation) {
    throw Object.assign(new Error('OAuth delegation must be explicitly confirmed'), {
      code: 'DELEGATION_CONFIRMATION_REQUIRED',
    });
  }
  const adapter = getProvider(provider);
  const instance = adapter.instanceFor(repo);
  if (instance) adapter.oauth.secretNameFor(instance);
  const connection = await getGitConnection(ddb, userId, provider, instance);
  if (!connection?.parameterName) {
    throw Object.assign(new Error(`${provider} is not connected for this user`), {
      code: 'CONNECTION_REQUIRED',
    });
  }
  const missing = missingScopes(connection, provider);
  if (missing.length) {
    throw Object.assign(new Error(`Connection is missing required scopes: ${missing.join(', ')}`), {
      code: 'MISSING_SCOPES',
      missingScopes: missing,
    });
  }
  const token = await ensureFreshGitToken({
    ssm,
    secrets,
    ddb,
    item: connection,
    gitProvider: provider,
  });
  const [access, identity] = await Promise.all([
    adapter.getRepositoryAccess({ token, instance }, repo),
    adapter.getAuthenticatedUser({ token, instance }),
  ]);
  const readOnly = verifiedAccess === 'read';
  if (readOnly ? !access.canRead : !access.canWrite) {
    throw Object.assign(
      new Error(
        readOnly
          ? 'Repository read access is required'
          : provider === 'gitlab'
            ? 'GitLab Developer-or-higher repository access is required'
            : 'Repository write access is required',
      ),
      { code: 'INSUFFICIENT_REPOSITORY_ACCESS' },
    );
  }
  return {
    authType: `${provider}-oauth`,
    credentialRef: oauthCredentialRef(provider, userId, instance),
    connectionUserId: userId,
    connectionDisplayName: actorName,
    actorLogin: identity.login,
    actorName: identity.authorName,
    actorEmail: identity.authorEmail,
    capabilities: capabilitiesFor(provider, readOnly ? { ...access, canWrite: false } : access),
  };
};

// A read connection through the GitHub App. The installation is not asked for
// the write permissions a repository of the space needs: the read-scoped mint
// for this one repository is the proof, and GitHub refuses it for an
// installation that does not cover the repository or lacks a permission.
const verifyGitHubAppReadBinding = async ({ secrets, appId, repo, discovered, instance }) => {
  const token = await getInstallationToken({
    secrets,
    appId,
    instance,
    installationId: discovered.installationId,
    repositories: [repo],
    permissions: GITHUB_APP_READ_PERMISSIONS,
  });
  const [access, identity] = await Promise.all([
    getProvider('github').getRepositoryAccess({ token, instance }, repo),
    getGitHubAppIdentity({ secrets, appId, instance }),
  ]);
  return {
    authType: 'github-app',
    credentialRef: appCredentialRef(discovered.installationId, instance),
    ...(instance ? { appId } : {}),
    installationId: discovered.installationId,
    installationAccount: discovered.installationAccount,
    actorLogin: identity.login,
    actorName: identity.name,
    actorEmail: identity.email,
    capabilities: capabilitiesFor('github', { ...access, canRead: true, canWrite: false }),
  };
};

const verifyGitHubAppBinding = async ({ ssm, secrets, repo, access: verifiedAccess = 'write' }) => {
  const { instance } = parseGithubRepo(repo);
  const { appId } = await getGitHubAppConfig(ssm, { secrets, instance });
  if (!appId) {
    throw Object.assign(new Error('GitHub App ID and private key must be configured'), {
      code: 'APP_CONFIG_INCOMPLETE',
    });
  }
  const discovered = await discoverGitHubInstallation({
    secrets,
    appId,
    instance,
    repository: repo,
  });
  if (verifiedAccess === 'read') {
    return verifyGitHubAppReadBinding({ secrets, appId, repo, discovered, instance });
  }
  const validated = await validateGitHubAppInstallation(
    secrets,
    appId,
    discovered.installationId,
    instance,
  );
  // workflows:write is recommended, not required — an installation without it
  // binds fine but the agent cannot modify .github/workflows/ files. Never
  // request a permission the installation lacks: GitHub rejects the mint.
  const workflowsGranted = !validated.missingOptionalPermissions?.includes('workflows:write');
  const token = await getInstallationToken({
    secrets,
    appId,
    instance,
    installationId: discovered.installationId,
    repositories: [repo],
    permissions: {
      contents: 'write',
      pull_requests: 'write',
      ...(workflowsGranted ? { workflows: 'write' } : {}),
    },
  });
  // The repository probe verifies the installation can SEE the repo (it
  // throws on 404/403). It must NOT gate on access.canWrite: GET /repos
  // `permissions` is user-style authority and is unreliable for installation
  // tokens (absent or all-false even with Contents: Read & write). Write
  // authority is already proven — validateGitHubAppInstallation required
  // contents:write and the repo-scoped contents:write mint above succeeded
  // (GitHub refuses to mint permissions the installation lacks).
  const [access, identity] = await Promise.all([
    getProvider('github').getRepositoryAccess({ token, instance }, repo),
    getGitHubAppIdentity({ secrets, appId, instance }),
  ]);
  const appAccess = { ...access, canRead: true, canWrite: true };
  return {
    authType: 'github-app',
    credentialRef: appCredentialRef(discovered.installationId, instance),
    ...(instance ? { appId } : {}),
    installationId: discovered.installationId,
    installationAccount: validated.accountLogin || discovered.installationAccount,
    actorLogin: identity.login,
    actorName: identity.name,
    actorEmail: identity.email,
    capabilities: {
      ...capabilitiesFor('github', appAccess),
      workflows: workflowsGranted ? 'write' : 'none',
      appPermissions: validated.permissions,
    },
  };
};

const insufficientAccess = (message) =>
  Object.assign(new Error(message), { code: 'INSUFFICIENT_REPOSITORY_ACCESS' });

// GitLab platform identity (#1210). Two checks, two identities:
//   - the member's own GitLab connection decides what they may bind: the
//     platform token usually reaches far more repositories than any one
//     person, so binding with it needs the member's own Developer-or-higher
//     (read access for a methodology repository), checked here, at bind time;
//   - the platform token is what the engine delivers with, so it must reach
//     the repository with the same access, and its account is the actor: the
//     committer of engine commits, whose author stays the person who started
//     the intent, as with the GitHub App.
// No delegation confirmation: nothing of the member's is stored or used later.
const verifyGitLabPlatformBinding = async ({
  ddb,
  ssm,
  secrets,
  repo,
  userId,
  actorName = null,
  access: verifiedAccess = 'write',
}) => {
  const adapter = getProvider('gitlab');
  const instance = adapter.instanceFor(repo);
  if (instance) adapter.oauth.secretNameFor(instance);
  if (!gitlabPlatformIdentityConfigured(instance)) {
    throw gitlabPlatformFault('GITLAB_PLATFORM_NOT_CONFIGURED', instance);
  }
  const readOnly = verifiedAccess === 'read';
  const enough = (access) => (readOnly ? access.canRead : access.canWrite);

  const connection = await getGitConnection(ddb, userId, 'gitlab', instance);
  if (!connection?.parameterName) {
    throw Object.assign(new Error('gitlab is not connected for this user'), {
      code: 'CONNECTION_REQUIRED',
    });
  }
  const missing = missingScopes(connection, 'gitlab');
  if (missing.length) {
    throw Object.assign(new Error(`Connection is missing required scopes: ${missing.join(', ')}`), {
      code: 'MISSING_SCOPES',
      missingScopes: missing,
    });
  }
  const memberToken = await ensureFreshGitToken({
    ssm,
    secrets,
    ddb,
    item: connection,
    gitProvider: 'gitlab',
  });
  const memberAccess = await adapter.getRepositoryAccess({ token: memberToken, instance }, repo);
  if (!enough(memberAccess)) {
    throw insufficientAccess(
      readOnly
        ? 'Repository read access is required'
        : 'GitLab Developer-or-higher repository access is required',
    );
  }

  const token = await getGitlabPlatformToken(secrets, instance);
  let access;
  let identity;
  try {
    [access, identity] = await Promise.all([
      adapter.getRepositoryAccess({ token, instance }, repo),
      adapter.getAuthenticatedUser({ token, instance }),
    ]);
  } catch (error) {
    throw platformIdentityError(error, instance, { repositoryProbe: true });
  }
  if (!enough(access)) {
    throw insufficientAccess(
      readOnly
        ? 'The GitLab platform identity cannot read this repository'
        : 'The GitLab platform identity needs Developer-or-higher access to this repository',
    );
  }
  // The identity must not lend a member more than they have: a Developer
  // binding through an identity that is Maintainer on the project would
  // deliver with Maintainer rights (protected branches, merges). Read-only
  // bindings deliver nothing, so they are not limited.
  if (!readOnly && Number(access.accessLevel) > Number(memberAccess.accessLevel)) {
    throw Object.assign(
      new Error(
        'The GitLab platform identity has a higher role on this repository than you do. Give it the Developer role on the project, or ask someone with its role to bind.',
      ),
      { code: 'GITLAB_PLATFORM_ACCESS_ABOVE_MEMBER' },
    );
  }
  return {
    authType: GITLAB_PLATFORM_AUTH_TYPE,
    credentialRef: gitlabPlatformCredentialRef(instance),
    boundByUserId: userId,
    boundByDisplayName: actorName || connection.authorName || null,
    // The GitLab account the binding delivers as: readiness compares it with
    // the token's account, so replacing the secret with another account's
    // token needs a rebind instead of silently changing who commits.
    actorId: identity.id ?? null,
    actorLogin: identity.login,
    actorName: identity.authorName,
    actorEmail: identity.authorEmail,
    capabilities: capabilitiesFor('gitlab', readOnly ? { ...access, canWrite: false } : access),
  };
};

// CodeCommit committer identity: CodeCommit has no user-identity API, so the
// author of engine-made commits is configured on the binding. The defaults are
// the provider's own (git-providers/codecommit.js), so a binding and a
// server-side merge always name the same author.
const verifyCodeCommitRoleBinding = async ({
  ssm,
  sts,
  repo,
  selection = {},
  access: verifiedAccess = 'write',
}) => {
  if (!sts) {
    throw Object.assign(new Error('STS client is required for CodeCommit role verification'), {
      code: 'STS_UNAVAILABLE',
    });
  }
  // The role and external ID come from the one platform connection (issue
  // #531), never from the selection: a space creator picks repositories, not
  // an ARN. `selection.roleArn`/`externalId` are ignored.
  const connection = await getCodeCommitConnection(ssm);
  const roleArn = connection.roleArn;
  const externalId = platformExternalId();
  if (!isCodeCommitRoleArn(roleArn)) {
    // No connection yet: a platform admin must configure CodeCommit first.
    // Surfaced per-repo under the existing 409 SOURCE_CONTROL_VERIFICATION_FAILED.
    throw Object.assign(new Error('CodeCommit is not configured on this deployment'), {
      code: 'CODECOMMIT_NOT_CONFIGURED',
    });
  }
  const target = parseCodeCommitRepo(repo);
  if (!target.arn) {
    throw Object.assign(new Error('CodeCommit repositories must be bound by ARN'), {
      code: 'INVALID_REPOSITORY',
    });
  }
  // The connection is one region: discovery lists only that region, so a
  // bind or rebind must not reach past it even when the AWS role allows more.
  // Checked before STS, so a mismatch assumes nothing and writes nothing.
  // Runtime resolution keeps the stored binding region (existing bindings stay
  // pinned until an explicit rebind).
  if (target.region !== connection.region) {
    throw Object.assign(
      new Error(`CodeCommit repositories must be in the connection region (${connection.region})`),
      { code: 'CODECOMMIT_REGION_MISMATCH' },
    );
  }
  const accountId = roleAccountId(roleArn);
  // Prove the whole chain once, with the session policy the engine will use
  // (write-scoped for a repository of the space, read-scoped for one that is
  // only fetched): trust policy + external ID + tenant role policy + the
  // repository actually existing. The provider probe is read-only.
  const readOnly = verifiedAccess === 'read';
  const credentials = await assumeCodeCommitRole({
    sts,
    roleArn,
    externalId,
    repoArn: target.arn,
    access: readOnly ? 'read' : 'write',
    executionId: 'verify',
  });
  const access = await getProvider('codecommit').getRepositoryAccess(
    { token: credentials },
    target.arn,
  );
  if (!access.canRead) {
    throw Object.assign(new Error('The role cannot read the CodeCommit repository'), {
      code: 'INSUFFICIENT_REPOSITORY_ACCESS',
    });
  }
  // Write authority is what the session policy asked for; a tenant role that
  // lacks GitPush surfaces as a push failure, not a bind failure — the same
  // trade-off as github-app, where the mint is the proof.
  const roleAccess = { ...access, canRead: true, canWrite: !readOnly };
  const actorName = String(selection.committerName || '').trim() || DEFAULT_AUTHOR_NAME;
  const actorEmail =
    String(selection.committerEmail || '').trim() || defaultAuthorEmail(target.accountId);
  return {
    authType: 'codecommit-role',
    credentialRef: roleCredentialRef(roleArn, externalId),
    roleArn,
    externalId,
    roleAccountId: accountId,
    region: target.region,
    repositoryAccountId: target.accountId,
    actorLogin: credentials.assumedRoleArn || roleArn,
    actorName,
    actorEmail,
    capabilities: {
      ...capabilitiesFor('codecommit', roleAccess),
      // No issue tracker and no CI check statuses on CodeCommit.
      issues: 'none',
      workflows: 'none',
    },
  };
};

const verifyBindingCredential = async ({
  ddb,
  ssm,
  secrets,
  sts = null,
  provider,
  repo,
  authType,
  userId,
  confirmDelegation = false,
  actorName = null,
  selection = {},
  access = 'write',
}) => {
  if (access !== 'write' && access !== 'read') {
    throw new Error(`Unsupported binding access: ${access}`);
  }
  if (authType === 'github-app') {
    if (provider !== 'github') throw new Error('GitHub App auth is only valid for GitHub');
    return verifyGitHubAppBinding({ ssm, secrets, repo, access });
  }
  if (authType === 'codecommit-role') {
    if (provider !== 'codecommit')
      throw new Error('CodeCommit role auth is only valid for CodeCommit');
    return verifyCodeCommitRoleBinding({ ssm, sts, repo, selection, access });
  }
  if (authType === GITLAB_PLATFORM_AUTH_TYPE) {
    if (provider !== 'gitlab')
      throw new Error('GitLab platform identity auth is only valid for GitLab');
    return verifyGitLabPlatformBinding({ ddb, ssm, secrets, repo, userId, actorName, access });
  }
  if (authType !== `${provider}-oauth`) {
    throw new Error(`Invalid auth type ${authType} for ${provider}`);
  }
  return verifyOAuthBinding({
    ddb,
    ssm,
    secrets,
    provider,
    repo,
    userId,
    confirmDelegation,
    actorName,
    access,
  });
};

const resolveBindingCredential = async ({
  ddb,
  ssm,
  secrets,
  sts = null,
  binding,
  requiredAccess = 'write',
  executionId = null,
}) => {
  if (!binding || binding.status !== ACTIVE) {
    throw Object.assign(new Error('Source-control binding is not active'), {
      code: 'BINDING_INVALID',
    });
  }
  if (binding.authType === 'codecommit-role') {
    if (
      !sts ||
      !binding.roleArn ||
      !binding.externalId ||
      binding.credentialRef !== roleCredentialRef(binding.roleArn, binding.externalId)
    ) {
      throw Object.assign(new Error('CodeCommit role binding is incomplete'), {
        code: 'BINDING_INVALID',
      });
    }
    const target = parseCodeCommitRepo(binding.repo);
    const credentials = await assumeCodeCommitRole({
      sts,
      roleArn: binding.roleArn,
      externalId: binding.externalId,
      repoArn: target.arn,
      access: requiredAccess === 'read' ? 'read' : 'write',
      executionId,
    });
    // For git: a SigV4 signature as the Basic password — the same pair the
    // AWS credential helper emits, so git-auth.js needs no CodeCommit branch.
    // For the provider API: the STS triple itself, consumed by the SDK client.
    const git = signCodeCommitGitCredential({
      region: target.region,
      repositoryName: target.repositoryName,
      credentials,
    });
    return {
      token: credentials,
      username: git.username,
      password: git.password,
      committer:
        binding.actorName && binding.actorEmail
          ? { name: binding.actorName, email: binding.actorEmail }
          : null,
      actor: binding.actorLogin || binding.actorName || null,
    };
  }
  let token;
  let username;
  let refresh = null;
  if (binding.authType === 'github-app') {
    const { instance } = parseGithubRepo(binding.repo);
    const { appId } = await getGitHubAppConfig(ssm, { secrets, instance });
    if (
      !appId ||
      !binding.installationId ||
      (instance &&
        (binding.appId !== appId ||
          binding.credentialRef !== appCredentialRef(binding.installationId, instance)))
    ) {
      throw Object.assign(new Error('GitHub App binding is incomplete'), {
        code: 'BINDING_INVALID',
      });
    }
    // Only request workflows:write when the verified binding recorded the
    // grant — asking for a permission the installation lacks makes GitHub
    // reject the whole mint.
    token = await getInstallationToken({
      secrets,
      appId,
      instance,
      installationId: binding.installationId,
      repositories: [binding.repo],
      permissions:
        requiredAccess === 'read'
          ? GITHUB_APP_READ_PERMISSIONS
          : {
              contents: 'write',
              pull_requests: 'write',
              issues: 'write',
              ...(binding.capabilities?.workflows === 'write' ? { workflows: 'write' } : {}),
            },
    });
    username = 'x-access-token';
  } else if (binding.authType === GITLAB_PLATFORM_AUTH_TYPE) {
    const adapter = getProvider('gitlab');
    const instance = adapter.instanceFor(binding.repo);
    // A self-managed host removed from the registered GitLab hosts stops
    // delivering, as it does for OAuth bindings.
    if (instance) adapter.oauth.secretNameFor(instance);
    if (binding.credentialRef !== gitlabPlatformCredentialRef(instance)) {
      throw Object.assign(new Error('GitLab platform identity binding is incomplete'), {
        code: 'BINDING_INVALID',
      });
    }
    // Read fresh on every resolve (see getGitlabPlatformToken), so there is
    // no older token to refresh past.
    token = await getGitlabPlatformToken(secrets, instance);
    // GitLab accepts a personal, group, project or service-account token as
    // the HTTPS password with any username.
    username = 'oauth2';
  } else {
    const adapter = getProvider(binding.provider);
    const instance = adapter.instanceFor(binding.repo);
    if (instance) adapter.oauth.secretNameFor(instance);
    const connection = await getGitConnection(
      ddb,
      binding.connectionUserId,
      binding.provider,
      instance,
    );
    if (
      !connection?.parameterName ||
      binding.credentialRef !==
        oauthCredentialRef(binding.provider, binding.connectionUserId, instance)
    ) {
      throw Object.assign(new Error('Delegated OAuth connection is unavailable'), {
        code: 'CONNECTION_REQUIRED',
      });
    }
    const missing = missingScopes(connection, binding.provider);
    if (missing.length) {
      throw Object.assign(new Error(`Connection is missing scopes: ${missing.join(', ')}`), {
        code: 'MISSING_SCOPES',
      });
    }
    token = await ensureFreshGitToken({
      ssm,
      secrets,
      ddb,
      item: connection,
      gitProvider: binding.provider,
    });
    username =
      binding.provider === 'gitlab'
        ? 'oauth2'
        : binding.provider === 'bitbucket'
          ? 'x-token-auth'
          : 'x-access-token';
    // 401 recovery for provider API calls (glFetch ctx.onRefresh): the stored
    // token can be rejected before its recorded expiry (clock skew, revocation,
    // or a refresh race that this call read mid-rotation). Refresh past the
    // rejected token and retry before anyone concludes the binding is broken.
    if (typeof adapter.oauth?.refreshAccessToken === 'function') {
      const rejectedToken = token;
      refresh = () =>
        ensureFreshGitToken({
          ssm,
          secrets,
          ddb,
          item: connection,
          gitProvider: binding.provider,
          staleToken: rejectedToken,
        });
    }
  }
  return {
    token,
    username,
    ...(refresh ? { refresh } : {}),
    committer:
      binding.actorName && binding.actorEmail
        ? { name: binding.actorName, email: binding.actorEmail }
        : null,
    actor: binding.actorLogin || binding.actorName || null,
  };
};

export {
  parseScopes,
  missingScopes,
  capabilitiesFor,
  verifyOAuthBinding,
  verifyGitHubAppBinding,
  verifyCodeCommitRoleBinding,
  verifyGitLabPlatformBinding,
  verifyBindingCredential,
  resolveBindingCredential,
};

export default {
  verifyBindingCredential,
  resolveBindingCredential,
};
