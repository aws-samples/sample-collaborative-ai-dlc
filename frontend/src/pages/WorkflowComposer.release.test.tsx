// The composer's plan check against the stable release (#607): it only claims
// the release check when the reads actually used the release.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import {
  createMemoryRouter,
  Link,
  MemoryRouter,
  Route,
  Routes,
  RouterProvider,
  useLocation,
} from 'react-router';

const get = vi.fn();
const compiled = vi.fn();
const executionPreview = vi.fn();
const update = vi.fn();
const updatePlacement = vi.fn();
const create = vi.fn();
const list = vi.fn();
const stableCatalog = vi.fn();
const catalog = vi.fn();
const getBlock = vi.fn();
const createBlock = vi.fn();
// Compiled reads are cancellable: the cache signal reaches the service.
const compileRequest = { signal: expect.any(AbortSignal) };
const putScopeMembership = vi.fn();
const removeScopeRef = vi.fn();
const releaseBlock = vi.fn();

vi.mock('@/services/workflows', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/workflows')>();
  return {
    ...original,
    workflowsService: {
      get: (...a: unknown[]) => get(...a),
      compiled: (...a: unknown[]) => compiled(...a),
      executionPreview: (...a: unknown[]) => executionPreview(...a),
      update: (...a: unknown[]) => update(...a),
      updatePlacement: (...a: unknown[]) => updatePlacement(...a),
      create: (...a: unknown[]) => create(...a),
      putScopeMembership: (...a: unknown[]) => putScopeMembership(...a),
      removeScopeRef: (...a: unknown[]) => removeScopeRef(...a),
    },
  };
});
vi.mock('@/services/blocks', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/blocks')>();
  return {
    ...original,
    blocksService: {
      list: (...a: unknown[]) => list(...a),
      get: (...a: unknown[]) => getBlock(...a),
      create: (...a: unknown[]) => createBlock(...a),
    },
  };
});
vi.mock('@/services/aidlcReleases', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/aidlcReleases')>();
  return {
    ...original,
    aidlcReleasesService: {
      stableCatalog: (...a: unknown[]) => stableCatalog(...a),
      catalog: (...a: unknown[]) => catalog(...a),
      block: (...a: unknown[]) => releaseBlock(...a),
    },
  };
});

import WorkflowComposer from './WorkflowComposer';
import { UnsavedChangesGuard } from '@/components/UnsavedChangesGuard';
import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import { blocksQuery, workflowDetailQuery } from '@/lib/authoringQueries';

const STABLE = 'aidlc-custom:gitlab:acme/aidlc@abc123';

// A plan check that used `releaseId` shows no caption: wait for both reads over
// it and for the board to settle without a warning.
async function checkedOver(releaseId: string) {
  await waitFor(() => {
    expect(compiled.mock.calls.at(-1)?.[5]).toBe(releaseId);
    // A workflow without scopes has no preview to read.
    if (executionPreview.mock.calls.length)
      expect(executionPreview.mock.calls.at(-1)?.[7]).toBe(releaseId);
    expect(screen.getByTestId('composer-plan-sentence')).not.toHaveTextContent('Checking the plan');
  });
  expect(screen.queryByTestId('composer-library-release-unavailable')).toBeNull();
  expect(screen.queryByTestId('composer-plan-check-unavailable')).toBeNull();
}

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const compiledView = (over: Record<string, unknown> = {}) => ({
  scopeGrid: {},
  autonomy: { perStage: {}, rollup: { selfHalting: 0, mixed: 0, humanGated: 0, total: 0 } },
  graph: {
    nodes: [],
    edges: [],
    warnings: [],
    cycles: [],
    danglingConsumes: [],
    orphanProduces: [],
    unknownArtifacts: [],
    acyclic: true,
  },
  ...over,
});
const previewOf = (over: Record<string, unknown> = {}) => ({
  valid: true,
  errors: [],
  warnings: [],
  plan: null,
  ...over,
});

const renderComposer = (path = '/workflows/my-flow') =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/workflows/:workflowId" element={<WorkflowComposer />} />
      </Routes>
    </MemoryRouter>,
  );

const Location = () => {
  const location = useLocation();
  return <p data-testid="location">{`${location.pathname}${location.search}`}</p>;
};

