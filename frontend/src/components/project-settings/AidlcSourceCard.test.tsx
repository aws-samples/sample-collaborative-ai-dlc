// The AI-DLC source card of the space settings. The services are mocked; the
// harness applies a saved setting to the space the way the settings page does.

import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '@/services/api';
import type { AidlcSource, Project } from '@/services/projects';
import type { GitProvider, GitRepo } from '@/services/gitProvider';
import type { ProjectSourceControlStatus, SourceControlAuthType } from '@/services/sourceControl';

const update = vi.hoisted(() => vi.fn());
vi.mock('@/services/projects', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/projects')>();
  return { ...actual, projectsService: { ...actual.projectsService, update } };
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
vi.mock('@/services/gitProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/gitProvider')>();
  return {
    ...actual,
    githubAppService: { ...actual.githubAppService, listRepos: appListRepos },
    getGitProviderService: (provider: GitProvider, instance?: string) => {
      const service = actual.getGitProviderService(provider, instance);
      const listRepos = () => providerListRepos(provider, instance);
      return {
        ...service,
        listRepos,
        // GitHub pages its personal list: serve it as a single page.
        ...(service.listReposPage
          ? { listReposPage: async () => ({ repos: await listRepos(), nextPage: null }) }
          : {}),
      };
    },
  };
});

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
  getStatus.mockReset().mockResolvedValue(binding('github-oauth'));
  appListRepos.mockReset().mockResolvedValue([]);
  providerListRepos.mockReset().mockResolvedValue([]);
});

describe('AidlcSourceCard', () => {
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
    await user.click(saveButton());

    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(savedPayload()).toStrictEqual({
      nativeMethodology: {
        id: 'aidlc',
        settings: { provider: 'github', repository: 'acme/aidlc-fork', ref: 'main', plugins: [] },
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

  it('searches the list of a row and reads a self-managed GitLab through its instance', async () => {
    const user = userEvent.setup();
    providerListRepos.mockResolvedValue([
      repo('gitlab:git.example.com/group/aidlc', 1),
      repo('gitlab:git.example.com/group/app', 2),
    ]);
    render(
      <Harness
        initial={space(undefined, {
          gitProvider: 'gitlab',
          repos: [
            { url: 'gitlab:git.example.com/group/app', provider: 'gitlab', role: 'primary' },
          ] as Project['repos'],
        })}
      />,
    );

    await choose(user, 'Source', 'Repository of a connected provider');
    expect(screen.getByRole('combobox', { name: 'Source provider' })).toHaveTextContent(
      'GitLab (git.example.com)',
    );
    await user.click(screen.getByRole('button', { name: 'Choose repository for source' }));
    await repositoryList().findAllByRole('radio');
    await user.type(
      repositoryList().getByRole('searchbox', { name: 'Search repositories' }),
      'aidlc',
    );

    expect(repositoryList().getAllByRole('radio')).toHaveLength(1);
    await pickRepository(user, 'git.example.com/group/aidlc');
    await user.click(saveButton());

    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(providerListRepos).toHaveBeenCalledWith('gitlab', 'git.example.com');
    expect(getStatus).not.toHaveBeenCalled();
    expect(savedPayload()).toStrictEqual({
      nativeMethodology: {
        id: 'aidlc',
        settings: {
          provider: 'gitlab',
          repository: 'gitlab:git.example.com/group/aidlc',
          ref: '',
          plugins: [],
        },
      },
    });
  });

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
    await user.click(saveButton());

    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(savedPayload()).toStrictEqual({
      nativeMethodology: {
        id: 'aidlc',
        settings: {
          plugins: [{ provider: 'github', repository: 'acme/plugin-private', ref: '' }],
        },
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
      nativeMethodology: { id: 'aidlc', settings: { plugins: [plugin] } },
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
    expect(plugins[0]).toHaveTextContent('newest stable release tag');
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
    expect(screen.getByText('newest stable release tag')).toBeInTheDocument();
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
});
