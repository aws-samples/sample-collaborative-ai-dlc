// The AI-DLC source of a space: the Git repository and ref its native intents
// take AI-DLC from, and the AI-DLC plugins that are composed over it. The
// design is in docs/development/native-execution-plan.md (D4 to D7, D58 to
// D68).
//
// These are the settings of the AI-DLC methodology. A space keeps them inside
// its methodology setting (shared/native-methodology.js, D84), which reads
// and writes the stored property; nothing else calls this module for a space.
//
// This module describes and validates the settings, and nothing else. It
// never contacts a repository: resolving a ref to a commit, cloning and
// packaging belong to the prepare step of a native intent.
//
// A repository reference is `{ provider?, repository, ref }`:
//   - with `provider`, `repository` is a repository id in the form a space
//     repository has (`owner/name`, `gitlab:<host>/<path>`, a CodeCommit ARN),
//     reached through the space's connection to that provider;
//   - without `provider`, `repository` is a public HTTPS URL, cloned
//     anonymously;
//   - `ref` is a tag, a branch or a commit. Empty means the newest stable
//     release tag of that repository, and its default branch where it has
//     none.
//
// The setting is one such reference for AI-DLC itself, whose `repository` may
// be left out (upstream AI-DLC), plus `plugins`, a list of references in the
// order they are composed.
import { KNOWN_PROVIDERS } from './git-providers.js';
import { CODECOMMIT_REPO_ARN_PATTERN, isSafeRef, isValidRepoPath } from './repo-validation.js';

// Upstream AI-DLC. A space that names no repository takes AI-DLC from here.
export const DEFAULT_AIDLC_REPOSITORY = 'https://github.com/awslabs/aidlc-workflows';

export const MAX_AIDLC_PLUGINS = 20;

const MAX_REPOSITORY_LENGTH = 500;
const SOURCE_KEYS = ['provider', 'repository', 'ref', 'plugins'];
const REFERENCE_KEYS = ['provider', 'repository', 'ref'];
// The host and one path segment of a public URL. The value becomes an argument
// of `git clone`, so both sets are narrow on purpose: no `%`, no quotes, no
// spaces, no `$`. The URL parser alone lets most of them through in a host.
const URL_HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9.])?$/;
const URL_PATH_SEGMENT = /^[A-Za-z0-9._~-]+$/;

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isBlank = (value) => value === undefined || value === null || value === '';

// A public HTTPS URL in its canonical form, or the reason it is refused. The
// reasons never repeat the value: a refused URL may carry a credential, and
// the message ends up in a response and possibly in a log.
const publicRepositoryUrl = (value) => {
  let url;
  try {
    url = new URL(value);
  } catch {
    return { message: 'Must be a repository id of a connected provider or an https:// URL.' };
  }
  if (url.protocol !== 'https:') return { message: 'Must be an https:// URL.' };
  if (url.username || url.password) {
    return { message: 'Must not contain a user name, a password or a token.' };
  }
  if (url.search || url.hash) return { message: 'Must not contain a query or a fragment.' };
  if (!URL_HOST.test(url.hostname)) {
    return { message: 'Must name a host: letters, digits, "." and "-" only.' };
  }
  const segments = url.pathname.split('/').slice(1);
  while (segments.length > 0 && segments.at(-1) === '') segments.pop();
  // The parser has resolved `.` and `..` segments by now.
  const named = segments.length > 0 && segments.every((segment) => URL_PATH_SEGMENT.test(segment));
  if (!named) {
    return {
      message:
        'Must name a repository: path segments of letters, digits, ".", "_", "~" and "-" only.',
    };
  }
  // The parser gives the host in lower case, and a port only when it is not
  // 443. Rebuilding the URL from the checked parts drops whatever the parser
  // tolerated (whitespace, a trailing slash, an empty query).
  const port = url.port ? `:${url.port}` : '';
  const canonical = `https://${url.hostname}${port}/${segments.join('/')}`;
  // The limit holds for what is stored: the canonical form can be longer than
  // the input, for example through an internationalised host.
  if (canonical.length > MAX_REPOSITORY_LENGTH) {
    return { message: `Must be ${MAX_REPOSITORY_LENGTH} characters or fewer.` };
  }
  return { value: canonical };
};

// A repository id of a provider, under the rules of a space repository. A
// CodeCommit repository is an ARN and nothing else is; a host-qualified
// `github:` or `gitlab:` id belongs to its matching provider only.
const providerRepository = (provider, value) => {
  const isArn = CODECOMMIT_REPO_ARN_PATTERN.test(value);
  const matchesProvider =
    (provider === 'codecommit') === isArn &&
    (provider === 'gitlab' || !value.startsWith('gitlab:')) &&
    (provider === 'github' || !value.startsWith('github:'));
  if (!isValidRepoPath(value) || !matchesProvider) {
    return { message: `Not a repository id of ${provider}.` };
  }
  return { value };
};

// The checks of one reference. Like the two above, each returns `{ value }`,
// or `{ message }` when the field is refused.

const checkProvider = (raw) => {
  if (isBlank(raw)) return { value: null };
  if (KNOWN_PROVIDERS.includes(raw)) return { value: raw };
  return { message: `Must be one of: ${KNOWN_PROVIDERS.join(', ')}.` };
};

