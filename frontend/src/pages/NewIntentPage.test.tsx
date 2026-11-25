import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router';

// Radix Select relies on pointer-capture / scrollIntoView APIs jsdom doesn't
// implement — polyfill just enough for the trigger/option interaction below.
// jsdom has no matchMedia: the page reads one desktop query to decide whether
// the issue picker starts open. Tests run on desktop unless they say otherwise.
let desktop = true;
beforeEach(() => {
  window.HTMLElement.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
  window.HTMLElement.prototype.setPointerCapture = vi.fn();
  window.HTMLElement.prototype.releasePointerCapture = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  desktop = true;
  permissions.readOnly = false;
  getProjectCapabilities.mockReset().mockResolvedValue({ available: [] });
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      get matches() {
        return query === '(min-width: 1024px)' && desktop;
      },
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
});

const permissions = { readOnly: false, role: 'member' };
vi.mock('@/contexts/SpacePermissionsContext', () => ({
  useSpacePermissions: () => permissions,
}));

const preloadHref = vi.fn();
vi.mock('@/lib/routePrefetch', () => ({
  preloadHref: (...a: unknown[]) => preloadHref(...a),
}));

const useProjectCache = vi.fn();
vi.mock('@/hooks/useProjectsCache', () => ({
  useProjectCache: (...a: unknown[]) => useProjectCache(...a),
}));

const create = vi.fn();
vi.mock('@/services/intents', () => ({
  intentsService: {
    create: (...a: unknown[]) => create(...a),
  },
}));

const getProjectCapabilities = vi.fn();
vi.mock('@/services/agents', () => ({
  agentsService: {
    getProjectCapabilities: (...a: unknown[]) => getProjectCapabilities(...a),
  },
}));

const listBranches = vi.fn();
vi.mock('@/services/sourceControl', () => ({
  sourceControlService: {
    listBranches: (...a: unknown[]) => listBranches(...a),
  },
}));

const getTrackerIssue = vi.fn();
const listComments = vi.fn();
const listIssuePages = vi.fn();
vi.mock('@/services/trackers', () => ({
  trackersService: {
    getIssue: (...args: unknown[]) => getTrackerIssue(...args),
    listComments: (...args: unknown[]) => listComments(...args),
    listIssuePages: (...args: unknown[]) => listIssuePages(...args),
  },
}));

import NewIntentPage from './NewIntentPage';
import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';

const baseProject = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  name: 'P',
  gitProvider: 'github',
  gitRepo: 'owner/repo',
  agentCli: 'kiro',
  createdAt: 'T',
  trackers: [],
  repos: [],
  ...over,
});

const jiraTracker = {
  id: 'jira',
  provider: 'jira-cloud',
  instance: 'cloud',
  externalProjectKey: 'PROJ',
};

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={['/space/p1/intent/new']}>
      <Routes>
        <Route path="/space/:projectId/intent/new" element={<NewIntentPage />} />
        <Route
          path="/space/:projectId/intent/:intentId/compose"
          element={<div data-testid="compose-page" />}
        />
      </Routes>
    </MemoryRouter>,
  );

const issuePickerToggle = () => screen.getByRole('button', { name: /^Start from an issue/ });

// The picker is a card that starts open on desktop; the issue rows sit under
// the heading, so the test scopes to the card's content.
const issuePicker = async () => {
  const toggle = issuePickerToggle();
  if (toggle.getAttribute('aria-expanded') !== 'true') await userEvent.click(toggle);
  await screen.findByRole('textbox', { name: /search/i });
  return toggle.closest('[data-slot="disclosure"]') as HTMLElement;
};

type User = Pick<ReturnType<typeof userEvent.setup>, 'click'>;

const openRunSettings = async (user: User = userEvent) =>
  user.click(screen.getByRole('button', { name: /^Run settings/ }));

const openRepoEditor = async (repo: string, user: User = userEvent) =>
  user.click(await screen.findByRole('button', { name: `Change ${repo}` }));

