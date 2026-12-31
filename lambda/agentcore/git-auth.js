import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import path from 'node:path';
import { buildCloneUrl, getProvider } from '../shared/git-providers.js';
import { invokeCredentialBroker } from './clients.js';
import { ENGINE_PRIVATE_DIRECTORY } from './engine-private.js';
import { runGitCommand } from './git-runner.js';
import { currentGatewayGrant } from './mcp/gateway-context.js';

// Git asks this helper for every credential it wants: the remote, a proxy, a
// client certificate. It answers for one protocol and host and tells Git to
// stop asking otherwise, so a request that Git configuration sent elsewhere
// never carries the credential.
const CREDENTIAL_HELPER_BODY = `#!/bin/sh
if [ "$1" != get ]; then
  while IFS= read -r line; do :; done
  exit 0
fi
protocol=
host=
repeated=
while IFS= read -r line; do
  case "$line" in
    protocol=*) [ -z "$protocol" ] || repeated=1; protocol=\${line#protocol=} ;;
    host=*) [ -z "$host" ] || repeated=1; host=\${line#host=} ;;
  esac
done
if [ -z "$repeated" ] && [ -n "$AIDLC_GIT_HOST" ] &&
  [ "$protocol" = "$AIDLC_GIT_PROTOCOL" ] && [ "$host" = "$AIDLC_GIT_HOST" ]; then
  printf 'username=%s\\npassword=%s\\n' "$AIDLC_GIT_USERNAME" "$AIDLC_GIT_PASSWORD"
else
  echo quit=true
fi
`;

const credentialError = (code, message, extra = {}) =>
  Object.assign(new Error(message), { code, ...extra });

