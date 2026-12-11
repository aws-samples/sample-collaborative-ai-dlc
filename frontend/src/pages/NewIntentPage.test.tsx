import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  findBySource: vi.fn(),
  get: vi.fn(),
  getIssue: vi.fn(),
  getProjectCapabilities: vi.fn(),
  listComments: vi.fn(),
  listIssuePages: vi.fn(),
  preloadRoute: vi.fn(),
  readOnly: false,
}));
vi.mock('@/services/intents', () => ({
  intentsService: { create: mocks.create, get: mocks.get, findBySource: mocks.findBySource },
}));
vi.mock('@/services/trackers', () => ({ trackersService: mocks }));
// The page starts the space's capability read for the compose page it leads to.
vi.mock('@/services/agents', () => ({
  agentsService: { getProjectCapabilities: mocks.getProjectCapabilities },
}));
vi.mock('@/routes/registry', () => ({ preloadRoute: mocks.preloadRoute }));
vi.mock('@/contexts/SpacePermissionsContext', () => ({
  useSpacePermissions: () => ({ readOnly: mocks.readOnly }),
}));
vi.mock('@/hooks/useProjectsCache', () => ({
  useProjectCache: () => ({
    loading: false,
    project: {
      id: 'p1',
      repos: [],
      trackers: [{ id: 'jira', provider: 'jira-cloud', externalProjectKey: 'PROJ' }],
    },
  }),
}));
import NewIntentPage from './NewIntentPage';
import { useProjectCapabilities } from '@/hooks/useProjectCapabilities';
function Destination() {
  const { state } = useLocation();
  return (
    <output data-testid="destination">
      {JSON.stringify(state, (_key, value) =>
        value instanceof File ? { name: value.name, size: value.size } : value,
      )}
    </output>
  );
}
const renderPage = (url = '/space/p1/intent/new') =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/space/:projectId/intent/new" element={<NewIntentPage />} />
        <Route path="/space/:projectId/intent/:intentId/compose" element={<Destination />} />
        <Route path="/space/:projectId" element={<div data-testid="space-view" />} />
      </Routes>
    </MemoryRouter>,
  );
