import yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';
import {
  bunfigToml,
  gradleInitScript,
  gradlePropertiesLines,
  gradleRepositoriesJson,
  isPlainPath,
  mavenrcLines,
  mavenSettingsXml,
  npmrc,
  packageRegistryFiles,
  pipConf,
  uvToml,
  yarnrcYml,
} from '../package-registry-config.js';

const registry = (fields = {}) => ({
  registryId: 'reg-1',
  name: 'Corp npm',
  family: 'npm',
  url: 'https://nexus.example.com/repository/npm-group',
  mode: 'replace',
  scopes: [],
  auth: { kind: 'token', username: null },
  secret: 'npm-token-value',
  caPem: null,
  ...fields,
});
const scoped = (fields = {}) =>
  registry({
    registryId: 'reg-2',
    name: 'Team npm',
    url: 'https://artifactory.example.com/api/npm/team/',
    mode: 'additional',
    scopes: ['@acme', '@acme-tools'],
    auth: { kind: 'basic', username: 'reader' },
    secret: 'p@ss:w/rd',
    ...fields,
  });
const maven = (fields = {}) =>
  registry({
    registryId: 'reg-3',
    name: 'Corp maven',
    family: 'maven',
    url: 'https://nexus.example.com/repository/maven-public',
    auth: { kind: 'basic', username: 'reader' },
    secret: 'maven-password',
    ...fields,
  });
const python = (fields = {}) =>
  registry({
    registryId: 'reg-4',
    name: 'Corp PyPI',
    family: 'python',
    url: 'https://nexus.example.com/repository/pypi/simple',
    auth: { kind: 'token', username: null },
    secret: 'py tok/&',
    ...fields,
  });

// Every public default a tool would use without a configuration.
const PUBLIC_REGISTRIES =
  /registry\.npmjs\.org|registry\.yarnpkg\.com|repo\.maven\.apache\.org|repo1\.maven\.org|plugins\.gradle\.org|pypi\.org|files\.pythonhosted\.org/;

