// The user-level configuration files that point the package tools of a stage
// at the package registries of its intent. Pure: definitions and paths in,
// file contents out. Nothing here reads or writes a file.
//
// Every default goes into a file under the home directory of the account that
// runs the agent, never into the checkout and never into an environment
// variable that would outrank a file of the repository. So a registry setting
// in the repository is used as the tool says.
//
//   npm family     ~/.npmrc (npm, npx, pnpm, yarn 1, bun), ~/.yarnrc.yml
//                  (yarn 2 and later), ~/.bunfig.toml (bun, bunx)
//   Maven family   ~/.m2/settings.xml (Maven), an init script in
//                  ~/.gradle/init.d/ with its data file (Gradle)
//   Python family  ~/.config/pip/pip.conf (pip), ~/.config/uv/uv.toml (uv)
//
// A `replace` definition is the default of its family and the files name no
// public registry beside it. An `additional` definition is one more registry
// and leaves the default of the tool in place.

import path from 'node:path';
import { PYTHON_TOKEN_USERNAME } from '../shared/package-registries.js';

/** The directory under the home directory that holds the platform's own files. */
export const SUPPORT_DIRECTORY = '.aidlc-package-registries';
export const CA_BUNDLE_FILE = 'ca-bundle.pem';
export const CA_EXTRA_FILE = 'ca-extra.pem';
export const TRUST_STORE_FILE = 'java-truststore';
export const GRADLE_DATA_FILE = 'gradle-repositories.json';
// The password every JDK ships its own `cacerts` with. It protects nothing:
// the trust store holds public certificates only.
export const TRUST_STORE_PASSWORD = 'changeit';

const HEADER = 'Written by the platform for this stage. Package registries:';
const FAMILY_ORDER = ['npm', 'maven', 'python'];

const invalid = (registry, what) =>
  Object.assign(new Error(`The package registry "${registry.name}" has ${what}`), {
    code: 'PACKAGE_REGISTRY_CONFIG_INVALID',
    registries: [registry.name],
  });

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

// A value with a line break could add a line of its own to a file. The admin
// API refuses such values; a definition that still carries one is not written.
const checked = (registry) => {
  const { url, auth = {}, secret } = registry;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw invalid(registry, 'no valid URL');
  }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw invalid(registry, 'no valid URL');
  }
  for (const value of [url, auth.username, secret, ...(registry.scopes ?? [])]) {
    if (value != null && (typeof value !== 'string' || CONTROL.test(value))) {
      throw invalid(registry, 'a value that cannot be written to a configuration file');
    }
  }
  if (auth.kind === 'basic' && (!auth.username || typeof secret !== 'string')) {
    throw invalid(registry, 'no user name or no password');
  }
  if (auth.kind === 'token' && (typeof secret !== 'string' || secret === '')) {
    throw invalid(registry, 'no access token');
  }
  return registry;
};

const withSlash = (url) => (url.endsWith('/') ? url : `${url}/`);
const names = (registries) => registries.map((registry) => `"${registry.name}"`).join(', ');
const comment = (prefix, registries) =>
  `${prefix} ${HEADER} ${names(registries).replaceAll(/[\r\n]/g, ' ')}`;
const byMode = (registries) => ({
  replace: registries.find((registry) => registry.mode === 'replace') ?? null,
  additional: registries.filter((registry) => registry.mode !== 'replace'),
});
/** The id a registry has in the files of Maven, Gradle and uv. */
export const registryConfigId = (registry) => `aidlc-${registry.registryId}`;

// ── npm family ──────────────────────────────────────────────────────────────

// `//host/path/`: the form under which npm keeps the settings of one registry.
const nerfDart = (url) => {
  const parsed = new URL(withSlash(url));
  return `//${parsed.host}${parsed.pathname}`;
};

// npm reads `;` and `#` as the start of a comment and `${NAME}` as a variable
// of the environment. A value with other characters than the plain ones is
// written as a quoted string, and a `${NAME}` in it gains the backslashes
// with which npm, pnpm and bun keep it as it is. (yarn 1 keeps the backslash
// too: it cannot be given a secret that holds `${NAME}`.)
const NPMRC_PLAIN = /^[A-Za-z0-9._~+/=:@-]+$/;
const NPMRC_VARIABLE = /(\\*)\$\{[^${}?]+\??\}/g;
const npmrcValue = (value) =>
  NPMRC_PLAIN.test(value)
    ? value
    : JSON.stringify(
        value.replaceAll(
          NPMRC_VARIABLE,
          (variable, escapes) => `${'\\'.repeat(escapes.length + 1)}${variable}`,
        ),
      );

