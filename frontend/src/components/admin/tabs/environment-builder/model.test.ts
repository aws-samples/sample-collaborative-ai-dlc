import { describe, expect, it } from 'vitest';
import type {
  EnvironmentRevision,
  ManagedEnvironment,
  ManagedTool,
  ManagedToolVersion,
} from '@/services/environments';
import {
  emptyEnvironmentForm,
  findingsFixedSincePublished,
  formArchitecture,
  formFromRevision,
  recipeFromForm,
  toolsForArchitecture,
} from './model';

const version = (versionId: string, architecture?: 'x86_64') =>
  ({
    toolId: 'go',
    versionId,
    status: 'PUBLISHED',
    definition: { version: '1.24.6', ...(architecture ? { architecture } : {}) },
  }) as unknown as ManagedToolVersion;

const tool = (overrides: Partial<ManagedTool>) =>
  ({
    toolId: 'go',
    name: 'Go SDK',
    recommendedVersionId: 'tv-arm',
    recommendedX86_64VersionId: 'tv-x86',
    versions: [version('tv-x86', 'x86_64'), version('tv-arm')],
    ...overrides,
  }) as ManagedTool;

describe('toolsForArchitecture', () => {
  it('keeps arm64 families shaped exactly as before', () => {
    const [arm] = toolsForArchitecture([tool({})], 'arm64');
    expect(arm.recommendedVersionId).toBe('tv-arm');
    expect(arm.versions.map((item) => item.versionId)).toEqual(['tv-arm']);
  });

  it('exposes only x86_64 builds and the x86_64 recommendation', () => {
    const [x86] = toolsForArchitecture([tool({})], 'x86_64');
    expect(x86.recommendedVersionId).toBe('tv-x86');
    expect(x86.versions.map((item) => item.versionId)).toEqual(['tv-x86']);
  });

  it('drops families with no build for the architecture', () => {
    const armOnly = tool({ recommendedX86_64VersionId: null, versions: [version('tv-arm')] });
    expect(toolsForArchitecture([armOnly], 'x86_64')).toEqual([]);
    expect(toolsForArchitecture([armOnly], 'arm64')).toHaveLength(1);
  });

  it('derives the architecture from the compute choice', () => {
    expect(formArchitecture({ compute: { type: 'microvms', architecture: 'arm64' } })).toBe(
      'arm64',
    );
    expect(formArchitecture({ compute: { type: 'instances', architecture: 'x86_64' } })).toBe(
      'x86_64',
    );
    expect(formArchitecture({ compute: { type: 'instances', architecture: 'arm64' } })).toBe(
      'arm64',
    );
  });
});

describe('OS updates in the environment form', () => {
  const environment = {
    environmentId: 'custom',
    name: 'Custom',
    description: '',
    baseEnvironmentId: 'standard',
  } as ManagedEnvironment;
  const revision = (osUpdates?: boolean) =>
    ({
      recipe: {
        schemaVersion: 2,
        toolVersionIds: [],
        tools: [],
        aptPackages: [],
        environmentVariables: {},
        buildCommands: [],
        ...(osUpdates === undefined ? {} : { osUpdates }),
      },
    }) as unknown as EnvironmentRevision;

  it('starts new environments with OS updates off', () => {
    expect(emptyEnvironmentForm().osUpdates).toBe(false);
    expect(recipeFromForm(emptyEnvironmentForm())).not.toHaveProperty('osUpdates');
  });

  it('sends OS updates when they are turned on', () => {
    expect(recipeFromForm({ ...emptyEnvironmentForm(), osUpdates: true }).osUpdates).toBe(true);
  });

  it('keeps an existing recipe as it is', () => {
    expect(formFromRevision(environment, revision()).osUpdates).toBe(false);
    expect(formFromRevision(environment, revision(true)).osUpdates).toBe(true);
    expect(recipeFromForm(formFromRevision(environment, revision()))).not.toHaveProperty(
      'osUpdates',
    );
  });
});

describe('findingsFixedSincePublished', () => {
  const scan = (findings: [string, string, string][], extra = {}) =>
    ({
      scanFindings: {
        status: 'COMPLETE',
        findings: findings.map(([id, severity, packageName]) => ({ id, severity, packageName })),
        ...extra,
      },
    }) as unknown as EnvironmentRevision;
  const published = scan([
    ['CVE-1', 'CRITICAL', 'openssl'],
    ['CVE-2', 'HIGH', 'libc6'],
    ['CVE-3', 'MEDIUM', 'zlib'],
  ]);

  it('counts the Critical and High findings the prepared revision no longer has', () => {
    expect(findingsFixedSincePublished(scan([['CVE-2', 'HIGH', 'libc6']]), published)).toBe(1);
    expect(findingsFixedSincePublished(scan([]), published)).toBe(2);
    expect(findingsFixedSincePublished(published, published)).toBe(0);
  });

  it('claims no fix from a missing or partial scan', () => {
    expect(findingsFixedSincePublished(scan([]), null)).toBeNull();
    expect(findingsFixedSincePublished({} as EnvironmentRevision, published)).toBeNull();
    expect(findingsFixedSincePublished(scan([], { incomplete: true }), published)).toBeNull();
    expect(
      findingsFixedSincePublished(scan([], { findingsTruncated: true }), published),
    ).toBeNull();
  });
});
