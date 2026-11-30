// The workflow list under an explicitly selected AI-DLC version: every way to
// create a workflow waits for that version, and the version travels with the
// author into a workflow and back.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';

// Row links are named by their visible cell (name, badges, description), so
// match on the leading workflow name.
const rowLink = (name: string) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);

const list = vi.fn();
const catalog = vi.fn();
const stableCatalog = vi.fn();
const create = vi.fn();
const putPhases = vi.fn();
const remove = vi.fn();
const get = vi.fn();
const listBlocks = vi.fn();

vi.mock('@/services/workflows', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/workflows')>();
  return {
    ...original,
    workflowsService: {
      list: (...a: unknown[]) => list(...a),
      create: (...a: unknown[]) => create(...a),
      putPhases: (...a: unknown[]) => putPhases(...a),
      delete: (...a: unknown[]) => remove(...a),
      get: (...a: unknown[]) => get(...a),
    },
  };
});
vi.mock('@/services/blocks', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/blocks')>();
  return {
    ...original,
    blocksService: { list: (...a: unknown[]) => listBlocks(...a) },
  };
});
vi.mock('@/services/aidlcReleases', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/aidlcReleases')>();
  return {
    ...original,
    aidlcReleasesService: {
      catalog: (...a: unknown[]) => catalog(...a),
      stableCatalog: (...a: unknown[]) => stableCatalog(...a),
    },
  };
});

import WorkflowList from './WorkflowList';
import { queryClient } from '@/lib/queryClient';
import type { WorkflowSummary } from '@/services/workflows';

const SELECTED = 'aidlc:2.9.0';

const Where = () => {
  const location = useLocation();
  return <div data-testid="where">{`${location.pathname}${location.search}`}</div>;
};

const renderList = (search = `?libraryRelease=${encodeURIComponent(SELECTED)}`) =>
  render(
    <MemoryRouter initialEntries={[`/workflows${search}`]}>
      <Routes>
        <Route path="/workflows" element={<WorkflowList />} />
        <Route path="/workflows/:workflowId" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );

beforeEach(() => {
  queryClient.clear();
  get.mockReset().mockRejectedValue(new Error('detail unavailable'));
  listBlocks.mockReset().mockResolvedValue({ blocks: [] });
  list.mockReset().mockResolvedValue({ workflows: [] });
  catalog.mockReset();
  stableCatalog.mockReset().mockResolvedValue(null);
  create.mockReset();
  putPhases.mockReset();
  remove.mockReset();
});