const npmrcAuth = (registry) => {
  const key = nerfDart(registry.url);
  if (registry.auth?.kind === 'token') return [`${key}:_authToken=${npmrcValue(registry.secret)}`];
  if (registry.auth?.kind === 'basic') {
    return [
      `${key}:username=${npmrcValue(registry.auth.username)}`,
      `${key}:_password=${Buffer.from(registry.secret, 'utf8').toString('base64')}`,
    ];
  }
  return [];
};

export const npmrc = (registries, { caBundlePath = null } = {}) => {
  const { replace, additional } = byMode(registries);
  const lines = [comment(';', registries)];
  if (replace) lines.push(`registry=${withSlash(replace.url)}`, ...npmrcAuth(replace));
  for (const registry of additional) {
    for (const scope of registry.scopes ?? []) {
      lines.push(`${scope}:registry=${withSlash(registry.url)}`);
    }
    lines.push(...npmrcAuth(registry));
  }
  if (caBundlePath) lines.push(`cafile=${npmrcValue(caBundlePath)}`);
  return `${lines.join('\n')}\n`;
};

// A JSON string is a YAML double-quoted scalar.
const yamlString = (value) => JSON.stringify(value);

const yarnAuth = (registry) => {
  if (registry.auth?.kind === 'token') {
    return ['    npmAlwaysAuth: true', `    npmAuthToken: ${yamlString(registry.secret)}`];
  }
  if (registry.auth?.kind === 'basic') {
    return [
      '    npmAlwaysAuth: true',
      `    npmAuthIdent: ${yamlString(`${registry.auth.username}:${registry.secret}`)}`,
    ];
  }
  return [];
};

// The key under which yarn looks up the settings of one registry: its URL
// without the last slash.
const yarnRegistryKey = (url) => withSlash(url).slice(0, -1);

// yarn sends the credentials at the top level of the file, and those of a
// scope, to whatever registry a request goes to: one that a file of the
// repository names for the default or for the scope, or one of another
// definition. Credentials are therefore written under `npmRegistries` only,
// where they belong to the URL of their own registry.
export const yarnrcYml = (registries, { caBundlePath = null } = {}) => {
  const { replace, additional } = byMode(registries);
  const lines = [comment('#', registries)];
  if (replace) lines.push(`npmRegistryServer: ${yamlString(withSlash(replace.url))}`);
  const scopes = additional.flatMap((registry) =>
    (registry.scopes ?? []).flatMap((scope) => [
      `  ${yamlString(scope.replace(/^@/, ''))}:`,
      `    npmRegistryServer: ${yamlString(withSlash(registry.url))}`,
    ]),
  );
  if (scopes.length > 0) lines.push('npmScopes:', ...scopes);
  const credentials = new Map();
  for (const registry of registries) {
    const key = yarnRegistryKey(registry.url);
    const auth = yarnAuth(registry);
    if (auth.length > 0 && !credentials.has(key)) credentials.set(key, auth);
  }
  if (credentials.size > 0) {
    lines.push('npmRegistries:');
    for (const [key, auth] of credentials) lines.push(`  ${yamlString(key)}:`, ...auth);
  }
  // yarn refuses a registry on http whose host is not named here, in either mode.
  const httpHosts = [
    ...new Set(
      registries
        .filter((registry) => registry.url.startsWith('http:'))
        .map((registry) => new URL(registry.url).hostname),
    ),
  ];
  if (httpHosts.length > 0) {
    lines.push('unsafeHttpWhitelist:', ...httpHosts.map((host) => `  - ${yamlString(host)}`));
  }
  if (caBundlePath) lines.push(`httpsCaFilePath: ${yamlString(caBundlePath)}`);
  return `${lines.join('\n')}\n`;
};

// TOML basic string: the escapes of JSON, and DEL as an escape too.
const tomlString = (value) => JSON.stringify(value).replaceAll('\u007f', '\\u007F');

