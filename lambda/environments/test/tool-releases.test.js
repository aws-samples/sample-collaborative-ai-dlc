import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SYSTEM_TOOL_TEMPLATES } from '../tool-catalog.js';
import {
  createPublicFetch,
  followedVersions,
  privateAddress,
  draftReleaseDefinition,
  findChecksum,
  normalizeReleaseFeed,
  parseReleaseTags,
  readReleaseTags,
  selectRelease,
} from '../tool-releases.js';
import { createToolsHandler, followToolReleases } from '../tools-index.js';

const java = SYSTEM_TOOL_TEMPLATES.find((tool) => tool.toolId === 'java');
const DIGEST = 'b'.repeat(64);

// Eclipse Temurin publishes jdk-21.0.8+9 style tags on GitHub, with a
// .sha256.txt beside each archive.
const temurinFeed = (overrides = {}) =>
  normalizeReleaseFeed({
    enabled: true,
    source: { type: 'github-tags', repository: 'adoptium/temurin21-binaries' },
    tagPattern: String.raw`^jdk-(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)\+(?<build>\d+)$`,
    track: 'minor',
    versionTemplate: '{major}.{minor}.{patch}',
    urlTemplate:
      'https://github.com/adoptium/temurin21-binaries/releases/download/{tagEncoded}/OpenJDK21U-jdk_{arch}_linux_hotspot_{major}.{minor}.{patch}_{build}.tar.gz',
    checksum: { algorithm: 'sha256', urlTemplate: '{url}.sha256.txt' },
    architectures: { arm64: 'aarch64', x86_64: 'x64' },
    ...overrides,
  });

const githubTags = (tags) => JSON.stringify(tags.map((tag) => ({ ref: `refs/tags/${tag}` })));

