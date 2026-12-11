import { act, render as renderComponent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project, TrackerBinding } from '@/services/projects';
import type { TrackerIssue, TrackerIssueType, TrackerIssuePage } from '@/services/trackers';

// Records every listIssuePages call and yields one page.
const { listIssuePages, listIssues } = vi.hoisted(() => ({
  listIssuePages: vi.fn(),
  listIssues: vi.fn(),
}));
const findBySource = vi.hoisted(() => vi.fn());
vi.mock('@/services/intents', () => ({ intentsService: { findBySource } }));
vi.mock('@/services/trackers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/trackers')>();
  return { ...actual, trackersService: { listIssuePages, listIssues } };
});

import { IntentSourcePicker } from './IntentSourcePicker';
import { TrackerIssueTree } from './TrackerIssueTree';

function CurrentLocation() {
  return <div data-testid="location">{useLocation().pathname}</div>;
}

const render = (ui: ReactNode) =>
  renderComponent(ui, {
    wrapper: ({ children }) => (
      <MemoryRouter initialEntries={['/space/p1/intent/new']}>
        {children}
        <CurrentLocation />
      </MemoryRouter>
    ),
  });

const binding = (provider: string): TrackerBinding =>
  ({ id: 'b1', provider, instance: 'cloud', externalProjectKey: 'ARC' }) as TrackerBinding;

const renderPicker = (provider: string, externalProjectKey = 'ARC', externalProjectId?: string) =>
  render(
    <IntentSourcePicker
      project={
        {
          id: 'p1',
          trackers: [{ ...binding(provider), externalProjectKey, externalProjectId }],
        } as unknown as Project
      }
      selected={null}
      onSelect={vi.fn()}
    />,
  );

const issue = (
  key: string,
  entityType: string,
  extra: Partial<TrackerIssue> = {},
): TrackerIssue => ({
  resourceId: key,
  resourceUrl: `https://x/browse/${key}`,
  resourceType: 'issue',
  entityType,
  entityIconUrl: null,
  title: `${entityType} ${key}`,
  body: null,
  state: 'open',
  labels: [],
  author: { handle: 'A' },
  createdAt: '2026-10-01T00:00:00Z',
  updatedAt: '2026-10-01T00:00:00Z',
  ...extra,
});

const SOFTWARE_TYPES: TrackerIssueType[] = [
  { name: 'Initiative', iconUrl: null, hierarchyLevel: 2, subtask: false },
  { name: 'Epic', iconUrl: null, hierarchyLevel: 1, subtask: false },
  { name: 'Defect', iconUrl: null, hierarchyLevel: 0, subtask: false },
  { name: 'Spike', iconUrl: null, hierarchyLevel: 0, subtask: false },
  { name: 'Sub-task', iconUrl: null, hierarchyLevel: -1, subtask: true },
];

const AZURE_BOARDS_ALL_TYPES =
  'Epic,Feature,Story,User Story,Product Backlog Item,Requirement,Task,Issue,Bug';

const pageOf = (
  items: TrackerIssue[],
  issueTypes?: TrackerIssueType[],
  projectTypeKey = 'software',
) =>
  async function* () {
    yield { items, totalCount: null, done: true, issueTypes, projectTypeKey };
  };

// [state, q, filters] of the most recent request.
const lastRequest = () => {
  const args = listIssuePages.mock.calls.at(-1) ?? [];
  return [args[2], args[3], args[6]];
};

beforeEach(() => {
  listIssuePages.mockReset();
  listIssues.mockReset().mockResolvedValue({ items: [], hasNext: false });
  findBySource.mockReset().mockResolvedValue([]);
});