function renderGuardedComposer(path = '/workflows/my-flow') {
  const router = createMemoryRouter(
    [
      {
        path: '*',
        element: (
          <UnsavedChangesGuard>
            <Link to="/dashboard">Spaces</Link>
            <Routes>
              <Route path="/workflows/:workflowId" element={<WorkflowComposer />} />
              <Route path="/dashboard" element={<h1>Spaces</h1>} />
            </Routes>
          </UnsavedChangesGuard>
        ),
      },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

it('does not retarget the composer when a previous version loads after the current one', async () => {
  const other = 'aidlc:new-version';
  let resolveOld!: (value: unknown) => void;
  const oldResponse = new Promise((resolve) => {
    resolveOld = resolve;
  });
  const selected = (releaseId: string, version: string) => ({
    releaseId,
    release: { releaseId, upstreamVersion: version },
    contents: { workflow: null, blocks: { stage: [], scope: [] } },
  });
  catalog.mockImplementation((releaseId) =>
    releaseId === STABLE ? oldResponse : Promise.resolve(selected(other, '2.11.3')),
  );
  compiled.mockResolvedValue(compiledView({ libraryRelease: other }));
  executionPreview.mockResolvedValue(previewOf({ libraryRelease: other }));
  const user = userEvent.setup();
  render(
    <MemoryRouter
      initialEntries={[`/workflows/my-flow?libraryRelease=${encodeURIComponent(STABLE)}`]}
    >
      <Link to={`/workflows/my-flow?libraryRelease=${encodeURIComponent(other)}`}>
        Switch version
      </Link>
      <Routes>
        <Route path="/workflows/:workflowId" element={<WorkflowComposer />} />
      </Routes>
    </MemoryRouter>,
  );
  await waitFor(() => expect(catalog).toHaveBeenCalledWith(STABLE, expect.any(Array)));
  await user.click(screen.getByRole('link', { name: 'Switch version' }));
  await checkedOver(other);
  await act(async () => {
    resolveOld(selected(STABLE, '2.11.0'));
  });
  expect(compiled.mock.calls.at(-1)?.[5]).toBe(other);
  expect(executionPreview.mock.calls.at(-1)?.[7]).toBe(other);
});

beforeEach(() => {
  queryClient.clear();
  update.mockReset();
  create.mockReset();
  get.mockReset().mockResolvedValue({
    id: 'my-flow',
    workflowId: 'my-flow',
    name: 'My flow',
    objective: '',
    owner: 'default',
    readOnly: false,
    version: 1,
    phases: [],
    placements: [],
    scopeRefs: [{ scopeId: 'mvp', scopeTenant: 'SYSTEM' }],
    ruleRefs: [],
  });
  update.mockReset();
  updatePlacement.mockReset();
  list.mockReset().mockResolvedValue({ blocks: [] });
  stableCatalog.mockReset().mockResolvedValue({
    releaseId: STABLE,
    release: { releaseId: STABLE, upstreamVersion: '2.11.0' },
    contents: { release: { releaseId: STABLE }, workflow: null, blocks: {} },
  });
  catalog.mockReset();
  getBlock.mockReset();
  createBlock.mockReset();
  putScopeMembership.mockReset();
  removeScopeRef.mockReset();
  releaseBlock.mockReset();
  compiled.mockReset();
  executionPreview.mockReset();
});

describe('default responsibilities', () => {
  const flow = (needsDefaultResponsibilities: boolean, readOnly = false) => ({
    id: 'my-flow',
    workflowId: 'my-flow',
    name: 'My flow',
    objective: '',
    owner: readOnly ? 'SYSTEM' : 'default',
    readOnly,
    version: 2,
    needsDefaultResponsibilities,
    phases: [],
    placements: [],
    scopeRefs: [],
    ruleRefs: [],
  });

  beforeEach(() => {
    compiled.mockResolvedValue(compiledView({ libraryRelease: STABLE }));
  });

  it.each([
    [false, true],
    [true, true],
    [true, false],
  ])(
    'locks responsibilities when the workflow or block is read-only (workflow=%s, block=%s)',
    async (readOnly, blockReadOnly) => {
      const roles = [
        { id: 'architect', name: 'Architect' },
        { id: 'developer', name: 'Developer' },
      ];
      const placement = {
        stageId: 'custom',
        stageTenant: 'SYSTEM',
        pinnedVersion: 1,
        phasePath: null,
        order: 0,
        scopeMembership: {},
        permissions: { decisionMakerRoles: ['architect'], contributorRoles: ['developer'] },
      };
      get.mockResolvedValue({
        ...flow(false, readOnly),
        placements: [placement],
        businessRoles: roles,
      });
      list.mockImplementation((type) =>
        Promise.resolve({
          blocks:
            type === 'stage'
              ? [{ id: 'custom', name: 'Custom stage', readOnly: blockReadOnly, version: 1 }]
              : [],
        }),
      );
      getBlock.mockResolvedValue({
        id: 'custom',
        name: 'Custom stage',
        readOnly: blockReadOnly,
        blockType: 'stage',
        phase: 'inception',
      });
      const user = userEvent.setup();
      renderComposer();
      await user.click(await screen.findByRole('button', { name: /^Open stage Custom stage/ }));
      // An editable stage puts them in a tab; a read-only one is a summary with
      // the responsibilities folded below it.
      const toggle = blockReadOnly
        ? await screen.findByRole('button', { name: 'Responsibilities' })
        : await screen.findByRole('tab', { name: 'Responsibilities' });
      expect(
        screen.queryByRole('region', { name: 'Stage responsibilities' }),
      ).not.toBeInTheDocument();
      await user.click(toggle);
      const panel = screen.getByRole('region', { name: 'Stage responsibilities' });
      expect(panel).toHaveTextContent('Architect');
      expect(panel).toHaveTextContent('Developer');
      expect(screen.getByRole('checkbox', { name: 'Decision Makers: Architect' })).toBeChecked();
      expect(screen.getByRole('checkbox', { name: 'Contributors: Developer' })).toBeChecked();
      for (const checkbox of screen.getAllByRole('checkbox')) expect(checkbox).toBeDisabled();
      if (blockReadOnly) {
        expect(screen.queryByRole('button', { name: /Save/ })).not.toBeInTheDocument();
        expect(screen.queryByRole('combobox', { name: 'Phase' })).not.toBeInTheDocument();
      } else {
        // Nothing changed: the locked roles never make the dialog dirty.
        expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
        await user.click(screen.getByRole('tab', { name: 'Phase & agents' }));
        expect(screen.getByRole('combobox', { name: 'Phase' })).toBeEnabled();
      }
      expect(updatePlacement).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'hides the initialization block when already applied (readOnly=%s)',
    async (readOnly) => {
      get.mockResolvedValue(flow(false, readOnly));
      renderComposer();
      await screen.findByRole('heading', { name: 'My flow' });
      expect(
        screen.queryByRole('button', { name: 'Add default responsibilities' }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByText(
          'Published workflow versions retain their stage role mappings and policies.',
        ),
      ).not.toBeInTheDocument();
    },
  );

  it('hides the block after saving, even if the silent refresh fails, and expires confirmation', async () => {
    get.mockResolvedValueOnce(flow(true)).mockRejectedValue(new Error('Refresh unavailable'));
    update.mockResolvedValue({ version: 3 });
    renderComposer();
    const button = await screen.findByRole('button', { name: 'Add default responsibilities' });
    const user = userEvent.setup();
    await user.click(button);
    expect(update).toHaveBeenCalledWith('my-flow', { applyDefaultPermissions: true });
    expect(
      screen.queryByRole('button', { name: 'Add default responsibilities' }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Default responsibilities saved');
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument(), {
      timeout: 6000,
    });
  }, 10000);

  it('keeps initialization available after a failed save', async () => {
    get.mockResolvedValue(flow(true));
    update.mockRejectedValue(new Error('Save failed'));
    const user = userEvent.setup();
    renderComposer();
    await user.click(await screen.findByRole('button', { name: 'Add default responsibilities' }));
    expect(await screen.findByText('Save failed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add default responsibilities' })).toBeEnabled();
  });
});

describe('WorkflowComposer release plan check', () => {
  it('protects an unsaved workflow name when leaving through an app link', async () => {
    list.mockResolvedValue({ blocks: [] });
    compiled.mockResolvedValue(compiledView());
    executionPreview.mockResolvedValue(previewOf());
    const user = userEvent.setup();
    const router = renderGuardedComposer();
    await user.click(await screen.findByRole('button', { name: 'Workflow details' }));
    const nameField = await screen.findByLabelText('Name');
    await user.clear(nameField);
    await user.type(nameField, 'Updated flow');

    await user.click(screen.getByRole('link', { name: 'Spaces' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('Discard unsaved changes?');
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Updated flow');

    await user.click(screen.getByRole('link', { name: 'Spaces' }));
    await user.click(await screen.findByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard'));
    expect(screen.getByRole('heading', { name: 'Spaces' })).toBeInTheDocument();
  });

  it('restores and shares the selected composer mode while retaining the release context', async () => {
    compiled.mockResolvedValue(compiledView({ libraryRelease: STABLE }));
    executionPreview.mockResolvedValue(previewOf({ libraryRelease: STABLE }));
    const user = userEvent.setup();
    render(
      <MemoryRouter
        initialEntries={[
          `/workflows/my-flow?libraryRelease=${encodeURIComponent(STABLE)}&view=validate`,
        ]}
      >
        <Routes>
          <Route path="/workflows/:workflowId" element={<WorkflowComposer />} />
        </Routes>
        <Location />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('tab', { name: 'Validate' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    // The selected mode's panel is the stages section itself (axe aria-valid-attr-value).
    const panel = document.getElementById(
      screen.getByRole('tab', { name: 'Validate' }).getAttribute('aria-controls') ?? '',
    );
    expect(panel).toHaveAttribute('role', 'tabpanel');
    expect(panel).toHaveAttribute('aria-label', 'Workflow stages');
    await user.click(screen.getByRole('tab', { name: 'Scopes' }));
    expect(screen.getByTestId('location')).toHaveTextContent(
      `/workflows/my-flow?libraryRelease=${encodeURIComponent(STABLE)}&view=scopes`,
    );
  });

  it('checks a user workflow against the stable release and says so', async () => {
    compiled.mockResolvedValue(compiledView({ libraryRelease: STABLE }));
    executionPreview.mockResolvedValue(previewOf({ libraryRelease: STABLE }));

    renderComposer();

    await checkedOver(STABLE);
    expect(compiled).toHaveBeenCalledWith(
      'my-flow',
      undefined,
      undefined,
      undefined,
      undefined,
      STABLE,
      compileRequest,
    );
    expect(executionPreview).toHaveBeenCalledWith(
      'my-flow',
      'mvp',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      STABLE,
    );
  });

  it('says the release was not used when its read fell back to the library', async () => {
    compiled.mockImplementation((...args: unknown[]) =>
      args[5] ? Promise.reject(new Error('release unreadable')) : Promise.resolve(compiledView()),
    );
    executionPreview.mockImplementation((...args: unknown[]) =>
      args[7] ? Promise.reject(new Error('release unreadable')) : Promise.resolve(previewOf()),
    );

    renderComposer();

    expect(await screen.findByTestId('composer-library-release-unavailable')).toHaveTextContent(
      "couldn't be read: checked against the library only",
    );
    expect(screen.queryByTestId('composer-library-release')).not.toBeInTheDocument();
  });

  it('does not claim the release check when only the preview fell back', async () => {
    compiled.mockResolvedValue(compiledView({ libraryRelease: STABLE }));
    executionPreview.mockImplementation((...args: unknown[]) =>
      args[7] ? Promise.reject(new Error('release unreadable')) : Promise.resolve(previewOf()),
    );

    renderComposer();

    expect(await screen.findByTestId('composer-library-release-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('composer-library-release')).not.toBeInTheDocument();
  });

  it('says the plan check is unavailable when no preview could be read', async () => {
    compiled.mockResolvedValue(compiledView({ libraryRelease: STABLE }));
    executionPreview.mockRejectedValue(new Error('preview failed'));

    renderComposer();

    expect(await screen.findByTestId('composer-plan-check-unavailable')).toHaveTextContent(
      'Plan check unavailable',
    );
    // The release read and the library fallback both ran.
    expect(executionPreview).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('composer-library-release')).not.toBeInTheDocument();
    expect(screen.queryByTestId('composer-library-release-unavailable')).not.toBeInTheDocument();
  });

  it('does not use the release for a SYSTEM workflow', async () => {
    const workflow = await get.getMockImplementation()?.();
    get.mockResolvedValue({ ...workflow, owner: 'SYSTEM', readOnly: true });
    compiled.mockResolvedValue(compiledView());
    executionPreview.mockResolvedValue(previewOf());

    renderComposer();

    await vi.waitFor(() => expect(executionPreview).toHaveBeenCalled());
    expect(compiled).toHaveBeenCalledWith(
      'my-flow',
      undefined,
      undefined,
      undefined,
      undefined,
      null,
      compileRequest,
    );
    expect(screen.queryByTestId('composer-library-release')).not.toBeInTheDocument();
    expect(screen.queryByTestId('composer-library-release-unavailable')).not.toBeInTheDocument();
  });

  it('checks an explicitly selected version and never substitutes stable', async () => {
    const selected = 'aidlc:2.9.0';
    catalog.mockResolvedValue({
      releaseId: selected,
      release: { releaseId: selected, upstreamVersion: '2.9.0' },
      contents: {
        release: { releaseId: selected, upstreamVersion: '2.9.0' },
        workflow: null,
        blocks: { stage: [], scope: [] },
      },
    });
    compiled.mockResolvedValue(compiledView({ libraryRelease: selected }));
    executionPreview.mockResolvedValue(previewOf({ libraryRelease: selected }));

    renderComposer(`/workflows/my-flow?libraryRelease=${encodeURIComponent(selected)}`);

    await checkedOver(selected);
    // The version the author chose is named once, as on main.
    expect(screen.getByTestId('composer-library-release')).toHaveTextContent(
      'Checked against AI-DLC 2.9.0 (selected version)',
    );
    expect(catalog).toHaveBeenCalledWith(selected, ['scope', 'stage']);
    expect(stableCatalog).not.toHaveBeenCalled();
    expect(compiled).toHaveBeenCalledWith(
      'my-flow',
      undefined,
      undefined,
      undefined,
      undefined,
      selected,
      compileRequest,
    );
    expect(executionPreview).toHaveBeenCalledWith(
      'my-flow',
      'mvp',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      selected,
    );
  });

  it('surfaces an explicit selected-version failure without checking another version', async () => {
    const selected = 'aidlc:2.9.0';
    catalog.mockResolvedValue({
      releaseId: selected,
      release: { releaseId: selected, upstreamVersion: '2.9.0' },
      contents: {
        release: { releaseId: selected, upstreamVersion: '2.9.0' },
        workflow: null,
        blocks: { stage: [], scope: [] },
      },
    });
    compiled.mockRejectedValue(new Error('selected release unavailable'));
    // The preview no longer waits for the compiled view, so it runs too.
    executionPreview.mockRejectedValue(new Error('selected release unavailable'));

    renderComposer(`/workflows/my-flow?libraryRelease=${encodeURIComponent(selected)}`);

    expect(await screen.findByRole('alert')).toHaveTextContent('selected release unavailable');
    expect(compiled).toHaveBeenCalledTimes(1);
    expect(compiled.mock.calls[0][5]).toBe(selected);
    expect(stableCatalog).not.toHaveBeenCalled();
  });

  it('drops the loaded version when a newly selected version fails to load', async () => {
    const first = 'aidlc:2.11.1';
    const second = 'aidlc:2.11.3';
    catalog.mockImplementation((releaseId: string) =>
      releaseId === first
        ? Promise.resolve({
            releaseId: first,
            release: { releaseId: first, upstreamVersion: '2.11.1' },
            contents: { workflow: null, blocks: { stage: [], scope: [] } },
          })
        : Promise.reject(new Error('2.11.3 unavailable')),
    );
    compiled.mockImplementation((...args: unknown[]) =>
      Promise.resolve(compiledView({ libraryRelease: args[5] })),
    );
    executionPreview.mockImplementation((...args: unknown[]) =>
      Promise.resolve(previewOf({ libraryRelease: args[7] })),
    );
    let finishSave!: (value: unknown) => void;
    update.mockReturnValue(
      new Promise((resolve) => {
        finishSave = resolve;
      }),
    );
    const user = userEvent.setup();
    render(
      <MemoryRouter
        initialEntries={[`/workflows/my-flow?libraryRelease=${encodeURIComponent(first)}`]}
      >
        <Link to={`/workflows/my-flow?libraryRelease=${encodeURIComponent(second)}`}>
          Switch version
        </Link>
        <Routes>
          <Route path="/workflows/:workflowId" element={<WorkflowComposer />} />
        </Routes>
      </MemoryRouter>,
    );
    await checkedOver(first);
    // A save started against the first version is still in flight.
    await user.click(screen.getByRole('button', { name: 'Workflow details' }));
    await user.clear(screen.getByLabelText('Name'));
    await user.type(screen.getByLabelText('Name'), 'Changed name');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    expect(update).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('link', { name: 'Switch version' }));
    expect(await screen.findByText('2.11.3 unavailable')).toBeInTheDocument();
    const compiledCallsBefore = compiled.mock.calls.length;
    await act(async () => {
      finishSave({});
    });

    expect(screen.queryByTestId('composer-library-release')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Save workflow|Saving/ })).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('My flow')).not.toBeInTheDocument();
    expect(compiled.mock.calls.slice(compiledCallsBefore)).toEqual([]);
  });
});

it('opens a release-origin stage from the release it was resolved from', async () => {
  const workflow = await get.getMockImplementation()?.();
  get.mockResolvedValue({
    ...workflow,
    phases: [
      {
        phaseId: 'inception',
        name: 'Inception',
        kind: 'phase',
        path: '01',
        parentPath: null,
        order: 1,
      },
    ],
    placements: [
      {
        stageId: 'requirements',
        stageTenant: 'SYSTEM',
        pinnedVersion: null,
        phasePath: '01',
        order: 0,
        scopeMembership: { mvp: 'EXECUTE' },
      },
    ],
  });
  const releaseStage = {
    id: 'requirements',
    blockId: 'requirements',
    blockType: 'stage',
    tenantId: 'SYSTEM',
    name: 'Release requirements',
    readOnly: true,
    phase: 'inception',
    source: 'release',
    releaseId: STABLE,
  };
  stableCatalog.mockResolvedValue({
    releaseId: STABLE,
    release: { releaseId: STABLE, upstreamVersion: '2.11.0' },
    contents: { release: { releaseId: STABLE }, workflow: null, blocks: { stage: [releaseStage] } },
  });
  releaseBlock.mockResolvedValue({ block: releaseStage, body: '', script: '' });
  getBlock.mockRejectedValue(new Error('Not found'));
  compiled.mockResolvedValue(compiledView({ libraryRelease: STABLE }));
  executionPreview.mockResolvedValue(previewOf({ libraryRelease: STABLE }));
  const user = userEvent.setup();

  renderComposer();

  await user.click(await screen.findByRole('button', { name: 'Open stage Release requirements' }));
  expect(await screen.findByRole('dialog')).toHaveTextContent('Release requirements');
  expect(releaseBlock).toHaveBeenCalledWith(STABLE, 'stage', 'requirements');
  expect(getBlock).not.toHaveBeenCalled();
});

// A scope created while a version is selected is a library block. Detaching it
// from the workflow keeps the block, so adding it back must reuse it rather
// than try to create it a second time.
it('reuses a scope block created under a selected version when it is added back', async () => {
  const selected = 'aidlc:2.9.0';
  let current = {
    ...(await get.getMockImplementation()?.()),
    phases: [
      {
        phaseId: 'inception',
        name: 'Inception',
        kind: 'phase',
        path: '01',
        parentPath: null,
        order: 1,
      },
    ],
    placements: [
      {
        stageId: 'requirements',
        stageTenant: 'SYSTEM',
        pinnedVersion: null,
        phasePath: '01',
        order: 0,
        scopeMembership: {},
      },
    ],
    scopeRefs: [] as { scopeId: string; scopeTenant: string }[],
  };
  get.mockImplementation(async () => current);
  const leanScope = {
    id: 'lean',
    blockId: 'lean',
    blockType: 'scope',
    tenantId: 'default',
    name: 'Lean',
  };
  let scopes: unknown[] = [];
  list.mockImplementation(async (type: string) => ({ blocks: type === 'scope' ? scopes : [] }));
  createBlock.mockImplementation(async () => {
    scopes = [leanScope];
    return leanScope;
  });
  putScopeMembership.mockImplementation(
    async (_w: string, scopeId: string, _s: string[], scopeTenant: string) => {
      current = { ...current, scopeRefs: [{ scopeId, scopeTenant }] };
      return current;
    },
  );
  removeScopeRef.mockImplementation(async () => {
    current = { ...current, scopeRefs: [] };
  });
  catalog.mockResolvedValue({
    releaseId: selected,
    release: { releaseId: selected, upstreamVersion: '2.9.0' },
    contents: {
      release: { releaseId: selected, upstreamVersion: '2.9.0' },
      workflow: null,
      blocks: { stage: [], scope: [] },
    },
  });
  compiled.mockResolvedValue(compiledView({ libraryRelease: selected }));
  executionPreview.mockResolvedValue(previewOf({ libraryRelease: selected }));
  const user = userEvent.setup();

  renderComposer(`/workflows/my-flow?libraryRelease=${encodeURIComponent(selected)}`);
  await checkedOver(selected);
  await user.click(screen.getByRole('tab', { name: 'Scopes' }));

  const addLean = async () => {
    await user.click(screen.getByRole('button', { name: /new/i }));
    await user.type(screen.getByLabelText(/scope name/i), 'Lean');
    await user.click(screen.getByLabelText(/inception/i));
    await user.click(screen.getByRole('button', { name: 'Create scope' }));
  };

  await addLean();
  await screen.findByRole('button', { name: /^lean$/i });
  await waitFor(() => expect(screen.getByRole('button', { name: 'New' })).toBeEnabled());
  await user.click(screen.getByRole('button', { name: 'Remove scope Lean' }));
  await user.click(await screen.findByRole('button', { name: 'Remove scope' }));
  await waitFor(() => expect(removeScopeRef).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.queryByRole('button', { name: /^lean$/i })).toBeNull());
  await waitFor(() => expect(screen.getByRole('button', { name: 'New' })).toBeEnabled());

  await addLean();
  await waitFor(() => expect(putScopeMembership).toHaveBeenCalledTimes(2));
  expect(createBlock).toHaveBeenCalledTimes(1);
  expect(putScopeMembership).toHaveBeenLastCalledWith(
    'my-flow',
    'lean',
    ['requirements'],
    'default',
  );
});

// Under a selected version, a pinned intent resolves stages from the release
// and the library only. A stage only the SYSTEM rows have is not offered to add.
it('offers only stages the selected version can resolve', async () => {
  const selected = 'aidlc:2.9.0';
  const stage = (id: string, tenantId: string) => ({
    id,
    blockId: id,
    blockType: 'stage',
    tenantId,
    name: `Stage ${id}`,
    readOnly: tenantId === 'SYSTEM',
    phase: 'inception',
  });
  list.mockImplementation(async (type: string) => ({
    blocks: type === 'stage' ? [stage('system-only', 'SYSTEM'), stage('mine', 'default')] : [],
  }));
  catalog.mockResolvedValue({
    releaseId: selected,
    release: { releaseId: selected, upstreamVersion: '2.9.0' },
    contents: {
      release: { releaseId: selected, upstreamVersion: '2.9.0' },
      workflow: null,
      blocks: {
        stage: [{ ...stage('from-release', 'SYSTEM'), source: 'release', releaseId: selected }],
        scope: [],
      },
    },
  });
  compiled.mockResolvedValue(compiledView({ libraryRelease: selected }));
  executionPreview.mockResolvedValue(previewOf({ libraryRelease: selected }));
  const user = userEvent.setup();

  renderComposer(`/workflows/my-flow?libraryRelease=${encodeURIComponent(selected)}`);
  await checkedOver(selected);
  await user.click(screen.getByRole('button', { name: /add existing stage/i }));

  expect(await screen.findByText('Stage from-release')).toBeInTheDocument();
  expect(screen.getByText('Stage mine')).toBeInTheDocument();
  expect(screen.queryByText('Stage system-only')).toBeNull();
});

it('keeps the board read-only until the selected version has loaded', async () => {
  const selected = 'aidlc:2.9.0';
  list.mockImplementation(async (type: string) => ({
    blocks:
      type === 'stage'
        ? [
            {
              id: 'system-only',
              blockId: 'system-only',
              blockType: 'stage',
              tenantId: 'SYSTEM',
              name: 'Stage system-only',
              readOnly: true,
              phase: 'inception',
            },
          ]
        : [],
  }));
  catalog.mockReturnValue(new Promise(() => {}));
  renderComposer(`/workflows/my-flow?libraryRelease=${encodeURIComponent(selected)}`);

  // The workflow paints at once; nothing acts on the raw library meanwhile.
  expect(await screen.findByRole('heading', { level: 1 })).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: /add existing stage/i })).toBeDisabled();
  expect(screen.queryByRole('button', { name: /add phase/i })).toBeNull();
});

// The version an author chose on the workflow list travels into the composer;
// going back must not silently drop it, or the next workflow opens on Stable.
it('keeps the selected version when going back to the workflow list', async () => {
  const selected = 'aidlc:2.9.0';
  catalog.mockResolvedValue({
    releaseId: selected,
    release: { releaseId: selected, upstreamVersion: '2.9.0' },
    contents: {
      release: { releaseId: selected, upstreamVersion: '2.9.0' },
      workflow: null,
      blocks: { stage: [], scope: [] },
    },
  });
  compiled.mockResolvedValue(compiledView({ libraryRelease: selected }));
  executionPreview.mockResolvedValue(previewOf({ libraryRelease: selected }));
  const user = userEvent.setup();
  const ListLocation = () => {
    const location = useLocation();
    return <div data-testid="list-location">{location.search}</div>;
  };
  render(
    <MemoryRouter
      initialEntries={[`/workflows/my-flow?libraryRelease=${encodeURIComponent(selected)}`]}
    >
      <Routes>
        <Route path="/workflows" element={<ListLocation />} />
        <Route path="/workflows/:workflowId" element={<WorkflowComposer />} />
      </Routes>
    </MemoryRouter>,
  );
  await checkedOver(selected);

  await user.click(screen.getByRole('link', { name: /back to workflows/i }));

  expect(await screen.findByTestId('list-location')).toHaveTextContent(
    `?libraryRelease=${encodeURIComponent(selected)}`,
  );
});

// A failed check of the selected version is about that check. Once a later
// check succeeds, its warning must not stay on the page next to the success.
it('clears a selected-version check failure once a later check succeeds', async () => {
  const selected = 'aidlc:2.9.0';
  const workflow = await get.getMockImplementation()?.();
  get.mockResolvedValue({
    ...workflow,
    scopeRefs: [
      { scopeId: 'mvp', scopeTenant: 'SYSTEM' },
      { scopeId: 'feature', scopeTenant: 'SYSTEM' },
    ],
  });
  catalog.mockResolvedValue({
    releaseId: selected,
    release: { releaseId: selected, upstreamVersion: '2.9.0' },
    contents: {
      release: { releaseId: selected, upstreamVersion: '2.9.0' },
      workflow: null,
      blocks: { stage: [], scope: [] },
    },
  });
  compiled.mockResolvedValue(compiledView({ libraryRelease: selected }));
  executionPreview.mockImplementation((...args: unknown[]) =>
    args[1] === 'mvp'
      ? Promise.reject(new Error('preview failed'))
      : Promise.resolve(previewOf({ libraryRelease: selected })),
  );
  const user = userEvent.setup();

  renderComposer(`/workflows/my-flow?libraryRelease=${encodeURIComponent(selected)}`);
  expect(await screen.findByText(/could not be checked for this scope/)).toBeInTheDocument();

  await user.click(screen.getByRole('tab', { name: 'Scopes' }));
  await user.click(screen.getByRole('button', { name: /^feature$/i }));

  await checkedOver(selected);
  expect(screen.queryByText(/could not be checked for this scope/)).toBeNull();
});

// ── Release workflows and the composer ───────────────────────────────────────────

const phase = (phaseId: string, name: string, path: string) => ({
  phaseId,
  name,
  kind: 'phase',
  path,
  parentPath: null,
  order: Number(path),
});
const placement = (stageId: string, phasePath: string, order: number) => ({
  stageId,
  stageTenant: 'SYSTEM',
  pinnedVersion: null,
  phasePath,
  order,
  scopeMembership: {},
});
const stageBlock = (id: string, name: string) => ({
  id,
  blockId: id,
  blockType: 'stage',
  tenantId: 'SYSTEM',
  name,
  readOnly: true,
  phase: 'inception',
});

async function composedWorkflow() {
  const workflow = await get.getMockImplementation()?.();
  return {
    ...workflow,
    defaultScope: 'collab-dev-bugfix',
    status: 'PUBLISHED',
    version: 87,
    objective: 'Every AI-DLC stage placed, scoped per collab-dev scope.',
    phases: [phase('inception', 'Inception', '01'), phase('construction', 'Construction', '02')],
    placements: [
      placement('reverse-engineering', '01', 0),
      placement('requirements', '01', 1),
      placement('code-generation', '02', 0),
    ],
    scopeRefs: [
      { scopeId: 'collab-dev-bugfix', scopeTenant: 'default' },
      { scopeId: 'collab-dev-feature', scopeTenant: 'default' },
    ],
  };
}

const composedLibrary = async (type: string) => ({
  blocks:
    type === 'stage'
      ? [
          stageBlock('reverse-engineering', 'Reverse Engineering'),
          stageBlock('requirements', 'Requirements Analysis'),
          stageBlock('code-generation', 'Code Generation'),
        ]
      : [
          { id: 'collab-dev-bugfix', blockId: 'collab-dev-bugfix', name: 'Collab-dev Bugfix' },
          { id: 'collab-dev-feature', blockId: 'collab-dev-feature', name: 'Collab-dev Feature' },
        ],
});

const bugfixPreview = () =>
  previewOf({
    libraryRelease: STABLE,
    warnings: [
      {
        code: 'EXPECTED_ABSENT_INPUT',
        message: 'Code Generation expects a design that no stage in this scope produces.',
        stageId: 'code-generation',
      },
      { code: 'DEGRADED_SECTION', message: 'Section 2 runs degraded.', ref: ['code-generation'] },
    ],
    plan: {
      workflowId: 'my-flow',
      workflowVersion: 87,
      scope: 'collab-dev-bugfix',
      namespace: 'default',
      sections: [{ index: 0, stageIds: ['reverse-engineering'] }],
      outOfScopeStageIds: ['requirements', 'code-generation'],
      stages: [{ stageId: 'reverse-engineering' }],
    },
  });

describe('WorkflowComposer answer-first page', () => {
  beforeEach(async () => {
    get.mockResolvedValue(await composedWorkflow());
    list.mockImplementation(composedLibrary);
    compiled.mockResolvedValue(compiledView({ libraryRelease: STABLE }));
    executionPreview.mockResolvedValue(bugfixPreview());
  });

  it('states the default scope run in one sentence with the scope name and one link', async () => {
    renderComposer();
    const sentence = await screen.findByTestId('composer-plan-sentence');
    await waitFor(() =>
      expect(sentence).toHaveTextContent(
        'Default scope Collab-dev Bugfix runs 1 of 3 stages · 2 warnings',
      ),
    );
    expect(sentence).not.toHaveTextContent('collab-dev-bugfix');
    expect(screen.getByRole('link', { name: 'View issues' })).toHaveAttribute(
      'href',
      '/workflows/my-flow?view=validate',
    );
    expect(sentence.querySelectorAll('a')).toHaveLength(1);
  });

  it('one page header carries the name and the detail editor, without version or status pills', async () => {
    const user = userEvent.setup();
    renderComposer();
    expect(await screen.findByRole('heading', { level: 1, name: 'My flow' })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(
      screen.getByText('Every AI-DLC stage placed, scoped per collab-dev scope.'),
    ).toBeInTheDocument();
    // Status has no runtime effect: new intents start on the latest version.
    expect(screen.queryByText('v87')).toBeNull();
    expect(screen.queryByText(/^(Published|Draft|PUBLISHED)$/)).toBeNull();
    expect(screen.queryByRole('button', { name: /publish/i })).toBeNull();
    expect(screen.queryByRole('link', { name: /back to workflows/i })).toHaveAttribute(
      'href',
      '/workflows',
    );

    expect(screen.queryByLabelText('Name')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save details' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Workflow details' }));
    expect(screen.getByLabelText('Name')).toHaveValue('My flow');
    await user.type(screen.getByLabelText('Name'), '!');
    expect(screen.getByRole('button', { name: 'Save details' })).toBeEnabled();
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
  });

  it('hides the header description when it only repeats the workflow name', async () => {
    get.mockResolvedValue({
      ...(await composedWorkflow()),
      name: 'new-workflow',
      objective: 'new-workflow',
    });
    renderComposer();
    expect(
      await screen.findByRole('heading', { level: 1, name: 'new-workflow' }),
    ).toBeInTheDocument();
    expect(screen.getAllByText('new-workflow')).toHaveLength(1);
  });

  it('the status sentence, the scope panel and Validate show one plan count', async () => {
    const user = userEvent.setup();
    compiled.mockResolvedValue(
      compiledView({
        libraryRelease: STABLE,
        autonomy: {
          perStage: {
            'workspace-scaffold': 'self-halting',
            'reverse-engineering': 'human-gated',
            requirements: 'human-gated',
            'code-generation': 'self-halting',
          },
          rollup: { selfHalting: 2, mixed: 0, humanGated: 2, total: 4 },
        },
      }),
    );
    renderComposer();
    const sentenceCounts = await screen.findByTestId('composer-plan-counts');
    expect(sentenceCounts).toHaveTextContent('1 of 3 stages');

    await user.click(screen.getByRole('tab', { name: 'Scopes' }));
    const panelCounts = await screen.findByTestId('scope-plan-counts');
    expect(panelCounts.textContent).toBe(sentenceCounts.textContent);

    await user.click(screen.getByRole('tab', { name: 'Validate' }));
    const validateCounts = await screen.findByTestId('validate-plan-counts');
    expect(validateCounts.textContent).toBe(sentenceCounts.textContent);
    expect(screen.getByTestId('composer-validate-summary')).toHaveTextContent(
      'Collab-dev Bugfix runs 1 of 3 stages · 2 warnings',
    );
    // The autonomy profile counts the same 3 board stages, not the engine's
    // total that includes hidden initialization stages.
    expect(screen.getByText('of 3 stages in the workflow')).toBeInTheDocument();
    // Needing approval is the normal state, not an error — no status colour.
    const profile = screen.getByRole('region', { name: 'Autonomy profile' });
    expect(profile).toHaveTextContent('2 need human approval');
    expect(
      profile.querySelector('[class*="rose"], [class*="emerald"], [class*="amber"]'),
    ).toBeNull();
    expect(
      profile.querySelector(
        '[class*="destructive"], [class*="agent-error"], [class*="agent-success"]',
      ),
    ).toBeNull();
  });

  it('Validate and the stage cards describe engine issues in plain words and keep the raw text in Technical details', async () => {
    const user = userEvent.setup();
    executionPreview.mockResolvedValue(
      previewOf({
        warnings: [
          {
            code: 'scope_absent_consume',
            message:
              'stage "code-generation" consumes "unit-of-work", whose producer is not in scope "collab-dev-bugfix" — expected absent (scope shortcut)',
            stageId: 'code-generation',
            ref: 'unit-of-work',
          },
          {
            code: 'scope_absent_unit_dag',
            message:
              'parallel section 1 (code-generation) has no in-scope producer of "unit-of-work-dependency"; its stages run once per workflow (degraded)',
            ref: ['code-generation'],
          },
        ],
        plan: bugfixPreview().plan,
      }),
    );
    renderComposer('/workflows/my-flow?view=validate');
    const table = await screen.findByRole('table', { name: 'Plan issues' });
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(3));
    expect(table).toHaveTextContent(
      'Code Generation needs Unit of Work, which nothing in Collab-dev Bugfix produces; it runs without it.',
    );
    expect(table).toHaveTextContent(
      'Code Generation runs once instead of once per unit of work: nothing in Collab-dev Bugfix produces Unit of Work Dependency.',
    );
    expect(table).not.toHaveTextContent('parallel section');
    await user.click(screen.getByRole('button', { name: 'Engine messages' }));
    expect(screen.getByText(/parallel section 1 \(code-generation\)/)).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Compose' }));
    await user.click(await screen.findByRole('button', { name: /2 validation issues/ }));
    expect(screen.getByText(/runs once instead of once per unit of work/)).toBeInTheDocument();
  });

  it('a system workflow says read-only once, in a callout whose action forks it', async () => {
    get.mockResolvedValue({ ...(await composedWorkflow()), owner: 'SYSTEM', readOnly: true });
    compiled.mockResolvedValue(compiledView());
    executionPreview.mockResolvedValue(previewOf({ plan: bugfixPreview().plan }));
    create.mockResolvedValue({ id: 'my-flow-copy' });
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/workflows/my-flow']}>
        <Routes>
          <Route path="/workflows/:workflowId" element={<WorkflowComposer />} />
          <Route path="/workflows" element={<Location />} />
        </Routes>
      </MemoryRouter>,
    );

    const callout = await screen.findByRole('status', { name: /shipped AI-DLC workflow/i });
    expect(screen.getAllByText(/read-only|cannot be edited|can't be edited/i)).toHaveLength(1);
    // No disabled editor pretending to be a form.
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Workflow details' })).toBeNull();

    // One create/fork dialog: the list's, with this workflow preselected.
    await user.click(within(callout).getByRole('button', { name: 'Fork workflow' }));
    expect(await screen.findByTestId('location')).toHaveTextContent('/workflows?fork=my-flow');
  });

  it('Validate lists the issues as a table and keeps the diagram behind one action', async () => {
    const user = userEvent.setup();
    compiled.mockResolvedValue(
      compiledView({
        libraryRelease: STABLE,
        graph: {
          ...compiledView().graph,
          nodes: [
            { stageId: 'reverse-engineering', phasePath: '01', order: 0 },
            { stageId: 'requirements', phasePath: '01', order: 1 },
            { stageId: 'code-generation', phasePath: '02', order: 0 },
          ],
        },
      }),
    );
    renderComposer('/workflows/my-flow?view=validate');

    const table = await screen.findByRole('table', { name: 'Plan issues' });
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(3));
    // The scope picker shows the shared prefix once and keeps full accessible names.
    const picker = screen.getByRole('group', { name: 'Scope to check' });
    expect(picker).toHaveTextContent('Collab-dev scopes');
    const bugfix = within(picker).getByRole('button', { name: 'Collab-dev Bugfix' });
    expect(bugfix).toHaveTextContent(/^Bugfix$/);
    expect(within(picker).getByRole('button', { name: 'Collab-dev Feature' })).toHaveTextContent(
      /^Feature$/,
    );
    const rows = within(table).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('Warning');
    expect(rows[1]).toHaveTextContent('Code Generation');
    expect(rows[1]).toHaveTextContent('expects a design');
    expect(rows[2]).toHaveTextContent('Code Generation');
    expect(within(table).queryByText('code-generation')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.querySelector('[aria-label="Legend"]')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'View dependency diagram' }));
    const sheet = await screen.findByRole('dialog', { name: 'Stage dependencies' });
    expect(sheet.querySelector('[aria-label="Legend"]')).toBeInTheDocument();
    expect(within(sheet).getByText('Reverse Engineering')).toBeInTheDocument();
    expect(within(sheet).getByText(/1 of 3 stages run/)).toBeInTheDocument();
  });

  it('renders the header and lanes from the workflow alone, then checks compile and preview in parallel', async () => {
    let finishCompile!: (value: unknown) => void;
    compiled.mockReturnValue(
      new Promise((resolve) => {
        finishCompile = resolve;
      }),
    );
    let finishPreview!: (value: unknown) => void;
    executionPreview.mockReturnValue(
      new Promise((resolve) => {
        finishPreview = resolve;
      }),
    );
    renderComposer();

    expect(await screen.findByRole('heading', { level: 1, name: 'My flow' })).toBeInTheDocument();
    expect(await screen.findByText('Reverse Engineering')).toBeInTheDocument();
    expect(screen.getByText(/Inception/)).toBeInTheDocument();
    await waitFor(() => expect(compiled).toHaveBeenCalledTimes(1));
    // The preview does not wait for the compiled view.
    await waitFor(() => expect(executionPreview).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('composer-plan-sentence')).toHaveTextContent('Checking the plan');

    await act(async () => {
      finishPreview(bugfixPreview());
      finishCompile(compiledView({ libraryRelease: STABLE }));
    });
    await checkedOver(STABLE);
  });

  it('renders the header and lanes from the detail the list warmed, before the scope library answers', async () => {
    // What WorkflowList's visible-row count loader leaves behind: the detail
    // and the stage library under the composer's own keys.
    queryClient.setQueryData(workflowDetailQuery('my-flow').queryKey, await composedWorkflow());
    queryClient.setQueryData<unknown>(
      blocksQuery('stage').queryKey,
      (await composedLibrary('stage')).blocks,
    );
    list.mockImplementation(() => new Promise(() => {}));
    renderComposer();

    // First frame: no page skeleton, the header and the lanes are there.
    expect(screen.queryByRole('status', { name: 'Loading workflow' })).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'My flow' })).toBeInTheDocument();
    expect(screen.getByText('Reverse Engineering')).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(get).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith('scope', expect.anything());
  });

  it('names the workflow from its list row while the detail is still loading', async () => {
    queryClient.setQueryData(qk.workflows(), [
      {
        id: 'my-flow',
        workflowId: 'my-flow',
        name: 'My flow',
        objective: 'Ship it',
        owner: 'default',
        basedOn: null,
        defaultScope: null,
        status: 'PUBLISHED',
        version: 87,
        readOnly: false,
        createdAt: '',
        updatedAt: '',
      },
    ]);
    get.mockImplementation(() => new Promise(() => {}));
    renderComposer();

    expect(screen.getByRole('heading', { level: 1, name: 'My flow' })).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Loading workflow' })).toBeInTheDocument();
  });

  it('the compiled checks have their own skeleton while the board is already usable', async () => {
    let finishCompile!: (value: unknown) => void;
    compiled.mockReturnValue(
      new Promise((resolve) => {
        finishCompile = resolve;
      }),
    );
    renderComposer('/workflows/my-flow?view=validate');

    expect(await screen.findByTestId('composer-validate-summary')).toBeInTheDocument();
    expect(
      screen.getByRole('status', { name: 'Checking the workflow structure' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Loading workflow' })).toBeNull();

    await act(async () => {
      finishCompile(compiledView({ libraryRelease: STABLE }));
    });
    expect(screen.queryByRole('status', { name: 'Checking the workflow structure' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Autonomy profile' })).toBeInTheDocument();
  });

  it('paints a stale cached detail at once, then re-seeds the untouched details from the fresh read', async () => {
    const fresh = await composedWorkflow();
    queryClient.setQueryData(workflowDetailQuery('my-flow').queryKey, {
      ...fresh,
      name: 'Old name',
    });
    queryClient.invalidateQueries({ queryKey: workflowDetailQuery('my-flow').queryKey });
    const user = userEvent.setup();
    renderComposer();
    expect(screen.getByRole('heading', { level: 1, name: 'Old name' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { level: 1, name: 'My flow' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Workflow details/ }));
    expect(screen.getByLabelText('Name')).toHaveValue('My flow');
    expect(screen.queryByText('Unsaved changes')).toBeNull();
  });

  it('reuses the workflow and its compiled view for the same revision across mounts', async () => {
    const first = renderComposer();
    await checkedOver(STABLE);
    expect(compiled).toHaveBeenCalledTimes(1);
    first.unmount();

    renderComposer();
    // The cached detail paints the header in the first frame.
    expect(screen.getByRole('heading', { level: 1, name: 'My flow' })).toBeInTheDocument();
    await checkedOver(STABLE);
    expect(get).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(2);
    expect(compiled).toHaveBeenCalledTimes(1);
  });
});