describe('release feeds', () => {
  it('validates a feed and keeps every switch off unless set', () => {
    const feed = normalizeReleaseFeed({
      source: { type: 'json', url: 'https://example.com/versions.json', field: 'version' },
      tagPattern: String.raw`^(?<major>\d+)\.(?<minor>\d+)$`,
      urlTemplate: 'https://example.com/tool-{version}.zip',
      checksum: { urlTemplate: '{url}.sha256' },
    });
    expect(feed).toMatchObject({
      enabled: false,
      autoPublish: false,
      autoRecommend: false,
      track: 'patch',
      versionTemplate: '{major}.{minor}.{patch}',
      checksum: { algorithm: 'sha256' },
    });
    expect(normalizeReleaseFeed(null)).toBeNull();
  });

  it.each([
    [{ source: { type: 'rss' } }, 'source.type'],
    [{ tagPattern: '(' }, 'tagPattern'],
    [{ tagPattern: String.raw`^v(?<release>\d+)$` }, 'tagPattern'],
    [{ track: 'major' }, 'track'],
    [{ urlTemplate: 'https://example.com/{name}.zip' }, 'urlTemplate'],
    [{ checksum: { urlTemplate: '' } }, 'checksum.urlTemplate'],
    [{ source: { type: 'github-tags', repository: 'not a repo' } }, 'source.repository'],
    [{ source: { type: 'json', url: 'http://example.com/feed' } }, 'source.url'],
  ])('rejects %o', (override, path) => {
    const valid = {
      source: { type: 'html-index', url: 'https://example.com/dist/' },
      tagPattern: String.raw`^(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)$`,
      urlTemplate: 'https://example.com/dist/{version}/tool.tar.gz',
      checksum: { urlTemplate: '{url}.sha512', algorithm: 'sha512' },
    };
    let error;
    try {
      normalizeReleaseFeed({ ...valid, ...override });
    } catch (caught) {
      error = caught;
    }
    expect(error?.statusCode).toBe(400);
    expect(error.issues.map((item) => item.path)).toContain(path);
  });

  it('compares versions on their numbers and keeps to the track', () => {
    const releases = parseReleaseTags(
      ['jdk-21.0.10+7', 'jdk-21.0.9+10', 'jdk-21.0.8+9', 'jdk-22.0.1+8', 'jdk-21.1.0+1-ea', 'x'],
      temurinFeed(),
    );
    expect(releases.map((release) => release.version)).toEqual([
      '21.0.10',
      '21.0.9',
      '21.0.8',
      '22.0.1',
    ]);
    expect(selectRelease(releases, '21.0.8', 'patch')).toMatchObject({
      status: 'NEW_RELEASE',
      release: { tag: 'jdk-21.0.10+7' },
    });
    expect(selectRelease(releases, '21.0.10', 'minor').status).toBe('UP_TO_DATE');
    expect(selectRelease(releases, '21.0.7', 'patch').status).toBe('CURRENT_NOT_IN_FEED');
  });

  it('reads versions whose numbers are not major.minor.patch', () => {
    const feed = normalizeReleaseFeed({
      source: { type: 'github-tags', repository: 'adoptium/temurin8-binaries' },
      tagPattern: String.raw`^jdk8u(?<patch>\d+)-b(?<build>\d+)$`,
      versionTemplate: '1.8.0_{patch}',
      urlTemplate: 'https://example.com/{tag}.tar.gz',
      checksum: { urlTemplate: '{url}.sha256.txt' },
    });
    const releases = parseReleaseTags(['jdk8u472-b08', 'jdk8u462-b08', 'jdk8u472-b08.1'], feed);
    expect(selectRelease(releases, '1.8.0_462', 'patch')).toMatchObject({
      release: { version: '1.8.0_472' },
    });
  });

  it('keeps the newest published version on each line of the track', () => {
    const releases = parseReleaseTags(
      ['jdk-21.0.9+1', 'jdk-21.0.8+1', 'jdk-21.1.2+1', 'jdk-17.0.3+1'],
      temurinFeed(),
    );
    const v = (version) => ({ versionId: version, definition: { version } });
    const versions = [v('21.0.8'), v('21.1.2'), v('17.0.3'), v('11.0.1')];
    const names = (result) => result.followed.map((item) => item.versionId);
    expect(names(followedVersions(versions, releases, 'patch'))).toEqual([
      '21.1.2',
      '21.0.8',
      '17.0.3',
    ]);
    expect(names(followedVersions(versions, releases, 'minor'))).toEqual(['21.1.2', '17.0.3']);
    expect(
      followedVersions(versions, releases, 'minor').missing.map((item) => item.versionId),
    ).toEqual(['11.0.1']);
  });

  it('finds the digest on the line naming the file, or the only digest', () => {
    const listing = `${'a'.repeat(64)}  tool_1.2.0_linux_amd64.tar.gz\n${DIGEST}  tool_1.2.0_linux_arm64.tar.gz\n`;
    expect(findChecksum(listing, 'tool_1.2.0_linux_arm64.tar.gz', 'sha256')).toBe(DIGEST);
    expect(findChecksum(`${DIGEST}\n`, 'other.tar.gz', 'sha256')).toBe(DIGEST);
    expect(findChecksum(listing, 'missing.tar.gz', 'sha256')).toBeNull();
  });

  it('drafts the release as the recommended definition with a new source', async () => {
    const fetchText = vi
      .fn()
      .mockResolvedValue(`${DIGEST}  OpenJDK21U-jdk_aarch64_linux_hotspot_21.0.9_10.tar.gz\n`);
    const [release] = parseReleaseTags(['jdk-21.0.9+10'], temurinFeed());
    const definition = await draftReleaseDefinition({
      base: java.version,
      feed: temurinFeed(),
      release,
      fetchText,
    });
    const url =
      'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.9%2B10/OpenJDK21U-jdk_aarch64_linux_hotspot_21.0.9_10.tar.gz';
    expect(fetchText).toHaveBeenCalledWith(`${url}.sha256.txt`);
    expect(definition).toMatchObject({
      version: '21.0.9',
      source: {
        url,
        expectedChecksum: { algorithm: 'sha256', value: DIGEST, evidenceUrl: `${url}.sha256.txt` },
      },
      executables: java.version.executables,
      environmentVariables: java.version.environmentVariables,
      verification: { versionCommand: { argv: ['java', '-version'], expected: '21.0.9' } },
    });
  });

  it('refuses to draft a release without a publisher checksum', async () => {
    const [release] = parseReleaseTags(['jdk-21.0.9+10'], temurinFeed());
    await expect(
      draftReleaseDefinition({
        base: java.version,
        feed: temurinFeed(),
        release,
        fetchText: vi.fn().mockResolvedValue('not found'),
      }),
    ).rejects.toThrow(/No sha256 checksum/);
  });

  it('reads tags from each kind of feed', async () => {
    const read = (source, body) =>
      readReleaseTags(
        { source },
        vi.fn().mockResolvedValue(typeof body === 'string' ? body : JSON.stringify(body)),
      );
    await expect(
      read({ type: 'github-tags', repository: 'o/r' }, [
        { ref: 'refs/tags/v2' },
        { ref: 'refs/tags/v1' },
      ]),
    ).resolves.toEqual(['v2', 'v1']);
    await expect(
      read({ type: 'gitlab-releases', repository: 'g/cli' }, [
        { tag_name: 'v3', upcoming_release: true },
        { tag_name: 'v2' },
      ]),
    ).resolves.toEqual(['v2']);
    await expect(
      read(
        { type: 'json', url: 'https://x', path: 'data.items', field: 'version' },
        {
          data: { items: [{ version: '1.2.3' }] },
        },
      ),
    ).resolves.toEqual(['1.2.3']);
    await expect(
      read(
        { type: 'html-index', url: 'https://x/dist/' },
        '<a href="../">..</a><a href="3.9.12/">3.9.12/</a><a href="/dist/3.9.11/">x</a>',
      ),
    ).resolves.toEqual(['..', '3.9.12', '3.9.11']);
  });

  it.each([
    ['10.0.0.5', true],
    ['127.0.0.1', true],
    ['::ffff:127.0.0.1', true],
    ['::ffff:7f00:1', true],
    ['198.18.0.1', true],
    ['224.0.0.1', true],
    ['fd00::1', true],
    ['fe80::1', true],
    ['::', true],
    ['not-an-address', true],
    ['93.184.216.34', false],
    ['2606:4700::1111', false],
  ])('treats %s as non-public: %s', (address, blocked) => {
    expect(privateAddress(address)).toBe(blocked);
  });

  it('stops reading a body without Content-Length once it passes 4 MiB', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream({
      pull(controller) {
        pulled += 1;
        controller.enqueue(chunk);
        if (pulled === 16) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchText = createPublicFetch({
      fetchImpl: vi.fn().mockResolvedValue(new Response(body, { status: 200 })),
      lookup: vi.fn(async () => [{ address: '93.184.216.34' }]),
    });

    await expect(fetchText('https://example.com/feed')).rejects.toThrow(/larger than 4 MiB/);
    expect(pulled).toBeLessThanOrEqual(6);
    expect(cancelled).toBe(true);
  });

  // response.text() dropped a UTF-8 byte-order mark; the bounded reader must too,
  // or JSON.parse rejects a feed some text tools write with one.
  it('drops a UTF-8 byte-order mark from the body', async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('["1.2.3"]')]);
    const fetchText = createPublicFetch({
      fetchImpl: vi.fn().mockResolvedValue(new Response(bytes, { status: 200 })),
      lookup: vi.fn(async () => [{ address: '93.184.216.34' }]),
    });
    const body = await fetchText('https://example.com/feed.json');
    expect(JSON.parse(body)).toEqual(['1.2.3']);
  });

  it('reads a body without Content-Length up to the limit', async () => {
    const fetchText = createPublicFetch({
      fetchImpl: vi.fn().mockResolvedValue(new Response('v1.2.3\nv1.2.4', { status: 200 })),
      lookup: vi.fn(async () => [{ address: '93.184.216.34' }]),
    });
    await expect(fetchText('https://example.com/feed')).resolves.toBe('v1.2.3\nv1.2.4');
  });

  it('only fetches public addresses, including after a redirect', async () => {
    const lookup = vi.fn(async (host) => [
      { address: host === 'internal.example' ? '10.0.0.5' : '93.184.216.34' },
    ]);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'https://internal.example/x' } }),
      );
    const fetchText = createPublicFetch({ fetchImpl, lookup });
    await expect(fetchText('https://example.com/feed')).rejects.toThrow(/public address/);
    await expect(fetchText('http://example.com/feed')).rejects.toThrow(/HTTPS/);
  });
});