describe('existing issue intent confirmation', () => {
  const openWindow = vi.fn<typeof window.open>();
  const selectedIssue = issue('PROJ-1', 'Task');
  const project = {
    id: 'p1',
    trackers: [binding('jira-cloud'), { ...binding('jira-cloud'), id: 'b2', displayName: 'Other' }],
  } as Project;
  const props = () => ({
    project,
    selected: null,
    currentIntentId: 'draft',
    onSelect: vi.fn(),
  });
  const pick = async () =>
    userEvent.click(await screen.findByRole('button', { name: /Task PROJ-1/ }));

  beforeEach(() => {
    listIssuePages.mockImplementation(pageOf([selectedIssue]));
    openWindow.mockReset().mockReturnValue(null);
    vi.spyOn(window, 'open').mockImplementation(openWindow);
  });
  afterEach(() => vi.mocked(window.open).mockRestore());

  it('checks before selecting an issue and excludes the draft being edited', async () => {
    const input = props();
    render(<IntentSourcePicker {...input} />);
    await pick();
    await waitFor(() => expect(input.onSelect).toHaveBeenCalledOnce());
    expect(findBySource).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({ bindingId: 'b1', resourceType: 'issue', resourceId: 'PROJ-1' }),
      { excludeIntentId: 'draft', signal: expect.any(AbortSignal) },
    );
    expect(input.onSelect).toHaveBeenCalledWith(selectedIssue, project.trackers[0]);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it.each([
    { provider: 'jira-cloud', parentId: 'PROJ-1', childId: 'PROJ-2' },
    { provider: 'azure-boards', parentId: '42', childId: '43' },
  ])(
    'checks expanded $provider children and returns focus after cancellation',
    async ({ provider, parentId, childId }) => {
      const parent = issue(parentId, 'Epic', { hasChildren: true });
      const child = issue(childId, 'Task', { hasChildren: false });
      listIssuePages.mockImplementation(pageOf([parent]));
      listIssues.mockResolvedValue({ items: [child], hasNext: false });
      const matches = [{ id: 'existing', title: 'Existing child intent', status: 'RUNNING' }];
      let finish!: (value: typeof matches) => void;
      findBySource
        .mockResolvedValue(matches)
        .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
      const input = { ...props(), project: { ...project, trackers: [binding(provider)] } };
      render(<IntentSourcePicker {...input} />);
      await userEvent.click(
        await screen.findByRole('button', { name: `Expand children of ${parentId}` }),
      );
      expect(findBySource).not.toHaveBeenCalled();
      const childButton = await screen.findByRole('button', {
        name: new RegExp(`Task ${childId}`),
      });
      await userEvent.click(childButton);
      expect(childButton).toBeDisabled();
      expect(screen.getByRole('button', { name: new RegExp(`Epic ${parentId}`) })).toBeDisabled();
      expect(findBySource).toHaveBeenCalledExactlyOnceWith(
        'p1',
        expect.objectContaining({ bindingId: 'b1', resourceId: childId }),
        { excludeIntentId: 'draft', signal: expect.any(AbortSignal) },
      );
      expect(input.onSelect).not.toHaveBeenCalled();
      await act(async () => finish(matches));
      await screen.findByRole('alertdialog');
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(input.onSelect).not.toHaveBeenCalled();
      await waitFor(() => expect(childButton).toHaveFocus());
      await userEvent.click(childButton);
      await userEvent.click(await screen.findByRole('button', { name: 'Start anyway' }));
      expect(input.onSelect).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining(child),
        input.project.trackers[0],
      );
    },
  );

  it('distinguishes matches by status and time, orders active work first, and selects only after confirmation', async () => {
    findBySource.mockResolvedValue([
      {
        id: 'completed',
        title: 'Search feature',
        status: 'SUCCEEDED',
        updatedAt: '2026-12-09T00:00:00Z',
      },
      {
        id: 'older',
        title: 'Search feature',
        status: 'RUNNING',
        updatedAt: '2026-10-01T00:00:00Z',
      },
      {
        id: 'first',
        title: 'Search feature',
        status: 'RUNNING',
        updatedAt: '2026-11-01T00:00:00Z',
      },
      { id: 'draft', title: '', status: 'DRAFT', createdAt: '2026-12-08T00:00:00Z' },
    ]);
    const input = props();
    render(<IntentSourcePicker {...input} />);
    await pick();
    const dialog = await screen.findByRole('alertdialog');
    expect(input.onSelect).not.toHaveBeenCalled();
    expect(dialog).toHaveAccessibleName('Existing intents found');
    expect(dialog).toHaveAccessibleDescription(
      'This issue already has 4 intents in this space. Start a new intent anyway?',
    );
    const links = within(within(dialog).getByRole('list')).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/space/p1/intent/first/observability',
      '/space/p1/intent/older/observability',
      '/space/p1/intent/draft/observability',
      '/space/p1/intent/completed/observability',
    ]);
    expect(links[0]).toHaveAccessibleName(/Search feature Running Updated/);
    expect(links[2]).toHaveAccessibleName(/Untitled draft Draft Created/);
    expect(links[3]).toHaveAccessibleName(/Search feature Completed Updated/);
    expect(links.map((link) => link.querySelector('time')?.dateTime)).toEqual([
      '2026-11-01T00:00:00.000Z',
      '2026-10-01T00:00:00.000Z',
      '2026-12-08T00:00:00.000Z',
      '2026-12-09T00:00:00.000Z',
    ]);
    for (const link of links) {
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    }
    expect(
      within(dialog).queryByRole('button', { name: 'Open existing intent' }),
    ).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Start anyway' }));
    expect(input.onSelect).toHaveBeenCalledExactlyOnceWith(selectedIssue, project.trackers[0]);
    expect(openWindow).not.toHaveBeenCalled();
  });

  it.each([
    { pendingHumanTaskId: 'question', resumeRequired: null, path: '/space/p1/intent/waiting' },
    {
      pendingHumanTaskId: null,
      resumeRequired: { humanTaskId: 'question' },
      path: '/space/p1/intent/waiting',
    },
    {
      pendingHumanTaskId: null,
      resumeRequired: null,
      path: '/space/p1/intent/waiting/observability',
    },
  ])('opens a waiting intent at $path for its pending action', async ({ path, ...action }) => {
    findBySource.mockResolvedValue([
      { id: 'waiting', title: 'Search feature', status: 'WAITING', ...action },
    ]);
    render(<IntentSourcePicker {...props()} />);
    await pick();
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('link', { name: /Search feature/ })).toHaveAttribute(
      'href',
      path,
    );
  });

  it.each(['Cancel', 'Enter', 'Escape'])(
    'dismisses with %s without selecting the issue',
    async (action) => {
      findBySource.mockResolvedValue([{ id: 'first', title: 'Search feature', status: 'RUNNING' }]);
      const input = props();
      render(<IntentSourcePicker {...input} />);
      await pick();
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveAccessibleName('Existing intent found');
      expect(dialog).toHaveAccessibleDescription(
        'This issue already has 1 intent in this space. Start a new intent anyway?',
      );
      expect(
        within(dialog).queryByRole('button', { name: 'Open existing intent' }),
      ).not.toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
      if (action === 'Escape') await userEvent.keyboard('{Escape}');
      else if (action === 'Enter') await userEvent.keyboard('{Enter}');
      else await userEvent.click(screen.getByRole('button', { name: action }));
      expect(screen.getByTestId('location')).toHaveTextContent('/space/p1/intent/new');
      expect(openWindow).not.toHaveBeenCalled();
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      expect(input.onSelect).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(screen.getByRole('button', { name: /Task PROJ-1/ })).toHaveFocus(),
      );
      await pick();
      await screen.findByRole('alertdialog');
      expect(findBySource).toHaveBeenCalledTimes(2);
    },
  );

  it('holds selection during the lookup and imports automatically when the check fails', async () => {
    let fail!: (error: Error) => void;
    findBySource.mockReturnValueOnce(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );
    const input = props();
    render(<IntentSourcePicker {...input} />);
    await userEvent.dblClick(await screen.findByRole('button', { name: /Task PROJ-1/ }));
    expect(findBySource).toHaveBeenCalledOnce();
    expect(screen.getByRole('status')).toHaveTextContent('Checking for existing intents');
    expect(input.onSelect).not.toHaveBeenCalled();
    await act(async () => fail(new Error('Offline')));
    expect(input.onSelect).toHaveBeenCalledExactlyOnceWith(selectedIssue, project.trackers[0]);
    expect(findBySource).toHaveBeenCalledOnce();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it.each(
    ['project', 'binding', 'intent', 'disabled', 'unmount'].flatMap((change) =>
      ['success', 'failure'].map((outcome) => ({ change, outcome })),
    ),
  )('ignores a late $outcome after changing $change', async ({ change, outcome }) => {
    let finish!: () => void;
    findBySource.mockReturnValue(
      new Promise((resolve, reject) => {
        finish = () =>
          outcome === 'success'
            ? resolve([{ id: 'old', title: 'Old match', status: 'RUNNING' }])
            : reject(new Error('Lookup failed'));
      }),
    );
    const input = props();
    const view = render(<IntentSourcePicker {...input} />);
    await pick();
    const signal = findBySource.mock.calls[0][2].signal;
    if (change === 'project')
      view.rerender(<IntentSourcePicker {...input} project={{ ...project, id: 'p2' }} />);
    else if (change === 'binding')
      await userEvent.click(screen.getByRole('button', { name: /Other/ }));
    else if (change === 'intent')
      view.rerender(<IntentSourcePicker {...input} currentIntentId="other-draft" />);
    else if (change === 'disabled') view.rerender(<IntentSourcePicker {...input} disabled />);
    else view.unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => finish());
    expect(input.onSelect).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });
});