const bunRegistry = (registry) => {
  const fields = [`url = ${tomlString(withSlash(registry.url))}`];
  if (registry.auth?.kind === 'token') fields.push(`token = ${tomlString(registry.secret)}`);
  if (registry.auth?.kind === 'basic') {
    fields.push(
      `username = ${tomlString(registry.auth.username)}`,
      `password = ${tomlString(registry.secret)}`,
    );
  }
  return `{ ${fields.join(', ')} }`;
};

export const bunfigToml = (registries, { caBundlePath = null } = {}) => {
  const { replace, additional } = byMode(registries);
  const lines = [comment('#', registries), '[install]'];
  if (replace) lines.push(`registry = ${bunRegistry(replace)}`);
  if (caBundlePath) lines.push(`cafile = ${tomlString(caBundlePath)}`);
  if (additional.length > 0) {
    lines.push('', '[install.scopes]');
    for (const registry of additional) {
      for (const scope of registry.scopes ?? []) {
        lines.push(`${tomlString(scope)} = ${bunRegistry(registry)}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
};

// ── Maven family ────────────────────────────────────────────────────────────

const xml = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');

const mavenServer = (registry) => {
  const id = registryConfigId(registry);
  if (registry.auth?.kind === 'basic') {
    return [
      '    <server>',
      `      <id>${id}</id>`,
      `      <username>${xml(registry.auth.username)}</username>`,
      `      <password>${xml(registry.secret)}</password>`,
      '    </server>',
    ];
  }
  if (registry.auth?.kind === 'token') {
    return [
      '    <server>',
      `      <id>${id}</id>`,
      '      <configuration>',
      '        <httpHeaders>',
      '          <property>',
      '            <name>Authorization</name>',
      `            <value>Bearer ${xml(registry.secret)}</value>`,
      '          </property>',
      '        </httpHeaders>',
      '      </configuration>',
      '    </server>',
    ];
  }
  return [];
};

const mavenMirror = (registry, mirrorOf) => [
  '    <mirror>',
  `      <id>${registryConfigId(registry)}</id>`,
  `      <mirrorOf>${mirrorOf}</mirrorOf>`,
  `      <url>${xml(withSlash(registry.url))}</url>`,
  '    </mirror>',
];

const mavenRepository = (registry, tag) => [
  `        <${tag}>`,
  `          <id>${registryConfigId(registry)}</id>`,
  `          <url>${xml(withSlash(registry.url))}</url>`,
  '          <releases><enabled>true</enabled></releases>',
  '          <snapshots><enabled>true</enabled></snapshots>',
  `        </${tag}>`,
];

export const MAVEN_PROFILE_ID = 'aidlc-package-registries';

/**
 * `replace`: a mirror of Maven Central only, so a repository that a `pom.xml`
 * or an `additional` definition declares is still reached as declared.
 * `additional`: one more repository, for dependencies and for plugins.
 */
export const mavenSettingsXml = (registries) => {
  const { replace, additional } = byMode(registries);
  const servers = registries.flatMap(mavenServer);
  const mirrors = [
    ...(replace ? mavenMirror(replace, 'central') : []),
    // Maven refuses a repository on http:// through a mirror of its own that
    // matches every such repository. A mirror named for exactly this
    // repository is chosen before that one.
    ...additional
      .filter((registry) => registry.url.startsWith('http:'))
      .flatMap((registry) => mavenMirror(registry, registryConfigId(registry))),
  ];
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<!-- ${xml(`${HEADER} ${names(registries)}`).replaceAll('--', '- -')} -->`,
    '<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0">',
  ];
  if (servers.length > 0) lines.push('  <servers>', ...servers, '  </servers>');
  if (mirrors.length > 0) lines.push('  <mirrors>', ...mirrors, '  </mirrors>');
  if (additional.length > 0) {
    lines.push(
      '  <profiles>',
      '    <profile>',
      `      <id>${MAVEN_PROFILE_ID}</id>`,
      '      <repositories>',
      ...additional.flatMap((registry) => mavenRepository(registry, 'repository')),
      '      </repositories>',
      '      <pluginRepositories>',
      ...additional.flatMap((registry) => mavenRepository(registry, 'pluginRepository')),
      '      </pluginRepositories>',
      '    </profile>',
      '  </profiles>',
      '  <activeProfiles>',
      `    <activeProfile>${MAVEN_PROFILE_ID}</activeProfile>`,
      '  </activeProfiles>',
    );
  }
  lines.push('</settings>');
  return `${lines.join('\n')}\n`;
};

/** The repositories of the Gradle init script, kept as data beside it. */
export const gradleRepositoriesJson = (registries) => {
  const { replace, additional } = byMode(registries);
  return `${JSON.stringify(
    {
      // With a `replace` definition a build that declares no plugin repository
      // gets no public one from the platform.
      keepPluginPortal: !replace,
      repositories: [...(replace ? [replace] : []), ...additional].map((registry) => ({
        name: registryConfigId(registry),
        url: withSlash(registry.url),
        insecure: registry.url.startsWith('http:'),
        username: registry.auth?.kind === 'basic' ? registry.auth.username : null,
        password: registry.auth?.kind === 'basic' ? registry.secret : null,
        token: registry.auth?.kind === 'token' ? registry.secret : null,
      })),
    },
    null,
    2,
  )}\n`;
};

const groovyString = (value) => `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

/**
 * Adds the repositories only where the build declares none: Gradle then uses
 * what `settings.gradle` or a project declares as written (the repositories of
 * the settings are the default mode `PREFER_PROJECT`). Gradle 6.8 or later.
 */
export const gradleInitScript = (registries, { dataPath }) =>
  [
    comment('//', registries),
    'import groovy.json.JsonSlurper',
    'import org.gradle.api.credentials.HttpHeaderCredentials',
    'import org.gradle.authentication.http.HttpHeaderAuthentication',
    'import org.gradle.util.GradleVersion',
    '',
    `def aidlcRegistries = new JsonSlurper().parse(new File(${groovyString(dataPath)}))`,
    'def aidlcAddRepositories = { handler ->',
    '  aidlcRegistries.repositories.each { entry ->',
    '    handler.maven { repository ->',
    '      repository.name = entry.name',
    '      repository.url = new URI(entry.url)',
    '      if (entry.insecure) repository.allowInsecureProtocol = true',
    '      if (entry.username != null) {',
    '        repository.credentials { login ->',
    '          login.username = entry.username',
    '          login.password = entry.password',
    '        }',
    '      } else if (entry.token != null) {',
    '        repository.credentials(HttpHeaderCredentials) { header ->',
    "          header.name = 'Authorization'",
    "          header.value = 'Bearer ' + entry.token",
    '        }',
    '        repository.authentication { schemes ->',
    "          schemes.create('header', HttpHeaderAuthentication)",
    '        }',
    '      }',
    '    }',
    '  }',
    '}',
    '',
    "if (GradleVersion.current() >= GradleVersion.version('6.8')) {",
    '  settingsEvaluated { settings ->',
    '    def pluginRepositories = settings.pluginManagement.repositories',
    '    if (pluginRepositories.isEmpty()) {',
    '      aidlcAddRepositories(pluginRepositories)',
    '      if (aidlcRegistries.keepPluginPortal) pluginRepositories.gradlePluginPortal()',
    '    }',
    '    def dependencyRepositories = settings.dependencyResolutionManagement.repositories',
    '    if (dependencyRepositories.isEmpty()) aidlcAddRepositories(dependencyRepositories)',
    '  }',
    '}',
    '',
  ].join('\n');

// MAVEN_OPTS is split at white space, and ~/.mavenrc is a shell file.
const SHELL_PLAIN = /^[A-Za-z0-9_./-]+$/;
export const isPlainPath = (value) => SHELL_PLAIN.test(value);

/** Appended to ~/.mavenrc: the trust store for the JVM that runs Maven. */
export const mavenrcLines = ({ trustStorePath }) =>
  [
    `# ${HEADER} trust store with the CA certificates of the registries`,
    `MAVEN_OPTS="$MAVEN_OPTS -Djavax.net.ssl.trustStore=${trustStorePath} -Djavax.net.ssl.trustStorePassword=${TRUST_STORE_PASSWORD}"`,
    '',
  ].join('\n');

/** Appended to ~/.gradle/gradle.properties: the trust store for Gradle. */
export const gradlePropertiesLines = ({ trustStorePath }) =>
  [
    `# ${HEADER} trust store with the CA certificates of the registries`,
    `systemProp.javax.net.ssl.trustStore=${trustStorePath.replaceAll('\\', '\\\\')}`,
    `systemProp.javax.net.ssl.trustStorePassword=${TRUST_STORE_PASSWORD}`,
    '',
  ].join('\n');

// ── Python family ───────────────────────────────────────────────────────────

const userinfo = (value) =>
  encodeURIComponent(value).replaceAll(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

// pip and uv send a user name and a password only. An access token is the
// password of the user `__token__`, as in the connection test.
const pythonIndexUrl = (registry) => {
  const parsed = new URL(withSlash(registry.url));
  const kind = registry.auth?.kind;
  if (kind !== 'basic' && kind !== 'token') return parsed.href;
  const user = kind === 'basic' ? registry.auth.username : PYTHON_TOKEN_USERNAME;
  return `${parsed.protocol}//${userinfo(user)}:${userinfo(registry.secret)}@${parsed.host}${parsed.pathname}`;
};

export const pipConf = (registries, { caBundlePath = null } = {}) => {
  const { replace, additional } = byMode(registries);
  const lines = [comment('#', registries), '[global]'];
  if (replace) lines.push(`index-url = ${pythonIndexUrl(replace)}`);
  if (additional.length > 0) {
    lines.push('extra-index-url =', ...additional.map((entry) => `    ${pythonIndexUrl(entry)}`));
  }
  // pip uses an index on http:// only when its host is named as trusted.
  const insecure = [
    ...new Set(
      registries
        .filter((registry) => registry.url.startsWith('http:'))
        .map((registry) => new URL(registry.url).host),
    ),
  ];
  if (insecure.length > 0) {
    lines.push('trusted-host =', ...insecure.map((host) => `    ${host}`));
  }
  if (caBundlePath) lines.push(`cert = ${caBundlePath}`);
  return `${lines.join('\n')}\n`;
};

export const uvToml = (registries) => {
  const { replace, additional } = byMode(registries);
  const lines = [comment('#', registries)];
  for (const registry of [...additional, ...(replace ? [replace] : [])]) {
    lines.push(
      '',
      '[[index]]',
      `name = ${tomlString(registryConfigId(registry))}`,
      `url = ${tomlString(pythonIndexUrl(registry))}`,
      ...(registry === replace ? ['default = true'] : []),
    );
  }
  return `${lines.join('\n')}\n`;
};

// ── All files of a stage ────────────────────────────────────────────────────

const file = (family, target, content, append = false) => ({
  path: target,
  content,
  family,
  append,
});

/**
 * The files of every selected family. `home` is the home directory of the
 * account that runs the agent; `caBundlePath` names the bundle with the CA
 * certificates when a definition carries one; `trustStorePath` names the Java
 * trust store when one was built.
 *
 * Returns `[{ path, content, family, append }]` with absolute paths. A file
 * with `append: true` keeps what the image already holds and gains the lines;
 * every other file takes the place of the file the image holds.
 */
export const packageRegistryFiles = ({
  registries = [],
  home,
  caBundlePath = null,
  trustStorePath = null,
}) => {
  const families = Object.groupBy(registries.map(checked), (registry) => registry.family);
  const at = (...parts) => path.join(home, ...parts);
  const files = [];
  for (const family of FAMILY_ORDER) {
    const selected = families[family];
    if (!selected?.length) continue;
    if (family === 'npm') {
      files.push(
        file(family, at('.npmrc'), npmrc(selected, { caBundlePath })),
        file(family, at('.yarnrc.yml'), yarnrcYml(selected, { caBundlePath })),
        file(family, at('.bunfig.toml'), bunfigToml(selected, { caBundlePath })),
      );
    } else if (family === 'maven') {
      const dataPath = at(SUPPORT_DIRECTORY, GRADLE_DATA_FILE);
      files.push(
        file(family, at('.m2', 'settings.xml'), mavenSettingsXml(selected)),
        file(family, dataPath, gradleRepositoriesJson(selected)),
        file(
          family,
          at('.gradle', 'init.d', 'aidlc-package-registries.init.gradle'),
          gradleInitScript(selected, { dataPath }),
        ),
      );
      if (trustStorePath) {
        files.push(
          file(family, at('.mavenrc'), mavenrcLines({ trustStorePath }), true),
          file(
            family,
            at('.gradle', 'gradle.properties'),
            gradlePropertiesLines({ trustStorePath }),
            true,
          ),
        );
      }
    } else {
      files.push(
        file(family, at('.config', 'pip', 'pip.conf'), pipConf(selected, { caBundlePath })),
        file(family, at('.config', 'uv', 'uv.toml'), uvToml(selected)),
      );
    }
  }
  return files;
};