describe('WorkflowList under a selected version', () => {
  it('keeps every create entry closed while the selected version cannot be read', async () => {
    catalog.mockRejectedValue(new Error('release unreadable'));
    renderList();

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    const creates = await screen.findAllByRole('button', { name: /new workflow/i });
    expect(creates.length).toBeGreaterThanOrEqual(1);
    for (const button of creates) expect(button).toBeDisabled();
  });

  it('opens a workflow with the selected version', async () => {
    catalog.mockResolvedValue({
      releaseId: SELECTED,
      release: { releaseId: SELECTED, upstreamVersion: '2.9.0' },
      contents: { release: { releaseId: SELECTED }, workflow: null, blocks: {} },
    });
    list.mockResolvedValue({
      workflows: [{ id: 'my-flow', name: 'My flow', readOnly: false, version: 1 }],
    });
    const user = userEvent.setup();
    renderList();

    await user.click(await screen.findByRole('link', { name: rowLink('My flow') }));

    await waitFor(() =>
      expect(screen.getByTestId('where')).toHaveTextContent(
        `/workflows/my-flow?libraryRelease=${encodeURIComponent(SELECTED)}`,
      ),
    );
  });

  it('shows a retry instead of an empty state after a catalog failure', async () => {
    list.mockRejectedValueOnce(new Error('Service unavailable')).mockResolvedValueOnce({
      workflows: [{ id: 'retry-flow', name: 'Retry flow', readOnly: false, version: 1 }],
    });
    const user = userEvent.setup();
    renderList('');

    expect(await screen.findByText('Workflows could not be loaded')).toBeInTheDocument();
    expect(screen.queryByText('No workflows yet')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('link', { name: rowLink('Retry flow') })).toBeInTheDocument();
  });

  it('lets the user retry phase setup without creating a duplicate workflow', async () => {
    create.mockResolvedValue({ id: 'partial-flow' });
    putPhases
      .mockRejectedValueOnce(new Error('Phase service unavailable'))
      .mockResolvedValueOnce({});
    const user = userEvent.setup();
    renderList('');

    await screen.findByText('No workflows yet');
    await user.click(screen.getByRole('button', { name: 'New workflow' }));
    await user.type(screen.getByLabelText('Id'), 'partial-flow');
    await user.type(screen.getByLabelText('Name'), 'Partial flow');
    await user.click(screen.getByRole('button', { name: 'Create' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Workflow “partial-flow” was created',
    );
    await user.click(screen.getByRole('button', { name: 'Retry setup' }));

    expect(await screen.findByTestId('where')).toHaveTextContent('/workflows/partial-flow');
    expect(create).toHaveBeenCalledTimes(1);
    expect(putPhases).toHaveBeenCalledTimes(2);
  });
});

// The list answers "which workflow, what state, how fresh" without
// repeating the slug, the description, the default marker or a 40-char hash.
const AT = '2026-08-05T10:00:00.000Z';
const summary = (over: Partial<WorkflowSummary>): WorkflowSummary => ({
  id: 'flow',
  workflowId: 'flow',
  name: 'Flow',
  objective: '',
  owner: 'tenant',
  basedOn: null,
  defaultScope: null,
  status: 'DRAFT',
  version: 1,
  readOnly: false,
  createdAt: AT,
  updatedAt: AT,
  ...over,
});

const STABLE_RELEASE_ID = 'aidlc:83ed7a812c4024904f2c5e4d744e28077e0a5acd';
const stableWithWorkflow = () => ({
  releaseId: STABLE_RELEASE_ID,
  release: { releaseId: STABLE_RELEASE_ID, upstreamVersion: '2.3.3' },
  contents: {
    release: { releaseId: STABLE_RELEASE_ID },
    workflow: {
      id: 'aidlc-v2',
      workflowId: 'aidlc-v2',
      name: 'AI-DLC v2 (default)',
      objective: 'The default AI-DLC v2 flow.',
      workflowVersion: 1,
      readOnly: true,
      phases: [],
      placements: Array.from({ length: 32 }, (_, i) => ({ stageId: `s${i}` })),
      scopeRefs: Array.from({ length: 9 }, (_, i) => ({ scopeId: `scope-${i}` })),
      ruleRefs: [],
      source: 'release',
      releaseId: STABLE_RELEASE_ID,
    },
    blocks: {},
  },
});

describe('WorkflowList presentation', () => {
  it('shows a description only when it adds something to the name or slug', async () => {
    list.mockResolvedValue({
      workflows: [
        summary({ id: 'new-workflow', name: 'new-workflow', objective: 'new-workflow' }),
        summary({ id: 'custom-v2', name: 'custom-v2', objective: 'Custom-v2' }),
        summary({
          id: 'collab-dev',
          name: 'Collab-dev',
          objective: 'User workflow for the collab-dev variant.',
          status: 'PUBLISHED',
          version: 87,
        }),
      ],
    });
    renderList('');

    expect(await screen.findByRole('link', { name: rowLink('Collab-dev') })).toHaveTextContent(
      'User workflow for the collab-dev variant.',
    );
    expect(screen.getAllByText('new-workflow')).toHaveLength(1);
    expect(screen.getAllByText(/custom-v2/i)).toHaveLength(1);
    // Status has no runtime effect (new intents start on the latest version),
    // so no row carries a status or version pill.
    expect(screen.queryByText(/^(Published|Draft|PUBLISHED|DRAFT)$/)).not.toBeInTheDocument();
    expect(screen.queryByText('v87')).not.toBeInTheDocument();
  });

  it('marks the default workflow once and keeps the release hash in technical details', async () => {
    list.mockResolvedValue({
      workflows: [
        summary({
          id: 'aidlc-v2',
          name: 'AI-DLC v2 (default)',
          objective: 'The default AI-DLC v2 flow.',
          status: 'PUBLISHED',
          readOnly: true,
        }),
      ],
    });
    stableCatalog.mockResolvedValue(stableWithWorkflow());
    const user = userEvent.setup();
    renderList('');

    expect(await screen.findByRole('link', { name: rowLink('AI-DLC v2') })).toBeInTheDocument();
    expect(screen.getByText('Default')).toBeInTheDocument();
    expect(screen.getByText('System')).toBeInTheDocument();
    expect(screen.queryByText(/\(default\)/)).not.toBeInTheDocument();

    const section = await screen.findByTestId('release-workflow-section');
    expect(section).toHaveTextContent('Workflow in AI-DLC 2.3.3');
    expect(screen.queryByText(STABLE_RELEASE_ID)).not.toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 2, name: /Workflow in AI-DLC 2\.3\.3/ }),
    ).not.toHaveTextContent(STABLE_RELEASE_ID);

    await user.click(screen.getByRole('button', { name: /Workflow in AI-DLC 2\.3\.3/ }));
    expect(section).not.toHaveTextContent('32 stages');
    expect(
      screen.getByRole('button', { name: 'View stable release workflow AI-DLC v2' }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Technical details' }));
    expect(screen.getByText(STABLE_RELEASE_ID)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy Release id' })).toBeInTheDocument();
  });

  it('reads no workflow detail or stage library: rows carry no counts', async () => {
    list.mockResolvedValue({ workflows: [summary({ id: 'flow', name: 'Flow' })] });
    renderList('');

    await screen.findByRole('link', { name: rowLink('Flow') });
    expect(screen.getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
      'Workflow',
      'Updated',
      expect.anything(),
    ]);
    // Nothing on this page can abort a shared read another page then joins.
    expect(get).not.toHaveBeenCalled();
    expect(listBlocks).not.toHaveBeenCalled();
  });

  it('shows when a workflow was last updated as a relative time', async () => {
    list.mockResolvedValue({ workflows: [summary({ updatedAt: AT })] });
    renderList('');

    await screen.findByRole('link', { name: rowLink('Flow') });
    const time = document.querySelector('time[datetime]');
    expect(time).not.toBeNull();
    expect(time).toHaveAttribute('datetime', AT);
    expect(screen.getByRole('columnheader', { name: 'Updated' })).toBeInTheDocument();
  });

  it('offers Open, Fork and Delete from one row menu and deletes after confirmation', async () => {
    list.mockResolvedValue({
      workflows: [
        summary({ id: 'my-flow', name: 'My flow' }),
        summary({ id: 'aidlc-v2', name: 'AI-DLC v2', readOnly: true, status: 'PUBLISHED' }),
      ],
    });
    remove.mockResolvedValue({});
    const user = userEvent.setup();
    renderList('');

    await screen.findByRole('link', { name: rowLink('My flow') });
    expect(screen.queryByRole('button', { name: /^Delete workflow/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Actions for workflow AI-DLC v2' }));
    expect(await screen.findByRole('menuitem', { name: 'Open' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Fork' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Delete workflow' })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');

    await user.click(screen.getByRole('button', { name: 'Actions for workflow My flow' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Delete workflow' }));

    const dialog = await screen.findByRole('alertdialog', { name: 'Delete workflow?' });
    expect(dialog).toHaveTextContent('My flow');
    await user.click(screen.getByRole('button', { name: 'Delete workflow' }));

    await waitFor(() => expect(remove).toHaveBeenCalledWith('my-flow'));
    await waitFor(() =>
      expect(screen.queryByRole('link', { name: rowLink('My flow') })).not.toBeInTheDocument(),
    );
  });

  it('keeps the confirmation open and says why when the delete fails', async () => {
    list.mockResolvedValue({ workflows: [summary({ id: 'my-flow', name: 'My flow' })] });
    let fail!: (error: Error) => void;
    remove.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const user = userEvent.setup();
    renderList('');

    await user.click(await screen.findByRole('button', { name: 'Actions for workflow My flow' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Delete workflow' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete workflow?' });
    await user.click(within(dialog).getByRole('button', { name: 'Delete workflow' }));

    expect(await within(dialog).findByRole('button', { name: 'Deleting…' })).toBeDisabled();
    fail(new Error('Workflow is in use'));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Workflow was not deleted. Workflow is in use',
    );
    // The modal hides the page from the accessibility tree; the row is still there.
    expect(
      screen.getByRole('link', { name: rowLink('My flow'), hidden: true }),
    ).toBeInTheDocument();
  });

  it('forks a workflow from its row menu with the source preselected', async () => {
    list.mockResolvedValue({
      workflows: [summary({ id: 'aidlc-v2', name: 'AI-DLC v2', readOnly: true })],
    });
    const user = userEvent.setup();
    renderList('');

    await screen.findByRole('link', { name: rowLink('AI-DLC v2') });
    await user.click(screen.getByRole('button', { name: 'Actions for workflow AI-DLC v2' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Fork' }));

    expect(await screen.findByRole('dialog', { name: 'New workflow' })).toBeInTheDocument();
    expect(screen.getByLabelText('Fork from (optional)')).toHaveValue('aidlc-v2');
  });

  it('creates a fork without replacing the phase tree it copied', async () => {
    list.mockResolvedValue({
      workflows: [summary({ id: 'custom', name: 'Custom' })],
    });
    create.mockResolvedValue({ id: 'custom-fork' });
    const user = userEvent.setup();
    renderList('');

    await user.click(await screen.findByRole('button', { name: 'Actions for workflow Custom' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Fork' }));
    await user.type(screen.getByLabelText('Id'), 'custom-fork');
    await user.type(screen.getByLabelText('Name'), 'Custom fork');
    await user.click(screen.getByRole('button', { name: 'Create' }));

    expect(await screen.findByTestId('where')).toHaveTextContent('/workflows/custom-fork');
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ basedOn: 'custom' }));
    // The backend copies the source's phases; default phases would replace them.
    expect(putPhases).not.toHaveBeenCalled();
  });

  it('opens the fork dialog for the workflow the composer asked to fork', async () => {
    list.mockResolvedValue({
      workflows: [summary({ id: 'aidlc-v2', name: 'AI-DLC v2', readOnly: true })],
    });
    renderList('?fork=aidlc-v2');

    expect(await screen.findByRole('dialog', { name: 'New workflow' })).toBeInTheDocument();
    expect(screen.getByLabelText('Fork from (optional)')).toHaveValue('aidlc-v2');
  });

  it('shows one empty state with one call to action', async () => {
    renderList('');

    expect(await screen.findByText('No workflows yet')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'New workflow' })).toHaveLength(1);
  });
});
