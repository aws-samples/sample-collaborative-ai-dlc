import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@/test/query';
import userEvent from '@testing-library/user-event';

const list = vi.fn();
const create = vi.fn();
const createVersion = vi.fn();
const updateVersion = vi.fn();
const build = vi.fn();
const retry = vi.fn();
const publish = vi.fn();
const acceptFindings = vi.fn();
const recommend = vi.fn();
const capabilities = vi.fn();

vi.mock('@/services/environments', () => ({
  environmentsService: {
    capabilities: (...args: unknown[]) => capabilities(...args),
  },
  toolsService: {
    list: (...args: unknown[]) => list(...args),
    create: (...args: unknown[]) => create(...args),
    createVersion: (...args: unknown[]) => createVersion(...args),
    updateVersion: (...args: unknown[]) => updateVersion(...args),
    build: (...args: unknown[]) => build(...args),
    retry: (...args: unknown[]) => retry(...args),
    acceptFindings: (...args: unknown[]) => acceptFindings(...args),
    publish: (...args: unknown[]) => publish(...args),
    recommend: (...args: unknown[]) => recommend(...args),
  },
}));

vi.mock('@/lib/settingsQueries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/settingsQueries')>();
  return {
    ...actual,
    toolsQuery: (publishedOnly = false) => ({
      ...actual.toolsQuery(publishedOnly),
      queryFn: () => list(publishedOnly),
    }),
  };
});

import { ToolsRegistry } from './ToolsRegistry';
import { rustInstallerScript } from './tool-presets';
import { ApiError } from '@/services/api';

const publishedVersion = {
  toolId: 'go',
  versionId: 'tv-go-1',
  status: 'PUBLISHED' as const,
  definition: {
    schemaVersion: 1 as const,
    version: '1.24.6',
    source: { type: 'https' as const, url: 'https://go.dev/dl/go1.24.6.linux-arm64.tar.gz' },
    installer: { mode: 'generated' as const, stripComponents: 1 },
    executables: [{ name: 'go', path: 'bin/go' }],
    dependencies: [],
    aptPackages: [],
    environmentVariables: { GOROOT: '${TOOL_ROOT}' },
    verification: {
      preset: 'go' as const,
      versionCommand: { argv: ['go', 'version'], expected: 'go1.24.6' },
      script: '',
      files: [],
    },
  },
  system: true,
  autoBuild: false,
  buildAttempt: 1,
  imageUri: 'registry/tools',
  imageDigest: `sha256:${'a'.repeat(64)}`,
  imageSizeBytes: 100,
  source: {
    requestedUrl: 'https://go.dev/dl/go1.24.6.linux-arm64.tar.gz',
    resolvedUrl: 'https://go.dev/dl/go1.24.6.linux-arm64.tar.gz',
    sha256: 'b'.repeat(64),
    sizeBytes: 100,
    trustLevel: 'PUBLISHER_VERIFIED' as const,
  },
  createdAt: '2026-08-13T00:00:00.000Z',
  updatedAt: '2026-08-13T00:00:00.000Z',
  publishedAt: '2026-08-13T00:00:00.000Z',
};

const goTool = {
  toolId: 'go',
  name: 'Go SDK',
  description: 'Go toolchain',
  category: 'language-sdk',
  publisher: 'The Go project',
  system: true,
  recommendedVersionId: null,
  versions: [publishedVersion],
  createdAt: '2026-08-13T00:00:00.000Z',
  updatedAt: '2026-08-13T00:00:00.000Z',
};