describe('the files of the npm family', () => {
  it('makes a replace registry the default of npm, pnpm, yarn 1 and bun with its token', () => {
    expect(npmrc([registry()])).toBe(
      [
        '; Written by the platform for this stage. Package registries: "Corp npm"',
        'registry=https://nexus.example.com/repository/npm-group/',
        '//nexus.example.com/repository/npm-group/:_authToken=npm-token-value',
        '',
      ].join('\n'),
    );
  });

  it('adds a scoped registry with basic credentials and leaves the default of the tool', () => {
    const text = npmrc([scoped()]);

    expect(text).toContain('@acme:registry=https://artifactory.example.com/api/npm/team/\n');
    expect(text).toContain('@acme-tools:registry=https://artifactory.example.com/api/npm/team/\n');
    expect(text).toContain('//artifactory.example.com/api/npm/team/:username=reader\n');
    expect(text).toContain(
      `//artifactory.example.com/api/npm/team/:_password=${Buffer.from('p@ss:w/rd').toString('base64')}\n`,
    );
    expect(text).not.toMatch(/^registry=/m);
  });

  it('names the CA bundle and sets no always-auth, which npm 11 warns about', () => {
    const text = npmrc([registry()], { caBundlePath: '/home/node/.aidlc/ca-bundle.pem' });

    expect(text).toContain('cafile=/home/node/.aidlc/ca-bundle.pem\n');
    expect(text).not.toContain('always-auth');
  });

  // How npm reads the value of a line: a quoted value is JSON, then `${NAME}`
  // is replaced unless an odd number of backslashes stands before it
  // (@npmcli/config, env-replace.js).
  const readByNpm = (value, env) =>
    JSON.parse(value).replaceAll(/(?<!\\)(\\*)\$\{([^${}?]+)(\?)?\}/g, (all, escapes, name) =>
      escapes.length % 2
        ? all.slice((escapes.length + 1) / 2)
        : `${escapes.slice(escapes.length / 2)}${env[name] ?? `\${${name}}`}`,
    );

  it.each([
    ['comment characters, quotes and a variable', 'a;b#c${HOME}"d\'e f'],
    ['a variable after a backslash', 'x\\${HOME}y'],
    ['a variable after two backslashes', 'x\\\\${HOME}?${USER?}'],
  ])('writes a token with %s so that npm reads it back unchanged', (_what, secret) => {
    const [, , line] = npmrc([registry({ secret })]).split('\n');
    const value = line.slice(line.indexOf('=') + 1);

    expect(value.startsWith('"')).toBe(true);
    expect(readByNpm(value, { HOME: '/root', USER: 'root' })).toBe(secret);
  });

  it('gives yarn 2 and later the default server, the scopes and the CA file', () => {
    const text = yarnrcYml([registry(), scoped()], { caBundlePath: '/home/node/ca.pem' });

    expect(yaml.load(text)).toEqual({
      npmRegistryServer: 'https://nexus.example.com/repository/npm-group/',
      npmScopes: {
        acme: { npmRegistryServer: 'https://artifactory.example.com/api/npm/team/' },
        'acme-tools': { npmRegistryServer: 'https://artifactory.example.com/api/npm/team/' },
      },
      npmRegistries: {
        'https://nexus.example.com/repository/npm-group': {
          npmAlwaysAuth: true,
          npmAuthToken: 'npm-token-value',
        },
        'https://artifactory.example.com/api/npm/team': {
          npmAlwaysAuth: true,
          npmAuthIdent: 'reader:p@ss:w/rd',
        },
      },
      httpsCaFilePath: '/home/node/ca.pem',
    });
    expect(text).not.toContain('unsafeHttpWhitelist');
  });

  describe('the credentials yarn 2 and later sends', () => {
    // How yarn chooses the credentials of a request (its getAuthConfiguration):
    // the settings of the scope when they hold credentials, else the settings
    // of the registry the request goes to, else the top level of the file.
    const sentByYarn = (text, { to, scope = null }) => {
      const config = yaml.load(text);
      const ofScope = scope ? config.npmScopes?.[scope] : null;
      const source =
        ofScope?.npmAuthToken || ofScope?.npmAuthIdent
          ? ofScope
          : (config.npmRegistries?.[to.replace(/\/$/, '')] ?? config);
      return source.npmAuthToken ?? source.npmAuthIdent ?? null;
    };
    const OTHER = 'https://registry.other.example/';

    it('go to the registry they belong to', () => {
      const text = yarnrcYml([registry(), scoped()]);

      expect(sentByYarn(text, { to: 'https://nexus.example.com/repository/npm-group/' })).toBe(
        'npm-token-value',
      );
      expect(
        sentByYarn(text, { to: 'https://artifactory.example.com/api/npm/team/', scope: 'acme' }),
      ).toBe('reader:p@ss:w/rd');
    });

    it.each([
      ['a token', registry()],
      ['a user name and a password', registry({ auth: { kind: 'basic', username: 'reader' } })],
    ])('do not go to a registry that the repository names, with %s', (_what, definition) => {
      const text = yarnrcYml([definition]);

      expect(sentByYarn(text, { to: OTHER })).toBeNull();
      expect(Object.keys(yaml.load(text))).toEqual(['npmRegistryServer', 'npmRegistries']);
    });

    it('of the replace registry do not go to an additional registry without authentication', () => {
      const open = scoped({ auth: { kind: 'none', username: null }, secret: null });
      const text = yarnrcYml([registry(), open]);

      expect(sentByYarn(text, { to: open.url, scope: 'acme' })).toBeNull();
      expect(yaml.load(text).npmRegistries).toEqual({
        'https://nexus.example.com/repository/npm-group': {
          npmAlwaysAuth: true,
          npmAuthToken: 'npm-token-value',
        },
      });
    });

    it('of an additional registry do not go to a registry that the repository names for its scope', () => {
      const text = yarnrcYml([scoped()]);

      expect(sentByYarn(text, { to: OTHER, scope: 'acme' })).toBeNull();
      expect(yaml.load(text).npmScopes.acme).toEqual({
        npmRegistryServer: 'https://artifactory.example.com/api/npm/team/',
      });
    });

    it('are not written at all for registries without authentication', () => {
      const text = yarnrcYml([
        registry({ auth: { kind: 'none', username: null }, secret: null }),
        scoped({ auth: { kind: 'none', username: null }, secret: null }),
      ]);

      expect(text).not.toMatch(/npmRegistries|npmAuth|npmAlwaysAuth/);
    });
  });

  it.each([
    [
      'a replace registry',
      [registry({ url: 'http://nexus.internal:8081/npm', auth: { kind: 'none' }, secret: null })],
      ['nexus.internal'],
    ],
    [
      'an additional registry alone',
      [scoped({ url: 'http://team.internal:8081/npm/' })],
      ['team.internal'],
    ],
    [
      'a replace registry on https and an additional registry on http',
      [registry(), scoped({ url: 'http://team.internal/npm/' })],
      ['team.internal'],
    ],
    [
      'two registries on http on one host',
      [
        registry({ url: 'http://nexus.internal:8081/npm' }),
        scoped({ url: 'http://nexus.internal:8081/team/' }),
      ],
      ['nexus.internal'],
    ],
  ])('lets yarn 2 use %s on http by naming its host', (_what, definitions, hosts) => {
    expect(yaml.load(yarnrcYml(definitions)).unsafeHttpWhitelist).toEqual(hosts);
  });

  it('gives bun the default registry and the scopes in its own file', () => {
    const text = bunfigToml([registry(), scoped()], { caBundlePath: '/home/node/ca.pem' });

    expect(text).toContain(
      'registry = { url = "https://nexus.example.com/repository/npm-group/", token = "npm-token-value" }',
    );
    expect(text).toContain('cafile = "/home/node/ca.pem"');
    expect(text).toContain(
      '"@acme" = { url = "https://artifactory.example.com/api/npm/team/", username = "reader", password = "p@ss:w/rd" }',
    );
  });
});

