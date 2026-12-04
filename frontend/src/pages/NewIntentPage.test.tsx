import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router';

// Radix Select relies on pointer-capture / scrollIntoView APIs jsdom doesn't
// implement — polyfill just enough for the trigger/option interaction below.
beforeEach(() => {
  window.HTMLElement.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
  window.HTMLElement.prototype.setPointerCapture = vi.fn();
  window.HTMLElement.prototype.releasePointerCapture = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});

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

// The page starts the space's capability read for the compose page it leads to.
const getProjectCapabilities = vi.fn();
vi.mock('@/services/agents', () => ({
  agentsService: {
    getProjectCapabilities: (...a: unknown[]) => getProjectCapabilities(...a),
  },
}));
beforeEach(() => {
  getProjectCapabilities.mockReset().mockResolvedValue({ available: [] });
});

import NewIntentPage from './NewIntentPage';
import { useProjectCapabilities } from '@/hooks/useProjectCapabilities';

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

describe('NewIntentPage — tracker import', () => {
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
      project: baseProject({
        trackers: [
          { id: 'jira', provider: 'jira-cloud', instance: 'cloud', externalProjectKey: 'PROJ' },
        ],
      }),
      loading: false,
    });
  });

  it('uses the selected issue with resolved media filenames in the prompt', async () => {
    getTrackerIssue.mockResolvedValue(issue('PROJ-1', 'Before\n\nbrief.pdf\n\nAfter'));
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /PROJ-1/ }));
    await waitFor(() =>
      expect(screen.getByLabelText('Prompt')).toHaveValue(
        '# PROJ-1\n\nBefore\n\nbrief.pdf\n\nAfter',
      ),
    );
    expect(getTrackerIssue).toHaveBeenCalledExactlyOnceWith('p1', 'jira', 'PROJ-1');
  });

  it('keeps the available issue text when enrichment fails', async () => {
    getTrackerIssue.mockRejectedValue(new Error('Jira unavailable'));
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /PROJ-1/ }));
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
    await userEvent.click(await screen.findByRole('button', { name: /PROJ-1/ }));
    expect(screen.getByText('Importing issue…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /continue to compose/i })).toBeDisabled();
    await userEvent.click(await screen.findByRole('button', { name: /PROJ-2/ }));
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

    await userEvent.click(await screen.findByRole('button', { name: /^#2 2/ }));
    expect(getTrackerIssue).toHaveBeenLastCalledWith('p1', 'boards', '2');
    expect(screen.getByLabelText('Title')).toHaveValue('2');
    expect(prompt).toHaveValue('');
    expect(prompt).toHaveAttribute('readonly');
    expect(screen.getByText('Importing issue…')).toBeInTheDocument();
    const submit = screen.getByRole('button', { name: /continue to compose/i });
    expect(submit).toBeDisabled();

    const body = '**Plan**\n\n- Check component compatibility';
    await act(async () => resolveIssue(issue('2', body)));
    expect(prompt).toHaveValue(`# 2\n\n${body}`);
    expect(prompt).not.toHaveAttribute('readonly');
    expect(screen.queryByText('Importing issue…')).not.toBeInTheDocument();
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
    await userEvent.click(row);
    await waitFor(() => expect(screen.getByLabelText('Prompt')).toHaveValue('# 2\n\nDescription'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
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
    const submit = screen.getByRole('button', { name: /continue to compose/i });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    // Scope selection moved to the collaborative compose page — the server
    // defaults it at create.
    const payload = create.mock.calls[0][1];
    expect(payload.scope).toBeUndefined();
    expect(await screen.findByTestId('compose-page')).toBeInTheDocument();
  });

  it('a title alone is enough to start a draft (prompt is refined collaboratively)', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.type(await screen.findByLabelText('Title'), 'Add auth');
    const submit = screen.getByRole('button', { name: /continue to compose/i });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  });

  it('starts the capability read of the space as soon as the page opens', async () => {
    renderPage();
    await screen.findByLabelText('Prompt');
    expect(getProjectCapabilities).toHaveBeenCalledTimes(1);
    expect(getProjectCapabilities).toHaveBeenCalledWith('p1', true);
  });

  it('hands a capability read that is still running to the compose page instead of repeating it', async () => {
    // A cold backend: the answer arrives only after the draft was created.
    let answer: (value: unknown) => void = () => {};
    getProjectCapabilities.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const ComposePage = () => {
      const { data } = useProjectCapabilities('p1');
      return <div data-testid="compose-page">{data?.available.join(',') ?? 'loading'}</div>;
    };
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/space/p1/intent/new']}>
        <Routes>
          <Route path="/space/:projectId/intent/new" element={<NewIntentPage />} />
          <Route path="/space/:projectId/intent/:intentId/compose" element={<ComposePage />} />
        </Routes>
      </MemoryRouter>,
    );
    await user.type(await screen.findByLabelText('Prompt'), 'Build X');
    const submit = screen.getByRole('button', { name: /continue to compose/i });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    expect(await screen.findByTestId('compose-page')).toHaveTextContent('loading');

    await act(async () => answer({ available: ['kiro'] }));

    await waitFor(() => expect(screen.getByTestId('compose-page')).toHaveTextContent('kiro'));
    expect(getProjectCapabilities).toHaveBeenCalledTimes(1);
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

  it('hides the base-branch section for a project with no repos', async () => {
    useProjectCache.mockReturnValue({ project: baseProject({ repos: [] }), loading: false });
    renderPage();
    await screen.findByLabelText('Prompt');
    expect(screen.queryByText('Base branch')).not.toBeInTheDocument();
  });

  it('shows a collapsed base-branch section for a project with repos, and never fetches branches unless expanded', async () => {
    useProjectCache.mockReturnValue({
      project: baseProject({ repos: [{ url: 'owner/repo', role: 'primary' }] }),
      loading: false,
    });
    renderPage();
    expect(await screen.findByText('Base branch')).toBeInTheDocument();
    expect(listBranches).not.toHaveBeenCalled();
  });

  it('fetches each repo branch list once the section is expanded', async () => {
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
    await user.click(await screen.findByText('Base branch'));
    await waitFor(() => expect(listBranches).toHaveBeenCalledTimes(2));
    expect(listBranches).toHaveBeenCalledWith('p1', 'github', 'owner/repo');
    expect(listBranches).toHaveBeenCalledWith('p1', 'github', 'owner/web');
    expect(await screen.findByLabelText('owner/repo')).toBeInTheDocument();
    expect(await screen.findByLabelText('owner/web')).toBeInTheDocument();
  });

  it('creates the intent WITHOUT baseBranches when the picker is never touched', async () => {
    const user = userEvent.setup();
    useProjectCache.mockReturnValue({
      project: baseProject({ repos: [{ url: 'owner/repo', role: 'primary' }] }),
      loading: false,
    });
    renderPage();
    await user.type(await screen.findByLabelText('Prompt'), 'Build X');
    const submit = screen.getByRole('button', { name: /continue to compose/i });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    const payload = create.mock.calls[0][1];
    expect(payload.baseBranches).toBeUndefined();
    expect(payload.sparseCheckout).toBeUndefined();
  });

  it('submits per-repository directory selections', async () => {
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
    await user.click(screen.getByText('Repository directories (optional)'));
    await user.type(
      screen.getByLabelText('Directories for owner/repo'),
      'services/api\npackages/shared',
    );
    await user.click(screen.getByRole('button', { name: /continue to compose/i }));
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
    await user.click(await screen.findByText('Base branch'));
    await waitFor(() => expect(listBranches).toHaveBeenCalledTimes(2));

    const repoSelect = await screen.findByLabelText('owner/repo');
    await user.click(repoSelect);
    const option = await screen.findByRole('option', { name: /^develop$/ });
    await user.click(option);

    const submit = screen.getByRole('button', { name: /continue to compose/i });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    const payload = create.mock.calls[0][1];
    expect(payload.baseBranches).toEqual({ 'owner/repo': 'develop' });
  });
});