describe('IntentSourcePicker', () => {
  it('uses checked Discovery link availability before showing an expander', async () => {
    listIssuePages.mockImplementation(
      pageOf(
        [
          issue('ARC-1', 'Idea', { hasLinkedItems: false }),
          issue('ARC-2', 'Idea', { hasLinkedItems: true, hasChildren: false }),
          issue('FOREIGN-1', 'Idea', { hasLinkedItems: true }),
        ],
        [],
        'product_discovery',
      ),
    );
    renderPicker('jira-cloud');
    expect(await screen.findByRole('button', { name: /ARC-1 Idea/ })).toBeEnabled();
    expect(
      screen.queryByRole('button', { name: 'Expand linked items of ARC-1' }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Expand linked items of ARC-2' })).toBeEnabled();
    expect(
      screen.queryByRole('button', { name: 'Expand linked items of FOREIGN-1' }),
    ).not.toBeInTheDocument();
    expect(listIssues).not.toHaveBeenCalled();
    expect(lastRequest()[2]).toMatchObject({ withChildren: true });
  });

  it.each(['jira-cloud', 'azure-boards'])(
    'omits known leaf chevrons for %s without requesting their children',
    async (provider) => {
      const leaf = issue('1', 'Task', { hasChildren: false });
      const parent = issue('2', 'Epic', { hasChildren: true });
      const unknown = issue('3', 'Epic');
      const child = issue('4', 'Task', { hasChildren: false });
      listIssuePages.mockImplementation(pageOf([leaf, parent, unknown], SOFTWARE_TYPES));
      listIssues.mockResolvedValue({ items: [child], hasNext: false });
      renderPicker(provider);
      expect(await screen.findByRole('button', { name: /#1 Task/ })).toBeEnabled();
      expect(
        screen.queryByRole('button', { name: 'Expand children of 1' }),
      ).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Expand children of 3' })).toBeEnabled();
      expect(listIssues).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole('button', { name: 'Expand children of 2' }));
      expect(await screen.findByRole('button', { name: /#4 Task/ })).toBeEnabled();
      expect(
        screen.queryByRole('button', { name: 'Expand children of 4' }),
      ).not.toBeInTheDocument();
      expect(listIssues).toHaveBeenCalledOnce();
    },
  );

  it('removes empty filtered branches but checks again after a state change', async () => {
    listIssuePages.mockImplementation(
      pageOf([issue('42', 'Epic', { hasChildren: true })], SOFTWARE_TYPES),
    );
    listIssues.mockResolvedValueOnce({ items: [], hasNext: false }).mockResolvedValueOnce({
      items: [issue('43', 'Task', { state: 'closed', hasChildren: false })],
      hasNext: false,
    });
    renderPicker('azure-boards');
    const expand = await screen.findByRole('button', { name: 'Expand children of 42' });
    expand.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: /^(Expand|Collapse) children of 42$/ }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.queryByText('No open children.')).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'children of 42' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /#42 Epic/ })).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Closed' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Expand children of 42' }));
    expect(await screen.findByRole('button', { name: /#43 Task/ })).toBeEnabled();
    expect(listIssues.mock.calls.map((call) => call[2])).toEqual(['open', 'closed']);
  });

  it('does not steal focus when a pending empty branch finishes', async () => {
    let finish!: (page: Partial<TrackerIssuePage>) => void;
    listIssuePages.mockImplementation(pageOf([issue('PROJ-1', 'Epic')], SOFTWARE_TYPES));
    listIssues.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    renderPicker('jira-cloud');
    await userEvent.click(await screen.findByRole('button', { name: 'Expand children of PROJ-1' }));
    const search = screen.getByRole('textbox');
    search.focus();
    await act(async () => finish({ items: [], hasNext: false }));
    expect(search).toHaveFocus();
    expect(
      screen.queryByRole('button', { name: /^(Expand|Collapse) children of PROJ-1$/ }),
    ).not.toBeInTheDocument();
  });

  it('keeps an empty page expandable while there are more results, and allows retry after a failed check', async () => {
    listIssuePages.mockImplementation(pageOf([issue('PROJ-1', 'Epic')], SOFTWARE_TYPES));
    listIssues
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValueOnce({ items: [], hasNext: true, nextPageToken: 'next' })
      .mockResolvedValueOnce({ items: [issue('PROJ-2', 'Sub-task')], hasNext: false });
    renderPicker('jira-cloud');
    await userEvent.click(await screen.findByRole('button', { name: 'Expand children of PROJ-1' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Unavailable');
    expect(screen.getByRole('button', { name: 'Collapse children of PROJ-1' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Retry children of PROJ-1' }));
    await userEvent.click(
      await screen.findByRole('button', { name: 'Load more children of PROJ-1' }),
    );
    expect(await screen.findByRole('button', { name: /PROJ-2 Sub-task/ })).toBeEnabled();
  });

  it('reuses the hierarchy controls for Azure Boards work items', async () => {
    listIssuePages.mockImplementation(
      pageOf(
        [issue('42', 'Epic')],
        [{ name: 'Epic', iconUrl: null, hierarchyLevel: 0, subtask: false }],
      ),
    );
    renderPicker('azure-boards');
    expect(screen.getByRole('textbox', { name: 'Search work items' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'All' }));
    await waitFor(() => expect(lastRequest()[0]).toBe('all'));
    const select = screen.getByRole('combobox', { name: 'Issue type' });
    await userEvent.selectOptions(select, 'Epic');
    await userEvent.click(await screen.findByRole('button', { name: 'Expand children of 42' }));
    await waitFor(() =>
      expect(listIssues).toHaveBeenCalledWith('p1', 'b1', 'all', undefined, 1, 30, undefined, {
        parent: '42',
      }),
    );
    expect(select).toHaveValue('Epic');
  });

  it.each([
    { process: 'Basic', workTypes: ['Epic', 'Task', 'Issue'], selection: 'Issue' },
    {
      process: 'Agile',
      workTypes: ['Epic', 'Feature', 'User Story', 'Task', 'Issue', 'Bug'],
      selection: 'User Story',
    },
    {
      process: 'Scrum',
      workTypes: ['Epic', 'Feature', 'Product Backlog Item', 'Task', 'Bug'],
      selection: 'Product Backlog Item',
    },
    {
      process: 'CMMI',
      workTypes: ['Epic', 'Feature', 'Requirement', 'Task', 'Issue', 'Bug'],
      selection: 'Requirement',
    },
  ])(
    'offers the $process planning and defect types in Azure Boards',
    async ({ workTypes, selection }) => {
      const types = [...workTypes, 'Test Case', 'Shared Steps', 'Code Review Request'].map(
        (name) => ({
          name,
          iconUrl: null,
          hierarchyLevel: 0,
          subtask: false,
        }),
      );
      listIssuePages.mockImplementation(pageOf([issue('42', selection)], types));
      renderPicker('azure-boards');

      const select = screen.getByRole('combobox', { name: 'Issue type' });
      await within(select).findByRole('option', { name: 'Epic' });
      expect(
        within(select)
          .getAllByRole('option')
          .map((option) => option.textContent),
      ).toEqual([
        'All types',
        ...workTypes.map((name) => (name === 'User Story' ? 'Story' : name)),
      ]);
      expect(select).toHaveValue('');
      expect(lastRequest()).toEqual([
        'open',
        undefined,
        { type: AZURE_BOARDS_ALL_TYPES, withTypes: true },
      ]);

      await userEvent.selectOptions(select, selection === 'User Story' ? 'Story' : selection);
      expect(lastRequest()).toEqual([
        'open',
        undefined,
        { type: selection === 'User Story' ? 'Story,User Story' : selection, withTypes: true },
      ]);
      await userEvent.selectOptions(select, '');
      expect(lastRequest()[2]).toEqual({ type: AZURE_BOARDS_ALL_TYPES, withTypes: true });
    },
  );

  it('allows drilling into a renamed Discovery project but not a reused old key', async () => {
    listIssuePages.mockImplementation(
      pageOf(
        [
          issue('NEW-1', 'Idea', { externalProjectId: '10000' }),
          issue('OLD-1', 'Idea', { externalProjectId: '20000' }),
        ],
        [],
        'product_discovery',
      ),
    );
    renderPicker('jira-cloud', 'OLD', '10000');
    expect(
      await screen.findByRole('button', { name: 'Expand linked items of NEW-1' }),
    ).toBeEnabled();
    expect(
      screen.queryByRole('button', { name: 'Expand linked items of OLD-1' }),
    ).not.toBeInTheDocument();
  });

  it("lists the bound project's own issue types and filters by them", async () => {
    listIssuePages.mockImplementation(
      pageOf([issue('PROJ-1', 'Spike'), issue('PROJ-2', 'Sub-task')], SOFTWARE_TYPES),
    );
    renderPicker('jira-cloud');
    await waitFor(() =>
      expect(lastRequest()).toEqual(['open', undefined, { withTypes: true, withChildren: true }]),
    );

    const select = await screen.findByRole('combobox', { name: 'Issue type' });
    await waitFor(() =>
      expect(within(select).getByRole('option', { name: 'Defect' })).toBeInTheDocument(),
    );
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['All types', 'Initiative', 'Epic', 'Defect', 'Spike', 'Sub-task']);

    await userEvent.selectOptions(select, 'Spike');
    await waitFor(() =>
      expect(lastRequest()).toEqual([
        'open',
        undefined,
        { type: 'Spike', withTypes: true, withChildren: true },
      ]),
    );

    await userEvent.click(screen.getByRole('button', { name: 'All' }));
    await waitFor(() => expect(lastRequest()[0]).toBe('all'));
  });

  it('nests loaded children without duplicates and keeps selection separate from expansion', async () => {
    const parent = issue('PROJ-5', 'Epic');
    const child = issue('PROJ-6', 'Story', {
      parent: { resourceId: 'PROJ-5', title: 'Login', entityType: 'Epic' },
    });
    const orphan = issue('PROJ-7', 'Sub-task', {
      parent: { resourceId: 'PROJ-99', title: 'Outside this page', entityType: 'Story' },
    });
    listIssuePages.mockImplementation(pageOf([child, parent, orphan], SOFTWARE_TYPES));
    listIssues.mockResolvedValue({ items: [child], hasNext: false });
    const onSelect = vi.fn();
    const project = { id: 'p1', trackers: [binding('jira-cloud')] } as unknown as Project;
    const view = render(
      <IntentSourcePicker project={project} selected={null} onSelect={onSelect} />,
    );

    expect(await screen.findByText('Story PROJ-99 Outside this page')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Expand children of PROJ-7' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /PROJ-6 Story/ })).not.toBeInTheDocument();
    const expand = screen.getByRole('button', { name: 'Expand children of PROJ-5' });
    expand.focus();
    await userEvent.keyboard('{Enter}');
    expect(onSelect).not.toHaveBeenCalled();
    expect(expand).toHaveAttribute('aria-expanded', 'true');
    const children = await screen.findByRole('list', { name: 'children of PROJ-5' });
    const childButton = within(children).getByRole('button', { name: /PROJ-6 Story/ });
    expect(screen.getAllByRole('button', { name: /PROJ-6 Story/ })).toHaveLength(1);
    await userEvent.click(childButton);
    expect(onSelect).toHaveBeenCalledWith(child, project.trackers[0]);
    view.rerender(
      <IntentSourcePicker
        project={project}
        selected={{ bindingId: 'b1', resourceId: 'PROJ-6' }}
        onSelect={onSelect}
      />,
    );
    expect(childButton).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Collapse children of PROJ-5' }));
    expect(screen.queryByRole('button', { name: /PROJ-6 Story/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Expand children of PROJ-5' }));
    expect(listIssues).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: /PROJ-6 Story/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('expands Discovery links inline without applying the project type filter', async () => {
    listIssuePages.mockImplementationOnce(
      pageOf(
        [issue('IDEAS-1', 'Idea', { hasChildren: false })],
        [{ name: 'Idea', iconUrl: null, hierarchyLevel: 0, subtask: false }],
        'product_discovery',
      ),
    );
    listIssues.mockResolvedValue({ items: [issue('WORK-1', 'Task')], hasNext: false });
    renderPicker('jira-cloud', 'IDEAS');
    await userEvent.click(
      await screen.findByRole('button', { name: 'Expand linked items of IDEAS-1' }),
    );
    await waitFor(() =>
      expect(listIssues.mock.calls.at(-1)?.[7]).toEqual({ parent: 'IDEAS-1', withChildren: true }),
    );
    expect(await screen.findByRole('button', { name: /WORK-1 Task/ })).toBeEnabled();
    expect(
      screen.queryByRole('button', { name: 'Expand linked items of WORK-1' }),
    ).not.toBeInTheDocument();
    // The root filter remains usable, but does not constrain foreign linked items.
    expect(screen.getByRole('combobox', { name: 'Issue type' })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Collapse linked items of IDEAS-1' }),
    ).toHaveAttribute('aria-expanded', 'true');
  });

  it('retains root search and type while omitting them from child queries', async () => {
    listIssuePages.mockImplementation(pageOf([issue('PROJ-5', 'Epic')], SOFTWARE_TYPES));
    renderPicker('jira-cloud');

    const select = await screen.findByRole('combobox', { name: 'Issue type' });
    await waitFor(() =>
      expect(within(select).getByRole('option', { name: 'Epic' })).toBeInTheDocument(),
    );
    await userEvent.selectOptions(select, 'Epic');
    const search = screen.getByRole('textbox', { name: /Search/ });
    await userEvent.type(search, 'PROJ-5');
    await waitFor(() =>
      expect(lastRequest()).toEqual([
        'open',
        'PROJ-5',
        { type: 'Epic', withTypes: true, withChildren: true },
      ]),
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Expand children of PROJ-5' }));
    await waitFor(() =>
      expect(listIssues).toHaveBeenCalledWith('p1', 'b1', 'open', undefined, 1, 30, undefined, {
        parent: 'PROJ-5',
        withChildren: true,
      }),
    );
    expect(select).toHaveValue('Epic');
    expect(search).toHaveValue('PROJ-5');
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: /^(Expand|Collapse) children of PROJ-5$/ }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.queryByText('No open children.')).not.toBeInTheDocument();
  });

  it('ignores a late response from a tracker that is no longer selected', async () => {
    let releaseSoftware: () => void = () => {};
    const softwareHeld = new Promise<void>((resolve) => {
      releaseSoftware = resolve;
    });
    listIssuePages.mockImplementation((_projectId: string, bindingId: string) =>
      bindingId === 'b1'
        ? (async function* () {
            await softwareHeld;
            yield {
              items: [issue('PROJ-1', 'Epic')],
              totalCount: null,
              done: true,
              issueTypes: SOFTWARE_TYPES,
              projectTypeKey: 'software',
            };
          })()
        : pageOf(
            [issue('IDEAS-1', 'Idea')],
            [{ name: 'Idea', iconUrl: null, hierarchyLevel: 0, subtask: false }],
            'product_discovery',
          )(),
    );
    render(
      <IntentSourcePicker
        project={
          {
            id: 'p1',
            trackers: [
              binding('jira-cloud'),
              { ...binding('jira-cloud'), id: 'b2', externalProjectKey: 'IDEAS' },
            ],
          } as unknown as Project
        }
        selected={null}
        onSelect={vi.fn()}
      />,
    );
    await waitFor(() => expect(listIssuePages).toHaveBeenCalledOnce());

    await userEvent.click(screen.getByRole('button', { name: /IDEAS/ }));
    expect(
      await screen.findByRole('button', { name: 'Expand linked items of IDEAS-1' }),
    ).toBeInTheDocument();

    releaseSoftware();
    await softwareHeld;
    // Give the superseded request a chance to land.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText(/PROJ-1/)).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Expand linked items of IDEAS-1' }),
    ).toBeInTheDocument();
    const select = screen.getByRole('combobox', { name: 'Issue type' });
    expect(within(select).queryByRole('option', { name: 'Epic' })).not.toBeInTheDocument();
  });

  it.each(['jira-cloud', 'azure-boards'])(
    'expands multiple levels for %s, including custom types',
    async (provider) => {
      const ids = provider === 'jira-cloud' ? ['PROJ-1', 'PROJ-2', 'PROJ-3'] : ['1', '2', '3'];
      listIssuePages.mockImplementation(pageOf([issue(ids[0], 'Initiative')], SOFTWARE_TYPES));
      listIssues.mockImplementation((_p, _b, _state, _q, _page, _size, _token, filters) =>
        Promise.resolve({
          items: [
            filters.parent === ids[0] ? issue(ids[1], 'Custom work') : issue(ids[2], 'Sub-task'),
          ],
          hasNext: false,
        }),
      );
      renderPicker(provider);
      await userEvent.click(
        await screen.findByRole('button', { name: `Expand children of ${ids[0]}` }),
      );
      await userEvent.click(
        await screen.findByRole('button', { name: `Expand children of ${ids[1]}` }),
      );
      const children = await screen.findByRole('list', { name: `children of ${ids[1]}` });
      expect(within(children).getByRole('button', { name: /Sub-task/ })).toBeEnabled();
      expect(
        within(screen.getByRole('list', { name: `children of ${ids[0]}` })).getByRole('list', {
          name: `children of ${ids[1]}`,
        }),
      ).toBe(children);
    },
  );

  it('pages branches independently, retains loaded children on failure and retries the same cursor', async () => {
    listIssuePages.mockImplementation(
      pageOf([issue('PROJ-1', 'Epic'), issue('PROJ-2', 'Epic')], SOFTWARE_TYPES),
    );
    listIssues
      .mockResolvedValueOnce({
        items: [issue('PROJ-3', 'Sub-task')],
        hasNext: true,
        nextPageToken: 'children-page-2',
      })
      .mockRejectedValueOnce(new Error('Child request failed'))
      .mockResolvedValueOnce({ items: [], hasNext: false })
      .mockResolvedValueOnce({
        items: [issue('PROJ-3', 'Sub-task'), issue('PROJ-4', 'Sub-task')],
        hasNext: false,
      });
    renderPicker('jira-cloud');
    await userEvent.click(await screen.findByRole('button', { name: 'Expand children of PROJ-1' }));
    await userEvent.click(
      await screen.findByRole('button', { name: 'Load more children of PROJ-1' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Child request failed');
    expect(screen.getByRole('button', { name: /PROJ-3 Sub-task/ })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Expand children of PROJ-2' }));
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: /^(Expand|Collapse) children of PROJ-2$/ }),
      ).not.toBeInTheDocument(),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Retry children of PROJ-1' }));
    expect(await screen.findByRole('button', { name: /PROJ-4 Sub-task/ })).toBeEnabled();
    expect(screen.getAllByRole('button', { name: /PROJ-3 Sub-task/ })).toHaveLength(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(listIssues.mock.calls.map((call) => [call[4], call[6], call[7]])).toEqual([
      [1, undefined, { parent: 'PROJ-1', withChildren: true }],
      [2, 'children-page-2', { parent: 'PROJ-1', withChildren: true }],
      [1, undefined, { parent: 'PROJ-2', withChildren: true }],
      [2, 'children-page-2', { parent: 'PROJ-1', withChildren: true }],
    ]);
    expect(listIssuePages).toHaveBeenCalledOnce();
  });

  it.each(['state', 'type', 'search', 'binding', 'project'])(
    'discards pending children when the %s changes',
    async (change) => {
      let resolveChildren!: (page: Partial<TrackerIssuePage>) => void;
      listIssuePages.mockImplementation(pageOf([issue('PROJ-1', 'Epic')], SOFTWARE_TYPES));
      listIssues.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveChildren = resolve;
          }),
      );
      const project = {
        id: 'p1',
        trackers: [
          binding('jira-cloud'),
          { ...binding('jira-cloud'), id: 'b2', displayName: 'Other' },
        ],
      } as unknown as Project;
      const onSelect = vi.fn();
      const view = render(
        <IntentSourcePicker project={project} selected={null} onSelect={onSelect} />,
      );
      await userEvent.click(
        await screen.findByRole('button', { name: 'Expand children of PROJ-1' }),
      );
      expect(screen.getByRole('status')).toHaveTextContent('Loading children');
      // Collapsing and reopening an in-flight branch must not queue a duplicate.
      await userEvent.click(screen.getByRole('button', { name: 'Collapse children of PROJ-1' }));
      await userEvent.click(screen.getByRole('button', { name: 'Expand children of PROJ-1' }));
      expect(listIssues).toHaveBeenCalledOnce();
      if (change === 'state') await userEvent.click(screen.getByRole('button', { name: 'Closed' }));
      if (change === 'type') await userEvent.selectOptions(screen.getByRole('combobox'), 'Epic');
      if (change === 'search') await userEvent.type(screen.getByRole('textbox'), 'changed');
      if (change === 'binding')
        await userEvent.click(screen.getByRole('button', { name: /Other/ }));
      if (change === 'project')
        view.rerender(
          <IntentSourcePicker
            project={{ ...project, id: 'p2' }}
            selected={null}
            onSelect={onSelect}
          />,
        );
      await waitFor(() => expect(listIssuePages.mock.calls.length).toBeGreaterThan(1));
      await act(async () =>
        resolveChildren({ items: [issue('PROJ-99', 'Sub-task')], hasNext: false }),
      );
      expect(screen.queryByText(/PROJ-99/)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Expand children of PROJ-1' })).toHaveAttribute(
        'aria-expanded',
        'false',
      );
    },
  );

  it('keeps parentless matches visible and reparents them when a later root page arrives', async () => {
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    try {
      const parent = issue('PROJ-1', 'Epic');
      const child = issue('PROJ-2', 'Sub-task', {
        parent: { resourceId: 'PROJ-1', title: 'Epic', entityType: 'Epic' },
      });
      listIssuePages.mockImplementation(async function* () {
        yield { items: [child], done: false, issueTypes: SOFTWARE_TYPES };
        yield { items: [parent, child], done: true };
      });
      listIssues.mockResolvedValue({ items: [child], hasNext: false });
      renderPicker('jira-cloud');
      expect(await screen.findByRole('button', { name: /PROJ-2 Sub-task/ })).toBeEnabled();
      await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
      await userEvent.click(
        await screen.findByRole('button', { name: 'Expand children of PROJ-1' }),
      );
      expect(screen.getAllByRole('button', { name: /PROJ-2 Sub-task/ })).toHaveLength(1);
      expect(
        within(screen.getByRole('list', { name: 'children of PROJ-1' })).getByRole('button', {
          name: /PROJ-2 Sub-task/,
        }),
      ).toBeEnabled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps cyclic parent data reachable and stops Discovery links at an ancestor', async () => {
    const a = issue('PROJ-1', 'Idea', {
      parent: { resourceId: 'PROJ-2', title: '', entityType: null },
    });
    const b = issue('PROJ-2', 'Idea', {
      parent: { resourceId: 'PROJ-1', title: '', entityType: null },
    });
    listIssuePages.mockImplementation(pageOf([a, b], SOFTWARE_TYPES));
    const view = renderPicker('jira-cloud', 'PROJ');
    await userEvent.click(await screen.findByRole('button', { name: 'Expand children of PROJ-2' }));
    expect(await screen.findByRole('button', { name: /PROJ-1 Idea/ })).toBeEnabled();
    view.unmount();
    listIssuePages.mockImplementation(pageOf([a], [], 'product_discovery'));
    listIssues
      .mockResolvedValueOnce({ items: [b], hasNext: false })
      .mockResolvedValueOnce({ items: [a], hasNext: false });
    renderPicker('jira-cloud', 'PROJ');
    await userEvent.click(
      await screen.findByRole('button', { name: 'Expand linked items of PROJ-1' }),
    );
    await userEvent.click(
      await screen.findByRole('button', { name: 'Expand linked items of PROJ-2' }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: /^(Expand|Collapse) linked items of PROJ-2$/ }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getAllByRole('button', { name: /PROJ-1 Idea/ })).toHaveLength(1);
  });

  it('expands Discovery occurrences separately and stops traversing collapsed cached links', async () => {
    const items = [issue('IDEAS-1', 'Idea'), issue('IDEAS-2', 'Idea'), issue('IDEAS-3', 'Idea')];
    listIssues.mockImplementation((_p, _b, _state, _q, _page, _size, _token, filters) =>
      Promise.resolve({
        items: items.filter((item) => item.resourceId !== filters.parent),
        hasNext: false,
      }),
    );
    const canExpand = vi.fn(() => true);
    render(
      <TrackerIssueTree
        projectId="p1"
        binding={binding('jira-cloud')}
        issues={items}
        state="open"
        hierarchy
        linkedItems
        canExpand={canExpand}
        selected={null}
        disabled={false}
        onSelect={vi.fn()}
        formatError={String}
      />,
    );
    const roots = screen.getByRole('list', { name: 'Tracker issues' });
    const firstRoot = within(roots.children[0] as HTMLElement);
    const secondRoot = within(roots.children[1] as HTMLElement);
    await userEvent.click(
      firstRoot.getByRole('button', { name: 'Expand linked items of IDEAS-1' }),
    );
    await userEvent.click(
      secondRoot.getByRole('button', { name: 'Expand linked items of IDEAS-2' }),
    );
    expect(
      firstRoot.getByRole('button', { name: 'Expand linked items of IDEAS-2' }),
    ).toHaveAttribute('aria-expanded', 'false');
    expect(
      secondRoot.getByRole('button', { name: 'Expand linked items of IDEAS-1' }),
    ).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(
      firstRoot.getByRole('button', { name: 'Collapse linked items of IDEAS-1' }),
    );
    canExpand.mockClear();
    await userEvent.click(
      secondRoot.getByRole('button', { name: 'Collapse linked items of IDEAS-2' }),
    );
    // Only the three visible roots are evaluated, regardless of cached links.
    expect(canExpand.mock.calls.length).toBeLessThanOrEqual(items.length);
    expect(screen.queryByRole('list', { name: 'linked items of IDEAS-1' })).not.toBeInTheDocument();
    await userEvent.click(
      firstRoot.getByRole('button', { name: 'Expand linked items of IDEAS-1' }),
    );
    expect(listIssues).toHaveBeenCalledTimes(2);
  });

  it('shows no Jira-only filters for other trackers', async () => {
    listIssuePages.mockImplementation(pageOf([issue('1', 'Issue')]));
    renderPicker('github-issues');
    await waitFor(() => expect(listIssuePages).toHaveBeenCalled());
    expect(screen.queryByRole('combobox', { name: 'Issue type' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'All' })).not.toBeInTheDocument();
    expect(lastRequest()).toEqual(['open', undefined, {}]);
  });
});
