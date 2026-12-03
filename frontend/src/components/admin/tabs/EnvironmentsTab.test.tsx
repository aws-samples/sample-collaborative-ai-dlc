import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';

const list = vi.fn();
const listTools = vi.fn();
const get = vi.fn();
const build = vi.fn();
const create = vi.fn();
const update = vi.fn();
const acceptFindings = vi.fn();
const rebuild = vi.fn();
const capabilities = vi.fn();
const getDefault = vi.fn();
const setDefault = vi.fn();
const retire = vi.fn();

vi.mock('@/services/environments', () => ({
  environmentsService: {
    list: (...args: unknown[]) => list(...args),
    capabilities: (...args: unknown[]) => capabilities(...args),
    getDefault: (...args: unknown[]) => getDefault(...args),
    setDefault: (...args: unknown[]) => setDefault(...args),
    get: (...args: unknown[]) => get(...args),
    build: (...args: unknown[]) => build(...args),
    create: (...args: unknown[]) => create(...args),
    update: (...args: unknown[]) => update(...args),
    retry: vi.fn(),
    acceptFindings: (...args: unknown[]) => acceptFindings(...args),
    publish: vi.fn(),
    rebuild: (...args: unknown[]) => rebuild(...args),
    rebuildAll: vi.fn(),
    retire: (...args: unknown[]) => retire(...args),
  },
  toolsService: {
    list: (...args: unknown[]) => listTools(...args),
  },
}));

vi.mock('@/lib/settingsQueries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/settingsQueries')>();
  return {
    ...actual,
    environmentListQuery: (publishedOnly = false) => ({
      ...actual.environmentListQuery(publishedOnly),
      queryFn: () => list(publishedOnly),
    }),
    environmentDetailQuery: (id: string) => ({
      ...actual.environmentDetailQuery(id),
      queryFn: () => get(id),
    }),
  };
});

import { EnvironmentsTab } from './EnvironmentsTab';

const standard = {
  environmentId: 'standard',
  name: 'Standard Node/Python',
  description: '',
  system: true,
  status: 'PUBLISHED',
  baseEnvironmentId: null,
  currentRevisionId: 'core-1',
  publishedRevisionId: 'core-1',
  updateAvailable: false,
  createdAt: '2026-08-10T00:00:00.000Z',
  updatedAt: '2026-08-10T00:00:00.000Z',
};

const custom = {
  environmentId: 'custom',
  name: 'Custom',
  description: 'Custom build',
  system: false,
  status: 'DRAFT',
  baseEnvironmentId: 'standard',
  currentRevisionId: 'r-1',
  publishedRevisionId: null,
  updateAvailable: false,
  createdAt: '2026-08-10T00:00:00.000Z',
  updatedAt: '2026-08-10T00:00:00.000Z',
};

const recipe = {
  schemaVersion: 2 as const,
  base: {
    environmentId: 'standard',
    revisionId: 'core-1',
    imageUri: 'core',
    imageDigest: `sha256:${'a'.repeat(64)}`,
    imageSizeBytes: 900 * 1024 * 1024,
  },
  toolVersionIds: [],
  tools: [],
  resolvedTools: [],
  aptPackages: [],
  environmentVariables: {},
  buildCommands: [],
};

const javaVersion = {
  toolId: 'java',
  versionId: 'tv-java-21',
  status: 'PUBLISHED' as const,
  definition: {
    schemaVersion: 1 as const,
    version: '21.0.8',
    distribution: 'Eclipse Temurin',
    publisher: 'Eclipse Adoptium',
    source: {
      type: 'https' as const,
      url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.8%2B9/OpenJDK21U-jdk_aarch64_linux_hotspot_21.0.8_9.tar.gz',
    },
    installer: { mode: 'generated' as const, stripComponents: 1 },
    executables: [
      { name: 'java', path: 'bin/java' },
      { name: 'javac', path: 'bin/javac' },
    ],
    dependencies: [],
    aptPackages: [],
    environmentVariables: { JAVA_HOME: '${TOOL_ROOT}' },
    verification: {
      preset: 'java' as const,
      versionCommand: { argv: ['java', '-version'], expected: '21.0.8' },
      script: '',
      files: [],
    },
  },
  system: true,
  autoBuild: false,
  buildAttempt: 1,
  imageUri: 'registry/tools',
  imageDigest: `sha256:${'c'.repeat(64)}`,
  imageSizeBytes: 200 * 1024 * 1024,
  source: {
    requestedUrl: 'https://example.test/java.tar.gz',
    resolvedUrl: 'https://example.test/java.tar.gz',
    sha256: 'd'.repeat(64),
    sizeBytes: 100,
    trustLevel: 'PUBLISHER_VERIFIED' as const,
  },
  createdAt: '2026-08-13T00:00:00.000Z',
  updatedAt: '2026-08-13T00:00:00.000Z',
  publishedAt: '2026-08-13T00:00:00.000Z',
};

const javaTool = {
  toolId: 'java',
  name: 'Java JDK',
  description: 'Java SDK',
  category: 'language-sdk',
  publisher: 'Eclipse Temurin',
  system: true,
  recommendedVersionId: javaVersion.versionId,
  versions: [javaVersion],
  createdAt: '2026-08-13T00:00:00.000Z',
  updatedAt: '2026-08-13T00:00:00.000Z',
};

const mavenVersion = {
  ...javaVersion,
  toolId: 'maven',
  versionId: 'tv-maven-3',
  definition: {
    ...javaVersion.definition,
    version: '3.9.11',
    distribution: 'Apache Maven',
    publisher: 'Apache Software Foundation',
    source: {
      type: 'https' as const,
      url: 'https://archive.apache.org/maven.tar.gz',
    },
    executables: [{ name: 'mvn', path: 'bin/mvn' }],
    dependencies: ['java'],
    environmentVariables: {},
    verification: {
      preset: 'maven' as const,
      versionCommand: { argv: ['mvn', '--version'], expected: '3.9.11' },
      script: '',
      files: [],
    },
  },
  imageDigest: `sha256:${'e'.repeat(64)}`,
  imageSizeBytes: 100 * 1024 * 1024,
};

const mavenTool = {
  ...javaTool,
  toolId: 'maven',
  name: 'Apache Maven',
  description: 'Maven build tool',
  category: 'build-tool',
  publisher: 'Apache Software Foundation',
  recommendedVersionId: mavenVersion.versionId,
  versions: [mavenVersion],
};

const revision = {
  environmentId: 'custom',
  revisionId: 'r-1',
  status: 'DRAFT',
  recipe,
  flattenedRecipe: recipe,
  runtimeCompatibilityVersion: '1',
  imageUri: null,
  imageDigest: null,
  imageSizeBytes: null,
  runtimeArn: null,
  runtimeEndpoint: null,
  generatedDockerfile: 'FROM core@sha256:abc\nUSER node\n',
  createdAt: '2026-08-10T00:00:00.000Z',
  updatedAt: '2026-08-10T00:00:00.000Z',
};

const scanFindings = {
  status: 'COMPLETE',
  severityCounts: { CRITICAL: 1, HIGH: 2, MEDIUM: 3 },
  findings: [
    {
      id: 'CVE-2026-42010',
      severity: 'CRITICAL',
      packageName: 'gnutls28',
      packageVersion: '3.7.9-2+deb12u6',
      uri: 'https://example.test/CVE-2026-42010',
    },
  ],
  evaluatedAt: '2026-08-12T06:26:52.283Z',
  imageDigest: `sha256:${'b'.repeat(64)}`,
};

const standardRecipe = {
  schemaVersion: 1 as const,
  base: {
    environmentId: 'core',
    revisionId: 'core-1',
    imageUri: 'core',
    imageDigest: `sha256:${'a'.repeat(64)}`,
  },
  tools: {
    node: { version: '24.15.0', source: 'base' as const },
    python: { version: '3.11', source: 'base' as const },
  },
  buildTools: {},
  aptPackages: [],
  environmentVariables: {},
  buildCommands: [],
};

