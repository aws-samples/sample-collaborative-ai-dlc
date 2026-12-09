import { act, render as renderComponent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project, TrackerBinding } from '@/services/projects';
import type { TrackerIssue, TrackerIssueType } from '@/services/trackers';

// Records every listIssuePages call and yields one page.
const listIssuePages = vi.hoisted(() => vi.fn());
const findBySource = vi.hoisted(() => vi.fn());
vi.mock('@/services/intents', () => ({ intentsService: { findBySource } }));
vi.mock('@/services/trackers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/trackers')>();
  return { ...actual, trackersService: { listIssuePages } };
});

import { IntentSourcePicker } from './IntentSourcePicker';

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

  it('links every matching intent in a new tab and selects only after confirmation', async () => {
    findBySource.mockResolvedValue([
      { id: 'first', title: 'Search feature' },
      { id: 'second', title: 'Search follow-up' },
    ]);
    const input = props();
    render(<IntentSourcePicker {...input} />);
    await pick();
    const dialog = await screen.findByRole('alertdialog');
    expect(input.onSelect).not.toHaveBeenCalled();
    expect(dialog).toHaveAccessibleName('Existing intents found');
    expect(dialog).toHaveAccessibleDescription('This issue already has intents in this space:');
    const links = within(within(dialog).getByRole('list')).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/space/p1/intent/first',
      '/space/p1/intent/second',
    ]);
    for (const link of links) {
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    }
    const openExisting = within(dialog).getByRole('button', { name: 'Open existing intent' });
    expect(openExisting).toHaveFocus();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Start anyway' }));
    expect(input.onSelect).toHaveBeenCalledExactlyOnceWith(selectedIssue, project.trackers[0]);
    expect(openWindow).not.toHaveBeenCalled();
  });

  it.each(['Open existing intent', 'Escape'])(
    'dismisses with %s without selecting the issue',
    async (action) => {
      findBySource.mockResolvedValue([{ id: 'first', title: 'Search feature' }]);
      const input = props();
      render(<IntentSourcePicker {...input} />);
      await pick();
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveAccessibleName('Existing intent found');
      expect(dialog).toHaveAccessibleDescription('This issue already has an intent in this space:');
      if (action === 'Escape') await userEvent.keyboard('{Escape}');
      else await userEvent.click(screen.getByRole('button', { name: action }));
      if (action === 'Open existing intent') {
        expect(screen.getByTestId('location')).toHaveTextContent('/space/p1/intent/first');
      } else {
        expect(screen.getByTestId('location')).toHaveTextContent('/space/p1/intent/new');
      }
      expect(openWindow).not.toHaveBeenCalled();
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      expect(input.onSelect).not.toHaveBeenCalled();
      if (action === 'Escape') {
        await waitFor(() =>
          expect(screen.getByRole('button', { name: /Task PROJ-1/ })).toHaveFocus(),
        );
        await pick();
        await screen.findByRole('alertdialog');
        expect(findBySource).toHaveBeenCalledTimes(2);
      }
    },
  );

  it('holds selection during the lookup and lets a failed check be retried', async () => {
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
    expect(screen.getByRole('alert')).toHaveTextContent('Select the issue again to retry');
    await pick();
    await waitFor(() => expect(input.onSelect).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each(['project', 'binding', 'disabled', 'unmount'])(
    'ignores a late check after changing %s',
    async (change) => {
      let finish!: (intents: unknown[]) => void;
      findBySource.mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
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
      else if (change === 'disabled') view.rerender(<IntentSourcePicker {...input} disabled />);
      else view.unmount();
      expect(signal.aborted).toBe(true);
      await act(async () => finish([{ id: 'old', title: 'Old match' }]));
      expect(input.onSelect).not.toHaveBeenCalled();
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    },
  );
});

describe('IntentSourcePicker', () => {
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
    await userEvent.click(await screen.findByRole('button', { name: 'Children of 42' }));
    await waitFor(() =>
      expect(lastRequest()).toEqual([
        'all',
        undefined,
        { type: AZURE_BOARDS_ALL_TYPES, parent: '42', withTypes: true },
      ]),
    );
    expect(select).toHaveValue('');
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
    expect(await screen.findByRole('button', { name: 'Linked items of NEW-1' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Linked items of OLD-1' })).not.toBeInTheDocument();
  });

  it("lists the bound project's own issue types and filters by them", async () => {
    listIssuePages.mockImplementation(
      pageOf([issue('PROJ-1', 'Spike'), issue('PROJ-2', 'Sub-task')], SOFTWARE_TYPES),
    );
    renderPicker('jira-cloud');
    await waitFor(() => expect(lastRequest()).toEqual(['open', undefined, { withTypes: true }]));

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
      expect(lastRequest()).toEqual(['open', undefined, { type: 'Spike', withTypes: true }]),
    );

    await userEvent.click(screen.getByRole('button', { name: 'All' }));
    await waitFor(() => expect(lastRequest()[0]).toBe('all'));
  });

  it("shows an issue's parent and drills into children", async () => {
    listIssuePages.mockImplementation(
      pageOf(
        [
          issue('PROJ-5', 'Epic'),
          issue('PROJ-6', 'Story', {
            parent: { resourceId: 'PROJ-5', title: 'Login', entityType: 'Epic' },
          }),
          issue('PROJ-7', 'Sub-task'),
        ],
        [...SOFTWARE_TYPES, { name: 'Story', iconUrl: null, hierarchyLevel: 0, subtask: false }],
      ),
    );
    renderPicker('jira-cloud');

    expect(await screen.findByText('Epic PROJ-5 Login')).toBeInTheDocument();
    // Sub-tasks have nothing beneath them.
    expect(screen.queryByRole('button', { name: 'Children of PROJ-7' })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Children of PROJ-5' }));
    await waitFor(() =>
      expect(lastRequest()).toEqual(['open', undefined, { parent: 'PROJ-5', withTypes: true }]),
    );
    const trail = screen.getByRole('navigation', { name: 'Hierarchy' });
    expect(within(trail).getByText('PROJ-5')).toHaveAttribute('aria-current', 'location');

    await userEvent.click(within(trail).getByRole('button', { name: 'All' }));
    await waitFor(() => expect(lastRequest()[2]).toEqual({ withTypes: true }));
    expect(screen.queryByRole('navigation', { name: 'Hierarchy' })).not.toBeInTheDocument();
  });

  it('browses linked items in a Product Discovery project, without a Type filter', async () => {
    listIssuePages.mockImplementationOnce(
      pageOf(
        [issue('IDEAS-1', 'Idea')],
        [{ name: 'Idea', iconUrl: null, hierarchyLevel: 0, subtask: false }],
        'product_discovery',
      ),
    );
    listIssuePages.mockImplementation(pageOf([issue('WORK-1', 'Task')], [], 'product_discovery'));
    renderPicker('jira-cloud', 'IDEAS');
    await userEvent.click(await screen.findByRole('button', { name: 'Linked items of IDEAS-1' }));
    await waitFor(() => expect(lastRequest()[2]).toMatchObject({ parent: 'IDEAS-1' }));
    expect(await screen.findByRole('button', { name: /Task WORK-1/ })).toBeEnabled();
    expect(
      screen.queryByRole('button', { name: 'Linked items of WORK-1' }),
    ).not.toBeInTheDocument();
    // Linked items sit in other projects, so the Discovery project's types don't apply.
    expect(screen.queryByRole('combobox', { name: 'Issue type' })).not.toBeInTheDocument();

    const trail = screen.getByRole('navigation', { name: 'Hierarchy' });
    await userEvent.click(within(trail).getByRole('button', { name: 'All' }));
    expect(await screen.findByRole('combobox', { name: 'Issue type' })).toBeInTheDocument();
  });

  it('clears the type and search that found a parent when opening its children', async () => {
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
      expect(lastRequest()).toEqual(['open', 'PROJ-5', { type: 'Epic', withTypes: true }]),
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Children of PROJ-5' }));
    await waitFor(() =>
      expect(lastRequest()).toEqual(['open', undefined, { parent: 'PROJ-5', withTypes: true }]),
    );
    expect(select).toHaveValue('');
    expect(search).toHaveValue('');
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
      await screen.findByRole('button', { name: 'Linked items of IDEAS-1' }),
    ).toBeInTheDocument();

    releaseSoftware();
    await softwareHeld;
    // Give the superseded request a chance to land.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText(/PROJ-1/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Linked items of IDEAS-1' })).toBeInTheDocument();
    const select = screen.getByRole('combobox', { name: 'Issue type' });
    expect(within(select).queryByRole('option', { name: 'Epic' })).not.toBeInTheDocument();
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