describe('following tool releases', () => {
  const base = {
    toolId: 'java',
    versionId: 'tv-21-0-8',
    status: 'PUBLISHED',
    definition: java.version,
  };

  const storeFor = ({ tool, versions = [base], existing = null }) => {
    const store = {
      listVersions: vi.fn().mockResolvedValue(versions),
      getVersion: vi.fn(),
      getVersionByName: vi.fn().mockResolvedValue(existing),
      createVersion: vi.fn().mockImplementation(async ({ definition, releaseOf, autoBuild }) => ({
        toolId: 'java',
        versionId: 'tv-21-0-9',
        status: 'DRAFT',
        buildAttempt: 0,
        definition,
        releaseOf,
        autoBuild,
      })),
      updateVersion: vi.fn().mockImplementation(async (_tool, versionId, patch) => ({
        versionId,
        ...patch,
      })),
      updateTool: vi.fn().mockImplementation(async (_toolId, patch) => ({ ...tool, ...patch })),
      publishVersion: vi.fn(),
      setRecommendedVersion: vi.fn(),
      listTools: vi.fn().mockResolvedValue([tool]),
      listAllVersions: vi.fn().mockResolvedValue(versions),
      getTool: vi.fn().mockResolvedValue(tool),
    };
    return store;
  };

  beforeEach(() => {
    vi.stubEnv('BUILD_CONTEXT_BUCKET', 'contexts');
    vi.stubEnv('TOOL_CODEBUILD_PROJECT', 'tool-build');
    vi.stubEnv('TOOL_ECR_REPOSITORY_URI', '111111111111.dkr.ecr.us-east-1.amazonaws.com/tools');
    vi.stubEnv('CORE_IMAGE_URI', '111111111111.dkr.ecr.us-east-1.amazonaws.com/core');
    vi.stubEnv('CORE_IMAGE_DIGEST', `sha256:${'a'.repeat(64)}`);
  });

  const fetchFor = () =>
    vi.fn(async (url) =>
      url.startsWith('https://api.github.com/')
        ? githubTags(['jdk-21.0.9+10', 'jdk-21.0.8+9', 'jdk-22.0.1+8'])
        : `${DIGEST}  OpenJDK21U-jdk_aarch64_linux_hotspot_21.0.9_10.tar.gz`,
    );

  it('drafts and builds the newest release on the line of a published version', async () => {
    const tool = {
      toolId: 'java',
      recommendedVersionId: base.versionId,
      releaseFeed: temurinFeed(),
    };
    const store = storeFor({ tool });
    const codebuildClient = { send: vi.fn().mockResolvedValue({ build: { id: 'b-1' } }) };
    const updated = await followToolReleases({
      store,
      environmentStore: {},
      tool,
      fetchText: fetchFor(),
      s3Client: { send: vi.fn().mockResolvedValue({}) },
      codebuildClient,
      clock: () => '2026-12-01T00:00:00.000Z',
    });

    expect(store.createVersion).toHaveBeenCalledWith(
      expect.objectContaining({ releaseOf: base.versionId, autoBuild: true }),
    );
    expect(store.createVersion.mock.calls[0][0].definition.version).toBe('21.0.9');
    expect(codebuildClient.send).toHaveBeenCalledOnce();
    expect(updated.releaseCheck).toEqual({
      checkedAt: '2026-12-01T00:00:00.000Z',
      results: [
        {
          architecture: 'arm64',
          current: '21.0.8',
          latest: '21.0.9',
          status: 'DRAFTED',
          versionId: 'tv-21-0-9',
        },
      ],
    });
  });

  it('does not draft a release that already has a version', async () => {
    const tool = {
      toolId: 'java',
      recommendedVersionId: base.versionId,
      releaseFeed: temurinFeed(),
    };
    const store = storeFor({ tool, existing: { versionId: 'tv-old', status: 'FAILED' } });
    await followToolReleases({ store, environmentStore: {}, tool, fetchText: fetchFor() });
    expect(store.createVersion).not.toHaveBeenCalled();
    expect(store.updateTool.mock.calls[0][1].releaseCheck.results[0]).toMatchObject({
      status: 'DRAFTED',
      versionId: 'tv-old',
    });
  });

  it('follows the newest published version on each line, without a recommendation', async () => {
    const published = (versionId, version) => ({
      toolId: 'java',
      versionId,
      status: 'PUBLISHED',
      definition: { ...java.version, version },
    });
    const tool = {
      toolId: 'java',
      recommendedVersionId: null,
      releaseFeed: temurinFeed({ track: 'patch' }),
    };
    const store = storeFor({
      tool,
      versions: [
        published('tv-21-0-8', '21.0.8'),
        published('tv-21-0-7', '21.0.7'),
        published('tv-17-0-15', '17.0.15'),
        { ...published('tv-21-0-9', '21.0.9'), status: 'FAILED' },
      ],
    });
    store.getVersionByName.mockImplementation(async (_toolId, version) =>
      version === '21.0.9' ? { versionId: 'tv-21-0-9', status: 'FAILED' } : null,
    );
    let id = 0;
    store.createVersion.mockImplementation(async ({ definition, releaseOf }) => ({
      toolId: 'java',
      versionId: `tv-new-${(id += 1)}`,
      status: 'DRAFT',
      buildAttempt: 0,
      definition,
      releaseOf,
    }));
    const fetchText = vi.fn(async (url) =>
      url.startsWith('https://api.github.com/')
        ? githubTags([
            'jdk-21.0.9+10',
            'jdk-21.0.8+9',
            'jdk-21.0.7+6',
            'jdk-17.0.16+8',
            'jdk-17.0.15+6',
          ])
        : DIGEST,
    );

    const updated = await followToolReleases({
      store,
      environmentStore: {},
      tool,
      fetchText,
      codebuildClient: { send: vi.fn().mockResolvedValue({ build: { id: 'b' } }) },
      s3Client: { send: vi.fn().mockResolvedValue({}) },
    });

    // 21.0.7 is behind 21.0.8 on the same line, so only 21.0.8 and 17.0.15
    // are followed. The FAILED 21.0.9 is neither followed nor drafted again.
    expect(
      store.createVersion.mock.calls.map(([call]) => [call.releaseOf, call.definition.version]),
    ).toEqual([['tv-17-0-15', '17.0.16']]);
    expect(updated.releaseCheck.results).toEqual([
      expect.objectContaining({ current: '21.0.8', latest: '21.0.9', status: 'DRAFTED' }),
      expect.objectContaining({ current: '17.0.15', latest: '17.0.16', status: 'DRAFTED' }),
    ]);
  });

  it('reports an architecture whose published versions the feed does not list', async () => {
    const tool = { toolId: 'java', recommendedVersionId: null, releaseFeed: temurinFeed() };
    const old = { ...base, definition: { ...java.version, version: '21.0.1' } };
    const store = storeFor({ tool, versions: [old] });
    const updated = await followToolReleases({
      store,
      environmentStore: {},
      tool,
      fetchText: fetchFor(),
    });
    expect(updated.releaseCheck.results).toEqual([
      { architecture: 'arm64', current: '21.0.1', status: 'CURRENT_NOT_IN_FEED', latest: null },
    ]);
    expect(store.createVersion).not.toHaveBeenCalled();
  });

  it('records a feed that cannot be read', async () => {
    const tool = {
      toolId: 'java',
      recommendedVersionId: base.versionId,
      releaseFeed: temurinFeed(),
    };
    const store = storeFor({ tool });
    await followToolReleases({
      store,
      environmentStore: {},
      tool,
      fetchText: vi.fn().mockRejectedValue(new Error('api.github.com answered HTTP 403')),
    });
    expect(store.updateTool.mock.calls[0][1].releaseCheck.results).toEqual([
      { status: 'FEED_FAILED', detail: 'api.github.com answered HTTP 403' },
    ]);
  });

  it('publishes and recommends a ready release only in place of the version it came from', async () => {
    const release = {
      toolId: 'java',
      versionId: 'tv-21-0-9',
      status: 'READY',
      releaseOf: base.versionId,
      definition: { ...java.version, version: '21.0.9' },
    };
    const tool = {
      toolId: 'java',
      recommendedVersionId: base.versionId,
      releaseFeed: temurinFeed({ autoPublish: true, autoRecommend: true }),
    };
    const store = storeFor({ tool, versions: [release, base] });
    store.publishVersion.mockResolvedValue({ ...release, status: 'PUBLISHED' });
    store.listAllVersions.mockResolvedValue([{ ...release, status: 'PUBLISHED' }, base]);
    store.setRecommendedVersion.mockResolvedValue({
      ...tool,
      recommendedVersionId: release.versionId,
    });
    const environmentStore = { markToolUpdatesAvailable: vi.fn().mockResolvedValue([]) };
    // The check after promotion reads the list again, so it sees the
    // release as published and recommended rather than the READY copy.
    store.listVersions
      .mockResolvedValueOnce([release, base])
      .mockResolvedValueOnce([{ ...release, status: 'PUBLISHED' }, base]);

    const updated = await followToolReleases({
      store,
      environmentStore,
      tool,
      fetchText: fetchFor(),
    });
    expect(store.listVersions).toHaveBeenCalledTimes(2);
    expect(updated.releaseCheck.results).toEqual([
      { architecture: 'arm64', current: '21.0.9', latest: null, status: 'UP_TO_DATE' },
    ]);

    expect(store.publishVersion).toHaveBeenCalledOnce();
    expect(store.setRecommendedVersion).toHaveBeenCalledWith(
      expect.objectContaining({ versionId: 'tv-21-0-9', architecture: 'arm64' }),
    );
    expect(environmentStore.markToolUpdatesAvailable).toHaveBeenCalledWith(
      'java',
      'tv-21-0-9',
      'arm64',
    );

    const moved = { ...tool, recommendedVersionId: 'tv-chosen-by-admin' };
    const movedStore = storeFor({ tool: moved, versions: [{ ...release, status: 'PUBLISHED' }] });
    await followToolReleases({
      store: movedStore,
      environmentStore,
      tool: moved,
      fetchText: fetchFor(),
    });
    expect(movedStore.setRecommendedVersion).not.toHaveBeenCalled();
  });

  it("keeps an administrator's recommendation made while the check runs", async () => {
    const release = {
      toolId: 'java',
      versionId: 'tv-21-0-9',
      status: 'PUBLISHED',
      releaseOf: base.versionId,
      definition: { ...java.version, version: '21.0.9' },
    };
    const tool = {
      toolId: 'java',
      recommendedVersionId: base.versionId,
      releaseFeed: temurinFeed({ autoRecommend: true }),
    };
    const store = storeFor({ tool, versions: [release, base] });
    // The administrator recommends another version after the check read the
    // family, so the store refuses the conditional write.
    store.setRecommendedVersion.mockRejectedValue(
      Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException' }),
    );
    const environmentStore = { markToolUpdatesAvailable: vi.fn() };

    await followToolReleases({ store, environmentStore, tool, fetchText: fetchFor() });

    expect(store.setRecommendedVersion).toHaveBeenCalledWith(
      expect.objectContaining({
        versionId: release.versionId,
        architecture: 'arm64',
        expectedRecommendedVersionId: base.versionId,
      }),
    );
    expect(environmentStore.markToolUpdatesAvailable).not.toHaveBeenCalled();
  });

  it('leaves a ready release for an administrator when the feed does not publish', async () => {
    const release = { ...base, versionId: 'tv-21-0-9', status: 'READY', releaseOf: base.versionId };
    const tool = {
      toolId: 'java',
      recommendedVersionId: base.versionId,
      releaseFeed: temurinFeed(),
    };
    const store = storeFor({ tool, versions: [release, base] });
    await followToolReleases({ store, environmentStore: {}, tool, fetchText: fetchFor() });
    expect(store.publishVersion).not.toHaveBeenCalled();
  });
});