describe('the files of the Maven family', () => {
  it('mirrors Maven Central only for a replace registry and gives the server its credentials', () => {
    const text = mavenSettingsXml([maven()]);

    expect(text).toContain('<mirrorOf>central</mirrorOf>');
    expect(text).toContain('<url>https://nexus.example.com/repository/maven-public/</url>');
    expect(text).toContain(
      [
        '    <server>',
        '      <id>aidlc-reg-3</id>',
        '      <username>reader</username>',
        '      <password>maven-password</password>',
        '    </server>',
      ].join('\n'),
    );
    expect(text).not.toContain('<profiles>');
  });

  it('adds an additional registry as a repository for dependencies and plugins', () => {
    const text = mavenSettingsXml([
      maven({ mode: 'additional', auth: { kind: 'token', username: null }, secret: 'tok<&>"' }),
    ]);

    expect(text).not.toContain('<mirrors>');
    expect(text).toMatch(/<repository>\s*<id>aidlc-reg-3<\/id>/);
    expect(text).toMatch(/<pluginRepository>\s*<id>aidlc-reg-3<\/id>/);
    expect(text).toContain('<activeProfile>aidlc-package-registries</activeProfile>');
    expect(text).toContain('<name>Authorization</name>');
    expect(text).toContain('<value>Bearer tok&lt;&amp;&gt;&quot;</value>');
  });

  it('names an additional repository on http in a mirror of its own, past the http blocker', () => {
    const text = mavenSettingsXml([
      maven({
        mode: 'additional',
        url: 'http://nexus.internal:8081/maven',
        auth: { kind: 'none' },
        secret: null,
      }),
    ]);

    expect(text).toContain(
      [
        '    <mirror>',
        '      <id>aidlc-reg-3</id>',
        '      <mirrorOf>aidlc-reg-3</mirrorOf>',
        '      <url>http://nexus.internal:8081/maven/</url>',
        '    </mirror>',
      ].join('\n'),
    );
    expect(text).not.toContain('<servers>');
  });

  it('keeps the Gradle repositories as data, with no secret in the script', () => {
    const registries = [
      maven(),
      maven({
        registryId: 'reg-5',
        name: 'Team maven',
        mode: 'additional',
        url: 'http://nexus.internal:8081/maven',
        auth: { kind: 'token', username: null },
        secret: "to'ken",
      }),
    ];

    expect(JSON.parse(gradleRepositoriesJson(registries))).toEqual({
      keepPluginPortal: false,
      repositories: [
        {
          name: 'aidlc-reg-3',
          url: 'https://nexus.example.com/repository/maven-public/',
          insecure: false,
          username: 'reader',
          password: 'maven-password',
          token: null,
        },
        {
          name: 'aidlc-reg-5',
          url: 'http://nexus.internal:8081/maven/',
          insecure: true,
          username: null,
          password: null,
          token: "to'ken",
        },
      ],
    });
    const script = gradleInitScript(registries, { dataPath: "/home/o'neil/data.json" });
    expect(script).toContain("new File('/home/o\\'neil/data.json')");
    expect(script).not.toContain('maven-password');
    expect(script).not.toContain("to'ken");
    // Only where the build declares no repository of its own.
    expect(script).toContain('if (pluginRepositories.isEmpty())');
    expect(script).toContain('if (dependencyRepositories.isEmpty())');
  });

  it('keeps the plugin portal for a build when no registry replaces the default', () => {
    expect(JSON.parse(gradleRepositoriesJson([maven({ mode: 'additional' })]))).toMatchObject({
      keepPluginPortal: true,
    });
  });

  it('names the trust store for Maven and for Gradle', () => {
    const trustStorePath = '/home/node/.aidlc-package-registries/java-truststore';

    expect(mavenrcLines({ trustStorePath })).toContain(
      `MAVEN_OPTS="$MAVEN_OPTS -Djavax.net.ssl.trustStore=${trustStorePath} -Djavax.net.ssl.trustStorePassword=changeit"`,
    );
    expect(gradlePropertiesLines({ trustStorePath })).toContain(
      `systemProp.javax.net.ssl.trustStore=${trustStorePath}\n`,
    );
    expect(isPlainPath(trustStorePath)).toBe(true);
    expect(isPlainPath('/home/a b/store')).toBe(false);
    expect(isPlainPath('/home/$(id)/store')).toBe(false);
  });
});

