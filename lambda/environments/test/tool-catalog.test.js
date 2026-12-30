import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SYSTEM_TOOL_TEMPLATES,
  generateToolBuildContext,
  normalizeToolId,
  normalizeToolVersionDefinition,
  resolveToolDependencies,
  toolVersionSnapshot,
} from '../tool-catalog.js';

const exec = promisify(execFile);
const temporaryDirectories = [];

const javaTemplate = SYSTEM_TOOL_TEMPLATES.find((tool) => tool.toolId === 'java');
const goTemplate = SYSTEM_TOOL_TEMPLATES.find((tool) => tool.toolId === 'go');
const rustTemplate = SYSTEM_TOOL_TEMPLATES.find((tool) => tool.toolId === 'rust');
const mavenTemplate = SYSTEM_TOOL_TEMPLATES.find((tool) => tool.toolId === 'maven');
const gradleTemplate = SYSTEM_TOOL_TEMPLATES.find((tool) => tool.toolId === 'gradle');

const publishedVersion = (toolId, versionId, dependencies = []) => ({
  toolId,
  versionId,
  status: 'PUBLISHED',
  definition: {
    ...javaTemplate.version,
    version: versionId.slice(3),
    dependencies,
  },
});

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('managed tool catalog', () => {
  it('ships tool definitions instead of predefined custom environments', () => {
    expect(SYSTEM_TOOL_TEMPLATES.map((tool) => tool.toolId)).toEqual([
      'java',
      'go',
      'rust',
      'maven',
      'gradle',
    ]);
    expect(SYSTEM_TOOL_TEMPLATES.map((tool) => tool.version.version)).toEqual([
      '21.0.8',
      '1.27.5',
      '1.100.0',
      '3.9.16',
      '9.9.3',
    ]);
    expect(javaTemplate.version.source.expectedChecksum).toMatchObject({
      algorithm: 'sha256',
      evidenceUrl: expect.stringMatching(/^https:/),
    });
    expect(javaTemplate.version).toMatchObject({
      distribution: 'Eclipse Temurin',
      publisher: 'Eclipse Adoptium',
    });
    expect(goTemplate.version.source.expectedChecksum.evidenceUrl).toBe(
      'https://go.dev/dl/?mode=json&include=all',
    );
    expect(rustTemplate.version.installer.script).toContain('--components="$components"');
    expect(rustTemplate.version.installer.script).toContain('--no-same-owner');
    expect(rustTemplate.version.installer.script).toContain(
      'staging="$TOOL_OUTPUT/.rust-installer"',
    );
    expect(rustTemplate.version.installer.script).not.toContain('mktemp -d');
  });

  it('normalizes administrator tool ids without ambiguous boundary matching', () => {
    expect(normalizeToolId(`---Dot${'-'.repeat(100_000)}Net SDK---`)).toBe('dot-net-sdk');
  });

  it('preserves per-version distribution and publisher metadata', () => {
    const definition = normalizeToolVersionDefinition({
      ...javaTemplate.version,
      version: '21.0.8.9.1',
      distribution: ' Amazon Corretto ',
      publisher: ' Amazon Web Services ',
    });

    expect(definition).toMatchObject({
      version: '21.0.8.9.1',
      distribution: 'Amazon Corretto',
      publisher: 'Amazon Web Services',
    });
    expect(
      toolVersionSnapshot(
        {
          toolId: 'java',
          versionId: 'tv-corretto',
          definition,
        },
        javaTemplate,
      ),
    ).toMatchObject({
      distribution: 'Amazon Corretto',
      publisher: 'Amazon Web Services',
    });
  });

  it('rejects credential-bearing and mutable source URLs', () => {
    expect(() =>
      normalizeToolVersionDefinition({
        ...javaTemplate.version,
        source: {
          type: 'https',
          url: 'https://user:password@example.test/sdk.tar.gz?token=value',
        },
      }),
    ).toThrow('Invalid tool version definition');
  });

  it.each([mavenTemplate, gradleTemplate])(
    'requires the java dependency for $toolId versions',
    (template) => {
      expect(normalizeToolVersionDefinition(template.version).dependencies).toEqual(['java']);
      for (const dependencies of [undefined, [], ['go']]) {
        let error;
        try {
          normalizeToolVersionDefinition({ ...template.version, dependencies });
        } catch (caught) {
          error = caught;
        }
        expect(error).toMatchObject({
          statusCode: 400,
          issues: [
            {
              path: 'dependencies',
              message: `${template.toolId} tools require the java dependency`,
            },
          ],
        });
      }
    },
  );

  it('keys the java requirement on the verification preset, not the family name', () => {
    const generic = normalizeToolVersionDefinition({
      ...mavenTemplate.version,
      dependencies: [],
      verification: { ...mavenTemplate.version.verification, preset: 'generic' },
    });
    expect(generic.dependencies).toEqual([]);
  });

  it('generates a credentialless sandbox, archive inspection, SBOM, and networkless verifier', async () => {
    const context = generateToolBuildContext({
      tool: javaTemplate,
      version: {
        versionId: 'tv-java-21',
        definition: javaTemplate.version,
        source: {
          requestedUrl: javaTemplate.version.source.url,
          resolvedUrl: javaTemplate.version.source.url,
          sha256: 'b'.repeat(64),
          sizeBytes: 1024,
          trustLevel: 'PUBLISHER_VERIFIED',
        },
      },
      coreImageUri: '111111111111.dkr.ecr.us-east-1.amazonaws.com/core',
      coreImageDigest: `sha256:${'a'.repeat(64)}`,
      generatedAt: '2026-08-13T00:00:00.000Z',
    });

    expect(Object.keys(context.files)).toEqual(
      expect.arrayContaining([
        'fetch-source.mjs',
        'inspect-archive.py',
        'generate-sbom.mjs',
        'build-tool.sh',
        'Dockerfile.tool',
        'Dockerfile.validation',
        'checksums.sha256',
      ]),
    );
    expect(context.files['build-tool.sh']).toContain('--cap-drop ALL');
    expect(context.files['build-tool.sh']).toContain('--security-opt no-new-privileges');
    expect(context.files['build-tool.sh']).toContain('--sysctl net.ipv6.conf.all.disable_ipv6=1');
    expect(context.files['build-tool.sh']).toContain('--network none');
    expect(context.files['build-tool.sh']).toContain(
      '--tmpfs /mnt/workspace:rw,exec,nosuid,nodev,size=512m,mode=1777',
    );
    expect(context.files['build-tool.sh']).toContain('--env TMPDIR=/mnt/workspace');
    expect(context.files['build-tool.sh']).toContain('dns_args+=(--dns "$resolver")');
    expect(context.files['build-tool.sh']).toContain('-p udp -d "$resolver" --dport 53 -j ACCEPT');
    expect(context.files['build-tool.sh']).toContain('-p tcp -d "$resolver" --dport 53 -j ACCEPT');
    expect(context.files['build-tool.sh']).toContain(
      'These connect-time rules are the SSRF enforcement boundary',
    );
    expect(context.files['build-tool.sh']).not.toContain('--env AWS_ACCESS_KEY_ID');
    expect(context.files['build-tool.sh']).toContain('--user 65534:65534');
    expect(context.files['build-tool.sh']).toContain('"$core_ref" /workspace/fetch-source.mjs');
    expect(context.files['build-tool.sh']).not.toContain('\n  node fetch-source.mjs\n');
    expect(context.files['build-tool.sh']).toContain('normalized tool output exceeds 1536 MiB');
    expect(context.files['build-tool.sh']).toContain('managed-tools/sources/${retained_sha}');
    expect(context.files['build-tool.sh']).toContain('aws s3 presign "s3://$s3_bucket/$s3_key"');
    expect(context.files['build-tool.sh']).not.toContain('--env AWS_SECRET_ACCESS_KEY');
    expect(context.files['fetch-source.mjs']).toContain('allowInitialQuery: Boolean(fetchUrl)');
    expect(context.files['fetch-source.mjs']).toContain("normalized.startsWith('::ffff:')");
    expect(context.files['fetch-source.mjs']).toContain(
      'parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127',
    );
    expect(context.files['fetch-source.mjs']).toContain("cannot pin fetch's later DNS resolution");
    expect(context.files['fetch-source.mjs']).toContain(
      'publisher checksum evidence exceeds 4 MiB',
    );
    expect(context.files['Dockerfile.tool']).toContain('/opt/tool-metadata/sbom.spdx.json');
    expect(context.files['install.sh']).toContain(
      'tar -xzf "$TOOL_SOURCE" -C "$TOOL_OUTPUT" --strip-components=1 --no-same-owner',
    );
    expect(context.files['install.sh']).toContain(
      'tar -xJf "$TOOL_SOURCE" -C "$TOOL_OUTPUT" --strip-components=1 --no-same-owner',
    );
    expect(context.manifest).toMatchObject({
      coreImageDigest: `sha256:${'a'.repeat(64)}`,
      runtimeCompatibilityVersion: '1',
      retainedSource: {
        sha256: 'b'.repeat(64),
        trustLevel: 'PUBLISHER_VERIFIED',
      },
    });

    const directory = await mkdtemp(join(tmpdir(), 'managed-tool-context-'));
    temporaryDirectories.push(directory);
    for (const name of ['install.sh', 'verify.sh', 'build-tool.sh']) {
      const path = join(directory, name);
      await writeFile(path, context.files[name]);
      await expect(exec('bash', ['-n', path])).resolves.toBeDefined();
    }
  });

  it('validates dependent tools against exact published dependency artifacts', () => {
    const java = {
      toolId: 'java',
      name: 'Java JDK',
      category: 'language-sdk',
      publisher: 'Eclipse Temurin',
      versionId: 'tv-java-21',
      version: '21.0.8',
      imageUri: '111111111111.dkr.ecr.us-east-1.amazonaws.com/tools',
      imageDigest: `sha256:${'c'.repeat(64)}`,
      imageSizeBytes: 200,
      executables: javaTemplate.version.executables,
      dependencies: [],
      aptPackages: [],
      environmentVariables: javaTemplate.version.environmentVariables,
      verification: javaTemplate.version.verification,
    };
    const context = generateToolBuildContext({
      tool: mavenTemplate,
      version: {
        versionId: 'tv-maven-3',
        definition: mavenTemplate.version,
      },
      dependencies: [java],
      coreImageUri: '111111111111.dkr.ecr.us-east-1.amazonaws.com/core',
      coreImageDigest: `sha256:${'a'.repeat(64)}`,
    });

    expect(context.manifest.dependencies).toEqual([java]);
    expect(
      context.files['Dockerfile.validation'].startsWith(
        `ARG TOOL_IMAGE\nFROM ${java.imageUri}@${java.imageDigest} AS managed_dependency_0`,
      ),
    ).toBe(true);
    expect(context.files['Dockerfile.validation']).toContain(
      `FROM ${java.imageUri}@${java.imageDigest} AS managed_dependency_0`,
    );
    expect(context.files['Dockerfile.validation']).toContain(
      'COPY --from=managed_dependency_0 /opt/tool/ /opt/managed/tools/java/21.0.8/',
    );
    expect(context.files['Dockerfile.validation']).toContain(
      'ENV JAVA_HOME="/opt/managed/tools/java/21.0.8"',
    );
  });

  it('prepares Gradle native services before probing its version', () => {
    const context = generateToolBuildContext({
      tool: gradleTemplate,
      version: {
        versionId: 'tv-gradle-9',
        definition: gradleTemplate.version,
      },
      coreImageUri: '111111111111.dkr.ecr.us-east-1.amazonaws.com/core',
      coreImageDigest: `sha256:${'a'.repeat(64)}`,
    });
    const verifier = context.files['verify.sh'];
    const setup = 'export GRADLE_USER_HOME="$(mktemp -d)"';

    expect(verifier).toContain(setup);
    expect(verifier.indexOf(setup)).toBeLessThan(verifier.indexOf('output="$('));
  });

  it('rejects dependency artifacts that collide with the tool being built', () => {
    const conflicting = {
      toolId: 'other-build-tool',
      version: '1',
      imageUri: '111111111111.dkr.ecr.us-east-1.amazonaws.com/tools',
      imageDigest: `sha256:${'d'.repeat(64)}`,
      executables: [{ name: 'mvn', path: 'bin/other' }],
      dependencies: [],
      aptPackages: [],
      environmentVariables: {},
    };

    expect(() =>
      generateToolBuildContext({
        tool: mavenTemplate,
        version: {
          versionId: 'tv-maven-3',
          definition: mavenTemplate.version,
        },
        dependencies: [conflicting],
        coreImageUri: '111111111111.dkr.ecr.us-east-1.amazonaws.com/core',
        coreImageDigest: `sha256:${'a'.repeat(64)}`,
      }),
    ).toThrow('Executable mvn is provided by both other-build-tool and maven');
  });

  it('rejects archive entries that escape the extraction root', async () => {
    const context = generateToolBuildContext({
      tool: javaTemplate,
      version: { versionId: 'tv-java-21', definition: javaTemplate.version },
      coreImageUri: 'core',
      coreImageDigest: `sha256:${'a'.repeat(64)}`,
    });
    const directory = await mkdtemp(join(tmpdir(), 'managed-tool-archive-'));
    temporaryDirectories.push(directory);
    const inspector = join(directory, 'inspect-archive.py');
    const archive = join(directory, 'unsafe.zip');
    await writeFile(inspector, context.files['inspect-archive.py']);
    await exec('python3', [
      '-c',
      'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr("../escape","bad"); z.close()',
      archive,
    ]);

    await expect(exec('python3', [inspector, archive, 'zip'])).rejects.toMatchObject({
      stderr: expect.stringContaining('unsafe archive path'),
    });
  });

  it('adds recommended dependency versions and rejects dependency cycles', () => {
    const tools = [
      { toolId: 'java', recommendedVersionId: 'tv-21' },
      { toolId: 'maven', recommendedVersionId: 'tv-3' },
    ];
    const java = publishedVersion('java', 'tv-21');
    const maven = publishedVersion('maven', 'tv-3', ['java']);

    expect(
      resolveToolDependencies({
        selectedVersionIds: ['tv-3'],
        tools,
        versions: [java, maven],
      }).map((version) => version.toolId),
    ).toEqual(['java', 'maven']);

    const cyclicJava = publishedVersion('java', 'tv-21', ['maven']);
    expect(() =>
      resolveToolDependencies({
        selectedVersionIds: ['tv-3'],
        tools,
        versions: [cyclicJava, maven],
      }),
    ).toThrow('Tool dependency cycle detected');
  });
});
