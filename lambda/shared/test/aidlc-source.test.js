import { describe, it, expect } from 'vitest';
import {
  DEFAULT_AIDLC_REPOSITORY,
  MAX_AIDLC_PLUGINS,
  aidlcSourceRepositories,
  aidlcSourceRepositoryPaths,
  describeAidlcSource,
  normalizeAidlcSource,
} from '../aidlc-source.js';

// Built into the URLs below, so no credential-shaped literal is in this file.
const SECRET = 'hunter2secret';
const ARN = 'arn:aws:codecommit:eu-central-1:123456789012:aidlc-fork';

const valueOf = (raw) => {
  const result = normalizeAidlcSource(raw);
  expect(result.issues).toEqual([]);
  expect(result.valid).toBe(true);
  return result.value;
};

const issuesOf = (raw) => {
  const result = normalizeAidlcSource(raw);
  expect(result.valid).toBe(false);
  expect(result.value).toBeNull();
  return result.issues;
};

describe('normalizeAidlcSource: nothing set', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an empty object', {}],
    ['empty fields', { provider: '', repository: '  ', ref: '', plugins: [] }],
    ['null fields', { provider: null, repository: null, ref: null, plugins: null }],
  ])('reads %s as unset', (_name, raw) => {
    expect(valueOf(raw)).toBeNull();
  });

  it.each([
    ['a string', 'awslabs/aidlc-workflows'],
    ['a list', []],
    ['a number', 1],
  ])('refuses %s', (_name, raw) => {
    expect(issuesOf(raw)).toEqual([{ path: '', message: 'Must be an object or null.' }]);
  });
});