// `provider` is the checked provider, or null for a public URL. No repository
// is `{ value: null }`: that is upstream for AI-DLC itself, and refused by the
// caller for a plugin.
const checkRepository = (raw, provider) => {
  if (isBlank(raw) || (typeof raw === 'string' && !raw.trim())) {
    return provider ? { message: 'A provider needs a repository.' } : { value: null };
  }
  if (typeof raw !== 'string') return { message: 'Must be a string.' };
  if (raw.length > MAX_REPOSITORY_LENGTH) {
    return { message: `Must be ${MAX_REPOSITORY_LENGTH} characters or fewer.` };
  }
  return provider ? providerRepository(provider, raw.trim()) : publicRepositoryUrl(raw.trim());
};

const checkRef = (raw) => {
  if (isBlank(raw)) return { value: '' };
  const ref = typeof raw === 'string' ? raw.trim() : raw;
  if (ref === '' || isSafeRef(ref)) return { value: ref };
  return { message: 'Must be a tag, a branch or a commit, or empty.' };
};

// Normalizes one reference into `{ provider?, repository?, ref }` and adds
// what is wrong with it to `issues`. `at` is the path prefix of the issues.
const normalizeReference = (raw, at, issues, allowedKeys) => {
  const issue = (key, message) => issues.push({ path: `${at}${key}`, message });
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.includes(key)) {
      issue(key, `Unknown key. Allowed: ${allowedKeys.join(', ')}.`);
    }
  }
  // The value of a field, or undefined when the field is refused.
  const checked = (key, { value, message }) => {
    if (message) issue(key, message);
    return value;
  };

  const provider = checked('provider', checkProvider(raw.provider));
  // The repository of a refused provider is not judged: which rules apply to
  // it depends on the provider.
  const repository =
    provider === undefined
      ? undefined
      : checked('repository', checkRepository(raw.repository, provider));
  const ref = checked('ref', checkRef(raw.ref));

  return {
    ...(provider && repository ? { provider } : {}),
    ...(repository ? { repository } : {}),
    ref: ref ?? '',
  };
};

// Two references name the same repository. Provider ids compare without case,
// as the providers do, except CodeCommit, whose names are case-sensitive.
const repositoryKey = ({ provider, repository }) =>
  `${provider ?? ''}\n${provider && provider !== 'codecommit' ? repository.toLowerCase() : repository}`;

const normalizePlugins = (raw, issues) => {
  if (isBlank(raw)) return [];
  if (!Array.isArray(raw)) {
    issues.push({ path: 'plugins', message: 'Must be a list.' });
    return [];
  }
  if (raw.length > MAX_AIDLC_PLUGINS) {
    issues.push({ path: 'plugins', message: `At most ${MAX_AIDLC_PLUGINS} plugins.` });
    return [];
  }
  const seen = new Set();
  return raw.map((entry, index) => {
    const at = `plugins[${index}].`;
    if (!isPlainObject(entry)) {
      issues.push({ path: `plugins[${index}]`, message: 'Must be an object.' });
      return null;
    }
    const before = issues.length;
    const plugin = normalizeReference(entry, at, issues, REFERENCE_KEYS);
    if (!plugin.repository) {
      // Unlike AI-DLC itself, a plugin has no default repository.
      if (issues.length === before) {
        issues.push({ path: `${at}repository`, message: 'A plugin needs a repository.' });
      }
      return null;
    }
    const key = repositoryKey(plugin);
    if (seen.has(key)) {
      issues.push({ path: `${at}repository`, message: 'This repository is already in the list.' });
    }
    seen.add(key);
    return plugin;
  });
};

// Validate + normalize a caller-supplied AI-DLC source. Returns
// `{ valid, issues, value }` like normalizeCliModels. `value` is what is
// stored: `{ provider?, repository?, ref, plugins }`, or `null` when nothing
// is set (null, undefined, or an object that sets nothing), which means
// upstream AI-DLC at its newest stable release tag, without plugins.
export const normalizeAidlcSource = (raw) => {
  if (raw === undefined || raw === null) return { valid: true, issues: [], value: null };
  if (!isPlainObject(raw)) {
    return {
      valid: false,
      issues: [{ path: '', message: 'Must be an object or null.' }],
      value: null,
    };
  }
  const issues = [];
  const source = normalizeReference(raw, '', issues, SOURCE_KEYS);
  const plugins = normalizePlugins(raw.plugins, issues);
  if (issues.length > 0) return { valid: false, issues, value: null };
  const unset = !source.repository && !source.ref && plugins.length === 0;
  return { valid: true, issues, value: unset ? null : { ...source, plugins } };
};

// The setting as the API reports it. The default is filled in, so a reader
// always sees which repository is used. `isDefault` says that neither a
// repository nor a ref is set; the plugins do not count.
export const describeAidlcSource = (value) => ({
  ...(value?.provider ? { provider: value.provider } : {}),
  repository: value?.repository ?? DEFAULT_AIDLC_REPOSITORY,
  ref: value?.ref ?? '',
  isDefault: !value?.repository && !value?.ref,
  plugins: value?.plugins ?? [],
});

// Every repository a source names: AI-DLC's own first, with upstream filled
// in, then the plugins in their order. Each is `{ provider?, repository, ref }`.
// Prepare fetches these, and the credential broker gives a credential for a
// native intent's methodology only for one of them.
export const aidlcSourceRepositories = (value) => {
  const { provider, repository, ref, plugins } = describeAidlcSource(value);
  return [{ ...(provider ? { provider } : {}), repository, ref }, ...plugins];
};

// The field of the source that names each of those repositories, in the same
// order. A save that is refused for one of them says which field it is in.
export const aidlcSourceRepositoryPaths = (value) => [
  'repository',
  ...(value?.plugins ?? []).map((_, index) => `plugins[${index}].repository`),
];