describe('NewIntentPage — Jira media filenames', () => {
  const issue = (id: string, body: string | null = 'List preview') => ({
    resourceId: id,
    title: id,
    body,
    labels: [],
    author: { handle: 'Author' },
    createdAt: '2026-01-01T00:00:00Z',
  });

  const mockAzureBoards = () => {
    useProjectCache.mockReturnValue({
      project: baseProject({
        trackers: [
          {
            id: 'boards',
            provider: 'azure-boards',
            instance: 'public',
            externalProjectKey: 'acme/project',
          },
        ],
      }),
      loading: false,
    });
    listIssuePages.mockImplementation(async function* () {
      yield { items: [issue('2', null)], done: true };
    });
  };

  beforeEach(() => {
    getTrackerIssue.mockReset();
    listComments.mockReset().mockResolvedValue([]);
    listIssuePages.mockReset().mockImplementation(async function* () {
      yield { items: [issue('PROJ-1'), issue('PROJ-2')], done: true };
    });
    useProjectCache.mockReturnValue({
      project: baseProject({ trackers: [jiraTracker] }),
      loading: false,
    });
  });

  it('uses the selected issue with resolved media filenames in the prompt', async () => {
    getTrackerIssue.mockResolvedValue(issue('PROJ-1', 'Before\n\nbrief.pdf\n\nAfter'));
    renderPage();
    const picker = await issuePicker();
    await userEvent.click(await within(picker).findByRole('button', { name: /PROJ-1/ }));
    await waitFor(() =>
      expect(screen.getByLabelText('Prompt')).toHaveValue(
        '# PROJ-1\n\nBefore\n\nbrief.pdf\n\nAfter',
      ),
    );
    expect(getTrackerIssue).toHaveBeenCalledExactlyOnceWith('p1', 'jira', 'PROJ-1');
    // Picking an issue folds the picker, names the source in its header and
    // next to the title.
    expect(issuePickerToggle()).toHaveAttribute('aria-expanded', 'false');
    expect(issuePickerToggle()).toHaveAccessibleDescription(/PROJ-1/);
    expect(screen.getByLabelText('Title')).toHaveValue('PROJ-1');
    expect(screen.getByRole('button', { name: 'Clear source' })).toBeInTheDocument();
  });

  it('keeps the available issue text when enrichment fails', async () => {
    getTrackerIssue.mockRejectedValue(new Error('Jira unavailable'));
    renderPage();
    const picker = await issuePicker();
    await userEvent.click(await within(picker).findByRole('button', { name: /PROJ-1/ }));
    await waitFor(() =>
      expect(screen.getByLabelText('Prompt')).toHaveValue('# PROJ-1\n\nList preview'),
    );
  });

  it('does not overwrite a newer selection when an earlier Jira lookup finishes late', async () => {
    let resolveFirst!: (value: ReturnType<typeof issue>) => void;
    getTrackerIssue
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockResolvedValueOnce(issue('PROJ-2', 'second.pdf'));
    renderPage();
    let picker = await issuePicker();
    await userEvent.click(await within(picker).findByRole('button', { name: /PROJ-1/ }));
    expect(screen.getByText('Importing the issue text…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    // The picker folds on pick; reopening it lets the user change their mind.
    picker = await issuePicker();
    await userEvent.click(await within(picker).findByRole('button', { name: /PROJ-2/ }));
    await waitFor(() =>
      expect(screen.getByLabelText('Prompt')).toHaveValue('# PROJ-2\n\nsecond.pdf'),
    );
    await act(async () => resolveFirst(issue('PROJ-1', 'first.pdf')));
    expect(screen.getByLabelText('Prompt')).toHaveValue('# PROJ-2\n\nsecond.pdf');
  });

  it('clears the previous prompt while importing an Azure work item', async () => {
    mockAzureBoards();
    listIssuePages.mockImplementation(async function* () {
      yield { items: [issue('2', null), issue('3', null)], done: true };
    });
    create.mockReset().mockResolvedValue({ id: 'i1' });
    let resolveIssue!: (value: ReturnType<typeof issue>) => void;
    getTrackerIssue.mockResolvedValueOnce(issue('3', 'Previous description')).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveIssue = resolve;
      }),
    );
    renderPage();

    const prompt = screen.getByLabelText('Prompt');
    await userEvent.click(await screen.findByRole('button', { name: /^#3 3/ }));
    await waitFor(() => expect(prompt).toHaveValue('# 3\n\nPrevious description'));

    await issuePicker();
    await userEvent.click(await screen.findByRole('button', { name: /^#2 2/ }));
    expect(getTrackerIssue).toHaveBeenLastCalledWith('p1', 'boards', '2');
    expect(screen.getByLabelText('Title')).toHaveValue('2');
    expect(prompt).toHaveValue('');
    expect(prompt).toHaveAttribute('readonly');
    expect(screen.getByText('Importing the issue text…')).toBeInTheDocument();
    const submit = screen.getByRole('button', { name: /continue/i });
    expect(submit).toBeDisabled();

    const body = '**Plan**\n\n- Check component compatibility';
    await act(async () => resolveIssue(issue('2', body)));
    expect(prompt).toHaveValue(`# 2\n\n${body}`);
    expect(prompt).not.toHaveAttribute('readonly');
    expect(screen.queryByText('Importing the issue text…')).not.toBeInTheDocument();
    await userEvent.click(submit);
    expect(create).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({ prompt: `# 2\n\n${body}` }),
    );
  });

  it('reports a failed Azure work item lookup and lets the user select it again', async () => {
    mockAzureBoards();
    getTrackerIssue
      .mockRejectedValueOnce(new Error('Azure unavailable'))
      .mockResolvedValueOnce(issue('2', 'Description'));
    renderPage();

    const row = await screen.findByRole('button', { name: /^#2 2/ });
    await userEvent.click(row);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not import the work item description',
    );
    await issuePicker();
    await userEvent.click(await screen.findByRole('button', { name: /^#2 2/ }));
    await waitFor(() => expect(screen.getByLabelText('Prompt')).toHaveValue('# 2\n\nDescription'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('clears the source without touching the text the user already has', async () => {
    getTrackerIssue.mockResolvedValue(issue('PROJ-1', 'Body'));
    renderPage();
    const picker = await issuePicker();
    await userEvent.click(await within(picker).findByRole('button', { name: /PROJ-1/ }));
    await waitFor(() => expect(screen.getByLabelText('Prompt')).toHaveValue('# PROJ-1\n\nBody'));
    await userEvent.click(screen.getByRole('button', { name: 'Clear source' }));
    expect(screen.queryByRole('button', { name: 'Clear source' })).not.toBeInTheDocument();
    expect(issuePickerToggle()).not.toHaveAccessibleDescription(/PROJ-1/);
    expect(screen.getByLabelText('Title')).toHaveValue('PROJ-1');
  });
});

describe('NewIntentPage — first screen', () => {
  beforeEach(() => {
    create.mockReset().mockResolvedValue({ id: 'i1' });
    listBranches.mockReset();
    listIssuePages.mockReset().mockImplementation(async function* () {
      yield { items: [], done: true };
    });
    useProjectCache.mockReset();
  });

  it('shows Start from an issue (open, issues loading), Title, Prompt, a closed Run settings and one Continue', async () => {
    useProjectCache.mockReturnValue({
      project: baseProject({
        trackers: [jiraTracker],
        repos: [
          { url: 'owner/api', role: 'primary' },
          { url: 'owner/web', role: 'secondary' },
        ],
      }),
      loading: false,
    });
    renderPage();

    await screen.findByLabelText('Title');
    const title = screen.getByText('Title');
    const startFromIssue = issuePickerToggle();
    const prompt = screen.getByLabelText('Prompt');
    const runSettings = screen.getByRole('button', { name: /^Run settings/ });
    const submit = screen.getByRole('button', { name: 'Continue' });
    // Order: Start from an issue → Title → Prompt → Run settings → Continue.
    for (const [before, after] of [
      [startFromIssue, title],
      [title, prompt],
      [prompt, runSettings],
      [runSettings, submit],
    ]) {
      expect(before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }

    // Run settings is closed and its content is not mounted: nothing below it
    // fetches, and the summary already says what will be used.
    expect(runSettings).toHaveAttribute('aria-expanded', 'false');
    // The summary spells "repositories", never "repos".
    expect(runSettings).toHaveAccessibleDescription(/2 repositories · default branches/);
    expect(runSettings).not.toHaveAccessibleDescription(/\brepos\b/);
    expect(screen.queryByText('owner/api')).not.toBeInTheDocument();
    expect(listBranches).not.toHaveBeenCalled();

    // On desktop the picker is open and reads its first page without a click.
    expect(startFromIssue).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('textbox', { name: /search/i })).toBeInTheDocument();
    await waitFor(() => expect(listIssuePages).toHaveBeenCalledTimes(1));
    expect(listIssuePages).toHaveBeenCalledWith(
      'p1',
      'jira',
      'open',
      undefined,
      30,
      expect.any(AbortSignal),
      { type: undefined, parent: undefined, withTypes: true },
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Exactly one submit button, and no native <details>.
    expect(screen.getAllByRole('button', { name: /continue/i })).toHaveLength(1);
    expect(document.querySelector('details')).toBeNull();
  });

  it('says why Continue is disabled until there is something to continue with', async () => {
    const user = userEvent.setup();
    useProjectCache.mockReturnValue({ project: baseProject(), loading: false });
    renderPage();
    const submit = await screen.findByRole('button', { name: 'Continue' });
    expect(submit).toBeDisabled();
    expect(submit).toHaveAccessibleDescription('Add a title or a prompt to continue.');
    expect(screen.getByText('Add a title or a prompt to continue.')).toBeVisible();

    await user.type(screen.getByLabelText('Title'), 'Add auth');
    await waitFor(() => expect(submit).toBeEnabled());
    expect(screen.queryByText('Add a title or a prompt to continue.')).not.toBeInTheDocument();
  });

  it('offers no issue entry point when the space has no tracker', async () => {
    useProjectCache.mockReturnValue({ project: baseProject(), loading: false });
    renderPage();
    await screen.findByLabelText('Title');
    expect(screen.queryByRole('button', { name: /^Start from an issue/ })).not.toBeInTheDocument();
  });

  it('on a narrow screen keeps the picker folded, mounting it (and asking the tracker) only when opened', async () => {
    desktop = false;
    useProjectCache.mockReturnValue({
      project: baseProject({ trackers: [jiraTracker] }),
      loading: false,
    });
    renderPage();
    await screen.findByLabelText('Title');
    expect(issuePickerToggle()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('textbox', { name: /search/i })).not.toBeInTheDocument();
    expect(listIssuePages).not.toHaveBeenCalled();

    const picker = await issuePicker();
    await waitFor(() => expect(listIssuePages).toHaveBeenCalledTimes(1));
    expect(within(picker).getByRole('textbox', { name: /search/i })).toBeInTheDocument();

    await userEvent.click(issuePickerToggle());
    await waitFor(() =>
      expect(screen.queryByRole('textbox', { name: /search/i })).not.toBeInTheDocument(),
    );
  });

  it('explains the method version in plain words inside Run settings', async () => {
    useProjectCache.mockReturnValue({ project: baseProject(), loading: false });
    renderPage();
    await screen.findByLabelText('Title');
    await openRunSettings();
    expect(
      await screen.findByText(/Stage scope is chosen together on the next screen/),
    ).toBeInTheDocument();
  });
});

describe('NewIntentPage — DRAFT-first creation', () => {
  beforeEach(() => {
    create.mockReset().mockResolvedValue({ id: 'i1' });
    listBranches
      .mockReset()
      .mockResolvedValue({ branches: ['main', 'develop'], defaultBranch: 'main' });
    useProjectCache.mockReset();
    useProjectCache.mockReturnValue({ project: baseProject({ repos: [] }), loading: false });
  });

  it('creates the DRAFT without a scope and lands on the compose page', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.type(await screen.findByLabelText('Prompt'), 'Build X');
    const submit = screen.getByRole('button', { name: 'Continue' });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    // Scope selection moved to the collaborative compose page — the server
    // defaults it at create.
    const payload = create.mock.calls[0][1];
    expect(payload.scope).toBeUndefined();
    expect(await screen.findByTestId('compose-page')).toBeInTheDocument();
  });

  it('opens the compose page on the created draft: detail seeded, agent CLIs read before navigating', async () => {
    const draft = {
      id: 'i1',
      projectId: 'p1',
      status: 'DRAFT',
      title: 'Add auth',
      prompt: 'Build X',
    };
    create.mockReset().mockResolvedValue(draft);
    getProjectCapabilities.mockReset().mockResolvedValue({ available: ['kiro'] });
    queryClient.removeQueries({ queryKey: qk.intentDetail('p1', 'i1') });
    const user = userEvent.setup();
    renderPage();
    await user.type(await screen.findByLabelText('Prompt'), 'Build X');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByTestId('compose-page')).toBeInTheDocument();
    expect(queryClient.getQueryData(qk.intentDetail('p1', 'i1'))).toMatchObject({
      intent: draft,
      stages: [],
      artifacts: [],
    });
    expect(getProjectCapabilities).toHaveBeenCalledWith('p1', true);
  });

  it('loads the compose page code on hover, focus or submit of Continue', async () => {
    preloadHref.mockReset();
    const user = userEvent.setup();
    renderPage();
    await user.type(await screen.findByLabelText('Title'), 'Add auth');
    await user.hover(screen.getByRole('button', { name: 'Continue' }));
    expect(preloadHref).toHaveBeenCalledWith('/space/p1/intent/_/compose', {
      isPlatformAdmin: false,
    });
    preloadHref.mockReset();
    await user.type(screen.getByLabelText('Title'), '{Enter}');
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(preloadHref).toHaveBeenCalledTimes(1);
  });

  it('a title alone is enough to start a draft (prompt is refined collaboratively)', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.type(await screen.findByLabelText('Title'), 'Add auth');
    const submit = screen.getByRole('button', { name: 'Continue' });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  });

  it('lists the included repositories as one compact row each inside Run settings', async () => {
    useProjectCache.mockReturnValue({
      project: baseProject({
        repos: [
          { url: 'owner/api', role: 'primary' },
          { url: 'owner/web', role: 'secondary' },
        ],
      }),
      loading: false,
    });
    renderPage();
    await screen.findByLabelText('Prompt');
    await openRunSettings();

    const list = await screen.findByRole('list', { name: 'Repositories' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('owner/api');
    expect(within(rows[0]).getByText('Primary')).toBeInTheDocument();
    expect(screen.getByTestId('repo-settings-owner/api')).toHaveTextContent(
      'Default · Whole repository',
    );
    expect(within(rows[0]).getByRole('button', { name: 'Change owner/api' })).toBeInTheDocument();
    expect(rows[1]).toHaveTextContent('owner/web');
    expect(within(rows[1]).queryByText('Primary')).not.toBeInTheDocument();
    expect(within(rows[1]).getByRole('button', { name: 'Change owner/web' })).toBeInTheDocument();
    // Rows are read-only summaries: no form control until a row is being changed.
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^Directories for/)).not.toBeInTheDocument();
    expect(listBranches).not.toHaveBeenCalled();
  });

  it('shows the legacy single repository, read-only, when a project response has no repos list', async () => {
    useProjectCache.mockReturnValue({
      project: baseProject({ repos: undefined }),
      loading: false,
    });
    renderPage();
    await screen.findByLabelText('Prompt');
    expect(screen.getByRole('button', { name: /^Run settings/ })).toHaveAccessibleDescription(
      /1 repository\b/,
    );
    await openRunSettings();
    expect(await screen.findByText('owner/repo')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Change / })).not.toBeInTheDocument();
  });

  it('says so when no repository is linked', async () => {
    useProjectCache.mockReturnValue({
      project: baseProject({ repos: [], gitRepo: '' }),
      loading: false,
    });
    renderPage();
    await screen.findByLabelText('Prompt');
    expect(screen.getByRole('button', { name: /^Run settings/ })).toHaveAccessibleDescription(
      /No repository/,
    );
    await openRunSettings();
    expect(await screen.findByText(/No repository is linked to this space/)).toBeInTheDocument();
  });
});

describe('NewIntentPage — base branch selection', () => {
  beforeEach(() => {
    create.mockReset().mockResolvedValue({ id: 'i1' });
    listBranches
      .mockReset()
      .mockResolvedValue({ branches: ['main', 'develop'], defaultBranch: 'main' });
    useProjectCache.mockReset();
  });

  it('offers no base-branch control for a project with no repos', async () => {
    useProjectCache.mockReturnValue({ project: baseProject({ repos: [] }), loading: false });
    renderPage();
    await screen.findByLabelText('Prompt');
    await openRunSettings();
    expect(await screen.findByText('owner/repo')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Change / })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(listBranches).not.toHaveBeenCalled();
  });

  it('never fetches branches while Run settings stays closed', async () => {
    useProjectCache.mockReturnValue({
      project: baseProject({ repos: [{ url: 'owner/repo', role: 'primary' }] }),
      loading: false,
    });
    renderPage();
    await screen.findByLabelText('Prompt');
    expect(screen.getByRole('button', { name: /^Run settings/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(listBranches).not.toHaveBeenCalled();
  });

  it('fetches branches for one repository only when its row is being changed', async () => {
    const user = userEvent.setup();
    useProjectCache.mockReturnValue({
      project: baseProject({
        repos: [
          { url: 'owner/repo', role: 'primary' },
          { url: 'owner/web', role: 'secondary' },
        ],
      }),
      loading: false,
    });
    renderPage();
    await screen.findByLabelText('Prompt');
    await openRunSettings(user);
    await screen.findByRole('list', { name: 'Repositories' });
    expect(listBranches).not.toHaveBeenCalled();

    await openRepoEditor('owner/repo', user);
    await waitFor(() => expect(listBranches).toHaveBeenCalledTimes(1));
    expect(listBranches).toHaveBeenCalledWith('p1', 'github', 'owner/repo');
    expect(await screen.findByLabelText('Base branch for owner/repo')).toBeInTheDocument();
    expect(screen.getByLabelText('Directories for owner/repo')).toBeInTheDocument();
    expect(screen.queryByLabelText('Base branch for owner/web')).not.toBeInTheDocument();
    // One editor at a time: the row's action now closes it.
    expect(screen.queryByRole('button', { name: 'Change owner/repo' })).not.toBeInTheDocument();
    const done = screen.getByRole('button', { name: 'Done with owner/repo' });

    await waitFor(() =>
      expect(screen.getByTestId('repo-settings-owner/repo')).toHaveTextContent('Default (main)'),
    );
    await user.click(done);
    expect(screen.queryByLabelText('Base branch for owner/repo')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Change owner/repo' })).toBeInTheDocument();
    expect(listBranches).toHaveBeenCalledTimes(1);
  });

  it('shows an inline error for a repo whose branches could not be loaded', async () => {
    const user = userEvent.setup();
    listBranches.mockRejectedValue(new Error('GitHub unavailable'));
    useProjectCache.mockReturnValue({
      project: baseProject({ repos: [{ url: 'owner/repo', role: 'primary' }] }),
      loading: false,
    });
    renderPage();
    await screen.findByLabelText('Prompt');
    await openRunSettings(user);
    await openRepoEditor('owner/repo', user);
    expect(await screen.findByText(/GitHub unavailable/)).toBeInTheDocument();
    expect(screen.getByText(/will use the repo's default branch/)).toBeInTheDocument();
  });

  it('creates the intent WITHOUT baseBranches when the picker is never touched', async () => {
    const user = userEvent.setup();
    useProjectCache.mockReturnValue({
      project: baseProject({ repos: [{ url: 'owner/repo', role: 'primary' }] }),
      loading: false,
    });
    renderPage();
    await user.type(await screen.findByLabelText('Prompt'), 'Build X');
    const submit = screen.getByRole('button', { name: 'Continue' });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    const payload = create.mock.calls[0][1];
    expect(payload.baseBranches).toBeUndefined();
    expect(payload.sparseCheckout).toBeUndefined();
  });

  it('submits per-repository directory selections and summarises them in the row', async () => {
    const user = userEvent.setup();
    useProjectCache.mockReturnValue({
      project: baseProject({
        repos: [
          { url: 'owner/repo', role: 'primary' },
          { url: 'owner/web', role: 'secondary' },
        ],
      }),
      loading: false,
    });
    renderPage();
    await user.type(await screen.findByLabelText('Prompt'), 'Update API');
    await openRunSettings(user);
    await openRepoEditor('owner/repo', user);
    await user.type(
      await screen.findByLabelText('Directories for owner/repo'),
      'services/api\npackages/shared',
    );
    await user.click(screen.getByRole('button', { name: 'Done with owner/repo' }));
    expect(screen.getByTestId('repo-settings-owner/repo')).toHaveTextContent(
      'services/api, packages/shared',
    );
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0][1].sparseCheckout).toEqual({
      'owner/repo': ['services/api', 'packages/shared'],
    });
  });

  it('includes only the explicitly-picked repo in baseBranches on submit', async () => {
    const user = userEvent.setup();
    useProjectCache.mockReturnValue({
      project: baseProject({
        repos: [
          { url: 'owner/repo', role: 'primary' },
          { url: 'owner/web', role: 'secondary' },
        ],
      }),
      loading: false,
    });
    renderPage();
    await user.type(await screen.findByLabelText('Prompt'), 'Build X');
    await openRunSettings(user);
    await openRepoEditor('owner/repo', user);
    await waitFor(() => expect(listBranches).toHaveBeenCalledTimes(1));

    const repoSelect = await screen.findByLabelText('Base branch for owner/repo');
    await user.click(repoSelect);
    const option = await screen.findByRole('option', { name: /^develop$/ });
    await user.click(option);
    await user.click(screen.getByRole('button', { name: 'Done with owner/repo' }));
    expect(screen.getByTestId('repo-settings-owner/repo')).toHaveTextContent(/^develop · /);
    expect(screen.getByTestId('repo-settings-owner/web')).toHaveTextContent(/^Default · /);
    expect(screen.getByRole('button', { name: /^Run settings/ })).toHaveAccessibleDescription(
      /2 repositories · 1 custom branch/,
    );

    const submit = screen.getByRole('button', { name: 'Continue' });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    const payload = create.mock.calls[0][1];
    expect(payload.baseBranches).toEqual({ 'owner/repo': 'develop' });
  });

  it('tells a viewer why nothing can be changed and fetches no branches', async () => {
    permissions.readOnly = true;
    useProjectCache.mockReturnValue({
      project: baseProject({ repos: [{ url: 'owner/repo', role: 'primary' }] }),
      loading: false,
    });
    renderPage();
    const submit = await screen.findByRole('button', { name: 'Continue' });
    expect(submit).toBeDisabled();
    expect(submit).toHaveAccessibleDescription('You have view-only access to this space.');
    expect(screen.queryByText('Add a title or a prompt to continue.')).not.toBeInTheDocument();
    await openRunSettings();
    expect(await screen.findByText('owner/repo')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Change / })).not.toBeInTheDocument();
    expect(listBranches).not.toHaveBeenCalled();
  });
});