describe('normalizeAidlcSource: the repository', () => {
  it.each([
    ['github', 'acme/aidlc-fork'],
    ['github', 'github:git.example.com/acme/aidlc-fork'],
    ['gitlab', 'acme/platform/aidlc-fork'],
    ['gitlab', 'gitlab:git.example.com/acme/aidlc-fork'],
    ['bitbucket', 'acme/aidlc-fork'],
    ['codecommit', ARN],
  ])('takes a repository id of %s as a space repository has it', (provider, repository) => {
    expect(valueOf({ provider, repository })).toEqual({
      provider,
      repository,
      ref: '',
      plugins: [],
    });
  });

  it.each([
    ['an unknown provider', { provider: 'sourcehut', repository: 'acme/fork' }, 'provider'],
    [
      'a provider with spaces around it',
      { provider: ' github ', repository: 'acme/fork' },
      'provider',
    ],
    ['a provider without a repository', { provider: 'github' }, 'repository'],
    ['a URL beside a provider', { provider: 'github', repository: 'https://github.com/a/b' }],
    ['a bare name', { provider: 'github', repository: 'fork' }],
    ['a path that climbs', { provider: 'github', repository: 'acme/../fork' }],
    ['a shell character', { provider: 'github', repository: 'acme/fork;id' }],
    ['a CodeCommit ARN for GitHub', { provider: 'github', repository: ARN }],
    ['a path for CodeCommit', { provider: 'codecommit', repository: 'acme/fork' }],
    [
      'a host-qualified GitLab id for GitHub',
      { provider: 'github', repository: 'gitlab:git.example.com/acme/fork' },
    ],
    ['a repository that is not a string', { provider: 'github', repository: ['acme/fork'] }],
  ])('refuses %s', (_name, raw, path = 'repository') => {
    const issues = issuesOf(raw);
    expect(issues).toHaveLength(1);
    expect(issues[0].path).toBe(path);
  });

  it.each(['gitlab', 'bitbucket', 'azure-devops', 'codecommit'])(
    'refuses GHES sources and plugins under %s',
    (provider) => {
      const reference = { provider, repository: 'github:git.example.com/acme/fork' };
      expect(issuesOf(reference)).toContainEqual({
        path: 'repository',
        message: `Not a repository id of ${provider}.`,
      });
      expect(issuesOf({ plugins: [reference] })).toContainEqual({
        path: 'plugins[0].repository',
        message: `Not a repository id of ${provider}.`,
      });
    },
  );

  it('does not judge the repository of a refused provider', () => {
    // Which rules apply to the repository depends on the provider.
    for (const repository of [['acme/fork'], 'https://github.com/acme/fork', 'a'.repeat(600)]) {
      expect(issuesOf({ provider: 'sourcehut', repository }).map((issue) => issue.path)).toEqual([
        'provider',
      ]);
    }
  });

  it('takes a public HTTPS URL when no provider is named', () => {
    expect(valueOf({ repository: 'https://github.com/acme/aidlc-fork' })).toEqual({
      repository: 'https://github.com/acme/aidlc-fork',
      ref: '',
      plugins: [],
    });
  });

  it.each([
    ['https://GitHub.com/acme/aidlc-fork/', 'https://github.com/acme/aidlc-fork'],
    ['  https://github.com/acme/aidlc-fork.git  ', 'https://github.com/acme/aidlc-fork.git'],
    ['https://git.example.com:443/acme/fork', 'https://git.example.com/acme/fork'],
    [
      'https://git.example.com:8443/scm/~team/fork.git',
      'https://git.example.com:8443/scm/~team/fork.git',
    ],
    [
      'https://dev.azure.com/acme/platform/_git/aidlc',
      'https://dev.azure.com/acme/platform/_git/aidlc',
    ],
    ['https://git.example.com/aidlc', 'https://git.example.com/aidlc'],
    ['https:github.com/acme/fork', 'https://github.com/acme/fork'],
  ])('stores %s in its canonical form', (repository, stored) => {
    expect(valueOf({ repository }).repository).toBe(stored);
  });

  it.each([
    ['a user name', 'https://someone@github.com/acme/fork'],
    ['a user name and a password', `https://someone:${SECRET}@github.com/acme/fork`],
    ['a token as the user name', `https://ghp_${SECRET}@github.com/acme/fork`],
    ['a token as the password', `https://x-access-token:${SECRET}@github.com/acme/fork`],
  ])('refuses a URL with %s and does not repeat it', (_name, repository) => {
    const issues = issuesOf({ repository });
    expect(issues).toEqual([
      { path: 'repository', message: 'Must not contain a user name, a password or a token.' },
    ]);
    expect(JSON.stringify(issues)).not.toMatch(/hunter2secret|someone/);
  });

  it.each([
    ['plain http', 'http://github.com/acme/fork'],
    ['the git protocol', 'git://github.com/acme/fork.git'],
    ['ssh', 'ssh://git@github.com/acme/fork.git'],
    ['an scp-style address', 'git@github.com:acme/fork.git'],
    ['a local path', 'file:///mnt/aidlc/spaces'],
    ['an owner/name without a provider', 'acme/fork'],
    ['a query', `https://github.com/acme/fork?token=${SECRET}`],
    ['a fragment', 'https://github.com/acme/fork#main'],
    ['a host only', 'https://github.com'],
    ['a host and a slash', 'https://github.com/'],
    ['an empty path segment', 'https://github.com/acme//fork'],
    ['an encoded character', 'https://github.com/acme/my%20fork'],
    ['a shell character', 'https://github.com/acme/fork$(id)'],
    ['a quote', 'https://github.com/acme/fork"'],
    ['a shell character in the host', 'https://$(id).example.com/acme/fork'],
    ['a backtick in the host', 'https://`id`.example.com/acme/fork'],
    ['a host that reads as an option', 'https://-oProxyCommand=id/acme/fork'],
    ['a host that starts with a dash', 'https://-host.example.com/acme/fork'],
    ['a host that starts with a dot', 'https://.example.com/acme/fork'],
    ['an IPv6 literal', 'https://[::1]/acme/fork'],
    ['a port out of range', 'https://github.com:99999/acme/fork'],
    ['a value that is too long', `https://github.com/acme/${'a'.repeat(500)}`],
  ])('refuses %s', (_name, repository) => {
    const issues = issuesOf({ repository });
    expect(issues).toHaveLength(1);
    expect(issues[0].path).toBe('repository');
    expect(issues[0].message).not.toContain('hunter2secret');
  });

  it('takes an internationalised host in its ASCII form', () => {
    expect(valueOf({ repository: 'https://bücher.example/acme/fork' }).repository).toBe(
      'https://xn--bcher-kva.example/acme/fork',
    );
  });

  it('holds the length limit for what is stored, not only for what was sent', () => {
    // 80 labels of one non-ASCII letter are short as typed and more than 500
    // characters in the ASCII form that would be stored.
    const longHost = `https://${'ü.'.repeat(80)}example/acme/fork`;
    expect(longHost.length).toBeLessThan(500);
    expect(issuesOf({ repository: longHost })).toEqual([
      { path: 'repository', message: 'Must be 500 characters or fewer.' },
    ]);
    // Exactly at the limit as typed, two characters over once the slashes
    // the parser adds are counted.
    const noSlashes = `https:github.com/acme/${'a'.repeat(478)}`;
    expect(noSlashes).toHaveLength(500);
    expect(issuesOf({ repository: noSlashes })).toHaveLength(1);
    const atTheLimit = `https://github.com/acme/${'a'.repeat(476)}`;
    expect(atTheLimit).toHaveLength(500);
    expect(valueOf({ repository: atTheLimit }).repository).toBe(atTheLimit);
  });

  it('keeps a climbing path inside the host, as the URL parser resolves it', () => {
    expect(valueOf({ repository: 'https://github.com/acme/../other/fork' }).repository).toBe(
      'https://github.com/other/fork',
    );
  });
});