describe('ToolsRegistry', () => {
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
    capabilities.mockResolvedValue({ instancesCompute: false, amd64CoreImage: false });
    list.mockResolvedValue([]);
    create.mockImplementation(async (input: { name: string }) => ({
      toolId: input.name === '.NET SDK' ? 'dotnet-sdk' : 'rust-toolchain',
      name: input.name,
      description: '',
      category: 'language-sdk',
      publisher: input.name === '.NET SDK' ? 'Microsoft' : '',
      system: false,
      recommendedVersionId: null,
      versions: [],
      createdAt: '2026-08-13T00:00:00.000Z',
      updatedAt: '2026-08-13T00:00:00.000Z',
    }));
    createVersion.mockImplementation(async (toolId: string) => ({
      tool: { toolId },
      version: {
        toolId,
        versionId: toolId === 'dotnet-sdk' ? 'tv-dotnet-8' : 'tv-rust-1',
        status: 'DRAFT',
      },
    }));
    build.mockResolvedValue({});
    retry.mockResolvedValue({});
    acceptFindings.mockResolvedValue({});
    updateVersion.mockResolvedValue({
      tool: { toolId: 'go' },
      version: { ...publishedVersion, status: 'FAILED' },
    });
  });

  it('creates and builds a .NET SDK version from the verification preset', async () => {
    const user = userEvent.setup();
    render(<ToolsRegistry />);

    await user.click(await screen.findByRole('button', { name: 'New tool family' }));
    await user.type(screen.getByLabelText('Name'), '.NET SDK');
    await user.type(screen.getByLabelText('Publisher'), 'Microsoft');
    await user.type(screen.getByLabelText('Exact version'), '8.0.408');
    await user.click(screen.getByLabelText('Tool type'));
    await user.click(await screen.findByRole('option', { name: '.NET SDK' }));
    await user.type(
      screen.getByLabelText('Linux ARM64 download URL'),
      'https://download.visualstudio.microsoft.com/dotnet-sdk-8.0.408-linux-arm64.tar.gz',
    );
    await user.click(screen.getByRole('button', { name: 'Create and start build' }));

    expect(create).toHaveBeenCalledWith({
      name: '.NET SDK',
      description: '',
      category: 'language-sdk',
      publisher: 'Microsoft',
    });
    expect(createVersion).toHaveBeenCalledWith(
      'dotnet-sdk',
      expect.objectContaining({
        version: '8.0.408',
        source: expect.objectContaining({
          url: 'https://download.visualstudio.microsoft.com/dotnet-sdk-8.0.408-linux-arm64.tar.gz',
        }),
        installer: { mode: 'generated', stripComponents: 0 },
        executables: [{ name: 'dotnet', path: 'dotnet' }],
        environmentVariables: { DOTNET_ROOT: '${TOOL_ROOT}' },
        verification: {
          preset: 'dotnet',
          versionCommand: { argv: ['dotnet', '--version'], expected: '8.0.408' },
          script: '',
          files: [],
        },
      }),
    );
    expect(build).toHaveBeenCalledWith('dotnet-sdk', 'tv-dotnet-8');
  });

  it('adds Amazon Corretto as a Java distribution in the existing tool family', async () => {
    const user = userEvent.setup();
    const temurinVersion = {
      ...publishedVersion,
      toolId: 'java',
      versionId: 'tv-java-temurin',
      definition: {
        ...publishedVersion.definition,
        version: '21.0.8',
        distribution: 'Eclipse Temurin',
        publisher: 'Eclipse Adoptium',
        executables: [
          { name: 'java', path: 'bin/java' },
          { name: 'javac', path: 'bin/javac' },
        ],
        environmentVariables: { JAVA_HOME: '${TOOL_ROOT}' },
        verification: {
          preset: 'java' as const,
          versionCommand: { argv: ['java', '-version'], expected: '21.0.8' },
          script: '',
          files: [],
        },
      },
    };
    const javaTool = {
      ...goTool,
      toolId: 'java',
      name: 'Java JDK',
      publisher: 'Eclipse Temurin',
      recommendedVersionId: temurinVersion.versionId,
      versions: [temurinVersion],
    };
    list.mockResolvedValue([javaTool]);
    createVersion.mockResolvedValue({
      tool: javaTool,
      version: { ...temurinVersion, versionId: 'tv-java-corretto', status: 'DRAFT' },
    });

    render(<ToolsRegistry />);

    await user.click(await screen.findByRole('button', { name: 'Add distribution or version' }));
    expect(screen.getByText(/Java JDK settings are applied automatically/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Tool type')).not.toBeInTheDocument();
    expect(screen.getByText('Recommend')).toBeInTheDocument();
    expect(screen.getByLabelText('Publisher')).toHaveValue('');
    await user.clear(screen.getByLabelText('Distribution'));
    await user.type(screen.getByLabelText('Distribution'), 'Amazon Corretto');
    await user.clear(screen.getByLabelText('Publisher'));
    await user.type(screen.getByLabelText('Publisher'), 'Amazon Web Services');
    await user.type(screen.getByLabelText('Exact version'), '21.0.8.9.1');
    await user.type(
      screen.getByLabelText('Linux ARM64 download URL'),
      'https://corretto.aws/downloads/resources/21.0.8.9.1/amazon-corretto-21.0.8.9.1-linux-aarch64.tar.gz',
    );
    await user.click(screen.getByRole('button', { name: 'Create and start build' }));

    expect(createVersion).toHaveBeenCalledWith(
      'java',
      expect.objectContaining({
        version: '21.0.8.9.1',
        distribution: 'Amazon Corretto',
        publisher: 'Amazon Web Services',
        verification: expect.objectContaining({ preset: 'java' }),
      }),
    );
    expect(build).toHaveBeenCalledWith('java', 'tv-java-corretto');
  });

  it.each([
    { toolId: 'maven', name: 'Apache Maven', command: ['mvn', '--version'] },
    { toolId: 'gradle', name: 'Gradle', command: ['gradle', '--version'] },
  ] as const)(
    'keeps the Java dependency on a new $name version',
    async ({ toolId, name, command }) => {
      const user = userEvent.setup();
      const current = {
        ...publishedVersion,
        toolId,
        versionId: `tv-${toolId}-current`,
        definition: {
          ...publishedVersion.definition,
          version: '3.9.11',
          executables: [{ name: command[0], path: `bin/${command[0]}` }],
          dependencies: ['java'],
          environmentVariables: {},
          verification: {
            preset: toolId,
            versionCommand: { argv: [...command], expected: '3.9.11' },
            script: '',
            files: [],
          },
        },
      };
      const tool = {
        ...goTool,
        toolId,
        name,
        publisher: name,
        recommendedVersionId: current.versionId,
        versions: [current],
      };
      list.mockResolvedValue([tool]);
      createVersion.mockResolvedValue({
        tool,
        version: { ...current, versionId: `tv-${toolId}-next`, status: 'DRAFT' },
      });

      render(<ToolsRegistry />);

      await user.click(await screen.findByRole('button', { name: 'Add distribution or version' }));
      await user.type(screen.getByLabelText('Publisher'), name);
      await user.type(screen.getByLabelText('Exact version'), '3.9.16');
      await user.type(
        screen.getByLabelText('Linux ARM64 download URL'),
        `https://example.com/${toolId}-3.9.16-bin.tar.gz`,
      );
      await user.click(screen.getByRole('button', { name: 'Create and start build' }));

      expect(createVersion).toHaveBeenCalledWith(
        toolId,
        expect.objectContaining({
          version: '3.9.16',
          dependencies: ['java'],
          verification: expect.objectContaining({ preset: toolId }),
        }),
      );
    },
  );

  it.each([
    { scenario: 'a family without versions', referenceDependencies: null },
    { scenario: 'a reference version stored without Java', referenceDependencies: [] },
  ])(
    'starts a new Apache Maven version with Java from $scenario',
    async ({ referenceDependencies }) => {
      const user = userEvent.setup();
      const reference = referenceDependencies && {
        ...publishedVersion,
        toolId: 'maven',
        versionId: 'tv-maven-old',
        definition: {
          ...publishedVersion.definition,
          version: '3.9.16',
          executables: [{ name: 'mvn', path: 'bin/mvn' }],
          dependencies: referenceDependencies,
          environmentVariables: {},
          verification: {
            preset: 'maven' as const,
            versionCommand: { argv: ['mvn', '--version'], expected: '3.9.16' },
            script: '',
            files: [],
          },
        },
      };
      const tool = {
        ...goTool,
        toolId: 'maven',
        name: 'Apache Maven',
        publisher: 'Apache Software Foundation',
        recommendedVersionId: reference ? reference.versionId : undefined,
        versions: reference ? [reference] : [],
      };
      list.mockResolvedValue([tool]);
      createVersion.mockResolvedValue({
        tool,
        version: {
          ...publishedVersion,
          toolId: 'maven',
          versionId: 'tv-maven-next',
          status: 'DRAFT',
        },
      });

      render(<ToolsRegistry />);

      await user.click(await screen.findByRole('button', { name: 'Add distribution or version' }));
      await user.type(screen.getByLabelText('Publisher'), 'Apache Software Foundation');
      await user.type(screen.getByLabelText('Exact version'), '3.9.17');
      await user.type(
        screen.getByLabelText('Linux ARM64 download URL'),
        'https://example.com/maven-3.9.17-bin.tar.gz',
      );
      await user.click(screen.getByRole('button', { name: 'Create and start build' }));

      expect(createVersion).toHaveBeenCalledWith(
        'maven',
        expect.objectContaining({
          version: '3.9.17',
          dependencies: ['java'],
          verification: expect.objectContaining({ preset: 'maven' }),
        }),
      );
    },
  );

  it('requires a publisher for an added distribution instead of inheriting the family publisher', async () => {
    const user = userEvent.setup();
    list.mockResolvedValue([
      {
        ...goTool,
        toolId: 'java',
        name: 'Java JDK',
        publisher: 'Eclipse Adoptium',
      },
    ]);

    render(<ToolsRegistry />);

    await user.click(await screen.findByRole('button', { name: 'Add distribution or version' }));
    await user.clear(screen.getByLabelText('Distribution'));
    await user.type(screen.getByLabelText('Distribution'), 'Amazon Corretto');
    await user.type(screen.getByLabelText('Exact version'), '21.0.8.9.1');
    await user.type(
      screen.getByLabelText('Linux ARM64 download URL'),
      'https://corretto.aws/downloads/resources/21.0.8.9.1/amazon-corretto-21.0.8.9.1-linux-aarch64.tar.gz',
    );
    await user.click(screen.getByRole('button', { name: 'Create and start build' }));

    expect(screen.getByText('Name the publisher for this distribution.')).toBeInTheDocument();
    expect(createVersion).not.toHaveBeenCalled();
  });

  it('hides search and filter while the catalog is short enough to scan', async () => {
    list.mockResolvedValue([goTool, { ...goTool, toolId: 'rust', name: 'Rust Toolchain' }]);

    render(<ToolsRegistry />);

    expect(await screen.findByRole('button', { name: /Rust Toolchain/ })).toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'Tools' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Search tools')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Filter tools')).not.toBeInTheDocument();
  });

  it('searches and filters tool families by their current lifecycle status', async () => {
    const user = userEvent.setup();
    const failedTool = {
      ...goTool,
      toolId: 'rust',
      name: 'Rust Toolchain',
      description: 'Rust compiler and package manager',
      versions: [{ ...publishedVersion, toolId: 'rust', status: 'FAILED' as const }],
    };
    const fillersToReachSearchThreshold = ['java', 'maven', 'gradle', 'dotnet'].map((toolId) => ({
      ...goTool,
      toolId,
      name: `${toolId} family`,
    }));
    list.mockResolvedValue([goTool, failedTool, ...fillersToReachSearchThreshold]);

    render(<ToolsRegistry />);

    const search = await screen.findByLabelText('Search tools');
    expect(screen.getByRole('button', { name: /Go SDK/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Rust Toolchain/ })).toBeInTheDocument();

    await user.type(search, 'rust');
    expect(screen.queryByRole('button', { name: /Go SDK/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Rust Toolchain/ })).toHaveTextContent(
      'Correct or retry the failed build',
    );

    await user.clear(search);
    await user.click(screen.getByLabelText('Filter tools'));
    await user.click(await screen.findByRole('option', { name: 'Needs attention' }));
    expect(screen.queryByRole('button', { name: /Go SDK/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Rust Toolchain/ })).toBeInTheDocument();
  });

  it('does not mistake JavaScript tool families for Java JDKs', async () => {
    const user = userEvent.setup();
    list.mockResolvedValue([
      {
        ...goTool,
        toolId: 'javascript-cli',
        name: 'JavaScript CLI',
        recommendedVersionId: null,
        versions: [],
      },
    ]);

    render(<ToolsRegistry />);

    await user.click(await screen.findByRole('button', { name: 'Add distribution or version' }));
    expect(screen.getByText(/Other CLI settings are applied automatically/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Tool type')).not.toBeInTheDocument();
  });

  it('shows field-level API validation instead of a generic definition error', async () => {
    const user = userEvent.setup();
    list.mockResolvedValue([goTool]);
    createVersion.mockRejectedValue(
      new ApiError(400, 'Invalid tool version definition', {
        issues: [
          {
            path: 'executables.0.path',
            message: 'executable path must stay inside the tool',
          },
        ],
      }),
    );

    render(<ToolsRegistry />);

    await user.click(await screen.findByRole('button', { name: 'Add distribution or version' }));
    await user.type(screen.getByLabelText('Publisher'), 'The Go project');
    await user.type(screen.getByLabelText('Exact version'), '1.25.0');
    await user.type(
      screen.getByLabelText('Linux ARM64 download URL'),
      'https://go.dev/dl/go1.25.0.linux-arm64.tar.gz',
    );
    await user.click(screen.getByRole('button', { name: 'Create and start build' }));

    expect(await screen.findByText(/Check these fields/)).toBeInTheDocument();
    expect(
      screen.getByText(/Executables: executable path must stay inside the tool/),
    ).toBeInTheDocument();
  });

  it('shows live build progress and the CodeBuild link in the lifecycle', async () => {
    const buildingVersion = {
      ...publishedVersion,
      status: 'BUILDING' as const,
      source: null,
      imageUri: null,
      imageDigest: null,
      imageSizeBytes: null,
      buildLogUrl: 'https://console.aws.amazon.com/codesuite/codebuild/builds/example',
      verification: null,
    };
    list.mockResolvedValue([{ ...goTool, versions: [buildingVersion] }]);

    render(<ToolsRegistry />);

    expect(await screen.findByText(/CodeBuild is downloading the source/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /CodeBuild logs/ })).toHaveAttribute(
      'href',
      buildingVersion.buildLogUrl,
    );
    expect(screen.getByText('Check')).toBeInTheDocument();
    expect(screen.getByText('Recommend')).toBeInTheDocument();
  });

  it('polls a building version through a refresh of the cached list while visible', async () => {
    const buildingVersion = {
      ...publishedVersion,
      status: 'BUILDING' as const,
      verification: null,
    };
    list.mockResolvedValue([{ ...goTool, versions: [buildingVersion] }]);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<ToolsRegistry />);
      expect(await screen.findByText(/CodeBuild is downloading the source/)).toBeInTheDocument();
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

  it('uses the sandboxed vendor installer and native compiler prerequisite for Rust', async () => {
    const user = userEvent.setup();
    render(<ToolsRegistry />);

    await user.click(await screen.findByRole('button', { name: 'New tool family' }));
    await user.type(screen.getByLabelText('Name'), 'Rust Toolchain');
    await user.type(screen.getByLabelText('Exact version'), '1.89.0');
    await user.click(screen.getByLabelText('Tool type'));
    await user.click(await screen.findByRole('option', { name: 'Rust toolchain' }));
    await user.type(
      screen.getByLabelText('Linux ARM64 download URL'),
      'https://static.rust-lang.org/dist/rust-1.89.0-aarch64-unknown-linux-gnu.tar.gz',
    );
    await user.click(screen.getByRole('button', { name: 'Create and start build' }));

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ category: 'language-sdk' }));
    expect(createVersion).toHaveBeenCalledWith(
      'rust-toolchain',
      expect.objectContaining({
        installer: expect.objectContaining({
          mode: 'script',
          script: expect.stringContaining('--disable-ldconfig'),
        }),
        aptPackages: [{ name: 'build-essential', version: '12.12' }],
        verification: expect.objectContaining({ preset: 'rust' }),
      }),
    );
  });

  it('edits and retries a failed tool version without creating a duplicate', async () => {
    const user = userEvent.setup();
    const failedVersion = {
      ...publishedVersion,
      status: 'FAILED' as const,
      failure: { reason: 'installer_failed', detail: 'archive layout changed' },
    };
    const failedTool = { ...goTool, versions: [failedVersion] };
    list.mockResolvedValue([failedTool]);
    updateVersion.mockResolvedValue({
      tool: failedTool,
      version: failedVersion,
    });

    render(<ToolsRegistry />);

    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(screen.getByLabelText('Exact version')).toBeDisabled();
    await user.clear(screen.getByLabelText('Root folders to remove'));
    await user.type(screen.getByLabelText('Root folders to remove'), '0');
    await user.click(screen.getByRole('button', { name: 'Save and rebuild' }));

    expect(create).not.toHaveBeenCalled();
    expect(createVersion).not.toHaveBeenCalled();
    expect(updateVersion).toHaveBeenCalledWith(
      'go',
      'tv-go-1',
      expect.objectContaining({
        version: '1.24.6',
        installer: { mode: 'generated', stripComponents: 0 },
      }),
    );
    expect(retry).toHaveBeenCalledWith('go', 'tv-go-1');
  });

  it.each([
    ['PUBLISHER_VERIFIED', 'Publisher verified'],
    ['PLATFORM_PINNED', 'Platform pinned'],
  ] as const)('shows %s source trust as %s in evidence', async (trustLevel, label) => {
    list.mockResolvedValue([
      {
        ...goTool,
        versions: [
          {
            ...publishedVersion,
            source: { ...publishedVersion.source, trustLevel },
          },
        ],
      },
    ]);

    render(<ToolsRegistry />);

    await userEvent.click(
      await screen.findByRole('button', {
        name: 'Details and evidence',
      }),
    );
    expect(await screen.findByText(label)).toBeInTheDocument();
    expect(screen.getByText('Download complete')).toBeInTheDocument();
  });

  it.each([
    [0, ''],
    [null, ''],
    [undefined, ''],
    [100 * 1024 * 1024, '100.0 MiB'],
  ])('renders tool artifact size %s without stray text', async (imageSizeBytes, sizeLabel) => {
    const user = userEvent.setup();
    list.mockResolvedValue([{ ...goTool, versions: [{ ...publishedVersion, imageSizeBytes }] }]);

    render(<ToolsRegistry />);
    await user.click(await screen.findByRole('button', { name: 'Details and evidence' }));

    const artifactCard = screen.getByText('Artifact').parentElement;
    expect(artifactCard?.textContent).toBe(`ArtifactImage created${sizeLabel}`);
  });

  it('lets an administrator explicitly recommend a published version', async () => {
    const user = userEvent.setup();
    list.mockResolvedValue([goTool]);
    recommend.mockResolvedValue({ tool: { ...goTool, recommendedVersionId: 'tv-go-1' } });

    render(<ToolsRegistry />);

    expect(await screen.findByRole('button', { name: 'Details and evidence' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(screen.queryByText('Download complete')).not.toBeInTheDocument();
    expect(screen.queryByText(/Recommendations are replaced/)).not.toBeInTheDocument();

    await user.click(await screen.findByRole('button', { name: 'Make recommended' }));
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', {
        name: 'Make recommended',
      }),
    );
    expect(recommend).toHaveBeenCalledWith('go', 'tv-go-1');
  });

  it('replaces an existing recommendation without requiring a removal step', async () => {
    const user = userEvent.setup();
    const current = {
      ...publishedVersion,
      versionId: 'tv-java-temurin',
      definition: {
        ...publishedVersion.definition,
        distribution: 'Eclipse Temurin',
        version: '21.0.8',
      },
    };
    const candidate = {
      ...publishedVersion,
      versionId: 'tv-java-corretto',
      definition: {
        ...publishedVersion.definition,
        distribution: 'Amazon Corretto',
        publisher: 'Amazon Web Services',
        version: '21.0.8.9.1',
      },
    };
    const javaTool = {
      ...goTool,
      toolId: 'java',
      name: 'Java JDK',
      recommendedVersionId: current.versionId,
      versions: [candidate, current],
    };
    list.mockResolvedValue([javaTool]);
    recommend.mockResolvedValue({
      tool: { ...javaTool, recommendedVersionId: candidate.versionId },
    });

    render(<ToolsRegistry />);

    await user.click(await screen.findByRole('button', { name: 'Replace recommendation' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('Replace Eclipse Temurin as recommended?');
    await user.click(
      within(dialog).getByRole('button', {
        name: 'Replace recommendation',
      }),
    );

    expect(recommend).toHaveBeenCalledWith('java', 'tv-java-corretto');
  });

  it('asks before publishing and says what the stored scan found and when', async () => {
    const user = userEvent.setup();
    publish.mockResolvedValue({});
    const readyVersion = {
      ...publishedVersion,
      status: 'READY' as const,
      publishedAt: undefined,
      scanFindings: {
        status: 'ACTIVE',
        severityCounts: { CRITICAL: 1, HIGH: 13 },
        findings: [],
        evaluatedAt: '2026-11-22T10:00:00.000Z',
      },
      securityFindingsAcceptedAt: '2026-11-22T11:00:00.000Z',
      securityFindingsAcceptedBy: 'admin@example.com',
    };
    list.mockResolvedValue([{ ...goTool, versions: [readyVersion] }]);
    render(<ToolsRegistry />);

    await user.click(await screen.findByRole('button', { name: 'Publish' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('Publish Go SDK 1.24.6?');
    expect(dialog).toHaveTextContent(
      `The package scan on ${new Date('2026-11-22T10:00:00.000Z').toLocaleString()} found 1 Critical and 13 High findings, which an administrator accepted.`,
    );
    expect(dialog).toHaveTextContent('a published version cannot be unpublished');
    expect(publish).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: 'Publish' }));
    expect(publish).toHaveBeenCalledWith('go', 'tv-go-1');
  });

  it('does not publish when the administrator cancels', async () => {
    const user = userEvent.setup();
    const readyVersion = { ...publishedVersion, status: 'READY' as const, publishedAt: undefined };
    list.mockResolvedValue([{ ...goTool, versions: [readyVersion] }]);
    render(<ToolsRegistry />);

    await user.click(await screen.findByRole('button', { name: 'Publish' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    ['no stored scan', undefined, 'No stored package scan result is available for this version.'],
    [
      'a partial scan without a date',
      { status: 'ACTIVE', severityCounts: { HIGH: 2 }, findings: [], incomplete: true },
      'The package scan found at least 0 Critical and 2 High findings.',
    ],
    [
      'a clean scan',
      { status: 'COMPLETE', severityCounts: {}, findings: [], evaluatedAt: 'not a date' },
      'The package scan found 0 Critical and 0 High findings.',
    ],
    [
      'an expired scan',
      { status: 'SCAN_ELIGIBILITY_EXPIRED', severityCounts: {}, findings: [] },
      'ECR no longer scans this image because its scan eligibility expired. No package finding was checked.',
    ],
    [
      'an image ECR could not scan, accepted',
      { status: 'UNSUPPORTED', description: null, severityCounts: {}, findings: [] },
      'ECR could not scan this image. No package finding was checked; an administrator continued without a scan.',
    ],
  ])('says what the publish decision rests on with %s', async (name, scanFindings, summary) => {
    const user = userEvent.setup();
    const readyVersion = {
      ...publishedVersion,
      status: 'READY' as const,
      publishedAt: undefined,
      scanFindings,
      ...(name.endsWith('accepted')
        ? { securityFindingsAcceptedAt: '2026-11-22T11:00:00.000Z' }
        : {}),
    };
    list.mockResolvedValue([{ ...goTool, versions: [readyVersion] }]);
    render(<ToolsRegistry />);

    await user.click(await screen.findByRole('button', { name: 'Publish' }));
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      `${summary} The scan is not checked again before publishing, and a published version cannot be unpublished.`,
    );
  });

  it('explains why a ready version cannot be rebuilt while a dependency is missing', async () => {
    const readyVersion = {
      ...publishedVersion,
      status: 'READY' as const,
      publishedAt: undefined,
      definition: { ...publishedVersion.definition, dependencies: ['java'] },
    };
    list.mockResolvedValue([{ ...goTool, versions: [readyVersion] }]);
    render(<ToolsRegistry />);

    expect(await screen.findByRole('button', { name: 'Rebuild and re-check' })).toBeDisabled();
    expect(screen.getByText(/before building this version/)).toBeInTheDocument();
  });

  it('rebuilds and re-checks a ready version after confirmation', async () => {
    const user = userEvent.setup();
    const readyVersion = { ...publishedVersion, status: 'READY' as const, publishedAt: undefined };
    list.mockResolvedValue([{ ...goTool, versions: [readyVersion] }]);
    render(<ToolsRegistry />);

    await user.click(await screen.findByRole('button', { name: 'Rebuild and re-check' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('the current acceptance is discarded');
    expect(dialog).toHaveTextContent('can only be partly read');
    expect(dialog).toHaveTextContent('otherwise it returns to Ready');
    expect(retry).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Rebuild and re-check' }));
    expect(retry).toHaveBeenCalledWith('go', 'tv-go-1');
  });

  it('requires explicit acceptance when ECR cannot scan a tool artifact', async () => {
    const user = userEvent.setup();
    const unsupportedVersion = {
      ...publishedVersion,
      status: 'SECURITY_REVIEW' as const,
      imageUri: '123456789012.dkr.ecr.eu-west-1.amazonaws.com/managed-tools',
      scanFindings: {
        status: 'UNSUPPORTED',
        description:
          'UnsupportedImageError: The operating system and/or package manager are not supported.',
        severityCounts: {},
        findings: [],
        evaluatedAt: '2026-11-27T10:00:00.000Z',
      },
    };
    list.mockResolvedValue([{ ...goTool, versions: [unsupportedVersion] }]);
    render(<ToolsRegistry />);

    // Once in the tool list, once in the version select — not a third time beside it.
    expect(await screen.findAllByText('Scan unavailable')).toHaveLength(2);
    expect(screen.getByRole('combobox', { name: 'Tool version' })).toHaveTextContent(
      'Scan unavailable',
    );
    expect(screen.getByRole('combobox', { name: 'Tool version' })).not.toHaveClass('font-mono');
    expect(
      screen.getByText(
        'ECR could not scan this image: the operating system and/or package manager are not supported. This is a scan limitation, not a detected vulnerability. The platform checks the scan again periodically, for example after enhanced scanning is turned on in the ECR registry settings. You can also rebuild the version or continue without a scan.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/image format/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Rebuild' }));
    expect(retry).toHaveBeenCalledWith('go', 'tv-go-1');
    expect(screen.getByRole('link', { name: /Open image in AWS/ })).toHaveAttribute(
      'href',
      'https://eu-west-1.console.aws.amazon.com/ecr/repositories/private/123456789012/managed-tools?region=eu-west-1',
    );
    await user.click(screen.getByRole('button', { name: 'Continue without scan' }));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('No package finding was checked.');
    expect(screen.getByRole('alertdialog')).not.toHaveTextContent('periodically');
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      'Continue only when you trust the publisher and download source.',
    );
    await user.click(screen.getByRole('button', { name: 'Continue after review' }));
    expect(acceptFindings).toHaveBeenCalledWith('go', 'tv-go-1', {
      imageDigest: publishedVersion.imageDigest,
      scanEvaluatedAt: '2026-11-27T10:00:00.000Z',
    });
  });

  it('shows the new scan when it changed while the continue dialog was open', async () => {
    const user = userEvent.setup();
    const imageDigest = `sha256:${'d'.repeat(64)}`;
    const unavailable = {
      ...publishedVersion,
      status: 'SECURITY_REVIEW' as const,
      imageDigest,
      scanFindings: {
        status: 'UNSUPPORTED',
        description: null,
        severityCounts: {},
        findings: [],
        evaluatedAt: '2026-11-27T10:00:00.000Z',
      },
    };
    const rescanned = {
      ...unavailable,
      scanFindings: {
        status: 'ACTIVE',
        severityCounts: { CRITICAL: 1 },
        findings: [
          {
            id: 'CVE-2026-9',
            severity: 'CRITICAL',
            packageName: 'openssl',
            packageVersion: '3.0.0',
            uri: null,
          },
        ],
        findingsTruncated: false,
        evaluatedAt: '2026-11-27T10:15:00.000Z',
      },
    };
    list
      .mockResolvedValueOnce([{ ...goTool, versions: [unavailable] }])
      .mockResolvedValue([{ ...goTool, versions: [rescanned] }]);
    acceptFindings.mockRejectedValueOnce(
      new ApiError(409, 'The scan changed after it was shown. Review it and decide again.', {
        error: 'The scan changed after it was shown. Review it and decide again.',
        code: 'TOOL_SCAN_CHANGED',
      }),
    );
    render(<ToolsRegistry />);

    await user.click(await screen.findByRole('button', { name: 'Continue without scan' }));
    await user.click(screen.getByRole('button', { name: 'Continue after review' }));

    expect(
      await screen.findByText('The scan changed after it was shown. Review it and decide again.'),
    ).toBeInTheDocument();
    expect(await screen.findByText('CVE-2026-9')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Continue without scan' })).not.toBeInTheDocument();
    expect(acceptFindings).toHaveBeenCalledOnce();
  });

  it('says ECR could not scan a tool image when it gave no reason', async () => {
    const unsupportedVersion = {
      ...publishedVersion,
      status: 'SECURITY_REVIEW' as const,
      scanFindings: { status: 'UNSUPPORTED', description: null, severityCounts: {}, findings: [] },
    };
    list.mockResolvedValue([{ ...goTool, versions: [unsupportedVersion] }]);
    render(<ToolsRegistry />);

    expect(
      await screen.findByText(/^ECR could not scan this image\. This is a scan limitation/),
    ).toBeInTheDocument();
  });

  it('offers a rebuild when ECR no longer scans a tool image', async () => {
    const user = userEvent.setup();
    const expiredVersion = {
      ...publishedVersion,
      status: 'SECURITY_REVIEW' as const,
      imageUri: '123456789012.dkr.ecr.eu-west-1.amazonaws.com/managed-tools',
      scanFindings: {
        status: 'SCAN_ELIGIBILITY_EXPIRED',
        description: 'The image is no longer eligible for scanning.',
        severityCounts: {},
        findings: [],
      },
    };
    list.mockResolvedValue([{ ...goTool, versions: [expiredVersion] }]);
    render(<ToolsRegistry />);

    expect((await screen.findAllByText('Scan expired')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Rebuild to scan a new image').length).toBeGreaterThan(0);
    expect(
      screen.getByText(
        'ECR no longer scans this image because its scan eligibility expired. Rebuild the version to build and scan a new image, or continue without a scan.',
      ),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Rebuild' }));
    expect(retry).toHaveBeenCalledWith('go', 'tv-go-1');
    // Publishing without a scan stays possible, as for any image ECR cannot scan.
    expect(screen.getByRole('button', { name: 'Continue without scan' })).toBeInTheDocument();
  });

  it('says the counts of an incomplete tool scan are partial before an admin accepts it', async () => {
    const user = userEvent.setup();
    const imageDigest = `sha256:${'c'.repeat(64)}`;
    const reviewVersion = {
      ...publishedVersion,
      status: 'SECURITY_REVIEW' as const,
      imageUri: '123456789012.dkr.ecr.eu-west-1.amazonaws.com/managed-tools',
      imageDigest,
      scanFindings: {
        status: 'ACTIVE',
        severityCounts: { CRITICAL: 1 },
        findings: [
          {
            id: 'CVE-2026-2',
            severity: 'CRITICAL',
            packageName: 'stdlib',
            packageVersion: 'go1.27.4',
            uri: null,
          },
        ],
        findingsTruncated: true,
        incomplete: true,
      },
    };
    list.mockResolvedValue([{ ...goTool, versions: [reviewVersion] }]);
    render(<ToolsRegistry />);

    expect(await screen.findByText(/these counts are partial/)).toBeInTheDocument();
    expect(
      screen.getByText(/The part of the scan the platform read holds 1 Critical and 0 High/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/ECR found 1 Critical and 0 High/)).not.toBeInTheDocument();
    expect(screen.getByText('CVE-2026-2')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /View all findings in ECR/ })).toHaveAttribute(
      'href',
      `https://eu-west-1.console.aws.amazon.com/ecr/repositories/private/123456789012/managed-tools/_/image/sha256%3A${'c'.repeat(64)}/details?region=eu-west-1`,
    );
    await user.click(screen.getByRole('button', { name: 'Review package findings' }));
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      'The part it read holds 1 Critical and 0 High package findings',
    );
    await user.click(screen.getByRole('button', { name: 'Accept findings' }));
    expect(acceptFindings).toHaveBeenCalledWith('go', 'tv-go-1', {
      imageDigest,
      scanEvaluatedAt: null,
    });
  });

  it('lists the findings in Details and evidence in the order of the accept preview', async () => {
    const user = userEvent.setup();
    const finding = (id: string, severity: string) => ({
      id,
      severity,
      packageName: 'stdlib',
      packageVersion: 'go1.27.4',
      uri: null,
    });
    const reviewVersion = {
      ...publishedVersion,
      status: 'SECURITY_REVIEW' as const,
      scanFindings: {
        status: 'ACTIVE',
        severityCounts: { HIGH: 1, MEDIUM: 2 },
        findings: [
          finding('CVE-2026-30', 'MEDIUM'),
          finding('CVE-2026-10', 'HIGH'),
          finding('CVE-2026-20', 'MEDIUM'),
        ],
      },
    };
    list.mockResolvedValue([{ ...goTool, versions: [reviewVersion] }]);
    render(<ToolsRegistry />);

    const ids = () => screen.getAllByText(/^CVE-2026-\d+$/).map((node) => node.textContent);
    expect(await screen.findByText('CVE-2026-10')).toBeInTheDocument();
    expect(ids()).toEqual(['CVE-2026-10', 'CVE-2026-20', 'CVE-2026-30']);
    await user.click(screen.getByRole('button', { name: 'Review package findings' }));
    const preview = within(screen.getByRole('alertdialog'))
      .getAllByText(/^CVE-2026-\d+$/)
      .map((node) => node.textContent);
    expect(preview).toEqual(['CVE-2026-10', 'CVE-2026-20', 'CVE-2026-30']);
  });

  it('shows an accepted ECR scan limitation as resolved evidence', async () => {
    const acceptedVersion = {
      ...publishedVersion,
      scanFindings: {
        status: 'UNSUPPORTED',
        description:
          'UnsupportedImageError: The operating system and/or package manager are not supported.',
        severityCounts: {},
        findings: [],
      },
      verification: {
        status: 'PASSED',
        securityScan: 'ACCEPTED',
        runtimeCompatibilityVersion: '1',
      },
      securityFindingsAcceptedAt: '2026-08-14T11:23:28.161Z',
      securityFindingsAcceptedBy: 'admin@example.com',
    };
    list.mockResolvedValue([{ ...goTool, versions: [acceptedVersion] }]);

    render(<ToolsRegistry />);

    await userEvent.click(
      await screen.findByRole('button', {
        name: 'Details and evidence',
      }),
    );
    expect(
      await screen.findByText('Automated package scan was unavailable and reviewed.'),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(
        'UnsupportedImageError: The operating system and/or package manager are not supported.',
      ),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(/Automated scan limitation reviewed by admin@example.com/),
    ).toBeInTheDocument();
  });

  it('shows dependent drafts as pending until the dependency is recommended', async () => {
    const user = userEvent.setup();
    const mavenVersion = {
      ...publishedVersion,
      toolId: 'maven',
      versionId: 'tv-maven-3',
      status: 'DRAFT' as const,
      definition: {
        ...publishedVersion.definition,
        version: '3.9.11',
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
    };
    const mavenTool = {
      ...goTool,
      toolId: 'maven',
      name: 'Apache Maven',
      recommendedVersionId: null,
      versions: [mavenVersion],
    };
    const javaTool = {
      ...goTool,
      toolId: 'java',
      name: 'Java JDK',
      recommendedVersionId: null,
      versions: [],
    };
    list.mockResolvedValue([mavenTool, javaTool]);

    render(<ToolsRegistry />);

    const prerequisite = await screen.findByText(
      'Publish and recommend Java JDK before building this version.',
    );
    expect(prerequisite.closest('[data-tone]')).toHaveAttribute('data-tone', 'warning');
    expect(screen.getByRole('button', { name: 'Build' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Open Java JDK' }));
    expect(screen.getByRole('heading', { name: 'Java JDK' })).toBeInTheDocument();
  });

  it('uses examples that match the tool type when adding a distribution', async () => {
    const user = userEvent.setup();
    const mavenVersion = {
      ...publishedVersion,
      toolId: 'maven',
      versionId: 'tv-maven-3',
      definition: {
        ...publishedVersion.definition,
        version: '3.9.11',
        distribution: 'Apache Maven',
        publisher: 'The Apache Software Foundation',
        verification: {
          preset: 'maven' as const,
          versionCommand: { argv: ['mvn', '--version'], expected: '3.9.11' },
          script: '',
          files: [],
        },
      },
    };
    list.mockResolvedValue([
      {
        ...goTool,
        toolId: 'maven',
        name: 'Apache Maven',
        publisher: 'The Apache Software Foundation',
        recommendedVersionId: mavenVersion.versionId,
        versions: [mavenVersion],
      },
    ]);

    render(<ToolsRegistry />);
    await user.click(await screen.findByRole('button', { name: 'Add distribution or version' }));

    expect(
      screen.getByRole('heading', { name: 'Add an Apache Maven distribution or version' }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Exact version')).toHaveAttribute('placeholder', '3.9.11');
    expect(screen.getByLabelText('Linux ARM64 download URL')).toHaveAttribute(
      'placeholder',
      expect.stringContaining('apache-maven-3.9.11'),
    );
    expect(screen.queryByText(/21\.0\.8\.9\.1/)).not.toBeInTheDocument();
    expect(screen.getByText(/Apache Maven settings are applied automatically/)).toBeInTheDocument();

    await user.type(screen.getByLabelText('Exact version'), 'latest');
    expect(
      screen.getByText('The version must start with a number, for example 3.9.11.'),
    ).toBeInTheDocument();
  });

  it('lists the package findings before an administrator accepts them', async () => {
    const user = userEvent.setup();
    const reviewVersion = {
      ...publishedVersion,
      status: 'SECURITY_REVIEW' as const,
      scanFindings: {
        status: 'COMPLETE',
        severityCounts: { CRITICAL: 1, HIGH: 1 },
        findings: [
          {
            id: 'CVE-2026-0001',
            severity: 'CRITICAL',
            packageName: 'libexample',
            packageVersion: '1.2.3',
          },
          {
            id: 'CVE-2026-0002',
            severity: 'HIGH',
            packageName: 'libother',
            packageVersion: '4.5.6',
          },
        ],
      },
    };
    list.mockResolvedValue([{ ...goTool, versions: [reviewVersion] }]);

    render(<ToolsRegistry />);
    await user.click(await screen.findByRole('button', { name: 'Review package findings' }));

    const dialog = screen.getByRole('alertdialog');
    const findings = within(dialog).getByRole('list', { name: 'Package findings' });
    expect(within(findings).getAllByRole('listitem')).toHaveLength(2);
    expect(within(findings).getByText('libexample 1.2.3')).toBeInTheDocument();
    expect(within(findings).getByText('Critical')).toBeInTheDocument();
    expect(within(findings).getByText('libother 4.5.6')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Accept findings' }));
    expect(acceptFindings).toHaveBeenCalledWith('go', 'tv-go-1', expect.any(Object));
  });

  it('presents a scan limitation as advisory rather than as a failure', async () => {
    const unsupportedVersion = {
      ...publishedVersion,
      status: 'SECURITY_REVIEW' as const,
      scanFindings: { status: 'UNSUPPORTED', severityCounts: {}, findings: [] },
    };
    const failedTool = {
      ...goTool,
      toolId: 'rust',
      name: 'Rust Toolchain',
      versions: [{ ...publishedVersion, toolId: 'rust', status: 'FAILED' as const }],
    };
    list.mockResolvedValue([{ ...goTool, versions: [unsupportedVersion] }, failedTool]);

    render(<ToolsRegistry />);

    const goItem = await screen.findByRole('button', { name: /Go SDK/ });
    expect(within(goItem).getByText('Scan unavailable').closest('[data-tone]')).toHaveAttribute(
      'data-tone',
      'neutral',
    );
    const rustItem = screen.getByRole('button', { name: /Rust Toolchain/ });
    expect(within(rustItem).getByText('Needs attention').closest('[data-tone]')).toHaveAttribute(
      'data-tone',
      'danger',
    );
  });

  describe('cloning a version as a new tool', () => {
    const goWithChecksum = {
      ...goTool,
      versions: [
        {
          ...publishedVersion,
          definition: {
            ...publishedVersion.definition,
            distribution: 'Go',
            publisher: 'Google',
            source: {
              type: 'https' as const,
              url: 'https://go.dev/dl/go1.24.6.linux-arm64.tar.gz',
              expectedChecksum: {
                algorithm: 'sha256' as const,
                value: 'c'.repeat(64),
                evidenceUrl: 'https://go.dev/dl/?mode=json',
              },
            },
            aptPackages: [{ name: 'git', version: '1:2.47.3-0+deb13u1' }],
          },
        },
      ],
    };

    it('opens a new tool family prefilled from the selected version, without its identity', async () => {
      const user = userEvent.setup();
      list.mockResolvedValue([goWithChecksum]);

      render(<ToolsRegistry />);
      await user.click(await screen.findByRole('button', { name: 'Clone as new tool' }));

      expect(
        screen.getByRole('heading', { name: 'New tool family from Go SDK 1.24.6' }),
      ).toBeInTheDocument();
      expect(screen.getByLabelText('Name')).toHaveValue('Go SDK copy');
      expect(screen.getByLabelText('Publisher')).toHaveValue('The Go project');
      expect(screen.getByLabelText('ID')).toHaveValue('');
      expect(screen.getByLabelText('Description')).toHaveValue('Go toolchain');
      expect(screen.getByLabelText('Exact version')).toHaveValue('');
      expect(screen.getByLabelText('Linux ARM64 download URL')).toHaveValue(
        'https://go.dev/dl/go1.24.6.linux-arm64.tar.gz',
      );
      // The copied definition is open to read.
      expect(screen.getByLabelText('Environment variables')).toHaveValue('GOROOT=${TOOL_ROOT}');
      expect(screen.getByLabelText('Required apt packages')).toHaveValue('git=1:2.47.3-0+deb13u1');
      expect(screen.getByLabelText('Version command')).toHaveValue('go version');
      expect(screen.getByLabelText('Expected output')).toHaveValue('');
      expect(screen.getByLabelText('Publisher checksum')).toHaveValue('');
      expect(screen.getByLabelText('Checksum evidence URL')).toHaveValue('');
    });

    it('creates the clone as a separate tool family with its first version', async () => {
      const user = userEvent.setup();
      list.mockResolvedValue([goWithChecksum]);
      create.mockResolvedValueOnce({
        ...goTool,
        toolId: 'go-1-23',
        name: 'Go SDK 1.23',
        versions: [],
      });

      render(<ToolsRegistry />);
      await user.click(await screen.findByRole('button', { name: 'Clone as new tool' }));
      const name = screen.getByLabelText('Name');
      await user.clear(name);
      await user.type(name, 'Go SDK 1.23');
      await user.type(screen.getByLabelText('ID'), 'go-1-23');
      await user.type(screen.getByLabelText('Exact version'), '1.23.12');
      const url = screen.getByLabelText('Linux ARM64 download URL');
      await user.clear(url);
      await user.type(url, 'https://go.dev/dl/go1.23.12.linux-arm64.tar.gz');
      // The Go preset derives the expected output from the new version.
      expect(screen.getByLabelText('Expected output')).toHaveValue('go1.23.12');
      await user.click(screen.getByRole('button', { name: 'Create and start build' }));

      expect(create).toHaveBeenCalledWith({
        toolId: 'go-1-23',
        name: 'Go SDK 1.23',
        description: 'Go toolchain',
        category: 'language-sdk',
        publisher: 'The Go project',
      });
      expect(createVersion).toHaveBeenCalledWith(
        'go-1-23',
        expect.objectContaining({
          version: '1.23.12',
          distribution: 'Go',
          source: { type: 'https', url: 'https://go.dev/dl/go1.23.12.linux-arm64.tar.gz' },
          environmentVariables: { GOROOT: '${TOOL_ROOT}' },
          aptPackages: [{ name: 'git', version: '1:2.47.3-0+deb13u1' }],
          verification: expect.objectContaining({
            versionCommand: { argv: ['go', 'version'], expected: 'go1.23.12' },
          }),
        }),
      );
      expect(createVersion).not.toHaveBeenCalledWith('go', expect.anything());
    });
  });

  describe('x86_64 builds', () => {
    const x86Version = {
      ...publishedVersion,
      versionId: 'tv-go-1-x86',
      definition: {
        ...publishedVersion.definition,
        architecture: 'x86_64' as const,
        source: { type: 'https' as const, url: 'https://go.dev/dl/go1.24.6.linux-amd64.tar.gz' },
      },
    };

    it('hides x86_64 authoring when the deployment has no amd64 core', async () => {
      list.mockResolvedValue([goTool]);
      render(<ToolsRegistry />);
      await screen.findByRole('button', { name: 'Make recommended' });
      expect(screen.queryByRole('button', { name: 'Add x86_64 build' })).not.toBeInTheDocument();
    });

    it('prefills an x86_64 build of the selected version with a fresh download', async () => {
      const user = userEvent.setup();
      capabilities.mockResolvedValue({ instancesCompute: true, amd64CoreImage: true });
      list.mockResolvedValue([goTool]);
      createVersion.mockResolvedValue({ tool: goTool, version: x86Version });
      build.mockResolvedValue({});

      render(<ToolsRegistry />);
      await user.click(await screen.findByRole('button', { name: 'Add x86_64 build' }));

      expect(screen.getByLabelText('Linux x86_64 download URL')).toHaveValue('');
      await user.type(
        screen.getByLabelText('Linux x86_64 download URL'),
        'https://go.dev/dl/go1.24.6.linux-amd64.tar.gz',
      );
      await user.click(screen.getByRole('button', { name: /build/i, hidden: false }));

      expect(createVersion).toHaveBeenCalledWith(
        'go',
        expect.objectContaining({
          version: '1.24.6',
          architecture: 'x86_64',
          source: expect.objectContaining({
            url: 'https://go.dev/dl/go1.24.6.linux-amd64.tar.gz',
          }),
        }),
      );
    });

    const rustArm64Version = {
      ...publishedVersion,
      toolId: 'rust',
      versionId: 'tv-rust-1',
      definition: {
        ...publishedVersion.definition,
        version: '1.89.0',
        source: {
          type: 'https' as const,
          url: 'https://static.rust-lang.org/dist/rust-1.89.0-aarch64-unknown-linux-gnu.tar.gz',
        },
        installer: { mode: 'script' as const, script: rustInstallerScript('arm64') },
        executables: [{ name: 'rustc', path: 'bin/rustc' }],
        aptPackages: [{ name: 'build-essential', version: '12.9' }],
        environmentVariables: {},
        verification: {
          preset: 'rust' as const,
          versionCommand: { argv: ['rustc', '--version'], expected: '1.89.0' },
          script: '',
          files: [],
        },
      },
    };
    const rustTool = {
      ...goTool,
      toolId: 'rust',
      name: 'Rust Toolchain',
      publisher: 'The Rust Project',
      recommendedVersionId: 'tv-rust-1',
      versions: [rustArm64Version],
    };
    const submittedScript = () => {
      const definition = createVersion.mock.calls.at(-1)?.[1] as {
        installer: { mode: string; script: string };
      };
      expect(definition.installer.mode).toBe('script');
      return definition.installer.script;
    };

    it('switches the Rust preset installer to the x86_64 triple with the architecture', async () => {
      const user = userEvent.setup();
      capabilities.mockResolvedValue({ instancesCompute: true, amd64CoreImage: true });
      render(<ToolsRegistry />);

      await user.click(await screen.findByRole('button', { name: 'New tool family' }));
      await user.type(screen.getByLabelText('Name'), 'Rust Toolchain');
      await user.type(screen.getByLabelText('Exact version'), '1.89.0');
      await user.click(screen.getByLabelText('Tool type'));
      await user.click(await screen.findByRole('option', { name: 'Rust toolchain' }));
      await user.click(screen.getByLabelText('Architecture'));
      await user.click(await screen.findByRole('option', { name: /^x86_64/ }));
      await user.type(
        screen.getByLabelText('Linux x86_64 download URL'),
        'https://static.rust-lang.org/dist/rust-1.89.0-x86_64-unknown-linux-gnu.tar.gz',
      );
      await user.click(screen.getByRole('button', { name: 'Create and start build' }));

      const script = submittedScript();
      expect(script).toContain('x86_64-unknown-linux-gnu');
      expect(script).not.toContain('aarch64');
      // Literal pin, not just preset equality: the install container drops
      // CAP_CHOWN, so extracting without --no-same-owner fails on archives
      // recording non-root ownership (mirrors lambda/environments/tool-catalog.js).
      expect(script).toContain('--no-same-owner');
      expect(script).toBe(rustInstallerScript('x86_64'));
    });

    it('uses the x86_64 Rust installer for Add x86_64 build of an arm64 version', async () => {
      const user = userEvent.setup();
      capabilities.mockResolvedValue({ instancesCompute: true, amd64CoreImage: true });
      list.mockResolvedValue([rustTool]);
      createVersion.mockResolvedValue({
        tool: rustTool,
        version: { ...rustArm64Version, versionId: 'tv-rust-1-x86', status: 'DRAFT' },
      });

      render(<ToolsRegistry />);
      await user.click(await screen.findByRole('button', { name: 'Add x86_64 build' }));
      await user.type(
        screen.getByLabelText('Linux x86_64 download URL'),
        'https://static.rust-lang.org/dist/rust-1.89.0-x86_64-unknown-linux-gnu.tar.gz',
      );
      await user.click(screen.getByRole('button', { name: /build/i, hidden: false }));

      expect(createVersion).toHaveBeenCalledWith(
        'rust',
        expect.objectContaining({ version: '1.89.0', architecture: 'x86_64' }),
      );
      const script = submittedScript();
      expect(script).toContain('x86_64-unknown-linux-gnu');
      expect(script).not.toContain('aarch64');
      expect(script).toContain('--no-same-owner');
    });

    it('keeps a hand-edited installer script on Add x86_64 build', async () => {
      const user = userEvent.setup();
      capabilities.mockResolvedValue({ instancesCompute: true, amd64CoreImage: true });
      const customScript = '#!/usr/bin/env bash\nset -e\n./custom-install.sh "$TOOL_OUTPUT"\n';
      const customVersion = {
        ...rustArm64Version,
        definition: {
          ...rustArm64Version.definition,
          installer: { mode: 'script' as const, script: customScript },
        },
      };
      const tool = { ...rustTool, versions: [customVersion] };
      list.mockResolvedValue([tool]);
      createVersion.mockResolvedValue({
        tool,
        version: { ...customVersion, versionId: 'tv-rust-1-x86', status: 'DRAFT' },
      });

      render(<ToolsRegistry />);
      await user.click(await screen.findByRole('button', { name: 'Add x86_64 build' }));
      await user.type(
        screen.getByLabelText('Linux x86_64 download URL'),
        'https://static.rust-lang.org/dist/rust-1.89.0-x86_64-unknown-linux-gnu.tar.gz',
      );
      await user.click(screen.getByRole('button', { name: /build/i, hidden: false }));

      expect(submittedScript()).toBe(customScript);
    });

    it('recommends per architecture without touching the arm64 recommendation', async () => {
      const user = userEvent.setup();
      capabilities.mockResolvedValue({ instancesCompute: true, amd64CoreImage: true });
      const tool = {
        ...goTool,
        recommendedVersionId: 'tv-go-1',
        recommendedX86_64VersionId: null,
        versions: [x86Version, publishedVersion],
      };
      list.mockResolvedValue([tool]);
      recommend.mockResolvedValue({ tool });

      render(<ToolsRegistry />);
      // The x86_64 build is not the arm64 recommendation, so it can be made
      // the x86_64 recommendation (not "replaced").
      await user.click(await screen.findByRole('button', { name: 'Make recommended' }));
      expect(
        within(screen.getByRole('alertdialog')).getByText(/x86_64 default/),
      ).toBeInTheDocument();
      await user.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Make recommended' }),
      );
      expect(recommend).toHaveBeenCalledWith('go', 'tv-go-1-x86');
    });
  });
});
