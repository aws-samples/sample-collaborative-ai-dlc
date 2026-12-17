// The AI-DLC source card of the space settings. The services are mocked; the
// harness applies a saved setting to the space the way the settings page does.

import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { ApiError } from '@/services/api';
import type { AidlcSource, MethodologyConnection, Project } from '@/services/projects';
import type { GitProvider, GitRepo } from '@/services/gitProvider';
import type { ProjectSourceControlStatus, SourceControlAuthType } from '@/services/sourceControl';

const update = vi.hoisted(() => vi.fn());
const getSpace = vi.hoisted(() => vi.fn());
vi.mock('@/services/projects', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/projects')>();
  return {
    ...actual,
    projectsService: { ...actual.projectsService, update, get: getSpace },
  };
});

const getStatus = vi.hoisted(() => vi.fn());
vi.mock('@/services/sourceControl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/sourceControl')>();
  return {
    ...actual,
    sourceControlService: { ...actual.sourceControlService, getStatus },
  };
});

const appListRepos = vi.hoisted(() => vi.fn());
const providerListRepos = vi.hoisted(() => vi.fn());
const getAuthUrl = vi.hoisted(() => vi.fn());
vi.mock('@/services/gitProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/gitProvider')>();
  return {
    ...actual,
    githubAppService: {
      ...actual.githubAppService,
      listRepos: appListRepos,
      discoverRepos: (...args: unknown[]) => appListRepos(args[2], args[3]),
    },
    getGitProviderService: (provider: GitProvider, instance?: string) => {
      const service = actual.getGitProviderService(provider, instance);
      const listRepos = () => providerListRepos(provider, instance);
      return {
        ...service,
        listRepos,
        discoverRepos: listRepos,
        getAuthUrl,
        // GitHub pages its personal list: serve it as a single page.
        ...(service.listReposPage
          ? { listReposPage: async () => ({ repos: await listRepos(), nextPage: null }) }
          : {}),
      };
    },
  };
});

vi.mock('@/hooks/useTrackerProviders', () => ({
  useTrackerProviders: () => ({
    providers: [{ id: 'bitbucket-issues', configured: true }],
    loading: false,
    failed: false,
  }),
}));

import { AidlcSourceCard } from './AidlcSourceCard';

const UPSTREAM_URL = 'https://github.com/awslabs/aidlc-workflows';
const DEFAULT_SOURCE: AidlcSource = {
  repository: UPSTREAM_URL,
  ref: '',
  isDefault: true,
  plugins: [],
};

// A space whose methodology is AI-DLC, with this AI-DLC source as its settings.
const space = (source?: Partial<AidlcSource>, over: Partial<Project> = {}) =>
  ({
    id: 'p1',
    name: 'Space',
    gitProvider: 'github',
    gitRepo: 'acme/api',
    repos: [{ url: 'acme/api', provider: 'github', role: 'primary' }],
    nativeMethodology: {
      id: 'aidlc',
      settings: source ? { ...DEFAULT_SOURCE, isDefault: false, ...source } : DEFAULT_SOURCE,
    },
    ...over,
  }) as Project;

// A connection the space holds for a repository of its setting, as the space
// response reports it to a member who is not an Owner.
const connection = (over: Partial<MethodologyConnection> = {}): MethodologyConnection => ({
  provider: 'github',
  repository: 'acme/aidlc',
  authType: 'github-oauth',
  status: 'active',
  invalidReason: null,
  verifiedAt: '2026-12-03T10:00:00.000Z',
  ...over,
});

// A space whose setting has these connections.
const connectedSpace = (
  source: Partial<AidlcSource>,
  connections: MethodologyConnection[],
  over: Partial<Project> = {},
) => {
  const project = space(source, over);
  return {
    ...project,
    nativeMethodology: { ...project.nativeMethodology, connections },
  } as Project;
};

const repo = (fullName: string, id = 1): GitRepo => ({
  id,
  name: fullName.split('/').at(-1) ?? fullName,
  fullName,
  private: false,
  defaultBranch: 'main',
});

const binding = (authType: SourceControlAuthType): ProjectSourceControlStatus => ({
  ready: true,
  repositories: [
    {
      provider: 'github',
      repo: 'acme/api',
      authType,
      status: 'active',
      invalidReason: null,
      capabilities: { repositoryWrite: true },
      verifiedAt: '2026-11-20T00:00:00Z',
      updatedAt: '2026-11-20T00:00:00Z',
    },
  ],
});

// The card as the General tab renders it: with the setting of the space.
const card = (
  project: Project,
  props: { canEdit: boolean; onProjectUpdated: (updates: Partial<Project>) => void },
) => (
  <AidlcSourceCard
    project={project}
    source={project.nativeMethodology?.settings ?? DEFAULT_SOURCE}
    connections={project.nativeMethodology?.connections}
    {...props}
  />
);

// Applies a saved setting to the space, as the settings page does.
function Harness({ initial, canEdit = true }: { initial: Project; canEdit?: boolean }) {
  const [project, setProject] = useState(initial);
  return card(project, {
    canEdit,
    onProjectUpdated: (updates) => setProject((current) => ({ ...current, ...updates })),
  });
}

const saveButton = () => screen.getByRole('button', { name: 'Save AI-DLC source' });

// The confirmation that the space may use the identity of the member who saves.
const CONFIRMATION = /^I confirm that this space may read these repositories/;
const confirmation = () => screen.getByRole('checkbox', { name: CONFIRMATION });

// The payload of the only save.
const savedPayload = () => {
  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.calls[0][0]).toBe('p1');
  return update.mock.calls[0][1];
};

const choose = async (user: ReturnType<typeof userEvent.setup>, select: string, option: string) => {
  await user.click(screen.getByRole('combobox', { name: select }));
  await user.click(await screen.findByRole('option', { name: option }));
};

// The open repository list of one row.
const repositoryList = (row = 'Source') =>
  within(screen.getByRole('group', { name: `${row} repository` }));

const pickRepository = async (
  user: ReturnType<typeof userEvent.setup>,
  repository: string,
  row = 'Source',
) => user.click(await repositoryList(row).findByRole('radio', { name: repository }));