const issue = {
  resourceId: 'PROJ-1',
  resourceType: 'issue',
  entityType: 'Task',
  title: 'Add search',
  body: 'Find books',
  labels: [],
  author: { handle: 'author' },
};
beforeEach(() => {
  mocks.readOnly = false;
  mocks.preloadRoute.mockReset().mockResolvedValue(undefined);
  mocks.create.mockReset().mockResolvedValue({ id: 'i1' });
  mocks.findBySource.mockReset().mockResolvedValue([]);
  mocks.get.mockReset();
  mocks.getIssue.mockReset().mockResolvedValue(issue);
  mocks.getProjectCapabilities.mockReset().mockResolvedValue({ available: [] });
  mocks.listComments.mockReset().mockResolvedValue([]);
  mocks.listIssuePages.mockReset().mockImplementation(async function* () {
    yield { items: [issue], done: true };
  });
});
describe('Intent wizard business step', () => {
  it.each([
    ['', 'Build X'],
    ['Build X', ''],
    ['   ', 'Build X'],
    ['Build X', '   '],
  ])('requires nonblank title and description (%j, %j)', async (title, description) => {
    renderPage();
    const titleInput = screen.getByRole('textbox', { name: 'Title' });
    const descriptionInput = screen.getByRole('textbox', { name: 'Description' });
    expect(titleInput).toBeRequired();
    expect(descriptionInput).toBeRequired();
    expect(screen.getByTestId('attachment-picker')).not.toBeRequired();
    if (title) await userEvent.type(titleInput, title);
    if (description) await userEvent.type(descriptionInput, description);
    const next = screen.getByRole('button', { name: 'Next' });
    expect(next).toBeDisabled();
    await userEvent.click(next);
    expect(mocks.create).not.toHaveBeenCalled();
    await userEvent.clear(titleInput);
    await userEvent.type(titleInput, 'Build X');
    await userEvent.clear(descriptionInput);
    await userEvent.type(descriptionInput, 'Build X');
    expect(next).toBeEnabled();
  });
  it('keeps the brief and attachments on cancellation and creates a duplicate only after confirmation', async () => {
    mocks.findBySource.mockResolvedValue([
      { id: 'existing', title: 'Existing search intent', status: 'RUNNING' },
    ]);
    renderPage();
    await userEvent.type(screen.getByLabelText('Title'), 'My brief');
    await userEvent.type(screen.getByLabelText('Description'), 'Keep this description');
    await userEvent.upload(
      screen.getByTestId('attachment-picker'),
      new File(['brief'], 'brief.md', { type: 'text/markdown' }),
    );
    await userEvent.click(await screen.findByRole('button', { name: /PROJ-1 Add search/ }));
    await screen.findByRole('alertdialog');
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.getIssue).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.getIssue).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Title')).toHaveValue('My brief');
    expect(screen.getByLabelText('Description')).toHaveValue('Keep this description');
    expect(screen.getByRole('listitem', { name: 'Attachment brief.md' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /PROJ-1 Add search/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Start anyway' }));
    await screen.findByTestId('destination');
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.create.mock.calls[0][1]).toMatchObject({
      title: 'Add search',
      source: { bindingId: 'jira', resourceId: 'PROJ-1' },
    });
  });
  it('imports the selected issue when the duplicate lookup fails without another prompt', async () => {
    mocks.findBySource.mockRejectedValue(new Error('List endpoint unavailable'));
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /PROJ-1 Add search/ }));
    await screen.findByTestId('destination');
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.getIssue).toHaveBeenCalledOnce();
    expect(mocks.create.mock.calls[0][1]).toMatchObject({
      title: 'Add search',
      source: { bindingId: 'jira', resourceId: 'PROJ-1' },
    });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
  it.each(['success', 'failure'])(
    'keeps attachment edits made during a duplicate lookup that ends in %s',
    async (outcome) => {
      let finish!: () => void;
      mocks.findBySource.mockReturnValueOnce(
        new Promise((resolve, reject) => {
          finish = () =>
            outcome === 'success' ? resolve([]) : reject(new Error('Lookup unavailable'));
        }),
      );
      renderPage();
      await userEvent.upload(
        screen.getByTestId('attachment-picker'),
        new File(['old'], 'old.md', { type: 'text/markdown' }),
      );
      await userEvent.click(await screen.findByRole('button', { name: /PROJ-1 Add search/ }));
      await userEvent.click(screen.getByRole('button', { name: 'Remove old.md' }));
      await userEvent.upload(
        screen.getByTestId('attachment-picker'),
        new File(['new'], 'new.md', { type: 'text/markdown' }),
      );
      await act(async () => finish());
      const destination = await screen.findByTestId('destination');
      expect(JSON.parse(destination.textContent!)).toMatchObject({
        incomingFiles: [{ name: 'new.md', size: 3 }],
      });
      expect(mocks.create).toHaveBeenCalledOnce();
    },
  );
  it('cancels an unsaved intent and returns to the space without creating a draft', async () => {
    renderPage();
    await userEvent.type(screen.getByLabelText('Title'), 'Discard me');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByTestId('space-view')).toBeInTheDocument();
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it('creates only business data and opens configuration without attachments', async () => {
    renderPage();
    expect(screen.getByRole('button', { name: 'Start from an issue' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Title'), 'Search');
    await userEvent.type(screen.getByLabelText('Description'), 'Find books');
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith('p1', {
      draftOnly: true,
      title: 'Search',
      prompt: 'Find books',
    });
    expect(JSON.parse((await screen.findByTestId('destination')).textContent!)).toMatchObject({
      wizardStep: 2,
      importTrackerAttachments: false,
    });
    expect(mocks.listIssuePages).toHaveBeenCalled();
  });
  it('loads the full issue, collapses the picker and stays on Intent for its attachments', async () => {
    let finishImport!: (value: typeof issue) => void;
    mocks.getIssue.mockReturnValue(
      new Promise((resolve) => {
        finishImport = resolve;
      }),
    );
    renderPage();
    await userEvent.upload(
      screen.getByTestId('attachment-picker'),
      new File(['brief'], 'brief.md', { type: 'text/markdown' }),
    );
    await userEvent.click(await screen.findByRole('button', { name: /PROJ-1 Add search/ }));
    expect(screen.getByRole('button', { name: 'Start from an issue' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(screen.getByText('Task PROJ-1')).toBeInTheDocument();
    expect(mocks.create).not.toHaveBeenCalled();
    await act(async () => finishImport(issue));
    await screen.findByTestId('destination');
    expect(mocks.getIssue).toHaveBeenCalledWith('p1', 'jira', 'PROJ-1');
    expect(mocks.create).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        draftOnly: true,
        title: 'Add search',
        prompt: '# Add search\n\nFind books',
        source: expect.objectContaining({
          bindingId: 'jira',
          resourceId: 'PROJ-1',
        }),
      }),
    );
    expect(JSON.parse(screen.getByTestId('destination').textContent!)).toMatchObject({
      wizardStep: 1,
      importTrackerAttachments: true,
      incomingFiles: [{ name: 'brief.md', size: 5 }],
      sourceIssue: {
        bindingId: 'jira',
        resourceId: 'PROJ-1',
        entityType: 'Task',
      },
    });
  });
  it('keeps the imported form visible until compose is ready and hands off the created draft', async () => {
    let finishPreload!: () => void;
    mocks.preloadRoute.mockReturnValue(
      new Promise<void>((resolve) => {
        finishPreload = resolve;
      }),
    );
    const createdIntent = {
      id: 'i1',
      projectId: 'p1',
      status: 'DRAFT',
      title: 'Add search',
      prompt: '# Add search\n\nFind books',
      source: { bindingId: 'jira', resourceId: 'PROJ-1' },
    };
    mocks.create.mockResolvedValue(createdIntent);
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /PROJ-1 Add search/ }));
    await waitFor(() =>
      expect(mocks.preloadRoute).toHaveBeenCalledWith('/space/p1/intent/i1/compose'),
    );
    expect(screen.getByLabelText('Title')).toHaveValue('Add search');
    expect(screen.getByLabelText('Description')).toHaveValue('# Add search\n\nFind books');
    expect(screen.queryByTestId('destination')).not.toBeInTheDocument();
    await act(async () => finishPreload());
    expect(JSON.parse((await screen.findByTestId('destination')).textContent!)).toMatchObject({
      createdIntent,
      wizardStep: 1,
    });
  });
  it('keeps the available issue text and passes an explicit warning when the full read fails', async () => {
    mocks.getIssue.mockRejectedValue(new Error('Tracker unavailable'));
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /PROJ-1 Add search/ }));
    const state = JSON.parse((await screen.findByTestId('destination')).textContent!);
    expect(state.importWarning).toContain('Could not load the full issue description');
    expect(state.wizardStep).toBe(1);
    expect(mocks.create.mock.calls[0][1]).toMatchObject({
      title: 'Add search',
      prompt: '# Add search\n\nFind books',
    });
  });
  it('does not submit when Enter is pressed in the tracker search', async () => {
    renderPage();
    await userEvent.type(screen.getByLabelText('Description'), 'Existing prompt');
    await userEvent.type(screen.getByPlaceholderText(/Search/), 'search{Enter}');
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it('accepts files before typing and passes them to the saved draft when continuing', async () => {
    renderPage();
    await userEvent.upload(
      screen.getByTestId('attachment-picker'),
      new File(['brief'], 'brief.md', { type: 'text/markdown' }),
    );
    expect(screen.getByRole('listitem', { name: 'Attachment brief.md' })).toBeInTheDocument();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Title'), 'Build X');
    await userEvent.type(screen.getByLabelText('Description'), 'Build X');
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(JSON.parse((await screen.findByTestId('destination')).textContent!)).toMatchObject({
      wizardStep: 2,
      incomingFiles: [{ name: 'brief.md', size: 5 }],
    });
    expect(mocks.create.mock.calls[0][1]).toEqual({
      draftOnly: true,
      title: 'Build X',
      prompt: 'Build X',
    });
  });
  it('removes queued files before saving the draft', async () => {
    renderPage();
    await userEvent.upload(
      screen.getByTestId('attachment-picker'),
      new File(['brief'], 'brief.md', { type: 'text/markdown' }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Remove brief.md' }));
    expect(screen.queryByRole('listitem', { name: 'Attachment brief.md' })).not.toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Title'), 'Build X');
    await userEvent.type(screen.getByLabelText('Description'), 'Build X');
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(JSON.parse((await screen.findByTestId('destination')).textContent!)).toMatchObject({
      incomingFiles: [],
    });
  });
  it('rejects oversized files without dropping existing queued files', async () => {
    renderPage();
    await userEvent.upload(
      screen.getByTestId('attachment-picker'),
      new File(['brief'], 'brief.md', { type: 'text/markdown' }),
    );
    await userEvent.upload(
      screen.getByTestId('attachment-picker'),
      new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'large.pdf', {
        type: 'application/pdf',
      }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('between 1 byte and 5 MB');
    expect(
      screen.queryByRole('listitem', { name: 'Attachment large.pdf' }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('listitem', { name: 'Attachment brief.md' })).toBeInTheDocument();
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it('keeps a failed create editable and refuses duplicate submissions', async () => {
    let reject!: (error: Error) => void;
    mocks.create.mockReturnValue(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    renderPage();
    await userEvent.upload(
      screen.getByTestId('attachment-picker'),
      new File(['brief'], 'brief.md', { type: 'text/markdown' }),
    );
    await userEvent.type(screen.getByLabelText('Title'), 'Build X');
    await userEvent.type(screen.getByLabelText('Description'), 'Build X');
    await userEvent.dblClick(screen.getByRole('button', { name: 'Next' }));
    expect(mocks.create).toHaveBeenCalledTimes(1);
    await act(async () => reject(new Error('Save unavailable')));
    expect(screen.getByLabelText('Description')).toHaveValue('Build X');
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
    expect(screen.getByRole('listitem', { name: 'Attachment brief.md' })).toBeInTheDocument();
    mocks.create.mockResolvedValue({ id: 'i1' });
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(JSON.parse((await screen.findByTestId('destination')).textContent!)).toMatchObject({
      incomingFiles: [{ name: 'brief.md', size: 5 }],
    });
  });
  it('persists release validation context without configuring the business draft', async () => {
    renderPage('/space/p1/intent/new?release=aidlc:chosen&testRelease=1');
    expect(screen.getByRole('status')).toHaveTextContent('Version validation');
    await userEvent.type(screen.getByLabelText('Title'), 'Build X');
    await userEvent.type(screen.getByLabelText('Description'), 'Build X');
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(JSON.parse((await screen.findByTestId('destination')).textContent!)).toMatchObject({
      requestedReleaseId: 'aidlc:chosen',
      testReleaseMode: true,
    });
    expect(mocks.create.mock.calls[0][1]).not.toHaveProperty('methodologyReleaseId');
    expect(mocks.create.mock.calls[0][1].draftSetup).toEqual({
      requestedReleaseId: 'aidlc:chosen',
      testReleaseMode: true,
    });
  });
  it('copies an existing intent once and lets the user edit its business text', async () => {
    mocks.get.mockResolvedValue({
      intent: { title: 'Old title', prompt: 'Old prompt' },
    });
    renderPage('/space/p1/intent/new?fromIntent=old');
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Old title'));
    expect(screen.getByRole('status')).toHaveTextContent('The original intent is unchanged');
    await userEvent.type(screen.getByLabelText('Title'), ' changed');
    expect(screen.getByLabelText('Title')).toHaveValue('Old title changed');
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByTestId('destination');
    expect(mocks.create.mock.calls[0][1].draftSetup).toEqual({ fromIntentId: 'old' });
    expect(JSON.parse(screen.getByTestId('destination').textContent!).fromIntentId).toBe('old');
  });
  it('explains a failed source-intent lookup and lets the user enter a new brief', async () => {
    mocks.get.mockRejectedValue(new Error('Not found'));
    renderPage('/space/p1/intent/new?fromIntent=old');
    expect(await screen.findByRole('status')).toHaveTextContent('starting from a blank intent');
    await userEvent.type(screen.getByLabelText('Title'), 'New title');
    await userEvent.type(screen.getByLabelText('Description'), 'New brief');
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByTestId('destination');
    expect(mocks.create.mock.calls[0][1]).toMatchObject({
      prompt: 'New brief',
      draftSetup: { fromIntentId: 'old' },
    });
  });
  it('keeps creation and issue import disabled for a viewer', async () => {
    mocks.readOnly = true;
    renderPage();
    expect(screen.getByLabelText('Title')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Attach files' })).toBeDisabled();
    expect(await screen.findByRole('button', { name: /PROJ-1 Add search/ })).toBeDisabled();
    // Nothing is read ahead for someone who cannot create the intent.
    expect(mocks.getProjectCapabilities).not.toHaveBeenCalled();
  });
  it('starts the capability read of the space as soon as the page opens', async () => {
    renderPage();
    await screen.findByRole('button', { name: /PROJ-1 Add search/ });
    expect(mocks.getProjectCapabilities).toHaveBeenCalledExactlyOnceWith('p1', true);
  });
  it('hands a capability read that is still running to the compose page instead of repeating it', async () => {
    // A cold backend: the answer arrives only after the draft was created.
    let answer!: (value: unknown) => void;
    mocks.getProjectCapabilities.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const ComposePage = () => {
      const { data } = useProjectCapabilities('p1');
      return <output data-testid="compose-page">{data?.available.join(',') ?? 'loading'}</output>;
    };
    render(
      <MemoryRouter initialEntries={['/space/p1/intent/new']}>
        <Routes>
          <Route path="/space/:projectId/intent/new" element={<NewIntentPage />} />
          <Route path="/space/:projectId/intent/:intentId/compose" element={<ComposePage />} />
        </Routes>
      </MemoryRouter>,
    );
    await userEvent.type(screen.getByLabelText('Title'), 'Build X');
    await userEvent.type(screen.getByLabelText('Description'), 'Build X');
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByTestId('compose-page')).toHaveTextContent('loading');

    await act(async () => answer({ available: ['kiro'] }));

    await waitFor(() => expect(screen.getByTestId('compose-page')).toHaveTextContent('kiro'));
    expect(mocks.getProjectCapabilities).toHaveBeenCalledTimes(1);
  });
});