describe('the files of the Python family', () => {
  it('makes a replace index the only index of pip, a token as the password of __token__', () => {
    expect(pipConf([python()], { caBundlePath: '/home/node/ca.pem' })).toBe(
      [
        '# Written by the platform for this stage. Package registries: "Corp PyPI"',
        '[global]',
        'index-url = https://__token__:py%20tok%2F%26@nexus.example.com/repository/pypi/simple/',
        'cert = /home/node/ca.pem',
        '',
      ].join('\n'),
    );
  });

  it('adds an additional index on http as an extra index of a trusted host', () => {
    const text = pipConf([
      python({
        mode: 'additional',
        url: 'http://devpi.internal:3141/root/dev/+simple',
        auth: { kind: 'basic', username: 'build user' },
        secret: 'p@ss',
      }),
    ]);

    expect(text).toContain(
      'extra-index-url =\n    http://build%20user:p%40ss@devpi.internal:3141/root/dev/+simple/',
    );
    expect(text).toContain('trusted-host =\n    devpi.internal:3141');
    expect(text).not.toContain('index-url = ');
  });

  it('gives uv the replace index as its default and an additional index before it', () => {
    const text = uvToml([
      python(),
      python({
        registryId: 'reg-6',
        name: 'Team PyPI',
        mode: 'additional',
        url: 'https://devpi.example.com/team/simple/',
        auth: { kind: 'none' },
        secret: null,
      }),
    ]);

    expect(text).toBe(
      [
        '# Written by the platform for this stage. Package registries: "Corp PyPI", "Team PyPI"',
        '',
        '[[index]]',
        'name = "aidlc-reg-6"',
        'url = "https://devpi.example.com/team/simple/"',
        '',
        '[[index]]',
        'name = "aidlc-reg-4"',
        'url = "https://__token__:py%20tok%2F%26@nexus.example.com/repository/pypi/simple/"',
        'default = true',
        '',
      ].join('\n'),
    );
  });
});