beforeEach(() => {
  vi.clearAllMocks();
  // Radix Select relies on pointer-capture / scrollIntoView APIs jsdom doesn't
  // implement.
  window.HTMLElement.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
  window.HTMLElement.prototype.setPointerCapture = vi.fn();
  window.HTMLElement.prototype.releasePointerCapture = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  update.mockReset();
  // The card reads the space only after a refused connection.
  getSpace.mockReset().mockRejectedValue(new Error('space unavailable'));
  getStatus.mockReset().mockResolvedValue(binding('github-oauth'));
  appListRepos.mockReset().mockResolvedValue([]);
  providerListRepos.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe('AidlcSourceCard', () => {
  it.each(['Source', 'Plugin 1'])(
    'returns Bitbucket reauthorization for %s to General settings',
    async (row) => {
      const user = userEvent.setup();
      const reference = { provider: 'bitbucket' as const, repository: 'acme/aidlc', ref: 'main' };
      const initial = space(
        row === 'Source' ? reference : { ...DEFAULT_SOURCE, plugins: [reference] },
        {
          gitProvider: 'bitbucket',
          gitRepo: 'acme/api',
          repos: [
            {
              url: 'acme/api',
              provider: 'bitbucket',
              role: 'primary',
              detectedStack: '',
              addedAt: '2026-12-01T00:00:00Z',
            },
          ],
        },
      );
      providerListRepos.mockRejectedValue(new ApiError(401, 'Connection expired'));
      const location = { href: 'http://localhost/space/p1/settings?tab=general' };
      vi.stubGlobal('location', location);
      getAuthUrl.mockResolvedValue({ url: 'https://bitbucket.org/authorize' });
      render(<Harness initial={initial} />);
      await user.click(
        screen.getByRole('button', { name: `Change repository for ${row.toLowerCase()}` }),
      );
      await user.click(
        await repositoryList(row).findByRole('button', { name: 'Reauthorize Bitbucket' }),
      );
      await waitFor(() => expect(location.href).toBe('https://bitbucket.org/authorize'));
      expect(sessionStorage.getItem('oauth_return_to')).toBe('/space/p1/settings?tab=general');
      expect(update).not.toHaveBeenCalled();
    },
  );

  it('shows upstream AI-DLC and the Default mark for a space that set nothing', () => {
    render(<Harness initial={space(DEFAULT_SOURCE)} />);

    expect(screen.getByText('AI-DLC source')).toBeInTheDocument();
    expect(screen.getByText('Default')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Source' })).toHaveTextContent('AI-DLC upstream');
    expect(screen.getByText('awslabs/aidlc-workflows')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    expect(getStatus).not.toHaveBeenCalled();
  });

  it('saves a public URL with a ref and shows what the server stored', async () => {
    const user = userEvent.setup();
    // The server answers with the URL in its canonical form.
    update.mockResolvedValue({
      nativeMethodology: {
        id: 'aidlc',
        settings: {
          repository: 'https://github.com/acme/aidlc',
          ref: 'v1.2.0',
          isDefault: false,
          plugins: [],
        },
      },
    });
    render(<Harness initial={space()} />);

    await choose(user, 'Source', 'Public HTTPS URL');
    await user.type(
      screen.getByRole('textbox', { name: 'Source repository URL' }),
      'https://GitHub.com/acme/aidlc/',
    );
    await user.type(screen.getByRole('textbox', { name: 'Source ref' }), 'v1.2.0');
    await user.click(saveButton());

    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(savedPayload()).toStrictEqual({
      nativeMethodology: {
        id: 'aidlc',
        settings: { repository: 'https://GitHub.com/acme/aidlc/', ref: 'v1.2.0', plugins: [] },
        // A public URL has no connection.
        connections: [],
      },
    });
    expect(screen.getByRole('textbox', { name: 'Source repository URL' })).toHaveValue(
      'https://github.com/acme/aidlc',
    );
    expect(screen.queryByText('Default')).not.toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });

  it('shows upstream pinned to a ref as its URL', () => {
    render(<Harness initial={space({ ref: 'v2.0.0' })} />);

    expect(screen.getByRole('combobox', { name: 'Source' })).toHaveTextContent('Public HTTPS URL');
    expect(screen.getByRole('textbox', { name: 'Source repository URL' })).toHaveValue(
      UPSTREAM_URL,
    );
    expect(screen.getByRole('textbox', { name: 'Source ref' })).toHaveValue('v2.0.0');
    expect(screen.queryByText('Default')).not.toBeInTheDocument();
  });

  it('picks a repository of a connected provider and saves it with the provider', async () => {
    const user = userEvent.setup();
    providerListRepos.mockResolvedValue([repo('acme/aidlc-fork')]);
    update.mockResolvedValue({
      nativeMethodology: {
        id: 'aidlc',
        settings: {
          provider: 'github',
          repository: 'acme/aidlc-fork',
          ref: 'main',
          isDefault: false,
          plugins: [],
        },
      },
    });
    render(<Harness initial={space()} />);

    await choose(user, 'Source', 'Repository of a connected provider');
    expect(screen.getByRole('combobox', { name: 'Source provider' })).toHaveTextContent('GitHub');
    expect(screen.getByText('No repository chosen')).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    // Nothing is asked of the provider before a picker is opened.
    expect(getStatus).not.toHaveBeenCalled();
    expect(providerListRepos).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Choose repository for source' }));
    await pickRepository(user, 'acme/aidlc-fork');

    // The list stays open with the pick marked, so the keyboard keeps its place.
    expect(repositoryList().getByRole('radio', { name: 'acme/aidlc-fork' })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Close repository list for source' }));

    // The pick is shown as text.
    expect(screen.getByText('acme/aidlc-fork')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Source repository' })).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Change repository for source' }),
    ).toBeInTheDocument();
    expect(providerListRepos).toHaveBeenCalledWith('github', undefined);

    await user.type(screen.getByRole('textbox', { name: 'Source ref' }), 'main');
    await user.click(confirmation());
    await user.click(saveButton());

    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(savedPayload()).toStrictEqual({
      nativeMethodology: {
        id: 'aidlc',
        settings: { provider: 'github', repository: 'acme/aidlc-fork', ref: 'main', plugins: [] },
        connections: [
          { provider: 'github', repository: 'acme/aidlc-fork', authType: 'github-oauth' },
        ],
        confirmDelegation: true,
      },
    });
    expect(screen.getByText('acme/aidlc-fork')).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });

  it('still shows a saved repository that the picker does not list', async () => {
    const user = userEvent.setup();
    providerListRepos.mockResolvedValue([repo('acme/other')]);
    render(
      <Harness
        initial={space({ provider: 'github', repository: 'acme/private-aidlc', ref: 'v2' })}
      />,
    );

    expect(screen.getByText('acme/private-aidlc')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Source provider' })).toHaveTextContent('GitHub');
    expect(saveButton()).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Change repository for source' }));

    expect(await repositoryList().findByRole('radio', { name: 'acme/other' })).not.toBeChecked();
    expect(
      repositoryList().queryByRole('radio', { name: /private-aidlc/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByText('acme/private-aidlc')).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });

  it('still shows a saved provider that the space no longer has', () => {
    render(
      <Harness
        initial={space({
          provider: 'gitlab',
          repository: 'gitlab:git.example.com/group/aidlc',
          ref: '',
        })}
      />,
    );

    expect(screen.getByRole('combobox', { name: 'Source provider' })).toHaveTextContent(
      'GitLab (git.example.com)',
    );
    // A self-managed GitLab repository reads without its prefix; the id is the title.
    expect(screen.getByText('git.example.com/group/aidlc')).toHaveAttribute(
      'title',
      'gitlab:git.example.com/group/aidlc',
    );
  });

  it('lists the repositories of the GitHub App for a space bound to it', async () => {
    const user = userEvent.setup();
    getStatus.mockResolvedValue(binding('github-app'));
    appListRepos.mockResolvedValue([repo('acme/app-only')]);
    providerListRepos.mockRejectedValue(new Error('GitHub not connected'));
    render(<Harness initial={space()} />);

    await choose(user, 'Source', 'Repository of a connected provider');
    await user.click(screen.getByRole('button', { name: 'Choose repository for source' }));
    await pickRepository(user, 'acme/app-only');

    expect(repositoryList().getByRole('radio', { name: 'acme/app-only' })).toBeChecked();
    expect(getStatus).toHaveBeenCalledWith('p1');
    expect(appListRepos).toHaveBeenCalled();
    expect(providerListRepos).not.toHaveBeenCalled();
    expect(screen.queryByText('GitHub not connected')).not.toBeInTheDocument();
  });

  it('uses the GHES App binding without inheriting the public GitHub OAuth binding', async () => {
    const user = userEvent.setup();
    const publicStatus = binding('github-oauth');
    const privateRepo = 'github:git.example.com/acme/api';
    getStatus.mockResolvedValue({
      ...publicStatus,
      repositories: [
        ...publicStatus.repositories,
        { ...binding('github-app').repositories[0], repo: privateRepo },
      ],
    });
    appListRepos.mockResolvedValue([repo('github:git.example.com/acme/aidlc')]);
    render(
      <Harness
        initial={space(undefined, {
          repos: [{ url: privateRepo, provider: 'github', role: 'primary' }] as Project['repos'],
        })}
      />,
    );

    await choose(user, 'Source', 'Repository of a connected provider');
    await user.click(screen.getByRole('button', { name: 'Choose repository for source' }));
    await pickRepository(user, 'git.example.com/acme/aidlc');

    expect(screen.getByRole('combobox', { name: 'Source connection' })).toHaveTextContent(
      'GitHub App',
    );
    expect(appListRepos).toHaveBeenCalledWith(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
      'git.example.com',
    );
    expect(providerListRepos).not.toHaveBeenCalled();
    expect(screen.queryByRole('checkbox', { name: CONFIRMATION })).not.toBeInTheDocument();
  });

  it('lists the personal repositories when the binding cannot be read', async () => {
    const user = userEvent.setup();
    getStatus.mockRejectedValue(new Error('status unavailable'));
    providerListRepos.mockResolvedValue([repo('acme/personal')]);
    render(<Harness initial={space()} />);

    await choose(user, 'Source', 'Repository of a connected provider');
    await user.click(screen.getByRole('button', { name: 'Choose repository for source' }));

    expect(await repositoryList().findByRole('radio', { name: 'acme/personal' })).toBeVisible();
    expect(appListRepos).not.toHaveBeenCalled();

    // The next list that opens asks for the binding again.
    getStatus.mockResolvedValue(binding('github-app'));
    appListRepos.mockResolvedValue([repo('acme/app-only')]);
    await user.click(screen.getByRole('button', { name: 'Close repository list for source' }));
    await user.click(screen.getByRole('button', { name: 'Choose repository for source' }));

    expect(await repositoryList().findByRole('radio', { name: 'acme/app-only' })).toBeVisible();
    expect(getStatus).toHaveBeenCalledTimes(2);
  });

  it('asks for the binding once, however many lists are open', async () => {
    const user = userEvent.setup();
    providerListRepos.mockResolvedValue([repo('acme/aidlc-fork'), repo('acme/plugin', 2)]);
    render(<Harness initial={space()} />);

    await choose(user, 'Source', 'Repository of a connected provider');
    await user.click(screen.getByRole('button', { name: 'Choose repository for source' }));
    await user.click(screen.getByRole('button', { name: 'Add plugin' }));
    await choose(user, 'Plugin 1', 'Repository of a connected provider');
    await user.click(screen.getByRole('button', { name: 'Choose repository for plugin 1' }));

    // Each row has its own list, and a pick in one leaves the other alone.
    await pickRepository(user, 'acme/plugin', 'Plugin 1');
    await pickRepository(user, 'acme/aidlc-fork');

    expect(repositoryList('Plugin 1').getByRole('radio', { name: 'acme/plugin' })).toBeChecked();
    expect(repositoryList().getByRole('radio', { name: 'acme/aidlc-fork' })).toBeChecked();
    expect(repositoryList().getByRole('radio', { name: 'acme/plugin' })).not.toBeChecked();
    expect(getStatus).toHaveBeenCalledTimes(1);
  });

  it.each(['gitlab', 'github'] as const)(
    'reads self-managed %s repositories through OAuth on their instance',
    async (provider) => {
      const user = userEvent.setup();
      // A public GitHub App binding must never select the credentials for a private host.
      getStatus.mockResolvedValue(binding('github-app'));
      providerListRepos.mockResolvedValue([
        repo(`${provider}:git.example.com/group/aidlc`, 1),
        repo(`${provider}:git.example.com/group/app`, 2),
      ]);
      render(
        <Harness
          initial={space(undefined, {
            gitProvider: provider,
            repos: [
              {
                url: `${provider}:git.example.com/group/app`,
                provider,
                role: 'primary',
              },
            ] as Project['repos'],
          })}
        />,
      );

      await choose(user, 'Source', 'Repository of a connected provider');
      expect(screen.getByRole('combobox', { name: 'Source provider' })).toHaveTextContent(
        `${provider === 'github' ? 'GitHub' : 'GitLab'} (git.example.com)`,
      );
      await user.click(screen.getByRole('button', { name: 'Choose repository for source' }));
      await repositoryList().findAllByRole('radio');
      await user.type(repositoryList().getByPlaceholderText('Search repositories...'), 'aidlc');

      expect(repositoryList().getAllByRole('radio')).toHaveLength(1);
      await pickRepository(user, 'git.example.com/group/aidlc');
      await user.click(confirmation());
      await user.click(saveButton());

      await waitFor(() => expect(update).toHaveBeenCalled());
      expect(providerListRepos).toHaveBeenCalledWith(provider, 'git.example.com');
      expect(getStatus).toHaveBeenCalledTimes(provider === 'github' ? 1 : 0);
      expect(appListRepos).not.toHaveBeenCalled();
      if (provider === 'github') {
        expect(screen.getByRole('combobox', { name: 'Source connection' })).toHaveTextContent(
          'My GitHub OAuth identity',
        );
      } else {
        expect(
          screen.queryByRole('combobox', { name: 'Source connection' }),
        ).not.toBeInTheDocument();
      }
      expect(savedPayload()).toStrictEqual({
        nativeMethodology: {
          id: 'aidlc',
          settings: {
            provider,
            repository: `${provider}:git.example.com/group/aidlc`,
            ref: '',
            plugins: [],
          },
          connections: [
            {
              provider,
              repository: `${provider}:git.example.com/group/aidlc`,
              authType: `${provider}-oauth`,
            },
          ],
          confirmDelegation: true,
        },
      });
    },
  );

  it('adds and removes plugins and saves the remaining ones in order', async () => {
    const user = userEvent.setup();
    update.mockResolvedValue({
      nativeMethodology: {
        id: 'aidlc',
        settings: {
          ...DEFAULT_SOURCE,
          plugins: [
            { repository: 'https://github.com/acme/plugin-b', ref: 'v3' },
            { repository: 'https://github.com/acme/plugin-c', ref: '' },
          ],
        },
      },
    });
    render(<Harness initial={space()} />);

    await user.click(screen.getByRole('button', { name: 'Add plugin' }));
    // An empty row is not a plugin yet.
    expect(saveButton()).toBeDisabled();
    await user.type(
      screen.getByRole('textbox', { name: 'Plugin 1 repository URL' }),
      'https://github.com/acme/plugin-a',
    );
    expect(saveButton()).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Add plugin' }));
    await user.type(
      screen.getByRole('textbox', { name: 'Plugin 2 repository URL' }),
      'https://github.com/acme/plugin-b',
    );
    await user.type(screen.getByRole('textbox', { name: 'Plugin 2 ref' }), 'v3');
    await user.click(screen.getByRole('button', { name: 'Add plugin' }));
    await user.type(
      screen.getByRole('textbox', { name: 'Plugin 3 repository URL' }),
      'https://github.com/acme/plugin-c',
    );

    await user.click(screen.getByRole('button', { name: 'Remove plugin 1' }));

    // The rows after the removed one move up and keep what was typed.
    expect(screen.getByRole('textbox', { name: 'Plugin 1 repository URL' })).toHaveValue(
      'https://github.com/acme/plugin-b',
    );
    expect(screen.getByRole('textbox', { name: 'Plugin 1 ref' })).toHaveValue('v3');
    expect(screen.queryByRole('textbox', { name: 'Plugin 3 repository URL' })).toBeNull();

    await user.click(saveButton());

    expect(await screen.findByText('Saved')).toBeInTheDocument();
    // Upstream AI-DLC: no repository, no provider and no ref are sent.
    expect(savedPayload()).toStrictEqual({
      nativeMethodology: {
        id: 'aidlc',
        settings: {
          plugins: [
            { repository: 'https://github.com/acme/plugin-b', ref: 'v3' },
            { repository: 'https://github.com/acme/plugin-c', ref: '' },
          ],
        },
        connections: [],
      },
    });
    // Plugins do not make the source less of a default.
    expect(screen.getByText('Default')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Plugin 2 repository URL' })).toHaveValue(
      'https://github.com/acme/plugin-c',
    );
    expect(saveButton()).toBeDisabled();
  });

  it('takes a plugin from a connected provider', async () => {
    const user = userEvent.setup();
    providerListRepos.mockResolvedValue([repo('acme/plugin-private')]);
    update.mockResolvedValue({ nativeMethodology: { id: 'aidlc', settings: DEFAULT_SOURCE } });
    render(<Harness initial={space()} />);

    await user.click(screen.getByRole('button', { name: 'Add plugin' }));
    await choose(user, 'Plugin 1', 'Repository of a connected provider');
    await user.click(screen.getByRole('button', { name: 'Choose repository for plugin 1' }));
    await pickRepository(user, 'acme/plugin-private', 'Plugin 1');
    await user.click(confirmation());
    await user.click(saveButton());

    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(savedPayload()).toStrictEqual({
      nativeMethodology: {
        id: 'aidlc',
        settings: {
          plugins: [{ provider: 'github', repository: 'acme/plugin-private', ref: '' }],
        },
        connections: [
          { provider: 'github', repository: 'acme/plugin-private', authType: 'github-oauth' },
        ],
        confirmDelegation: true,
      },
    });
  });

  it('offers no further plugin once the list is full', () => {
    const plugins = Array.from({ length: 20 }, (_, index) => ({
      repository: `https://github.com/acme/plugin-${index}`,
      ref: '',
    }));
    render(<Harness initial={space({ isDefault: true, plugins })} />);

    expect(screen.getByRole('textbox', { name: 'Plugin 20 repository URL' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add plugin' })).toBeDisabled();
  });

  it('goes back to upstream without a repository, a provider or a ref, and keeps the plugins', async () => {
    const user = userEvent.setup();
    const plugin = { repository: 'https://github.com/acme/plugin-a', ref: 'v1' };
    update.mockResolvedValue({
      nativeMethodology: { id: 'aidlc', settings: { ...DEFAULT_SOURCE, plugins: [plugin] } },
    });
    render(
      <Harness
        initial={space({
          provider: 'github',
          repository: 'acme/aidlc-fork',
          ref: 'main',
          plugins: [plugin],
        })}
      />,
    );

    await choose(user, 'Source', 'AI-DLC upstream');
    await user.click(saveButton());

    expect(await screen.findByText('Default')).toBeInTheDocument();
    expect(savedPayload()).toStrictEqual({
      nativeMethodology: { id: 'aidlc', settings: { plugins: [plugin] }, connections: [] },
    });
    expect(screen.getByRole('textbox', { name: 'Plugin 1 repository URL' })).toHaveValue(
      plugin.repository,
    );
  });

  it('enables Save only for a changed and complete form', async () => {
    const user = userEvent.setup();
    render(<Harness initial={space({ repository: 'https://github.com/acme/aidlc', ref: 'v1' })} />);
    const url = screen.getByRole('textbox', { name: 'Source repository URL' });
    const ref = screen.getByRole('textbox', { name: 'Source ref' });

    expect(saveButton()).toBeDisabled();

    await user.type(ref, '.1');
    expect(saveButton()).toBeEnabled();

    // Back to the saved value.
    await user.clear(ref);
    await user.type(ref, 'v1');
    expect(saveButton()).toBeDisabled();

    // A URL choice without a URL.
    await user.clear(url);
    expect(saveButton()).toBeDisabled();

    // A provider choice without a repository.
    await choose(user, 'Source', 'Repository of a connected provider');
    expect(saveButton()).toBeDisabled();

    // A plugin row without a repository.
    await choose(user, 'Source', 'AI-DLC upstream');
    expect(saveButton()).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Add plugin' }));
    expect(saveButton()).toBeDisabled();

    expect(update).not.toHaveBeenCalled();
  });

  it('shows the issues of a refused save in the words of the form', async () => {
    const user = userEvent.setup();
    update.mockRejectedValue(
      new ApiError(400, 'Invalid nativeMethodology configuration', {
        error: 'Invalid nativeMethodology configuration',
        code: 'native_methodology_setting_invalid',
        issues: [
          { path: 'settings.repository', message: 'Must be an https:// URL.' },
          {
            path: 'settings.plugins[1].repository',
            message: 'This repository is already in the list.',
          },
        ],
      }),
    );
    render(<Harness initial={space()} />);

    await choose(user, 'Source', 'Public HTTPS URL');
    const url = screen.getByRole('textbox', { name: 'Source repository URL' });
    await user.type(url, 'http://example.com/aidlc');
    await user.click(saveButton());

    // The server names a field below `settings` and counts plugins from 0; the
    // form shows the settings and counts from 1.
    expect(
      await screen.findByText(
        'Source repository: Must be an https:// URL. Plugin 2 repository: This repository is already in the list.',
      ),
    ).toBeInTheDocument();
    // Nothing was saved: the form keeps the input and can be saved again.
    expect(url).toHaveValue('http://example.com/aidlc');
    expect(saveButton()).toBeEnabled();

    // The issues name rows by number, so an edit takes them away.
    await user.type(url, '2');
    expect(screen.queryByText(/Must be an https/)).not.toBeInTheDocument();
  });

  it('shows the message of a save that failed for another reason', async () => {
    const user = userEvent.setup();
    update.mockRejectedValue(new ApiError(403, 'Only a Space Owner may change settings'));
    render(<Harness initial={space()} />);

    await user.click(screen.getByRole('button', { name: 'Add plugin' }));
    await user.type(
      screen.getByRole('textbox', { name: 'Plugin 1 repository URL' }),
      'https://github.com/acme/plugin-a',
    );
    await user.click(saveButton());

    expect(await screen.findByText('Only a Space Owner may change settings')).toBeInTheDocument();
  });

  it('shows the setting as text to a reader and asks the server nothing', () => {
    render(
      <Harness
        canEdit={false}
        initial={space({
          provider: 'github',
          repository: 'acme/aidlc-fork',
          ref: 'release-2',
          plugins: [
            { repository: 'https://github.com/acme/plugin-a', ref: '' },
            { provider: 'github', repository: 'acme/plugin-b', ref: 'v3' },
          ],
        })}
      />,
    );

    expect(screen.getByText('acme/aidlc-fork')).toBeInTheDocument();
    expect(screen.getByText('release-2')).toBeInTheDocument();
    expect(screen.getAllByText('GitHub')).toHaveLength(2);
    const plugins = screen.getAllByRole('listitem');
    expect(plugins).toHaveLength(2);
    expect(plugins[0]).toHaveTextContent('https://github.com/acme/plugin-a');
    expect(plugins[0]).toHaveTextContent('newest stable release tag, or the default branch');
    expect(plugins[1]).toHaveTextContent('acme/plugin-b');
    expect(plugins[1]).toHaveTextContent('v3');

    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(getStatus).not.toHaveBeenCalled();
    expect(providerListRepos).not.toHaveBeenCalled();
    expect(appListRepos).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('shows the default as text to a reader', () => {
    render(<Harness canEdit={false} initial={space()} />);

    expect(screen.getByText('Default')).toBeInTheDocument();
    expect(screen.getByText(UPSTREAM_URL)).toBeInTheDocument();
    expect(
      screen.getByText('newest stable release tag, or the default branch'),
    ).toBeInTheDocument();
    expect(screen.getByText('No plugins')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('offers no provider to a space without repositories', async () => {
    const user = userEvent.setup();
    render(<Harness initial={space(undefined, { repos: [] })} />);

    expect(screen.getByText(/Add a repository on the Source Control tab/)).toBeInTheDocument();

    await user.click(screen.getByRole('combobox', { name: 'Source' }));
    const option = await screen.findByRole('option', {
      name: 'Repository of a connected provider',
    });
    expect(option).toHaveAttribute('aria-disabled', 'true');
    await user.click(option);
    await user.keyboard('{Escape}');

    expect(screen.getByRole('combobox', { name: 'Source' })).toHaveTextContent('AI-DLC upstream');
    expect(screen.queryByRole('combobox', { name: 'Source provider' })).not.toBeInTheDocument();
    expect(getStatus).not.toHaveBeenCalled();
  });

  it('follows a space that is refreshed and keeps an edit made on the same setting', async () => {
    const user = userEvent.setup();
    const saved = { repository: 'https://github.com/acme/aidlc', ref: 'v2' };
    const props = { canEdit: true, onProjectUpdated: vi.fn() };
    // The settings page renders its cached space first and the fresh one after.
    const { rerender } = render(card(space(), props));
    expect(screen.getByRole('combobox', { name: 'Source' })).toHaveTextContent('AI-DLC upstream');

    rerender(card(space(saved), props));

    expect(screen.getByRole('textbox', { name: 'Source repository URL' })).toHaveValue(
      'https://github.com/acme/aidlc',
    );
    expect(screen.queryByText('Default')).not.toBeInTheDocument();
    expect(saveButton()).toBeDisabled();

    // A refresh that brings the same setting does not throw an edit away.
    await user.type(screen.getByRole('textbox', { name: 'Source ref' }), '.1');
    rerender(card(space(saved), props));

    expect(screen.getByRole('textbox', { name: 'Source ref' })).toHaveValue('v2.1');
    expect(saveButton()).toBeEnabled();
  });

  it('drops an edit made on a stale setting instead of saving it over the current one', async () => {
    const user = userEvent.setup();
    const plugin = { provider: 'github' as const, repository: 'acme/plugin-a', ref: '' };
    const props = { canEdit: true, onProjectUpdated: vi.fn() };
    // The cached space predates the plugin the owner saved a moment ago.
    const { rerender } = render(card(space(), props));
    await user.click(screen.getByRole('button', { name: 'Add plugin' }));
    await user.type(
      screen.getByRole('textbox', { name: 'Plugin 1 repository URL' }),
      'https://github.com/acme/plugin-b',
    );
    expect(saveButton()).toBeEnabled();

    rerender(card(space({ isDefault: true, plugins: [plugin] }), props));

    // The form shows the current setting. A save from the stale form would have
    // replaced the whole setting and removed the saved plugin.
    expect(screen.getByText('acme/plugin-a')).toBeInTheDocument();
    expect(
      screen.queryByRole('textbox', { name: 'Plugin 1 repository URL' }),
    ).not.toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    expect(update).not.toHaveBeenCalled();
  });

  it('says what an empty ref means', async () => {
    const user = userEvent.setup();
    render(<Harness initial={space()} />);

    // Upstream AI-DLC has release tags.
    expect(screen.getByText(/at its newest stable release tag\./)).toBeInTheDocument();

    await choose(user, 'Source', 'Public HTTPS URL');
    const ref = screen.getByRole('textbox', { name: 'Source ref' });
    expect(ref).toHaveAttribute('placeholder', 'Newest stable release tag or default branch');
    expect(ref).toHaveAccessibleDescription(
      'A tag, a branch or a commit. Empty means the newest stable release tag, or the default branch of a repository that has none.',
    );
  });

  describe('connections', () => {
    const SOURCE = { provider: 'github' as const, repository: 'acme/aidlc', ref: 'v1' };
    const UNBOUND = {
      authType: null,
      status: 'unbound' as const,
      invalidReason: 'binding_required',
      verifiedAt: null,
    };
    const way = (row = 'Source') => screen.getByRole('combobox', { name: `${row} connection` });
    // The setting as the server reports it after a save, with its connections.
    const savedAs = (source: Partial<AidlcSource>, connections: MethodologyConnection[]) => ({
      nativeMethodology: connectedSpace(source, connections).nativeMethodology,
    });
    // A save the server refused because a repository got no connection.
    const notConnected = (issues: { path: string; code: string; message: string }[]) =>
      new ApiError(409, 'A repository of the methodology has no connection', {
        error: 'A repository of the methodology has no connection',
        code: 'native_methodology_source_not_connected',
        issues,
      });
    const CONFIRMATION_REQUIRED = {
      path: 'settings.repository',
      code: 'DELEGATION_CONFIRMATION_REQUIRED',
      message: 'Confirm that your identity may be used for this repository.',
    };

    it('sends the way of every repository of a provider and keeps the valid connections', async () => {
      const user = userEvent.setup();
      const settings = {
        ...SOURCE,
        plugins: [
          { repository: 'https://github.com/acme/plugin-a', ref: '' },
          { provider: 'github' as const, repository: 'acme/plugin-b', ref: '' },
        ],
      };
      const connections = [
        // Another Owner delegated their identity. A save keeps the connection.
        connection({ delegatedBy: 'Jane Doe' }),
        connection({
          repository: 'acme/plugin-b',
          authType: 'github-app',
          installationAccount: 'acme',
        }),
      ];
      update.mockResolvedValue(savedAs({ ...settings, ref: 'v1.1' }, connections));
      render(<Harness initial={connectedSpace(settings, connections)} />);

      // Each row shows the way it was saved with, and an Owner is told who
      // stands behind the connection.
      expect(way()).toHaveTextContent('My GitHub OAuth identity');
      expect(way('Plugin 2')).toHaveTextContent('GitHub App');
      expect(screen.getByText('Connected with the identity of Jane Doe')).toBeInTheDocument();
      expect(
        screen.getByText('Connected through the GitHub App, installation of acme'),
      ).toBeInTheDocument();
      // Every repository is connected: nothing to save and nothing to confirm.
      expect(saveButton()).toBeDisabled();
      expect(screen.queryByRole('checkbox', { name: CONFIRMATION })).not.toBeInTheDocument();

      await user.type(screen.getByRole('textbox', { name: 'Source ref' }), '.1');
      expect(screen.queryByRole('checkbox', { name: CONFIRMATION })).not.toBeInTheDocument();
      await user.click(saveButton());

      expect(await screen.findByText('Saved')).toBeInTheDocument();
      // One entry per repository of a provider, in the order of the settings.
      // The identity of the member who saves is not delegated.
      expect(savedPayload()).toStrictEqual({
        nativeMethodology: {
          id: 'aidlc',
          settings: { ...settings, ref: 'v1.1' },
          connections: [
            { provider: 'github', repository: 'acme/aidlc', authType: 'github-oauth' },
            { provider: 'github', repository: 'acme/plugin-b', authType: 'github-app' },
          ],
        },
      });
      // Every row had its way: the binding of the space was not needed.
      expect(getStatus).not.toHaveBeenCalled();
    });

    it('connects a new GitHub row the way the space is bound, without a confirmation for the App', async () => {
      const user = userEvent.setup();
      getStatus.mockResolvedValue(binding('github-app'));
      appListRepos.mockResolvedValue([repo('acme/aidlc')]);
      update.mockResolvedValue(
        savedAs({ ...SOURCE, ref: '' }, [connection({ authType: 'github-app' })]),
      );
      render(<Harness initial={space()} />);

      await choose(user, 'Source', 'Repository of a connected provider');
      // The binding is asked for when a list opens, not before.
      expect(way()).toHaveTextContent('Space default');
      expect(getStatus).not.toHaveBeenCalled();

      await user.click(screen.getByRole('button', { name: 'Choose repository for source' }));
      await pickRepository(user, 'acme/aidlc');

      expect(way()).toHaveTextContent('GitHub App');
      expect(screen.queryByRole('checkbox', { name: CONFIRMATION })).not.toBeInTheDocument();
      await user.click(saveButton());

      expect(await screen.findByText('Connected through the GitHub App')).toBeInTheDocument();
      expect(savedPayload()).toStrictEqual({
        nativeMethodology: {
          id: 'aidlc',
          settings: { provider: 'github', repository: 'acme/aidlc', ref: '', plugins: [] },
          connections: [{ provider: 'github', repository: 'acme/aidlc', authType: 'github-app' }],
        },
      });
    });

    it('offers both ways on GitHub and lists the repositories of the chosen one', async () => {
      const user = userEvent.setup();
      appListRepos.mockResolvedValue([repo('acme/aidlc')]);
      providerListRepos.mockResolvedValue([repo('acme/personal', 2)]);
      render(
        <Harness initial={connectedSpace(SOURCE, [connection({ authType: 'github-app' })])} />,
      );

      // The saved way, whatever the repositories of the space are bound with.
      expect(way()).toHaveTextContent('GitHub App');
      await user.click(screen.getByRole('button', { name: 'Change repository for source' }));
      expect(await repositoryList().findByRole('radio', { name: 'acme/aidlc' })).toBeChecked();
      expect(appListRepos).toHaveBeenCalledTimes(1);
      expect(providerListRepos).not.toHaveBeenCalled();
      expect(getStatus).not.toHaveBeenCalled();

      await user.click(way());
      expect(await screen.findByRole('option', { name: 'GitHub App' })).toBeInTheDocument();
      await user.click(screen.getByRole('option', { name: 'My GitHub OAuth identity' }));

      // The list is the member's own now, and the repository stays chosen.
      expect(way()).toHaveTextContent('My GitHub OAuth identity');
      expect(await repositoryList().findByRole('radio', { name: 'acme/personal' })).toBeVisible();
      expect(repositoryList().queryByRole('radio', { name: 'acme/aidlc' })).not.toBeInTheDocument();
      expect(screen.getByText('acme/aidlc')).toBeInTheDocument();
      expect(providerListRepos).toHaveBeenCalledWith('github', undefined);

      // The row is no longer what is saved: its state is not shown, and the save
      // would connect it with the identity of the member.
      expect(screen.queryByText('Connected through the GitHub App')).not.toBeInTheDocument();
      expect(confirmation()).not.toBeChecked();
      expect(saveButton()).toBeDisabled();

      // Back to the saved way: nothing to save.
      await choose(user, 'Source connection', 'GitHub App');
      expect(screen.getByText('Connected through the GitHub App')).toBeInTheDocument();
      expect(screen.queryByRole('checkbox', { name: CONFIRMATION })).not.toBeInTheDocument();
      expect(saveButton()).toBeDisabled();
      expect(update).not.toHaveBeenCalled();
    });

    it('has the owner confirm before a save delegates their identity', async () => {
      const user = userEvent.setup();
      providerListRepos.mockResolvedValue([repo('acme/aidlc'), repo('acme/plugin', 2)]);
      const settings = {
        ...SOURCE,
        ref: '',
        plugins: [{ provider: 'github' as const, repository: 'acme/plugin', ref: '' }],
      };
      update.mockResolvedValue(
        savedAs(settings, [
          connection({ delegatedBy: 'Jane Doe' }),
          connection({ repository: 'acme/plugin', delegatedBy: 'Jane Doe' }),
        ]),
      );
      render(<Harness initial={space()} />);

      await choose(user, 'Source', 'Repository of a connected provider');
      await user.click(screen.getByRole('button', { name: 'Choose repository for source' }));
      // A row without a repository delegates nothing yet.
      expect(screen.queryByRole('checkbox', { name: CONFIRMATION })).not.toBeInTheDocument();
      await pickRepository(user, 'acme/aidlc');

      expect(way()).toHaveTextContent('My GitHub OAuth identity');
      expect(confirmation()).toHaveAccessibleName(
        'I confirm that this space may read these repositories with my connected identity: acme/aidlc. It is used only to install the methodology for native intents.',
      );
      expect(confirmation()).not.toBeChecked();
      expect(saveButton()).toBeDisabled();

      await user.click(confirmation());
      expect(saveButton()).toBeEnabled();

      // The confirmation was for one repository. A second one takes it back.
      await user.click(screen.getByRole('button', { name: 'Add plugin' }));
      await choose(user, 'Plugin 1', 'Repository of a connected provider');
      await user.click(screen.getByRole('button', { name: 'Choose repository for plugin 1' }));
      await pickRepository(user, 'acme/plugin', 'Plugin 1');

      expect(confirmation()).toHaveAccessibleName(
        /my connected identity: acme\/aidlc, acme\/plugin\. It is used only/,
      );
      expect(confirmation()).not.toBeChecked();
      expect(saveButton()).toBeDisabled();

      // Nor is it back when the form names the one repository again.
      await user.click(screen.getByRole('button', { name: 'Remove plugin 1' }));
      expect(confirmation()).not.toBeChecked();
      expect(saveButton()).toBeDisabled();
      expect(update).not.toHaveBeenCalled();

      await user.click(screen.getByRole('button', { name: 'Add plugin' }));
      await choose(user, 'Plugin 1', 'Repository of a connected provider');
      await user.click(screen.getByRole('button', { name: 'Choose repository for plugin 1' }));
      await pickRepository(user, 'acme/plugin', 'Plugin 1');
      await user.click(confirmation());
      await user.click(saveButton());

      expect(await screen.findByText('Saved')).toBeInTheDocument();
      expect(savedPayload()).toStrictEqual({
        nativeMethodology: {
          id: 'aidlc',
          settings,
          connections: [
            { provider: 'github', repository: 'acme/aidlc', authType: 'github-oauth' },
            { provider: 'github', repository: 'acme/plugin', authType: 'github-oauth' },
          ],
          confirmDelegation: true,
        },
      });
      // The card shows the connections of the response, and nothing is left to
      // confirm or to save.
      expect(screen.getAllByText('Connected with the identity of Jane Doe')).toHaveLength(2);
      expect(screen.queryByRole('checkbox', { name: CONFIRMATION })).not.toBeInTheDocument();
      expect(saveButton()).toBeDisabled();
    });

    it('saves an unchanged form to connect a repository again', async () => {
      const user = userEvent.setup();
      update.mockResolvedValue(
        savedAs(SOURCE, [connection({ authType: 'github-app', installationAccount: 'acme' })]),
      );
      render(
        <Harness
          initial={connectedSpace(SOURCE, [
            connection({
              authType: 'github-app',
              status: 'invalid',
              invalidReason: 'github_app_uninstalled',
            }),
          ])}
        />,
      );

      expect(
        screen.getByText(
          'Connection no longer valid: the GitHub App is no longer installed on the repository. Save to connect it again.',
        ),
      ).toBeInTheDocument();
      // The App is no identity of the member: the save needs no confirmation.
      expect(screen.queryByRole('checkbox', { name: CONFIRMATION })).not.toBeInTheDocument();
      expect(saveButton()).toBeEnabled();
      await user.click(saveButton());

      expect(
        await screen.findByText('Connected through the GitHub App, installation of acme'),
      ).toBeInTheDocument();
      expect(savedPayload()).toStrictEqual({
        nativeMethodology: {
          id: 'aidlc',
          settings: { ...SOURCE, plugins: [] },
          connections: [{ provider: 'github', repository: 'acme/aidlc', authType: 'github-app' }],
        },
      });
      expect(screen.queryByText(/Connection no longer valid/)).not.toBeInTheDocument();
      expect(saveButton()).toBeDisabled();
    });

    it('has the owner confirm before a save replaces an identity that is no longer valid', async () => {
      const user = userEvent.setup();
      update.mockResolvedValue(savedAs(SOURCE, [connection({ delegatedBy: 'Jane Doe' })]));
      render(
        <Harness
          initial={connectedSpace(SOURCE, [
            connection({
              status: 'invalid',
              invalidReason: 'delegator_removed',
              delegatedBy: 'John Roe',
            }),
          ])}
        />,
      );

      expect(
        screen.getByText(
          'Connection no longer valid: the member who delegated their identity left the space. Save to connect it again.',
        ),
      ).toBeInTheDocument();
      expect(saveButton()).toBeDisabled();
      await user.click(confirmation());
      await user.click(saveButton());

      expect(
        await screen.findByText('Connected with the identity of Jane Doe'),
      ).toBeInTheDocument();
      expect(savedPayload().nativeMethodology).toMatchObject({
        connections: [{ provider: 'github', repository: 'acme/aidlc', authType: 'github-oauth' }],
        confirmDelegation: true,
      });
    });

    it('connects a CodeCommit repository through the role, without a choice or a confirmation', async () => {
      const user = userEvent.setup();
      const tools = 'arn:aws:codecommit:eu-west-1:111122223333:tools';
      const settings = { provider: 'codecommit' as const, repository: tools, ref: '' };
      const role = connection({
        provider: 'codecommit',
        repository: tools,
        authType: 'codecommit-role',
      });
      update.mockResolvedValue(
        savedAs(settings, [
          { ...role, roleArn: 'arn:aws:iam::111122223333:role/aidlc', region: 'eu-west-1' },
        ]),
      );
      render(
        <Harness
          initial={connectedSpace(settings, [{ ...role, ...UNBOUND }], {
            gitProvider: 'codecommit',
            repos: [
              {
                url: 'arn:aws:codecommit:eu-west-1:111122223333:app',
                provider: 'codecommit',
                role: 'primary',
              },
            ] as Project['repos'],
          })}
        />,
      );

      expect(screen.getByText('Not connected. Save to connect it.')).toBeInTheDocument();
      // CodeCommit has one way.
      expect(screen.queryByRole('combobox', { name: 'Source connection' })).not.toBeInTheDocument();
      expect(screen.queryByRole('checkbox', { name: CONFIRMATION })).not.toBeInTheDocument();
      await user.click(saveButton());

      expect(await screen.findByText('Connected through the CodeCommit role')).toBeInTheDocument();
      expect(savedPayload()).toStrictEqual({
        nativeMethodology: {
          id: 'aidlc',
          settings: { ...settings, plugins: [] },
          connections: [{ provider: 'codecommit', repository: tools, authType: 'codecommit-role' }],
        },
      });
      // The role stays out of the card, for an Owner as well.
      expect(screen.queryByText(/arn:aws:iam/)).not.toBeInTheDocument();
      expect(getStatus).not.toHaveBeenCalled();
    });

    it('drops the way of a row with its provider', async () => {
      const user = userEvent.setup();
      const group = 'gitlab:git.example.com/group/aidlc';
      providerListRepos.mockResolvedValue([repo(group)]);
      update.mockResolvedValue(
        savedAs({ provider: 'gitlab', repository: group, ref: 'v1' }, [
          connection({ provider: 'gitlab', repository: group, authType: 'gitlab-oauth' }),
        ]),
      );
      render(
        <Harness
          initial={connectedSpace(SOURCE, [connection({ authType: 'github-app' })], {
            repos: [
              { url: 'acme/api', provider: 'github', role: 'primary' },
              { url: 'gitlab:git.example.com/group/app', provider: 'gitlab', role: 'secondary' },
            ] as Project['repos'],
          })}
        />,
      );

      await choose(user, 'Source provider', 'GitLab (git.example.com)');
      // GitLab has one way, and it is not the one the GitHub row had.
      expect(screen.queryByRole('combobox', { name: 'Source connection' })).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Choose repository for source' }));
      await pickRepository(user, 'git.example.com/group/aidlc');
      await user.click(confirmation());
      await user.click(saveButton());

      expect(await screen.findByText('Connected with a delegated identity')).toBeInTheDocument();
      expect(savedPayload().nativeMethodology.connections).toStrictEqual([
        { provider: 'gitlab', repository: group, authType: 'gitlab-oauth' },
      ]);
    });

    it('asks for the binding of the space when a saved GitHub repository has no way yet', async () => {
      const user = userEvent.setup();
      getStatus.mockResolvedValue(binding('github-app'));
      update.mockResolvedValue(savedAs(SOURCE, [connection({ authType: 'github-app' })]));
      render(<Harness initial={connectedSpace(SOURCE, [connection(UNBOUND)])} />);

      expect(screen.getByText('Not connected. Save to connect it.')).toBeInTheDocument();
      // The save names a way, and the way decides whether to confirm: the form
      // waits for it, though no list was opened.
      expect(saveButton()).toBeDisabled();
      await waitFor(() => expect(way()).toHaveTextContent('GitHub App'));
      expect(getStatus).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('checkbox', { name: CONFIRMATION })).not.toBeInTheDocument();
      await user.click(saveButton());

      expect(await screen.findByText('Connected through the GitHub App')).toBeInTheDocument();
      expect(savedPayload().nativeMethodology.connections).toStrictEqual([
        { provider: 'github', repository: 'acme/aidlc', authType: 'github-app' },
      ]);
    });

    it('takes the identity of the member when the binding of the space cannot be read', async () => {
      getStatus.mockRejectedValue(new Error('status unavailable'));
      // A backend that predates the connections reports none.
      render(<Harness initial={space(SOURCE)} />);

      expect(screen.getByText('Not connected. Save to connect it.')).toBeInTheDocument();
      await waitFor(() => expect(way()).toHaveTextContent('My GitHub OAuth identity'));
      expect(confirmation()).not.toBeChecked();
      expect(saveButton()).toBeDisabled();
      expect(getStatus).toHaveBeenCalledTimes(1);
    });

    // What the card says of a connection, to an Owner who can save and to a
    // reader.
    const STATES: [string, Partial<MethodologyConnection> | null, string, string][] = [
      [
        'a delegated identity',
        {},
        'Connected with a delegated identity',
        'Connected with a delegated identity',
      ],
      [
        'the member who delegated',
        { delegatedBy: 'Jane Doe' },
        'Connected with the identity of Jane Doe',
        'Connected with the identity of Jane Doe',
      ],
      [
        'the GitHub App',
        { authType: 'github-app' },
        'Connected through the GitHub App',
        'Connected through the GitHub App',
      ],
      [
        'the account of the App installation',
        { authType: 'github-app', installationAccount: 'acme' },
        'Connected through the GitHub App, installation of acme',
        'Connected through the GitHub App, installation of acme',
      ],
      [
        'an App that was uninstalled',
        { authType: 'github-app', status: 'invalid', invalidReason: 'github_app_uninstalled' },
        'Connection no longer valid: the GitHub App is no longer installed on the repository. Save to connect it again.',
        'Connection no longer valid: the GitHub App is no longer installed on the repository.',
      ],
      [
        'an identity that can no longer be used',
        { status: 'invalid', invalidReason: 'oauth_refresh_failed' },
        'Connection no longer valid: the delegated identity can no longer be used. Save to connect it again.',
        'Connection no longer valid: the delegated identity can no longer be used.',
      ],
      [
        'a reason this version does not know',
        { status: 'invalid', invalidReason: 'something_new' },
        'Connection no longer valid: the provider refused the connection. Save to connect it again.',
        'Connection no longer valid: the provider refused the connection.',
      ],
      [
        'a repository without a connection',
        UNBOUND,
        'Not connected. Save to connect it.',
        'Not connected.',
      ],
      [
        'a backend that reports no connection',
        null,
        'Not connected. Save to connect it.',
        'Not connected.',
      ],
    ];

    it.each(STATES)('shows %s to an Owner', async (_, state, text) => {
      render(<Harness initial={connectedSpace(SOURCE, state ? [connection(state)] : [])} />);

      expect(screen.getByText(text)).toBeInTheDocument();
      // A row without a way waits for the binding of the space.
      await waitFor(() => expect(way()).not.toHaveTextContent('Space default'));
    });

    it.each(STATES)('shows %s to a reader and asks the server nothing', (_, state, __, text) => {
      render(
        <Harness
          canEdit={false}
          initial={connectedSpace(SOURCE, state ? [connection(state)] : [])}
        />,
      );

      expect(screen.getByText(text)).toBeInTheDocument();
      expect(screen.queryByText(/Save to connect/)).not.toBeInTheDocument();
      expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
      expect(getStatus).not.toHaveBeenCalled();
      expect(providerListRepos).not.toHaveBeenCalled();
      expect(appListRepos).not.toHaveBeenCalled();
      expect(getSpace).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });

    it('shows a reader the connection of each repository of a provider', () => {
      render(
        <Harness
          canEdit={false}
          initial={connectedSpace(
            {
              ...SOURCE,
              plugins: [
                { repository: 'https://github.com/acme/plugin-a', ref: '' },
                { provider: 'github', repository: 'acme/plugin-b', ref: 'v3' },
              ],
            },
            [
              connection(),
              connection({
                repository: 'acme/plugin-b',
                authType: 'github-app',
                status: 'invalid',
                invalidReason: 'repository_access_revoked',
              }),
            ],
          )}
        />,
      );

      expect(screen.getByText('Connected with a delegated identity')).toBeInTheDocument();
      const plugins = screen.getAllByRole('listitem');
      expect(plugins).toHaveLength(2);
      // A public URL has no connection.
      expect(plugins[0]).not.toHaveTextContent(/onnected/);
      expect(plugins[1]).toHaveTextContent(
        'Connection no longer valid: the connection can no longer read the repository.',
      );
      expect(getStatus).not.toHaveBeenCalled();
    });

    it('names the repository that a refused save could not connect', async () => {
      const user = userEvent.setup();
      update.mockRejectedValue(
        notConnected([
          {
            path: 'settings.repository',
            code: 'APP_INSTALLATION_UNAVAILABLE',
            message: 'The GitHub App is not installed on this repository.',
          },
          { ...CONFIRMATION_REQUIRED, path: 'settings.plugins[1].repository' },
        ]),
      );
      const invalid = connection({
        authType: 'github-app',
        status: 'invalid',
        invalidReason: 'github_app_uninstalled',
      });
      // The space, read again after the refusal, is as the form shows it.
      getSpace.mockResolvedValue(connectedSpace(SOURCE, [invalid]));
      render(<Harness initial={connectedSpace(SOURCE, [invalid])} />);

      await user.click(saveButton());

      expect(
        await screen.findByText(
          'Source repository: The GitHub App is not installed on this repository. Plugin 2 repository: Confirm that your identity may be used for this repository.',
        ),
      ).toBeInTheDocument();
      // Nothing was saved: the connection is as it was, and the save can be
      // tried again.
      expect(screen.getByText(/Connection no longer valid/)).toBeInTheDocument();
      expect(saveButton()).toBeEnabled();
    });

    it('reads the space again after a refused connection and asks for the confirmation it needs', async () => {
      const user = userEvent.setup();
      // Valid when the page loaded. The member who delegated has left since.
      const held = connection({ delegatedBy: 'John Roe' });
      update
        .mockRejectedValueOnce(notConnected([CONFIRMATION_REQUIRED]))
        .mockResolvedValueOnce(
          savedAs({ ...SOURCE, ref: 'v1.1' }, [connection({ delegatedBy: 'Jane Doe' })]),
        );
      getSpace.mockResolvedValue(
        connectedSpace(SOURCE, [
          { ...held, status: 'invalid', invalidReason: 'delegator_removed' },
        ]),
      );
      render(<Harness initial={connectedSpace(SOURCE, [held])} />);

      expect(screen.getByText('Connected with the identity of John Roe')).toBeInTheDocument();
      await user.type(screen.getByRole('textbox', { name: 'Source ref' }), '.1');
      // The connection looks valid, so the form asks for no confirmation.
      expect(screen.queryByRole('checkbox', { name: CONFIRMATION })).not.toBeInTheDocument();
      await user.click(saveButton());

      expect(
        await screen.findByText(
          'Source repository: Confirm that your identity may be used for this repository.',
        ),
      ).toBeInTheDocument();
      expect(update.mock.calls[0][1].nativeMethodology).not.toHaveProperty('confirmDelegation');
      expect(getSpace).toHaveBeenCalledTimes(1);
      expect(getSpace).toHaveBeenCalledWith('p1');
      // The form has the connection as it is now, and asks for what the save
      // needs. The edit is still there.
      expect(
        screen.getByText(
          'Connection no longer valid: the member who delegated their identity left the space. Save to connect it again.',
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText(/Connected with the identity/)).not.toBeInTheDocument();
      expect(confirmation()).not.toBeChecked();
      expect(saveButton()).toBeDisabled();
      expect(screen.getByRole('textbox', { name: 'Source ref' })).toHaveValue('v1.1');

      await user.click(confirmation());
      await user.click(saveButton());

      expect(
        await screen.findByText('Connected with the identity of Jane Doe'),
      ).toBeInTheDocument();
      expect(update).toHaveBeenCalledTimes(2);
      expect(update.mock.calls[1]).toStrictEqual([
        'p1',
        {
          nativeMethodology: {
            id: 'aidlc',
            settings: { ...SOURCE, ref: 'v1.1', plugins: [] },
            connections: [
              { provider: 'github', repository: 'acme/aidlc', authType: 'github-oauth' },
            ],
            confirmDelegation: true,
          },
        },
      ]);
      // A save that went through reads nothing again.
      expect(getSpace).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/Confirm that your identity/)).not.toBeInTheDocument();
    });

    it.each([
      ['the same code under another status', 400, 'native_methodology_source_not_connected'],
      ['another code under the same status', 409, 'native_methodology_setting_conflict'],
      ['connections that could not be checked', 503, 'native_methodology_connection_unavailable'],
    ])('does not read the space again after a refusal with %s', async (_, status, code) => {
      const user = userEvent.setup();
      update.mockRejectedValue(
        new ApiError(status, 'The save was refused', { error: 'The save was refused', code }),
      );
      render(<Harness initial={connectedSpace(SOURCE, [connection()])} />);

      await user.type(screen.getByRole('textbox', { name: 'Source ref' }), '.1');
      await user.click(saveButton());

      expect(await screen.findByText('The save was refused')).toBeInTheDocument();
      expect(getSpace).not.toHaveBeenCalled();
    });

    it.each([
      ['cannot be read', () => getSpace.mockRejectedValue(new Error('space unavailable'))],
      [
        'reports no setting',
        () => getSpace.mockResolvedValue({ ...space(SOURCE), nativeMethodology: undefined }),
      ],
    ])('keeps the refusal on screen when the space %s', async (_, answer) => {
      const user = userEvent.setup();
      answer();
      update.mockRejectedValue(notConnected([CONFIRMATION_REQUIRED]));
      const onProjectUpdated = vi.fn();
      render(
        card(connectedSpace(SOURCE, [connection({ delegatedBy: 'John Roe' })]), {
          canEdit: true,
          onProjectUpdated,
        }),
      );

      await user.type(screen.getByRole('textbox', { name: 'Source ref' }), '.1');
      await user.click(saveButton());

      expect(
        await screen.findByText(
          'Source repository: Confirm that your identity may be used for this repository.',
        ),
      ).toBeInTheDocument();
      expect(getSpace).toHaveBeenCalledWith('p1');
      expect(screen.queryByText('space unavailable')).not.toBeInTheDocument();
      // Nothing else happened: the connection as it was shown, the edit, and a
      // save that can be tried again.
      expect(onProjectUpdated).not.toHaveBeenCalled();
      expect(screen.getByText('Connected with the identity of John Roe')).toBeInTheDocument();
      expect(screen.getByRole('textbox', { name: 'Source ref' })).toHaveValue('v1.1');
      expect(saveButton()).toBeEnabled();
    });

    it('shows a refused way of a save as an issue of the connections', async () => {
      const user = userEvent.setup();
      update.mockRejectedValue(
        new ApiError(400, 'Invalid nativeMethodology configuration', {
          error: 'Invalid nativeMethodology configuration',
          code: 'native_methodology_setting_invalid',
          issues: [
            { path: 'connections[0].authType', message: 'Must be a way of the provider.' },
            { path: 'settings.ref', message: 'Must be a tag, a branch or a commit.' },
          ],
        }),
      );
      render(
        <Harness initial={connectedSpace(SOURCE, [connection({ authType: 'github-app' })])} />,
      );

      await user.type(screen.getByRole('textbox', { name: 'Source ref' }), ' x');
      await user.click(saveButton());

      expect(
        await screen.findByText(
          'Connections: Must be a way of the provider. Source ref: Must be a tag, a branch or a commit.',
        ),
      ).toBeInTheDocument();
    });

    it('keeps an edit when the state of a connection changes, and drops it when its way does', async () => {
      const user = userEvent.setup();
      const props = { canEdit: true, onProjectUpdated: vi.fn() };
      const app = connection({ authType: 'github-app' });
      const { rerender } = render(card(connectedSpace(SOURCE, [app]), props));
      await user.type(screen.getByRole('textbox', { name: 'Source ref' }), '.1');

      // The state is shown beside the form and is no part of the edit.
      rerender(
        card(
          connectedSpace(SOURCE, [
            { ...app, status: 'invalid', invalidReason: 'github_app_uninstalled' },
          ]),
          props,
        ),
      );
      expect(screen.getByRole('textbox', { name: 'Source ref' })).toHaveValue('v1.1');
      expect(screen.getByText(/Connection no longer valid/)).toBeInTheDocument();

      // Another Owner connected the repository another way: a save from this
      // form would put the earlier way back.
      rerender(card(connectedSpace(SOURCE, [connection()]), props));
      expect(screen.getByRole('textbox', { name: 'Source ref' })).toHaveValue('v1');
      expect(way()).toHaveTextContent('My GitHub OAuth identity');
      expect(saveButton()).toBeDisabled();
    });
  });
});