describe('normalizeAidlcSource: the ref', () => {
  it.each([
    ['a tag', 'v2.11.5'],
    ['a branch', 'feature/house-rules'],
    ['a commit', '61fdb1220c0ffee0000000000000000000000000'],
    ['a short commit', '61fdb122'],
  ])('takes %s', (_name, ref) => {
    expect(valueOf({ repository: 'https://github.com/acme/fork', ref }).ref).toBe(ref);
  });

  it('trims the ref and reads an empty one as the newest stable release tag', () => {
    expect(valueOf({ repository: 'https://github.com/acme/fork', ref: ' v2.11.5 ' }).ref).toBe(
      'v2.11.5',
    );
    expect(valueOf({ repository: 'https://github.com/acme/fork', ref: '   ' }).ref).toBe('');
  });

  it('pins upstream AI-DLC when a ref comes without a repository', () => {
    expect(valueOf({ ref: 'v2.11.3' })).toEqual({ ref: 'v2.11.3', plugins: [] });
  });

  it.each([
    ['an option', '--upload-pack=id'],
    ['a range', 'main..evil'],
    ['a reflog expression', 'main@{1}'],
    ['a space', 'my branch'],
    ['a shell character', 'main;id'],
    ['a value that is too long', 'a'.repeat(201)],
    ['a number', 2],
  ])('refuses %s', (_name, ref) => {
    expect(issuesOf({ repository: 'https://github.com/acme/fork', ref })).toEqual([
      { path: 'ref', message: 'Must be a tag, a branch or a commit, or empty.' },
    ]);
  });
});