const standardRevision = {
  ...revision,
  environmentId: 'standard',
  revisionId: 'core-1',
  status: 'PUBLISHED',
  imageSizeBytes: 900 * 1024 * 1024,
  recipe: standardRecipe,
  flattenedRecipe: standardRecipe,
};

const standardDetail = {
  environment: standard,
  revisions: [standardRevision],
  publishedRevision: standardRevision,
};

describe('EnvironmentsTab', () => {
  beforeAll(() => {
    Object.defineProperties(Element.prototype, {
      hasPointerCapture: { configurable: true, value: () => false },
      setPointerCapture: { configurable: true, value: () => undefined },
      releasePointerCapture: { configurable: true, value: () => undefined },
      scrollIntoView: { configurable: true, value: () => undefined },
    });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    list.mockResolvedValue([custom, standard]);
    capabilities.mockResolvedValue({
      instancesCompute: false,
      amd64CoreImage: false,
      default: { type: 'microvms', architecture: 'arm64' },
      combinations: [{ type: 'microvms', architecture: 'arm64', available: true }],
    });
    listTools.mockResolvedValue([javaTool]);
    getDefault.mockResolvedValue({ environmentId: 'standard', updatedAt: null, updatedBy: null });
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard'
        ? standardDetail
        : {
            environment: custom,
            revisions: [revision],
            publishedRevision: null,
          },
    );
    build.mockResolvedValue({
      environment: { ...custom, status: 'BUILDING' },
      revision: { ...revision, status: 'BUILDING' },
    });
  });

  it('shows plain-language status and the next action in the environment list', async () => {
    render(<EnvironmentsTab />);

    expect(await screen.findByText('Build the first revision')).toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'Environments' })).toBeInTheDocument();
    expect(screen.getAllByText('Ready to build').length).toBeGreaterThan(0);
    expect(screen.getByText('Available to spaces')).toBeInTheDocument();
    expect(screen.queryByText(/projects/)).toBeNull();
    expect(screen.queryByLabelText('Search environments')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Filter environments')).not.toBeInTheDocument();
  });

  it('polls a building revision with a refresh of the cached list while visible', async () => {
    const building = { ...custom, status: 'BUILDING' };
    list.mockResolvedValue([building, standard]);
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard'
        ? standardDetail
        : {
            environment: building,
            revisions: [{ ...revision, status: 'BUILDING' }],
            publishedRevision: null,
          },
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<EnvironmentsTab />);
      await screen.findByRole('complementary', { name: 'Environments' });
      await waitFor(() => expect(get).toHaveBeenCalledWith('custom'));
      expect(list).toHaveBeenCalledTimes(1);
      expect(list).toHaveBeenLastCalledWith(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(8000);
      });
      expect(list).toHaveBeenCalledTimes(2);
      // The list is cached for 30 s; the poll must not be served from it.
      expect(list).toHaveBeenLastCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers search and filter once the list has six environments', async () => {
    list.mockResolvedValue([
      custom,
      standard,
      ...['a', 'b', 'c', 'd'].map((suffix) => ({
        ...custom,
        environmentId: `env-${suffix}`,
        name: `Environment ${suffix}`,
      })),
    ]);

    render(<EnvironmentsTab />);

    expect(await screen.findByLabelText('Search environments')).toBeInTheDocument();
    expect(screen.getByLabelText('Filter environments')).toBeInTheDocument();
  });

  it('says that an update is available once and offers the rebuild as the next action', async () => {
    const outdated = { ...custom, status: 'UPDATE_AVAILABLE', updateAvailable: true };
    list.mockResolvedValue([outdated, standard]);
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard'
        ? standardDetail
        : {
            environment: outdated,
            revisions: [{ ...revision, status: 'PUBLISHED' }],
            publishedRevision: { ...revision, status: 'PUBLISHED' },
          },
    );

    render(<EnvironmentsTab />);

    const notice = (await screen.findByText('A newer base image is available')).closest(
      '[data-tone]',
    ) as HTMLElement;
    expect(notice).toHaveAttribute('data-tone', 'warning');
    expect(
      within(notice).getByRole('button', { name: 'Rebuild on latest base' }),
    ).toBeInTheDocument();
    expect(screen.getAllByText('Update available')).toHaveLength(1);
    expect(screen.queryByText(/1 update/)).not.toBeInTheDocument();
    // The list card badge and the callout already say it; no third mention.
    expect(screen.queryByText('Rebuild on latest base', { selector: 'span' })).toBeNull();
  });

  it('keeps every unfinished environment visible in the in-progress filter', async () => {
    const user = userEvent.setup();
    const statuses = [
      'DRAFT',
      'QUEUED',
      'BUILDING',
      'SCANNING',
      'SECURITY_REVIEW',
      'VERIFYING',
      'READY',
      'FAILED',
    ];
    const unfinished = statuses.map((status) => ({
      ...custom,
      environmentId: status.toLowerCase(),
      name: `${status} environment`,
      status,
    }));
    list.mockResolvedValue([
      custom,
      ...unfinished,
      standard,
      { ...custom, environmentId: 'retired', name: 'Retired environment', status: 'RETIRED' },
    ]);

    render(<EnvironmentsTab />);
    await user.click(await screen.findByLabelText('Filter environments'));
    await user.click(await screen.findByRole('option', { name: 'In progress' }));

    for (const environment of unfinished) {
      expect(
        screen.getByRole('button', { name: new RegExp(environment.name) }),
      ).toBeInTheDocument();
    }
    expect(screen.queryByRole('button', { name: /Standard Node\/Python/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Retired environment/ })).not.toBeInTheDocument();
  });

  it('shows revision evidence and starts a draft build', async () => {
    const user = userEvent.setup();
    render(<EnvironmentsTab />);
    await user.click(await screen.findByRole('tab', { name: /Revisions/ }));
    await user.click(await screen.findByRole('button', { name: 'Details and evidence' }));
    await user.click(await screen.findByRole('button', { name: 'Generated Dockerfile' }));
    expect(screen.getByText(/FROM core@sha256:abc/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Build' }));
    expect(build).toHaveBeenCalledWith('custom', 'r-1');
  });

  it('preserves unsaved definition changes while revision actions refresh', async () => {
    const user = userEvent.setup();
    render(<EnvironmentsTab />);

    const name = await screen.findByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Unsaved custom name');
    await user.click(screen.getByRole('tab', { name: /Revisions/ }));
    await user.click(screen.getByRole('button', { name: 'Build' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Build' })).not.toBeDisabled());
    await user.click(screen.getByRole('tab', { name: /Definition/ }));

    expect(screen.getByLabelText('Name')).toHaveValue('Unsaved custom name');
  });

  it('offers a latest-base rebuild instead of retrying a stale failed revision', async () => {
    const user = userEvent.setup();
    const outdated = {
      ...custom,
      status: 'FAILED',
      updateAvailable: true,
    };
    const failedRevision = {
      ...revision,
      status: 'FAILED',
      failure: {
        reason: 'image_build_failed',
        detail: 'Base image is unavailable',
        failedAt: '2026-08-12T11:17:13.000Z',
      },
    };
    list.mockResolvedValue([outdated, standard]);
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard'
        ? standardDetail
        : {
            environment: outdated,
            revisions: [failedRevision],
            publishedRevision: null,
          },
    );
    rebuild.mockResolvedValue({
      environment: { ...outdated, status: 'BUILDING', updateAvailable: false },
      revision: { ...revision, revisionId: 'r-new', status: 'BUILDING' },
    });

    render(<EnvironmentsTab />);

    const rebuildButton = await screen.findByRole('button', {
      name: 'Rebuild on latest base',
    });
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    await user.click(rebuildButton);
    expect(rebuild).toHaveBeenCalledWith('custom');
  });

  it('selects a newly created environment when the ID is generated by the API', async () => {
    const user = userEvent.setup();
    const generated = {
      ...custom,
      environmentId: 'generated-name',
      name: 'Generated Name',
      currentRevisionId: 'r-generated',
    };
    const generatedRevision = {
      ...revision,
      environmentId: generated.environmentId,
      revisionId: generated.currentRevisionId,
    };
    list.mockResolvedValueOnce([custom, standard]).mockResolvedValue([generated, custom, standard]);
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard'
        ? standardDetail
        : environmentId === generated.environmentId
          ? {
              environment: generated,
              revisions: [generatedRevision],
              publishedRevision: null,
            }
          : {
              environment: custom,
              revisions: [revision],
              publishedRevision: null,
            },
    );
    create.mockResolvedValue({
      environment: generated,
      revision: generatedRevision,
    });

    render(<EnvironmentsTab />);
    await screen.findByText('Environment details');
    await user.click(screen.getByRole('button', { name: 'New environment' }));
    await user.type(screen.getByLabelText('Name'), 'Generated Name');
    await user.click(screen.getByRole('button', { name: 'Create draft' }));

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Generated Name',
        baseEnvironmentId: 'standard',
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Generated Name' })).toBeInTheDocument(),
    );
    // The id is not a label: it lives under Details and evidence → Technical details.
    expect(screen.queryByText('generated-name')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Details and evidence' }));
    await user.click(screen.getByRole('button', { name: 'Technical details' }));
    expect(screen.getAllByText('generated-name')).toHaveLength(1);
    expect(get).toHaveBeenCalledWith('generated-name');
  });

  it('validates generated IDs before sending a create request', async () => {
    const user = userEvent.setup();
    render(<EnvironmentsTab />);

    await screen.findByText('Environment details');
    await user.click(screen.getByRole('button', { name: 'New environment' }));
    await user.type(screen.getByLabelText('Name'), '123 build');

    expect(
      screen.getByText('The environment ID must start with a letter and contain 2–63 characters.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create draft' })).toBeDisabled();

    await user.type(screen.getByLabelText(/Environment ID/), 'build-123');

    expect(
      screen.queryByText(
        'The environment ID must start with a letter and contain 2–63 characters.',
      ),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create draft' })).toBeEnabled();
  });

  it('does not overwrite a new environment draft with a late selected-detail refresh', async () => {
    const user = userEvent.setup();
    render(<EnvironmentsTab />);
    await screen.findByText('Environment details');
    let finish!: (value: unknown) => void;
    get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { queryClient } = await import('@/lib/queryClient');
    const { environmentDetailQuery } = await import('@/lib/settingsQueries');
    const poll = queryClient.fetchQuery({ ...environmentDetailQuery('custom'), staleTime: 0 });
    await user.click(screen.getByRole('button', { name: 'New environment' }));
    await user.type(screen.getByLabelText('Name'), 'My new environment');
    await act(async () => {
      finish({
        environment: { ...custom, name: 'Old environment refreshed' },
        revisions: [{ ...revision, status: 'SUCCEEDED' }],
        publishedRevision: null,
      });
      await poll;
    });
    expect(screen.getByLabelText('Name')).toHaveValue('My new environment');
    expect(screen.getByRole('button', { name: 'Create draft' })).toBeInTheDocument();
  });

  it('does not overwrite a new environment draft with the late first read of the selection', async () => {
    const user = userEvent.setup();
    const { queryClient } = await import('@/lib/queryClient');
    queryClient.clear();
    let finish!: (value: unknown) => void;
    const answer = get.getMockImplementation()!;
    get.mockImplementation((environmentId: string) =>
      environmentId === 'custom'
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : answer(environmentId),
    );
    render(<EnvironmentsTab />);
    await user.click(await screen.findByRole('button', { name: 'New environment' }));
    await user.type(screen.getByLabelText('Name'), 'My new environment');
    await act(async () => {
      finish({ environment: custom, revisions: [revision], publishedRevision: null });
    });
    expect(screen.getByLabelText('Name')).toHaveValue('My new environment');
    expect(screen.getByRole('button', { name: 'Create draft' })).toBeInTheDocument();
  });

  it('shows inherited and platform versions without archive configuration inputs', async () => {
    const user = userEvent.setup();
    create.mockResolvedValue({
      environment: custom,
      revision,
    });

    render(<EnvironmentsTab />);
    await screen.findByText('Environment details');
    await user.click(screen.getByRole('button', { name: 'New environment' }));

    expect(screen.getByText('Choose the base, tools, and optional settings.')).toBeInTheDocument();
    expect(screen.getByText('Publish')).toBeInTheDocument();
    expect(await screen.findByText('Node.js 24.15.0')).toBeInTheDocument();
    expect(screen.getByText('Python 3.11')).toBeInTheDocument();
    expect(screen.getByText('Eclipse Temurin 21.0.8')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Node.js version' })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Java version' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Java archive URL')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Java checksum')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Add Java JDK' }));
    await user.type(screen.getByLabelText('Name'), 'Java Custom');
    await user.click(screen.getByRole('button', { name: 'Create draft' }));

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        recipe: expect.objectContaining({
          schemaVersion: 2,
          toolVersionIds: [javaVersion.versionId],
        }),
      }),
    );
  });

  it('shows automatically included dependencies and counts them in projected size', async () => {
    const user = userEvent.setup();
    listTools.mockResolvedValue([javaTool, mavenTool]);

    render(<EnvironmentsTab />);
    await screen.findByText('Environment details');
    await user.click(screen.getByRole('button', { name: 'New environment' }));
    await user.click(screen.getByRole('button', { name: 'Add Apache Maven' }));

    expect(await screen.findByText('Added automatically for Apache Maven')).toBeInTheDocument();
    expect(screen.getByText('Required')).toBeInTheDocument();
    expect(screen.getByText('1200 / 2048 MiB')).toBeInTheDocument();
  });

  it.each([
    [0, ''],
    [null, ''],
    [undefined, ''],
    [200 * 1024 * 1024, '200 MiB'],
  ])('renders selected tool size %s without stray text', async (imageSizeBytes, sizeLabel) => {
    const user = userEvent.setup();
    listTools.mockResolvedValue([{ ...javaTool, versions: [{ ...javaVersion, imageSizeBytes }] }]);

    render(<EnvironmentsTab />);
    await user.click(await screen.findByRole('button', { name: 'Add Java JDK' }));

    const tools = screen.getByRole('heading', { name: 'Tools' }).closest('section')!;
    const versionDetails = within(tools).getByText('Eclipse Temurin 21.0.8').parentElement;
    expect(versionDetails?.textContent).toBe(`Eclipse Temurin 21.0.8${sizeLabel}`);
  });

  it.each([
    [0, ''],
    [null, ''],
    [undefined, ''],
    [900 * 1024 * 1024, '900.0 MiB'],
  ])('renders revision image size %s without stray text', async (imageSizeBytes, sizeLabel) => {
    const user = userEvent.setup();
    const readyEnvironment = { ...custom, status: 'READY' };
    const readyRevision = {
      ...revision,
      status: 'READY',
      imageDigest: javaVersion.imageDigest,
      imageSizeBytes,
    };
    list.mockResolvedValue([readyEnvironment, standard]);
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard'
        ? standardDetail
        : {
            environment: readyEnvironment,
            revisions: [readyRevision],
            publishedRevision: null,
          },
    );

    render(<EnvironmentsTab />);
    await user.click(await screen.findByRole('button', { name: 'Details and evidence' }));

    const imageCard = screen.getByText('Built successfully').parentElement;
    expect(imageCard?.textContent).toBe(`ImageBuilt successfully${sizeLabel}`);
  });

  it('resets added tools when changing the base so inherited tools do not block saving', async () => {
    const user = userEvent.setup();
    const javaBase = {
      ...custom,
      environmentId: 'java-base',
      name: 'Java base',
      status: 'PUBLISHED',
      currentRevisionId: 'java-base-1',
      publishedRevisionId: 'java-base-1',
    };
    const inheritedJava = {
      ...javaVersion.definition,
      toolId: javaTool.toolId,
      name: javaTool.name,
      category: javaTool.category,
      versionId: javaVersion.versionId,
      imageUri: javaVersion.imageUri,
      imageDigest: javaVersion.imageDigest,
      imageSizeBytes: javaVersion.imageSizeBytes,
      trustLevel: javaVersion.source.trustLevel,
    };
    const javaRecipe = {
      ...recipe,
      toolVersionIds: [javaVersion.versionId],
      tools: [inheritedJava],
      resolvedTools: [inheritedJava],
    };
    const javaBaseRevision = {
      ...revision,
      environmentId: javaBase.environmentId,
      revisionId: javaBase.currentRevisionId,
      status: 'PUBLISHED',
      imageSizeBytes: 1900 * 1024 * 1024,
      recipe: javaRecipe,
      flattenedRecipe: javaRecipe,
    };
    list.mockResolvedValue([custom, standard, javaBase]);
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard'
        ? standardDetail
        : environmentId === javaBase.environmentId
          ? {
              environment: javaBase,
              revisions: [javaBaseRevision],
              publishedRevision: javaBaseRevision,
            }
          : { environment: custom, revisions: [revision], publishedRevision: null },
    );

    render(<EnvironmentsTab />);
    const name = await screen.findByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Java services');
    await user.click(screen.getByRole('button', { name: 'Add Java JDK' }));
    expect(screen.getByText('1100 / 2048 MiB')).toBeInTheDocument();

    await user.click(screen.getByRole('combobox', { name: 'Base' }));
    await user.click(await screen.findByRole('option', { name: javaBase.name }));

    expect(await screen.findByText('1900 / 2048 MiB')).toBeInTheDocument();
    expect(screen.getByText('Inherited')).toBeInTheDocument();
    expect(screen.queryByText('Added here')).not.toBeInTheDocument();
    expect(
      screen.queryByText('The projected image is larger than the 2048 MiB runtime limit.'),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save as new revision' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Save as new revision' }));
    expect(update).toHaveBeenCalledWith(
      'custom',
      expect.objectContaining({
        name: 'Java services',
        description: custom.description,
        baseEnvironmentId: javaBase.environmentId,
        recipe: expect.objectContaining({ toolVersionIds: [] }),
      }),
    );
  });

  it('shows a successful image build and lets an admin accept security findings', async () => {
    const user = userEvent.setup();
    const securityEnvironment = {
      ...custom,
      status: 'SECURITY_REVIEW',
    };
    const securityRevision = {
      ...revision,
      status: 'SECURITY_REVIEW',
      imageUri: 'registry/environments',
      imageDigest: scanFindings.imageDigest,
      scanFindings,
    };
    list.mockResolvedValue([securityEnvironment, standard]);
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard'
        ? standardDetail
        : {
            environment: securityEnvironment,
            revisions: [securityRevision],
            publishedRevision: null,
          },
    );
    acceptFindings.mockResolvedValue({
      environment: securityEnvironment,
      revision: {
        ...securityRevision,
        securityFindingsAcceptedAt: '2026-08-12T07:00:00.000Z',
        securityFindingsAcceptedBy: 'admin@example.com',
      },
    });
    render(<EnvironmentsTab />);

    expect(await screen.findByText('Built successfully')).toBeInTheDocument();
    expect(screen.getByText('1 Critical · 2 High')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /CVE-2026-42010/ })).toHaveAttribute(
      'href',
      'https://example.test/CVE-2026-42010',
    );
    expect(screen.getByText('gnutls28 3.7.9-2+deb12u6')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Review findings' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('Accept 1 Critical and 2 High security findings');
    const findings = within(dialog).getByRole('list', { name: 'Package findings' });
    expect(within(findings).getByText('gnutls28 3.7.9-2+deb12u6')).toBeInTheDocument();
    expect(within(findings).getByText('Critical')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Accept and continue' }));
    expect(acceptFindings).toHaveBeenCalledWith('custom', 'r-1');
  });

  it('says the counts of an incomplete scan are partial before an admin accepts it', async () => {
    const user = userEvent.setup();
    const securityEnvironment = { ...custom, status: 'SECURITY_REVIEW' };
    // The pages read hold no Critical or High finding, but more were not read.
    const securityRevision = {
      ...revision,
      status: 'SECURITY_REVIEW',
      imageUri: '111111111111.dkr.ecr.eu-west-1.amazonaws.com/environments',
      imageDigest: scanFindings.imageDigest,
      scanFindings: {
        ...scanFindings,
        status: 'ACTIVE',
        severityCounts: { LOW: 2 },
        findings: [
          {
            id: 'CVE-2026-1',
            severity: 'LOW',
            packageName: 'zlib',
            packageVersion: '1.3',
            uri: null,
          },
        ],
        findingsTruncated: true,
        incomplete: true,
      },
    };
    list.mockResolvedValue([securityEnvironment, standard]);
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard'
        ? standardDetail
        : {
            environment: securityEnvironment,
            revisions: [securityRevision],
            publishedRevision: null,
          },
    );
    acceptFindings.mockResolvedValue({
      environment: securityEnvironment,
      revision: securityRevision,
    });
    render(<EnvironmentsTab />);

    expect(await screen.findByText('Partial results: 0 Critical · 0 High')).toBeInTheDocument();
    expect(screen.queryByText('Scan passed')).not.toBeInTheDocument();
    expect(screen.getByText(/these counts are partial/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /View all findings in ECR/ })).toHaveAttribute(
      'href',
      `https://eu-west-1.console.aws.amazon.com/ecr/repositories/private/111111111111/environments/_/image/sha256%3A${'b'.repeat(64)}/details?region=eu-west-1`,
    );
    await user.click(screen.getByRole('button', { name: 'Review findings' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('The scan has more findings than the platform reads');
    expect(dialog).toHaveTextContent('without a complete count');
    expect(dialog).not.toHaveTextContent('Accept 0 Critical and 0 High');
    await user.click(screen.getByRole('button', { name: 'Accept and continue' }));
    expect(acceptFindings).toHaveBeenCalledWith('custom', 'r-1');
  });

  it('shows live lifecycle progress with CodeBuild and ECR links', async () => {
    const buildingEnvironment = {
      ...custom,
      status: 'SCANNING',
    };
    const scanningRevision = {
      ...revision,
      status: 'SCANNING',
      imageUri: '123456789012.dkr.ecr.eu-west-1.amazonaws.com/managed-environments',
      imageDigest: `sha256:${'f'.repeat(64)}`,
      buildLogUrl:
        'https://console.aws.amazon.com/codesuite/codebuild/projects/environments/build/1',
    };
    list.mockResolvedValue([buildingEnvironment, standard]);
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard'
        ? standardDetail
        : {
            environment: buildingEnvironment,
            revisions: [scanningRevision],
            publishedRevision: null,
          },
    );

    render(<EnvironmentsTab />);

    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(
        'ECR is inspecting its operating-system packages',
      ),
    );
    expect(screen.getByRole('link', { name: /CodeBuild logs/ })).toHaveAttribute(
      'href',
      scanningRevision.buildLogUrl,
    );
    expect(screen.getByRole('link', { name: /Open image in AWS/ })).toHaveAttribute(
      'href',
      'https://eu-west-1.console.aws.amazon.com/ecr/repositories/private/123456789012/managed-environments?region=eu-west-1',
    );
  });

  it('keeps protected environment revisions compact and shows READY checks as complete', async () => {
    const readyRevision = {
      ...standardRevision,
      revisionId: 'core-96-cde6f3fd0e12',
      status: 'READY' as const,
      imageDigest: `sha256:${'f'.repeat(64)}`,
      verification: { status: 'PASSED' },
    };
    const publishedRevision = {
      ...standardRevision,
      revisionId: 'core-95-5e8a3c490898',
    };
    const readyEnvironment = {
      ...standard,
      status: 'READY',
      currentRevisionId: readyRevision.revisionId,
      publishedRevisionId: publishedRevision.revisionId,
      updateAvailable: true,
    };
    list.mockResolvedValue([readyEnvironment]);
    get.mockResolvedValue({
      environment: readyEnvironment,
      revisions: [readyRevision, publishedRevision],
      publishedRevision,
    });

    render(<EnvironmentsTab />);

    const revisionSelect = await screen.findByRole('combobox', { name: 'Revision' });
    expect(revisionSelect).toHaveTextContent('Revision 96');
    expect(revisionSelect).toHaveTextContent('Latest');
    expect(revisionSelect).toHaveTextContent('Ready to publish');
    expect(revisionSelect).not.toHaveTextContent('Current');
    expect(revisionSelect).not.toHaveTextContent('core-96-cde6f3fd0e12');
    // The status appears once: inside the select, not as a second badge beside it.
    const selectRow = revisionSelect.parentElement as HTMLElement;
    expect(
      within(selectRow)
        .getAllByText('Ready to publish')
        .filter((node) => !revisionSelect.contains(node)),
    ).toHaveLength(0);
    expect(screen.queryByText('standard', { selector: 'span' })).toBeNull();
    expect(screen.queryByText('Revision history')).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Definition/ })).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Check: complete' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Verify: complete' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Publish: current' })).toBeInTheDocument();
  });

  it('offers acceptance for a prior security-only failure', async () => {
    const failedEnvironment = {
      ...custom,
      status: 'FAILED',
    };
    const failedRevision = {
      ...revision,
      status: 'FAILED',
      imageUri: 'registry/environments',
      imageDigest: scanFindings.imageDigest,
      scanFindings,
      failure: {
        reason: 'critical_vulnerability_findings',
        detail: '1 Critical finding(s)',
      },
    };
    list.mockResolvedValue([failedEnvironment, standard]);
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard'
        ? standardDetail
        : {
            environment: failedEnvironment,
            revisions: [failedRevision],
            publishedRevision: null,
          },
    );

    render(<EnvironmentsTab />);

    expect(await screen.findByText('Built successfully')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review findings' })).toBeInTheDocument();
    expect(screen.queryByText('critical_vulnerability_findings')).not.toBeInTheDocument();
  });

  it('keeps accepted security issues visible after publication', async () => {
    const user = userEvent.setup();
    const publishedEnvironment = {
      ...custom,
      status: 'PUBLISHED',
      publishedRevisionId: 'r-1',
    };
    const publishedRevision = {
      ...revision,
      status: 'PUBLISHED',
      imageUri: 'registry/environments',
      imageDigest: scanFindings.imageDigest,
      scanFindings,
      securityFindingsAcceptedAt: '2026-08-12T07:00:00.000Z',
      securityFindingsAcceptedBy: 'admin@example.com',
    };
    list.mockResolvedValue([publishedEnvironment, standard]);
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard'
        ? standardDetail
        : {
            environment: publishedEnvironment,
            revisions: [publishedRevision],
            publishedRevision,
          },
    );

    render(<EnvironmentsTab />);

    expect(await screen.findByRole('button', { name: 'Details and evidence' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await user.click(screen.getByRole('button', { name: 'Details and evidence' }));
    expect(await screen.findByText('Findings accepted')).toBeInTheDocument();
    expect(screen.getByText(/Accepted by admin@example.com/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /CVE-2026-42010/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review findings' })).not.toBeInTheDocument();
  });

  const findingsRevision = (scan: {
    severityCounts?: Record<string, number>;
    findingsTruncated?: boolean;
    incomplete?: boolean;
  }) => {
    const finding = (id: string, severity: string) => ({
      id,
      severity,
      packageName: 'glibc',
      packageVersion: '2.41',
      uri: null,
    });
    return {
      ...revision,
      status: 'PUBLISHED',
      imageUri: '111111111111.dkr.ecr.eu-west-1.amazonaws.com/environments',
      imageDigest: scanFindings.imageDigest,
      // Stored before the API ordered IDs by number.
      scanFindings: {
        ...scanFindings,
        severityCounts: { CRITICAL: 1, HIGH: 2, LOW: 1 },
        findings: [
          finding('CVE-2026-9', 'LOW'),
          finding('CVE-2026-58055', 'HIGH'),
          finding('CVE-2026-6238', 'HIGH'),
          finding('CVE-2026-1', 'CRITICAL'),
        ],
        ...scan,
      },
    };
  };
  const renderFindings = async (publishedRevision: ReturnType<typeof findingsRevision>) => {
    const user = userEvent.setup();
    const publishedEnvironment = { ...custom, status: 'PUBLISHED', publishedRevisionId: 'r-1' };
    list.mockResolvedValue([publishedEnvironment, standard]);
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard'
        ? standardDetail
        : { environment: publishedEnvironment, revisions: [publishedRevision], publishedRevision },
    );
    render(<EnvironmentsTab />);
    await user.click(await screen.findByRole('button', { name: 'Details and evidence' }));
  };

  it('shows the findings total and says when the list is complete', async () => {
    await renderFindings(findingsRevision({}));

    const header = screen.getByRole('heading', { name: 'Security findings (4)' }).parentElement!;
    expect(header).toHaveTextContent('1 Critical · 2 High · 1 Low');
    expect(header).toHaveTextContent('All findings shown. One row per affected package.');
    expect(screen.getAllByText(/^CVE-2026-/).map((element) => element.textContent)).toEqual([
      'CVE-2026-1',
      'CVE-2026-6238',
      'CVE-2026-58055',
      'CVE-2026-9',
    ]);
  });

  it('keeps the truncated-list warning and the ECR link', async () => {
    await renderFindings(findingsRevision({ findingsTruncated: true }));

    const header = screen.getByRole('heading', { name: 'Security findings (4)' }).parentElement!;
    expect(header).not.toHaveTextContent('All findings shown');
    expect(header).toHaveTextContent('One row per affected package.');
    expect(screen.getByText(/may not hold every finding/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /View all findings in ECR/ })).toBeInTheDocument();
  });

  it('says the total of an incomplete scan is a minimum', async () => {
    await renderFindings(findingsRevision({ findingsTruncated: true, incomplete: true }));

    expect(
      screen.getByRole('heading', { name: 'Security findings (at least 4)' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/these counts are partial/)).toBeInTheDocument();
  });

  it('counts the rows when the scan has no severity counts, and names unknown severities', async () => {
    await renderFindings(findingsRevision({ severityCounts: {} }));
    expect(screen.getByRole('heading', { name: 'Security findings (4)' })).toBeInTheDocument();
    cleanup();
    // The detail is cached across renders; the second scan is a new read.
    (await import('@/lib/queryClient')).queryClient.clear();

    await renderFindings(findingsRevision({ severityCounts: { HIGH: 3, NEGLIGIBLE: 1 } }));
    const header = screen.getByRole('heading', { name: 'Security findings (4)' }).parentElement!;
    expect(header).toHaveTextContent('3 High · 1 NEGLIGIBLE');
  });

  it('keeps the evidence open while the revisions refresh', async () => {
    const user = userEvent.setup();
    const publishedEnvironment = { ...custom, status: 'PUBLISHED', publishedRevisionId: 'r-1' };
    const publishedRevision = { ...revision, status: 'PUBLISHED', scanFindings };
    const publishedDetail = {
      environment: publishedEnvironment,
      revisions: [publishedRevision],
      publishedRevision,
    };
    list.mockResolvedValue([publishedEnvironment, standard]);
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard' ? standardDetail : publishedDetail,
    );

    render(<EnvironmentsTab />);
    await user.click(await screen.findByRole('button', { name: 'Details and evidence' }));
    const calls = get.mock.calls.length;
    let finishRefresh: (value: unknown) => void = () => undefined;
    get.mockImplementationOnce(
      () => new Promise((resolve) => (finishRefresh = () => resolve(publishedDetail))),
    );
    await user.click(screen.getByRole('button', { name: 'Refresh revisions' }));

    expect(get).toHaveBeenCalledTimes(calls + 1);
    expect(screen.getByRole('button', { name: 'Refresh revisions' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Details and evidence' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    finishRefresh(publishedDetail);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Refresh revisions' })).toHaveAttribute(
        'aria-disabled',
        'false',
      ),
    );
    expect(screen.getByRole('button', { name: 'Details and evidence' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('keeps definition edits made while the revisions refresh', async () => {
    const user = userEvent.setup();
    const publishedEnvironment = { ...custom, status: 'PUBLISHED', publishedRevisionId: 'r-1' };
    const publishedRevision = { ...revision, status: 'PUBLISHED', scanFindings };
    const publishedDetail = {
      environment: publishedEnvironment,
      revisions: [publishedRevision],
      publishedRevision,
    };
    list.mockResolvedValue([publishedEnvironment, standard]);
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard' ? standardDetail : publishedDetail,
    );

    render(<EnvironmentsTab />);
    await screen.findByRole('button', { name: 'Refresh revisions' });
    let finishRefresh: () => void = () => undefined;
    get.mockImplementationOnce(
      () => new Promise((resolve) => (finishRefresh = () => resolve(publishedDetail))),
    );
    await user.click(screen.getByRole('button', { name: 'Refresh revisions' }));
    await user.click(screen.getByRole('tab', { name: /Definition/ }));
    const name = screen.getByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Edited during refresh');

    finishRefresh();
    await user.click(screen.getByRole('tab', { name: /Revisions/ }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Refresh revisions' })).toHaveAttribute(
        'aria-disabled',
        'false',
      ),
    );
    await user.click(screen.getByRole('tab', { name: /Definition/ }));

    expect(screen.getByLabelText('Name')).toHaveValue('Edited during refresh');
  });

  it('keeps definition edits made while a status poll is pending', async () => {
    const user = userEvent.setup();
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const buildingEnvironment = { ...custom, status: 'BUILDING' };
    const buildingRevision = { ...revision, status: 'BUILDING' };
    const buildingDetail = {
      environment: buildingEnvironment,
      revisions: [buildingRevision],
      publishedRevision: null,
    };
    list.mockResolvedValue([buildingEnvironment, standard]);
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard' ? standardDetail : buildingDetail,
    );
    const poll = () => {
      const call = setIntervalSpy.mock.calls.filter(([, delay]) => delay === 8000).at(-1);
      if (!call) throw new Error('No status poll is registered');
      (call[0] as () => void)();
    };

    try {
      render(<EnvironmentsTab />);
      await screen.findByRole('button', { name: 'Refresh revisions' });
      let finishPoll: () => void = () => undefined;
      get.mockImplementationOnce(
        () => new Promise((resolve) => (finishPoll = () => resolve(buildingDetail))),
      );
      act(poll);
      await user.click(screen.getByRole('tab', { name: /Definition/ }));
      const name = screen.getByLabelText('Name');
      await user.clear(name);
      await user.type(name, 'Edited during poll');

      await act(async () => finishPoll());

      expect(screen.getByLabelText('Name')).toHaveValue('Edited during poll');
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it('keeps the evidence open after a revision action reloads the environment', async () => {
    const user = userEvent.setup();
    const readyEnvironment = { ...custom, status: 'READY' };
    const readyRevision = { ...revision, status: 'READY', scanFindings };
    const readyDetail = {
      environment: readyEnvironment,
      revisions: [readyRevision],
      publishedRevision: null,
    };
    list.mockResolvedValue([readyEnvironment, standard]);
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard' ? standardDetail : readyDetail,
    );

    render(<EnvironmentsTab />);
    await user.click(await screen.findByRole('button', { name: 'Details and evidence' }));
    const calls = get.mock.calls.length;
    let finishReload: () => void = () => undefined;
    get.mockImplementationOnce(
      () => new Promise((resolve) => (finishReload = () => resolve(readyDetail))),
    );
    await user.click(screen.getByRole('button', { name: 'Publish' }));

    await waitFor(() => expect(get).toHaveBeenCalledTimes(calls + 1));
    expect(screen.getByRole('button', { name: 'Details and evidence' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    finishReload();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Publish' })).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Details and evidence' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('shows why a refresh failed and keeps the revision on screen', async () => {
    const user = userEvent.setup();
    const publishedEnvironment = { ...custom, status: 'PUBLISHED', publishedRevisionId: 'r-1' };
    const publishedRevision = { ...revision, status: 'PUBLISHED', scanFindings };
    list.mockResolvedValue([publishedEnvironment, standard]);
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard'
        ? standardDetail
        : { environment: publishedEnvironment, revisions: [publishedRevision], publishedRevision },
    );

    render(<EnvironmentsTab />);
    await user.click(await screen.findByRole('button', { name: 'Details and evidence' }));
    get.mockRejectedValueOnce(new Error('Service unavailable'));
    await user.click(screen.getByRole('button', { name: 'Refresh revisions' }));

    expect(await screen.findByText('Service unavailable')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Details and evidence' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await user.click(screen.getByRole('button', { name: 'Refresh revisions' }));
    await waitFor(() => expect(screen.queryByText('Service unavailable')).not.toBeInTheDocument());
  });

  it('builds advanced settings with structured rows', async () => {
    const user = userEvent.setup();
    create.mockResolvedValue({
      environment: custom,
      revision,
    });

    render(<EnvironmentsTab />);
    await screen.findByText('Environment details');
    await user.click(screen.getByRole('button', { name: 'New environment' }));
    expect(screen.getByRole('complementary', { name: 'Composition summary' })).toBeInTheDocument();
    await user.type(screen.getByLabelText('Name'), 'Native Build');
    await user.click(screen.getByRole('button', { name: /Advanced settings/ }));
    await user.click(screen.getByRole('button', { name: 'Add package' }));
    await user.type(screen.getByLabelText('Package name 1'), 'libssl-dev');
    await user.type(screen.getByLabelText('Package version 1'), '3.0.17-1~deb12u2');
    await user.click(screen.getByRole('button', { name: 'Add variable' }));
    await user.type(screen.getByLabelText('Variable name 1'), 'BUILD_MODE');
    await user.type(screen.getByLabelText('Variable value 1'), 'release');
    await user.click(screen.getByRole('button', { name: 'Create draft' }));

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        recipe: expect.objectContaining({
          aptPackages: [{ name: 'libssl-dev', version: '3.0.17-1~deb12u2' }],
          environmentVariables: { BUILD_MODE: 'release' },
        }),
      }),
    );
  });

  it('points a read-only fixed-tool environment at an action the UI actually offers', async () => {
    const fixedToolRevision = {
      ...revision,
      status: 'PUBLISHED',
      recipe: standardRecipe,
      flattenedRecipe: standardRecipe,
    };
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard'
        ? standardDetail
        : {
            environment: { ...custom, status: 'PUBLISHED', publishedRevisionId: 'r-1' },
            revisions: [fixedToolRevision],
            publishedRevision: fixedToolRevision,
          },
    );

    render(<EnvironmentsTab />);

    expect(await screen.findByText(/This fixed-tool environment is read-only/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retire' })).toBeInTheDocument();
    expect(screen.queryByText(/Reset/)).not.toBeInTheDocument();
  });

  describe('overlapping detail reads', () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
      });
      return { promise, resolve, reject };
    };
    const customDetail = (name: string, status = 'DRAFT') => ({
      environment: { ...custom, name },
      revisions: [{ ...revision, status }],
      publishedRevision: null,
    });
    const settle = () => act(async () => await new Promise((done) => setTimeout(done, 0)));
    // Answers the next reads of the custom environment in order; the base
    // environment read of the form keeps answering immediately.
    const readCustomAs = (...reads: Promise<ReturnType<typeof customDetail>>[]) =>
      get.mockImplementation((environmentId: string) =>
        environmentId === 'standard'
          ? Promise.resolve(standardDetail)
          : (reads.shift() ?? Promise.resolve(customDetail('Custom'))),
      );

    it('keeps the newer read when an older poll answers last', async () => {
      const user = userEvent.setup();
      const setIntervalSpy = vi.spyOn(window, 'setInterval');
      readCustomAs(Promise.resolve(customDetail('Custom', 'BUILDING')));
      render(<EnvironmentsTab />);
      expect(await screen.findByRole('heading', { name: 'Custom' })).toBeInTheDocument();
      const poll = setIntervalSpy.mock.calls.findLast(([, delay]) => delay === 8000)?.[0];
      setIntervalSpy.mockRestore();
      expect(poll).toBeTypeOf('function');

      const older = deferred<ReturnType<typeof customDetail>>();
      const newer = deferred<ReturnType<typeof customDetail>>();
      readCustomAs(older.promise, newer.promise);
      act(() => (poll as () => void)());
      await user.click(screen.getByRole('button', { name: 'Refresh revisions' }));

      newer.resolve(customDetail('Custom newer read', 'BUILDING'));
      expect(await screen.findByRole('heading', { name: 'Custom newer read' })).toBeInTheDocument();
      older.resolve(customDetail('Custom older read', 'BUILDING'));
      await settle();

      expect(screen.getByRole('heading', { name: 'Custom newer read' })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Custom older read' })).not.toBeInTheDocument();
    });

    // Runs the 8-second poll the screen registered last, as the timer would:
    // the screen registers a new one when the unsaved state changes.
    const capturePoll = async (...reads: Promise<ReturnType<typeof customDetail>>[]) => {
      const setIntervalSpy = vi.spyOn(window, 'setInterval');
      const clearIntervalSpy = vi.spyOn(window, 'clearInterval');
      onTestFinished(() => {
        setIntervalSpy.mockRestore();
        clearIntervalSpy.mockRestore();
      });
      readCustomAs(...reads);
      render(<EnvironmentsTab />);
      expect(await screen.findByRole('heading', { name: 'Custom' })).toBeInTheDocument();
      const latestPoll = () =>
        setIntervalSpy.mock.calls.findLast(([, delay]) => delay === 8000)?.[0];
      expect(latestPoll()).toBeTypeOf('function');
      return () =>
        act(() => {
          const index = setIntervalSpy.mock.calls.findLastIndex(([, delay]) => delay === 8000);
          const timer = setIntervalSpy.mock.results[index]?.value;
          if (!clearIntervalSpy.mock.calls.some(([cleared]) => cleared === timer))
            (latestPoll() as () => void)();
        });
    };
    const customReads = () =>
      get.mock.calls.filter(([environmentId]) => environmentId === 'custom');

    it('does not start a poll while a refresh is pending', async () => {
      const user = userEvent.setup();
      const poll = await capturePoll(Promise.resolve(customDetail('Custom', 'BUILDING')));

      const refresh = deferred<ReturnType<typeof customDetail>>();
      readCustomAs(refresh.promise);
      await user.click(screen.getByRole('button', { name: 'Refresh revisions' }));
      const readsBeforePoll = customReads().length;
      poll();
      expect(customReads()).toHaveLength(readsBeforePoll);

      refresh.resolve(customDetail('Custom refreshed read', 'BUILDING'));
      expect(
        await screen.findByRole('heading', { name: 'Custom refreshed read' }),
      ).toBeInTheDocument();
    });

    it('shows poll answers that keep arriving after the next poll is due', async () => {
      const poll = await capturePoll(Promise.resolve(customDetail('Custom', 'BUILDING')));

      // Every read takes longer than the 8-second interval (polls at 8, 16,
      // 24 and 32 s; answers at 17, 25 and 33 s).
      const pending: ReturnType<typeof deferred<ReturnType<typeof customDetail>>>[] = [];
      get.mockImplementation((environmentId: string) => {
        if (environmentId === 'standard') return Promise.resolve(standardDetail);
        const read = deferred<ReturnType<typeof customDetail>>();
        pending.push(read);
        return read.promise;
      });
      const answerOldest = () =>
        act(async () => pending.shift()?.resolve(customDetail('Custom', 'READY')));
      poll();
      poll();
      await answerOldest();
      poll();
      await answerOldest();
      poll();
      await answerOldest();

      expect(await screen.findByRole('button', { name: 'Publish' })).toBeInTheDocument();
    });

    const savedDetail = {
      environment: { ...custom, name: 'Renamed', currentRevisionId: 'r-2' },
      revisions: [
        { ...revision, revisionId: 'r-2', status: 'DRAFT' },
        { ...revision, status: 'BUILDING' },
      ],
      publishedRevision: null,
    };
    const buildingDetail = {
      environment: custom,
      revisions: [{ ...revision, status: 'BUILDING' }],
      publishedRevision: null,
    };
    const saveRename = async (user: ReturnType<typeof userEvent.setup>) => {
      await user.click(screen.getByRole('tab', { name: /Definition/ }));
      const name = screen.getByLabelText('Name');
      await user.clear(name);
      await user.type(name, 'Renamed');
      await user.click(screen.getByRole('button', { name: 'Save as new revision' }));
      await waitFor(() => expect(update).toHaveBeenCalled());
    };
    const expectSavedRevision = async (user: ReturnType<typeof userEvent.setup>) => {
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Save as new revision' })).toBeDisabled(),
      );
      expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument();
      await user.click(screen.getByRole('tab', { name: /Revisions/ }));
      expect(screen.getByRole('combobox', { name: 'Revision' })).toHaveTextContent('Revision 2');
    };
    type Read = Promise<ReturnType<typeof customDetail>>;

    it('selects the saved revision when a poll comes due during the save refresh', async () => {
      const user = userEvent.setup();
      const poll = await capturePoll(Promise.resolve(customDetail('Custom', 'BUILDING')));
      update.mockResolvedValue({});
      const saveRefresh = deferred<typeof savedDetail>();
      const pollRead = deferred<typeof buildingDetail>();
      readCustomAs(saveRefresh.promise as Read, pollRead.promise as Read);

      await saveRename(user);
      await waitFor(() => expect(customReads().length).toBeGreaterThan(1));
      poll();
      // The poll answers first, with the revision that was building.
      await act(async () => pollRead.resolve(buildingDetail));
      await act(async () => saveRefresh.resolve(savedDetail));

      await expectSavedRevision(user);
    });

    it('selects the saved revision when a poll read was pending before the save', async () => {
      const user = userEvent.setup();
      const poll = await capturePoll(Promise.resolve(customDetail('Custom', 'BUILDING')));
      update.mockResolvedValue({});
      const pollRead = deferred<typeof buildingDetail>();
      const saveRefresh = deferred<typeof savedDetail>();
      readCustomAs(pollRead.promise as Read, saveRefresh.promise as Read);

      poll();
      await saveRename(user);
      await act(async () => pollRead.resolve(buildingDetail));
      await act(async () => saveRefresh.resolve(savedDetail));

      await expectSavedRevision(user);
    });

    it('ignores Refresh while the save follow-up read is pending', async () => {
      const user = userEvent.setup();
      await capturePoll(Promise.resolve(customDetail('Custom', 'BUILDING')));
      update.mockResolvedValue({});
      const saveRefresh = deferred<typeof savedDetail>();
      readCustomAs(saveRefresh.promise as Read);

      await saveRename(user);
      await waitFor(() => expect(customReads().length).toBeGreaterThan(1));
      const readsBeforeRefresh = customReads().length;
      await user.click(screen.getByRole('tab', { name: /Revisions/ }));
      await user.click(screen.getByRole('button', { name: 'Refresh revisions' }));
      expect(customReads()).toHaveLength(readsBeforeRefresh);
      await act(async () => saveRefresh.resolve(savedDetail));
      await user.click(screen.getByRole('tab', { name: /Definition/ }));

      await expectSavedRevision(user);
    });

    it('ignores Refresh while the rebuild follow-up read is pending', async () => {
      const user = userEvent.setup();
      const outdated = { ...custom, status: 'FAILED', updateAvailable: true };
      const failedRevision = { ...revision, status: 'FAILED' };
      const outdatedDetail = {
        environment: outdated,
        revisions: [failedRevision],
        publishedRevision: null,
      };
      list.mockResolvedValue([outdated, standard]);
      const followUp = deferred<typeof outdatedDetail>();
      get.mockImplementation((environmentId: string) =>
        environmentId === 'standard'
          ? Promise.resolve(standardDetail)
          : customReads().length <= 1
            ? Promise.resolve(outdatedDetail)
            : followUp.promise,
      );
      rebuild.mockResolvedValue({});

      render(<EnvironmentsTab />);
      await user.click(await screen.findByRole('button', { name: 'Rebuild on latest base' }));
      await waitFor(() => expect(customReads().length).toBeGreaterThan(1));
      const readsBeforeRefresh = customReads().length;
      await user.click(screen.getByRole('button', { name: 'Refresh revisions' }));
      expect(customReads()).toHaveLength(readsBeforeRefresh);
      await act(async () => followUp.resolve(outdatedDetail));

      await user.click(screen.getByRole('button', { name: 'Refresh revisions' }));
      await waitFor(() => expect(customReads()).toHaveLength(readsBeforeRefresh + 1));
    });

    it('disables Cancel while the new environment is being created', async () => {
      const user = userEvent.setup();
      const creating = deferred<object>();
      create.mockReturnValue(creating.promise);
      readCustomAs(Promise.resolve(customDetail('Custom')) as Read);

      render(<EnvironmentsTab />);
      await screen.findByText('Environment details');
      await user.click(screen.getByRole('button', { name: 'New environment' }));
      await user.type(screen.getByLabelText('Name'), 'Generated Name');
      await user.click(screen.getByRole('button', { name: 'Create draft' }));
      await waitFor(() => expect(create).toHaveBeenCalled());

      expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
      await act(async () => creating.reject(new Error('stop')));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled());
    });

    it('does not start a poll while the save itself is in flight', async () => {
      const user = userEvent.setup();
      const poll = await capturePoll(Promise.resolve(customDetail('Custom', 'BUILDING')));
      const saving = deferred<object>();
      update.mockReturnValue(saving.promise);
      readCustomAs(Promise.resolve(savedDetail) as Read);

      await saveRename(user);
      const readsBeforePoll = customReads().length;
      poll();
      expect(customReads()).toHaveLength(readsBeforePoll);
      await act(async () => saving.resolve({}));

      await expectSavedRevision(user);
    });

    it('ignores a read of an environment that is no longer selected', async () => {
      const user = userEvent.setup();
      const pending = deferred<ReturnType<typeof customDetail>>();
      readCustomAs(pending.promise);
      render(<EnvironmentsTab />);

      await user.click(await screen.findByRole('button', { name: /Standard Node\/Python/ }));
      expect(
        await screen.findByRole('heading', { name: 'Standard Node/Python' }),
      ).toBeInTheDocument();
      pending.resolve(customDetail('Custom'));
      await settle();

      expect(screen.getByRole('heading', { name: 'Standard Node/Python' })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Custom' })).not.toBeInTheDocument();
    });

    it('keeps the create form when a pending read answers', async () => {
      const user = userEvent.setup();
      const pending = deferred<ReturnType<typeof customDetail>>();
      list.mockResolvedValue([custom]);
      readCustomAs(pending.promise);
      render(<EnvironmentsTab />);

      await user.click(await screen.findByRole('button', { name: 'New environment' }));
      await user.type(screen.getByLabelText('Name'), 'Team image');
      pending.resolve(customDetail('Custom'));
      await settle();

      expect(screen.getByRole('heading', { name: 'Create an environment' })).toBeInTheDocument();
      expect(screen.getByLabelText('Name')).toHaveValue('Team image');
    });

    it('does not report the failure of a read that was superseded', async () => {
      const user = userEvent.setup();
      const pending = deferred<ReturnType<typeof customDetail>>();
      readCustomAs(pending.promise);
      render(<EnvironmentsTab />);

      await user.click(await screen.findByRole('button', { name: /Standard Node\/Python/ }));
      expect(
        await screen.findByRole('heading', { name: 'Standard Node/Python' }),
      ).toBeInTheDocument();
      pending.reject(new Error('Custom read failed'));
      await settle();

      expect(screen.queryByText('Custom read failed')).not.toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Standard Node/Python' })).toBeInTheDocument();
    });
  });

  it('leaves the definition clean after Save as new revision', async () => {
    const user = userEvent.setup();
    const renamedRevision = { ...revision, revisionId: 'r-2' };
    update.mockImplementation(async () => {
      get.mockImplementation(async (environmentId: string) =>
        environmentId === 'standard'
          ? standardDetail
          : {
              environment: { ...custom, name: 'Renamed', currentRevisionId: 'r-2' },
              revisions: [renamedRevision, revision],
              publishedRevision: null,
            },
      );
      return { environment: { ...custom, name: 'Renamed' }, revision: renamedRevision };
    });
    render(<EnvironmentsTab />);
    const name = await screen.findByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Renamed');
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save as new revision' }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    await waitFor(
      () => {
        expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Save as new revision' })).toBeDisabled();
      },
      { timeout: 1500 },
    );
  });

  it('discards typed edits when Discard changes confirms a rebuild on the latest base', async () => {
    const user = userEvent.setup();
    const outdated = { ...custom, status: 'UPDATE_AVAILABLE', updateAvailable: true };
    list.mockResolvedValue([outdated, standard]);
    const published = { ...revision, status: 'PUBLISHED' };
    get.mockImplementation(async (environmentId: string) =>
      environmentId === 'standard'
        ? standardDetail
        : { environment: outdated, revisions: [published], publishedRevision: published },
    );
    rebuild.mockImplementation(async () => {
      const building = { ...revision, revisionId: 'r-new', status: 'BUILDING' };
      get.mockImplementation(async (environmentId: string) =>
        environmentId === 'standard'
          ? standardDetail
          : {
              environment: {
                ...outdated,
                status: 'BUILDING',
                updateAvailable: false,
                currentRevisionId: 'r-new',
              },
              revisions: [building, published],
              publishedRevision: published,
            },
      );
      return { environment: outdated, revision: building };
    });
    render(<EnvironmentsTab />);
    await screen.findByRole('button', { name: 'Rebuild on latest base' });
    await user.click(screen.getByRole('tab', { name: /Definition/ }));
    const name = await screen.findByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Typed then discarded');
    await user.click(screen.getByRole('button', { name: 'Rebuild on latest base' }));
    await user.click(await screen.findByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(rebuild).toHaveBeenCalledWith('custom'));
    await user.click(screen.getByRole('tab', { name: /Definition/ }));
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue('Custom'), {
      timeout: 1500,
    });
  });

  describe('default environment for new spaces', () => {
    const teamBase = {
      ...custom,
      environmentId: 'team-base',
      name: 'Team Base',
      status: 'PUBLISHED',
      currentRevisionId: 'r-2',
      publishedRevisionId: 'r-2',
    };
    const teamBaseRevision = {
      ...revision,
      environmentId: 'team-base',
      revisionId: 'r-2',
      status: 'PUBLISHED',
    };

    beforeEach(() => {
      list.mockResolvedValue([teamBase, standard]);
      get.mockImplementation(async (environmentId: string) =>
        environmentId === 'standard'
          ? standardDetail
          : {
              environment: teamBase,
              revisions: [teamBaseRevision],
              publishedRevision: teamBaseRevision,
            },
      );
    });

    it('sets a published environment as the default after confirmation', async () => {
      const user = userEvent.setup();
      setDefault.mockResolvedValue({
        environmentId: 'team-base',
        updatedAt: null,
        updatedBy: null,
      });
      render(<EnvironmentsTab />);

      await user.click(await screen.findByRole('button', { name: 'Set as default' }));
      const dialog = await screen.findByRole('alertdialog');
      expect(within(dialog).getByText('Use Team Base for new spaces?')).toBeInTheDocument();
      await user.click(within(dialog).getByRole('button', { name: 'Set as default' }));

      await waitFor(() => expect(setDefault).toHaveBeenCalledWith('team-base'));
    });

    it('marks the default and will not retire it', async () => {
      getDefault.mockResolvedValue({
        environmentId: 'team-base',
        updatedAt: null,
        updatedBy: null,
      });
      render(<EnvironmentsTab />);

      expect(await screen.findByText('Default for new spaces')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Set as default' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Retire/ })).toBeDisabled();
      expect(retire).not.toHaveBeenCalled();
    });

    it('offers no default action while the setting is unavailable', async () => {
      getDefault.mockRejectedValue(new Error('Forbidden'));
      render(<EnvironmentsTab />);

      expect(await screen.findByRole('button', { name: /Retire/ })).toBeEnabled();
      expect(screen.queryByRole('button', { name: 'Set as default' })).not.toBeInTheDocument();
    });
  });
});