describe('release feed API', () => {
  const admin = {
    requestContext: {
      authorizer: {
        claims: { sub: 'u', email: 'a@example.com', 'cognito:groups': 'platform-admin' },
      },
    },
  };
  const tool = { toolId: 'java', name: 'Java JDK', recommendedVersionId: null };
  const store = () => ({
    seedSystemTools: vi.fn().mockResolvedValue([]),
    listVersionsByStatus: vi.fn().mockResolvedValue([]),
    getTool: vi.fn().mockResolvedValue(tool),
    updateTool: vi.fn().mockImplementation(async (_id, patch) => ({ ...tool, ...patch })),
    listTools: vi.fn().mockResolvedValue([]),
  });
  const feed = {
    enabled: true,
    source: { type: 'html-index', url: 'https://example.com/dist/' },
    tagPattern: String.raw`^(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)$`,
    urlTemplate: 'https://example.com/dist/{version}/tool.tar.gz',
    checksum: { urlTemplate: '{url}.sha256' },
  };
  const put = (body) => ({
    httpMethod: 'PUT',
    path: '/tools/java',
    body: JSON.stringify(body),
    ...admin,
  });

  it('stores a validated release feed', async () => {
    const registry = store();
    const response = await createToolsHandler({ store: registry })(put({ releaseFeed: feed }));
    expect(response.statusCode).toBe(200);
    expect(registry.updateTool.mock.calls[0][1].releaseFeed).toMatchObject({
      enabled: true,
      track: 'patch',
      autoPublish: false,
    });
    const rejected = await createToolsHandler({ store: registry })(
      put({ releaseFeed: { ...feed, tagPattern: '(' } }),
    );
    expect(rejected.statusCode).toBe(400);
  });

  // A family follows its feed only while its feed is enabled (Following in
  // the Release feed panel); there is no deployment switch.
  it('checks only the families whose feed is enabled on the tick', async () => {
    const registry = store();
    registry.listTools.mockResolvedValue([
      { ...tool, toolId: 'paused', releaseFeed: { ...feed, enabled: false } },
      { ...tool, toolId: 'none' },
    ]);
    await expect(
      createToolsHandler({ store: registry })({ action: 'check-releases' }),
    ).resolves.toEqual({ checked: 0 });
    expect(registry.listTools).toHaveBeenCalledOnce();
  });

  it('refuses a check on demand for a family whose feed is paused', async () => {
    const registry = store();
    registry.getTool.mockResolvedValue({ ...tool, releaseFeed: { ...feed, enabled: false } });
    const response = await createToolsHandler({ store: registry })({
      httpMethod: 'POST',
      path: '/tools/java/releases/check',
      ...admin,
    });
    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body).code).toBe('TOOL_RELEASES_DISABLED');
  });
});