describe('normalizeAidlcSource: the plugins', () => {
  it('keeps the plugins in their order, under the rules of the source', () => {
    expect(
      valueOf({
        plugins: [
          { provider: 'gitlab', repository: 'acme/house-rules', ref: 'v1.2.0' },
          { repository: 'https://github.com/acme/base-plugin/' },
          { provider: 'codecommit', repository: ARN, ref: null },
        ],
      }),
    ).toEqual({
      ref: '',
      plugins: [
        { provider: 'gitlab', repository: 'acme/house-rules', ref: 'v1.2.0' },
        { repository: 'https://github.com/acme/base-plugin', ref: '' },
        { provider: 'codecommit', repository: ARN, ref: '' },
      ],
    });
  });

  it('names the plugin and the field of every issue', () => {
    expect(
      issuesOf({
        repository: 'http://github.com/acme/fork',
        plugins: [
          { provider: 'github', repository: 'acme/ok' },
          { repository: `https://someone:${SECRET}@github.com/acme/plugin` },
          { provider: 'github', repository: 'acme/plugin', ref: 'a..b' },
          { ref: 'v1' },
          'acme/plugin',
        ],
      }).map((issue) => issue.path),
    ).toEqual([
      'repository',
      'plugins[1].repository',
      'plugins[2].ref',
      'plugins[3].repository',
      'plugins[4]',
    ]);
  });

  it('refuses a plugin without a repository: a plugin has no default', () => {
    expect(issuesOf({ plugins: [{}] })).toEqual([
      { path: 'plugins[0].repository', message: 'A plugin needs a repository.' },
    ]);
  });

  it('refuses the same repository twice, whatever its ref and its case', () => {
    expect(
      issuesOf({
        plugins: [
          { provider: 'github', repository: 'acme/house-rules', ref: 'v1' },
          { provider: 'github', repository: 'Acme/House-Rules', ref: 'v2' },
        ],
      }),
    ).toEqual([
      { path: 'plugins[1].repository', message: 'This repository is already in the list.' },
    ]);
  });

  it('tells apart the same path on two providers, and CodeCommit names by their case', () => {
    const plugins = [
      { provider: 'github', repository: 'acme/house-rules', ref: '' },
      { provider: 'bitbucket', repository: 'acme/house-rules', ref: '' },
      { provider: 'codecommit', repository: ARN, ref: '' },
      { provider: 'codecommit', repository: ARN.replace('aidlc-fork', 'AIDLC-fork'), ref: '' },
    ];
    expect(valueOf({ plugins }).plugins).toEqual(plugins);
  });

  it(`takes ${MAX_AIDLC_PLUGINS} plugins and refuses one more`, () => {
    const plugins = Array.from({ length: MAX_AIDLC_PLUGINS + 1 }, (_unused, index) => ({
      provider: 'github',
      repository: `acme/plugin-${index}`,
    }));
    expect(valueOf({ plugins: plugins.slice(0, MAX_AIDLC_PLUGINS) }).plugins).toHaveLength(
      MAX_AIDLC_PLUGINS,
    );
    expect(issuesOf({ plugins })).toEqual([
      { path: 'plugins', message: `At most ${MAX_AIDLC_PLUGINS} plugins.` },
    ]);
  });

  it('refuses plugins that are not a list', () => {
    expect(issuesOf({ plugins: { provider: 'github', repository: 'acme/plugin' } })).toEqual([
      { path: 'plugins', message: 'Must be a list.' },
    ]);
  });
});

describe('normalizeAidlcSource: unknown keys', () => {
  it('refuses a key it does not know, so a misspelt field is not saved as the default', () => {
    expect(issuesOf({ repo: 'https://github.com/acme/fork' })).toEqual([
      { path: 'repo', message: 'Unknown key. Allowed: provider, repository, ref, plugins.' },
    ]);
    expect(
      issuesOf({ plugins: [{ repository: 'https://github.com/acme/plugin', plugins: [] }] }),
    ).toEqual([
      { path: 'plugins[0].plugins', message: 'Unknown key. Allowed: provider, repository, ref.' },
    ]);
  });
});

describe('describeAidlcSource', () => {
  it('reports upstream AI-DLC at its newest stable release tag for an unset source', () => {
    expect(describeAidlcSource(null)).toEqual({
      repository: DEFAULT_AIDLC_REPOSITORY,
      ref: '',
      isDefault: true,
      plugins: [],
    });
    expect(DEFAULT_AIDLC_REPOSITORY).toBe('https://github.com/awslabs/aidlc-workflows');
  });

  it('reports what the space set and marks it as not the default', () => {
    const value = valueOf({
      provider: 'github',
      repository: 'acme/aidlc-fork',
      ref: 'v2.11.5',
      plugins: [{ repository: 'https://github.com/acme/plugin' }],
    });
    expect(describeAidlcSource(value)).toEqual({
      provider: 'github',
      repository: 'acme/aidlc-fork',
      ref: 'v2.11.5',
      isDefault: false,
      plugins: [{ repository: 'https://github.com/acme/plugin', ref: '' }],
    });
  });

  it('fills in upstream for a pinned ref and for plugins alone', () => {
    expect(describeAidlcSource(valueOf({ ref: 'v2.11.3' }))).toEqual({
      repository: DEFAULT_AIDLC_REPOSITORY,
      ref: 'v2.11.3',
      isDefault: false,
      plugins: [],
    });
    // The plugins do not count: the source itself is still the default.
    expect(
      describeAidlcSource(valueOf({ plugins: [{ provider: 'github', repository: 'acme/p' }] })),
    ).toEqual({
      repository: DEFAULT_AIDLC_REPOSITORY,
      ref: '',
      isDefault: true,
      plugins: [{ provider: 'github', repository: 'acme/p', ref: '' }],
    });
  });
});