describe('packageRegistryFiles', () => {
  const home = '/home/node';

  it('writes the files of the selected families only, all under the home directory', () => {
    const files = packageRegistryFiles({ registries: [registry()], home });

    expect(files.map((file) => file.path)).toEqual([
      '/home/node/.npmrc',
      '/home/node/.yarnrc.yml',
      '/home/node/.bunfig.toml',
    ]);
    expect(files.every((file) => file.append === false)).toBe(true);
  });

  it('writes every tool of all three families, and the trust store lines only with a store', () => {
    const registries = [python(), maven(), registry()];
    const paths = (options = {}) =>
      packageRegistryFiles({ registries, home, ...options }).map((file) => file.path);

    expect(paths()).toEqual([
      '/home/node/.npmrc',
      '/home/node/.yarnrc.yml',
      '/home/node/.bunfig.toml',
      '/home/node/.m2/settings.xml',
      '/home/node/.aidlc-package-registries/gradle-repositories.json',
      '/home/node/.gradle/init.d/aidlc-package-registries.init.gradle',
      '/home/node/.config/pip/pip.conf',
      '/home/node/.config/uv/uv.toml',
    ]);
    const withStore = packageRegistryFiles({
      registries,
      home,
      trustStorePath: '/home/node/.aidlc-package-registries/java-truststore',
    });
    expect(withStore.filter((file) => file.append).map((file) => file.path)).toEqual([
      '/home/node/.mavenrc',
      '/home/node/.gradle/gradle.properties',
    ]);
  });

  it('names no public registry and no fallback in the files of replace registries', () => {
    const files = packageRegistryFiles({
      registries: [registry(), maven(), python()],
      home,
      caBundlePath: '/home/node/.aidlc-package-registries/ca-bundle.pem',
      trustStorePath: '/home/node/.aidlc-package-registries/java-truststore',
    });

    for (const file of files) {
      expect(file.content, file.path).not.toMatch(PUBLIC_REGISTRIES);
      expect(file.content, file.path).not.toMatch(/mavenCentral\(\)|extra-index-url/);
    }
    expect(JSON.parse(files.find((file) => file.path.endsWith('.json')).content)).toMatchObject({
      keepPluginPortal: false,
    });
  });

  it('writes nothing for an empty list', () => {
    expect(packageRegistryFiles({ registries: [], home })).toEqual([]);
  });

  it.each([
    ['a secret with a line break', { secret: 'token\nregistry=https://evil.example/' }],
    ['a user name with a line break', { auth: { kind: 'basic', username: 'a\rb' } }],
    ['a URL that is none', { url: 'not a url' }],
    ['a URL with credentials in it', { url: 'https://user:pw@nexus.example.com/npm' }],
    ['a URL of another scheme', { url: 'file:///etc/passwd' }],
    ['a token registry without a token', { secret: null }],
    ['a basic registry without a user', { auth: { kind: 'basic', username: null } }],
  ])('refuses %s with the name of the registry and writes no file', (_what, fields) => {
    let thrown = null;
    try {
      packageRegistryFiles({ registries: [registry(fields)], home });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({
      code: 'PACKAGE_REGISTRY_CONFIG_INVALID',
      registries: ['Corp npm'],
    });
    expect(thrown.message).toContain('"Corp npm"');
    expect(thrown.message).not.toContain('evil.example');
  });
});