// Protocol and host[:port] as Git names them to a credential helper: taken
// from the URL as written, not normalized.
const remoteOrigin = (remoteUrl) => {
  const match = /^([a-z][a-z0-9+.-]*):\/\/(?:[^/?#@]*@)?([^/?#@]+)/.exec(remoteUrl ?? '');
  if (!match || /\s/.test(remoteUrl)) {
    throw credentialError('INVALID_CREDENTIAL_CONTEXT', 'Git remote URL is not usable');
  }
  return { protocol: match[1], host: match[2] };
};

const providerRemoteUrl = ({ provider, repository }) => {
  if (!provider || !repository) {
    throw credentialError('INVALID_CREDENTIAL_CONTEXT', 'Git credential context is incomplete');
  }
  return buildCloneUrl(provider, repository, '');
};

const commandConfig = (entries) => ({
  GIT_CONFIG_COUNT: String(entries.length),
  ...Object.fromEntries(
    entries.flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
});

// A process of the intent can write the checkout's Git configuration at any
// time, also between a check of it and Git's next read, and Git has no switch
// that ignores it. So a command that carries a credential does not run in the
// checkout's Git directory. It runs in one the engine makes for it, which holds
// a configuration the engine wrote, a copy of HEAD, and links to what the
// checkout stores: its refs and its shallow boundary. The objects are named by
// the environment. Nothing the checkout configures reaches that command, with
// one exception: how its objects are named. Git cannot read them otherwise,
// and a wrong answer only makes the command fail.
const isolatedConfig = (objectFormat) =>
  objectFormat === 'sha256'
    ? '[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tobjectformat = sha256\n'
    : '[core]\n\trepositoryformatversion = 0\n\tbare = true\n';
const SHARED_WITH_CHECKOUT = ['refs', 'packed-refs', 'shallow'];

const isolateCheckout = async ({ directory, gitDir, fsOps, git }) => {
  const checkout = path.join(directory, '.git');
  if (!(await fsOps.lstat(checkout).catch(() => null))?.isDirectory()) {
    throw credentialError(
      'INVALID_CREDENTIAL_CONTEXT',
      'The checkout has no Git directory of its own',
    );
  }
  // Reads that one file and nothing it includes.
  const objectFormat = await git(
    'git',
    ['config', '--file', path.join(checkout, 'config'), '--get', 'extensions.objectformat'],
    { captureOutput: true },
  );
  await fsOps.mkdir(gitDir);
  await fsOps.writeFile(path.join(gitDir, 'config'), isolatedConfig(objectFormat.stdout.trim()));
  await fsOps.writeFile(
    path.join(gitDir, 'HEAD'),
    await fsOps.readFile(path.join(checkout, 'HEAD')),
  );
  for (const name of SHARED_WITH_CHECKOUT) {
    await fsOps.symlink(path.join(checkout, name), path.join(gitDir, name));
  }
  return checkout;
};

// Git writes the checkout's shallow boundary through its link, but removes the
// link itself when a fetch completes the history. Remove the file it stood for.
const settleShallowBoundary = async ({ checkout, gitDir, fsOps }) => {
  if (!(await fsOps.lstat(path.join(gitDir, 'shallow')).catch(() => null))) {
    await fsOps.rm(path.join(checkout, 'shallow'), { force: true });
  }
};

// `purpose` names a repository that is not one of the execution's own: the
// broker then judges the request by the rule of that purpose. Without it the
// request is for a repository of the execution, as it always was.
const request = async (
  {
    executionId,
    projectId,
    provider,
    repository,
    requiredAccess,
    stageCallbackId,
    purpose,
    prReview,
  },
  broker = invokeCredentialBroker,
) => {
  if (!executionId || !projectId || !provider || !repository) {
    throw credentialError('INVALID_CREDENTIAL_CONTEXT', 'Git credential context is incomplete');
  }
  // The grant names the stage attempt. Without one, the attempt declares itself
  // so the broker can serve its own park-exit push and nothing else.
  const authority = process.env.ENGINE_DATA_FUNCTION
    ? { action: 'source-control', gatewayGrant: currentGatewayGrant() }
    : stageCallbackId
      ? { stageCallbackId }
      : {};
  return broker({
    executionId,
    projectId,
    provider,
    repository,
    requiredAccess,
    ...(purpose ? { purpose } : {}),
    ...(prReview ? { prReview } : {}),
    ...authority,
  });
};

export const resolveGitCommitter = async (context, { broker = invokeCredentialBroker } = {}) => {
  const result = await request({ ...context, requiredAccess: 'identity' }, broker);
  return result.committer ?? null;
};

// Keep the credential in one child-process environment only, and only for the
// remote it was issued for. The helper has no embedded secret, the remote
// remains clean, and helper, Git directory and env object are destroyed before
// this function resolves.
//
// `context.directory` is the existing checkout the operation runs in: its
// commands get the Git directory described above, with `origin` set to the
// remote. A clone has no checkout yet and runs without one.
// `context.remoteUrl` is the credential-free URL of the remote and defaults to
// the provider's.
//
// The environment is for Git commands that talk to that remote over HTTP(S).
// Besides the helper it leaves out the user-level configuration, which a
// process of the intent can write too, and removes what configuration could
// use to start a program next to the credential: other credential helpers and
// askpass programs, every transport but the remote's own, a file system
// monitor, a command that lists the refs of an alternate, push signing, and
// recursion into submodules.
export const withGitCredential = async (
  context,
  operation,
  {
    broker = invokeCredentialBroker,
    fsOps = { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile },
    tempRoot = ENGINE_PRIVATE_DIRECTORY,
    git = runGitCommand,
  } = {},
) => {
  const { directory = null } = context;
  const remoteUrl = context.remoteUrl ?? providerRemoteUrl(context);
  const { protocol, host } = remoteOrigin(remoteUrl);

  const credential = await request(
    { ...context, requiredAccess: context.requiredAccess || 'write' },
    broker,
  );
  if (!credential.username || !credential.password) {
    throw credentialError(
      'CREDENTIAL_BROKER_FAILED',
      'Credential broker returned an incomplete credential',
    );
  }
  // The helper answers Git line by line.
  if (
    [credential.username, credential.password].some(
      (value) => /[\n\r]/.test(value) || String(value).includes('\0'),
    )
  ) {
    throw credentialError(
      'CREDENTIAL_BROKER_FAILED',
      'Credential broker returned an unusable credential',
    );
  }

  await fsOps.mkdir(tempRoot, { recursive: true, mode: 0o700 });
  const dir = await fsOps.mkdtemp(path.join(tempRoot, 'git-credential-'));
  const helper = path.join(dir, 'credential-helper.sh');
  const gitDir = path.join(dir, 'git');
  let checkout = null;
  const env = {};
  try {
    await fsOps.writeFile(helper, CREDENTIAL_HELPER_BODY, { encoding: 'utf8', mode: 0o700 });
    await fsOps.chmod(helper, 0o700);
    if (directory) checkout = await isolateCheckout({ directory, gitDir, fsOps, git });
    Object.assign(env, {
      GIT_CONFIG_GLOBAL: devNull,
      ...commandConfig([
        // An empty value drops the helpers that configuration files name.
        ['credential.helper', ''],
        ['credential.helper', `!'${helper.replaceAll("'", "'\\''")}'`],
        ['core.fsmonitor', 'false'],
        // The program `true`, which lists nothing.
        ['core.alternateRefsCommand', 'true'],
        ['push.gpgSign', 'false'],
        ['push.recurseSubmodules', 'no'],
        ['fetch.recurseSubmodules', 'false'],
        // A private instance may redirect unauthenticated clients to an SSO host.
        // Git must never prompt this credential helper for the redirected origin.
        ...(getProvider(context.provider).instanceFor(context.repository)
          ? [['http.followRedirects', 'false']]
          : []),
        ...(checkout
          ? [
              ['remote.origin.url', remoteUrl],
              ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
              // Housekeeping would judge the checkout's objects by this
              // directory, which has neither its index nor its reflogs.
              ['gc.auto', '0'],
              ['maintenance.auto', 'false'],
            ]
          : []),
      ]),
      ...(checkout
        ? { GIT_DIR: gitDir, GIT_OBJECT_DIRECTORY: path.join(checkout, 'objects') }
        : {}),
      GIT_ALLOW_PROTOCOL: protocol,
      // Set but empty: Git then runs no askpass program, not core.askPass either.
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      GIT_TERMINAL_PROMPT: '0',
      AIDLC_GIT_PROTOCOL: protocol,
      AIDLC_GIT_HOST: host,
      AIDLC_GIT_USERNAME: credential.username,
      AIDLC_GIT_PASSWORD: credential.password,
    });
    return await operation({ env, committer: credential.committer ?? null });
  } finally {
    env.AIDLC_GIT_USERNAME = '';
    env.AIDLC_GIT_PASSWORD = '';
    for (const key of Object.keys(env)) delete env[key];
    if (checkout) await settleShallowBoundary({ checkout, gitDir, fsOps }).catch(() => {});
    await fsOps.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
};

export { CREDENTIAL_HELPER_BODY };