describe('aidlcSourceRepositories', () => {
  it('names upstream AI-DLC alone, with an empty ref, for an unset source', () => {
    expect(aidlcSourceRepositories(null)).toStrictEqual([
      { repository: DEFAULT_AIDLC_REPOSITORY, ref: '' },
    ]);
    expect(aidlcSourceRepositories(undefined)).toStrictEqual(aidlcSourceRepositories(null));
  });

  it('fills in upstream for a pinned ref', () => {
    expect(aidlcSourceRepositories(valueOf({ ref: 'v2.11.3' }))).toStrictEqual([
      { repository: DEFAULT_AIDLC_REPOSITORY, ref: 'v2.11.3' },
    ]);
  });

  it.each([
    ['github', 'acme/aidlc-fork'],
    ['github', 'github:git.example.com/acme/aidlc-fork'],
    ['gitlab', 'gitlab:git.example.com/acme/aidlc-fork'],
    ['codecommit', ARN],
  ])('keeps the provider of a repository of %s', (provider, repository) => {
    expect(
      aidlcSourceRepositories(valueOf({ provider, repository, ref: 'v2.11.5' })),
    ).toStrictEqual([{ provider, repository, ref: 'v2.11.5' }]);
  });

  // The provider is what tells a repository of a connection from a public URL,
  // so an entry for a URL carries no `provider` key at all.
  it('names a public URL without a provider', () => {
    expect(
      aidlcSourceRepositories(valueOf({ repository: 'https://github.com/acme/aidlc-fork' })),
    ).toStrictEqual([{ repository: 'https://github.com/acme/aidlc-fork', ref: '' }]);
  });

  it('names the plugins after AI-DLC itself, in their order', () => {
    const plugins = [
      { provider: 'gitlab', repository: 'acme/house-rules', ref: 'v1.2.0' },
      { repository: 'https://github.com/acme/base-plugin', ref: '' },
      { provider: 'codecommit', repository: ARN, ref: '' },
    ];
    expect(
      aidlcSourceRepositories(
        valueOf({ provider: 'github', repository: 'acme/aidlc-fork', ref: 'main', plugins }),
      ),
    ).toStrictEqual([
      { provider: 'github', repository: 'acme/aidlc-fork', ref: 'main' },
      ...plugins,
    ]);
    // Plugins alone: AI-DLC itself is still upstream, and still first.
    expect(aidlcSourceRepositories(valueOf({ plugins }))).toStrictEqual([
      { repository: DEFAULT_AIDLC_REPOSITORY, ref: '' },
      ...plugins,
    ]);
  });
});

describe('aidlcSourceRepositoryPaths', () => {
  it('names the field of each repository, in the order of aidlcSourceRepositories', () => {
    const value = valueOf({
      plugins: [
        { provider: 'github', repository: 'acme/one' },
        { repository: 'https://x.test/a/b' },
      ],
    });

    expect(aidlcSourceRepositoryPaths(value)).toStrictEqual([
      'repository',
      'plugins[0].repository',
      'plugins[1].repository',
    ]);
    expect(aidlcSourceRepositoryPaths(value)).toHaveLength(aidlcSourceRepositories(value).length);
    expect(aidlcSourceRepositoryPaths(null)).toStrictEqual(['repository']);
  });
});
