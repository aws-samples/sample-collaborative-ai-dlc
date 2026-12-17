// The block library and block editor with an AI-DLC release in play (#607).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router';

const list = vi.fn();
const get = vi.fn();
const getBody = vi.fn();
const getScript = vi.fn();
const stableCatalog = vi.fn();
const catalogRequest = vi.fn();
const contents = vi.fn();
const releaseBlock = vi.fn();
const create = vi.fn();
const update = vi.fn();

vi.mock('@/services/blocks', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/blocks')>();
  return {
    ...original,
    blocksService: {
      list: (...a: unknown[]) => list(...a),
      get: (...a: unknown[]) => get(...a),
      getBody: (...a: unknown[]) => getBody(...a),
      getScript: (...a: unknown[]) => getScript(...a),
      create: (...a: unknown[]) => create(...a),
      update: (...a: unknown[]) => update(...a),
      delete: vi.fn(),
    },
  };
});
vi.mock('@/services/aidlcReleases', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/aidlcReleases')>();
  return {
    ...original,
    aidlcReleasesService: {
      stableCatalog: (...a: unknown[]) => stableCatalog(...a),
      catalog: (...a: unknown[]) => catalogRequest(...a),
      contents: (...a: unknown[]) => contents(...a),
      block: (...a: unknown[]) => releaseBlock(...a),
    },
  };
});

import BlockLibrary from './BlockLibrary';
import BlockEditor from './BlockEditor';

const STABLE = 'aidlc-custom:gitlab:acme/aidlc@abc123';
const OTHER = 'aidlc:def456';

const block = (id: string, tenantId: string, over: Record<string, unknown> = {}) => ({
  id,
  blockId: id,
  blockType: 'AGENT',
  tenantId,
  name: id,
  version: 1,
  readOnly: tenantId === 'SYSTEM',
  hasBody: false,
  bodyBytes: 0,
  hasScript: false,
  scriptBytes: 0,
  createdAt: '',
  updatedAt: '',
  ...over,
});
const fromRelease = (id: string, releaseId = STABLE, over: Record<string, unknown> = {}) =>
  block(id, 'SYSTEM', { source: 'release', releaseId, ...over });

const catalog = (
  releaseId: string,
  upstreamVersion: string,
  blocks: Record<string, unknown[]>,
) => ({
  release: { releaseId, upstreamVersion },
  workflow: null,
  blocks,
});

const Location = () => {
  const location = useLocation();
  return <p data-testid="location">{`${location.pathname}${location.search}`}</p>;
};

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/blocks/:type" element={<BlockLibrary />} />
        <Route path="/blocks/:type/:id" element={<BlockEditor />} />
      </Routes>
      <Location />
    </MemoryRouter>,
  );

// Radix measures some controls; jsdom has no ResizeObserver.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

beforeEach(() => {
  list.mockReset().mockResolvedValue({ blocks: [] });
  get.mockReset();
  getBody.mockReset();
  getScript.mockReset();
  contents.mockReset();
  catalogRequest.mockReset();
  releaseBlock.mockReset();
  create.mockReset();
  update.mockReset();
  stableCatalog.mockReset().mockResolvedValue(null);
});

describe('BlockLibrary with a stable release', () => {
  it('shows the stable release blocks beside the library, read-only and labelled', async () => {
    list.mockResolvedValue({ blocks: [block('team-agent', 'default')] });
    stableCatalog.mockResolvedValue({
      releaseId: STABLE,
      release: { releaseId: STABLE, upstreamVersion: '2.11.0' },
      contents: catalog(STABLE, '2.11.0', {
        agent: [fromRelease('security-reviewer'), fromRelease('team-agent')],
      }),
    });

    renderAt('/blocks/agent');

    const section = await screen.findByTestId('release-blocks');
    expect(stableCatalog).toHaveBeenCalledWith(['agent']);
    expect(section).toHaveTextContent('Agents in AI-DLC 2.11.0 (stable)');
    expect(section).toHaveTextContent(STABLE);
    expect(section).toHaveTextContent('security-reviewer');
    // A library block with the same id is what a pinned intent runs.
    expect(section).toHaveTextContent('Replaced by the library block with this id');
  });

  it('shows no release section while no stable release is in force', async () => {
    list.mockResolvedValue({ blocks: [block('team-agent', 'default', { name: 'Team agent' })] });

    renderAt('/blocks/agent');

    expect(await screen.findByText('Team agent')).toBeInTheDocument();
    expect(screen.queryByTestId('release-blocks')).not.toBeInTheDocument();
  });

  it("drops the previous type's release blocks as soon as the type changes", async () => {
    const user = userEvent.setup();
    let resolveStages: (value: unknown) => void = () => {};
    stableCatalog.mockImplementation(([type]: string[]) =>
      type === 'agent'
        ? Promise.resolve({
            releaseId: STABLE,
            release: { releaseId: STABLE, upstreamVersion: '2.11.0' },
            contents: catalog(STABLE, '2.11.0', {
              agent: [fromRelease('security-reviewer', STABLE, { name: 'Security reviewer' })],
            }),
          })
        : new Promise((resolve) => {
            resolveStages = resolve;
          }),
    );

    renderAt('/blocks/agent');
    expect(await screen.findByText('Security reviewer')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Stages' }));

    // The stage read hasn't answered: the agent card must not linger under "Stages".
    expect(screen.queryByText('Security reviewer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('release-blocks')).not.toBeInTheDocument();
    resolveStages(null);
  });

  it('browses a named release with ?release=', async () => {
    contents.mockResolvedValue(
      catalog(OTHER, '2.9.0', { stage: [fromRelease('old-stage', OTHER)] }),
    );

    renderAt(`/blocks/stage?release=${encodeURIComponent(OTHER)}`);

    const section = await screen.findByTestId('release-blocks');
    expect(contents).toHaveBeenCalledWith(OTHER, ['stage']);
    expect(stableCatalog).not.toHaveBeenCalled();
    expect(section).toHaveTextContent('Stages in AI-DLC 2.9.0');
    expect(section).not.toHaveTextContent('(stable)');
  });

  it('keeps an explicitly selected version when creating a custom stage', async () => {
    contents.mockResolvedValue(
      catalog(OTHER, '2.9.0', { stage: [fromRelease('old-stage', OTHER)] }),
    );
    catalogRequest.mockResolvedValue({
      releaseId: OTHER,
      release: { releaseId: OTHER, upstreamVersion: '2.9.0' },
      contents: catalog(OTHER, '2.9.0', { stage: [fromRelease('old-stage', OTHER)] }),
    });
    const user = userEvent.setup();

    renderAt(`/blocks/stage?libraryRelease=${encodeURIComponent(OTHER)}`);
    const section = await screen.findByTestId('release-blocks');
    expect(contents).toHaveBeenCalledWith(OTHER, ['stage']);
    expect(section).toHaveTextContent('selected for authoring');
    await user.click(screen.getByRole('button', { name: /create a stage with this version/i }));

    expect(screen.getByTestId('location')).toHaveTextContent(
      `/blocks/stage/new?libraryRelease=${encodeURIComponent(OTHER)}`,
    );
  });

  it('opens a release block in the editor with its release', async () => {
    const user = userEvent.setup();
    stableCatalog.mockResolvedValue({
      releaseId: STABLE,
      release: { releaseId: STABLE, upstreamVersion: '2.11.0' },
      contents: catalog(STABLE, '2.11.0', {
        agent: [fromRelease('security-reviewer', STABLE, { name: 'Security reviewer' })],
      }),
    });
    releaseBlock.mockResolvedValue({
      block: fromRelease('security-reviewer', STABLE, { name: 'Security reviewer' }),
      body: '# Security reviewer',
      script: '',
    });

    renderAt('/blocks/agent');
    await user.click(await screen.findByText('Security reviewer'));

    expect(screen.getByTestId('location')).toHaveTextContent(
      `/blocks/agent/security-reviewer?release=${encodeURIComponent(STABLE)}`,
    );
    expect(await screen.findByText('Release · read-only')).toBeInTheDocument();
  });
});

describe('BlockEditor', () => {
  it('creates a stage without a role mapping when Responsibilities is left untouched', async () => {
    list.mockImplementation((type) =>
      Promise.resolve({
        blocks: [],
        ...(type === 'stage' ? { businessRoles: [{ id: 'architect', name: 'Architect' }] } : {}),
      }),
    );
    create.mockResolvedValue({});
    get.mockResolvedValue(block('plain-stage', 'default', { blockType: 'STAGE' }));
    const user = userEvent.setup();
    renderAt('/blocks/stage/new');
    await user.type(screen.getByPlaceholderText('kebab-case-id'), 'plain-stage');
    await user.type(screen.getByPlaceholderText('Stage name'), 'Plain stage');
    await user.click(screen.getByRole('button', { name: 'Create Stage' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create).toHaveBeenCalledWith(
      'stage',
      expect.objectContaining({ id: 'plain-stage', permissions: null }),
    );
  });

  it('creates a stage with responsibility defaults and retains the draft after a failed save', async () => {
    const roles = [
      { id: 'architect', name: 'Architect' },
      { id: 'developer', name: 'Developer' },
    ];
    list.mockImplementation((type) =>
      Promise.resolve({
        blocks: [],
        ...(type === 'stage' ? { businessRoles: roles } : {}),
      }),
    );
    create.mockRejectedValueOnce(new Error('Save failed')).mockResolvedValue({});
    get.mockResolvedValue(block('my-stage', 'default', { blockType: 'STAGE' }));
    const user = userEvent.setup();
    renderAt('/blocks/stage/new');
    await user.type(screen.getByPlaceholderText('kebab-case-id'), 'my-stage');
    await user.type(screen.getByPlaceholderText('Stage name'), 'My stage');
    await user.click(screen.getByRole('tab', { name: 'Responsibilities' }));
    await waitFor(() =>
      expect(screen.getByRole('checkbox', { name: 'Decision Makers: Architect' })).toBeEnabled(),
    );
    await user.click(screen.getByRole('checkbox', { name: 'Decision Makers: Architect' }));
    await user.click(screen.getByRole('checkbox', { name: 'Contributors: Developer' }));
    // Switching tabs must not discard the responsibility draft.
    await user.click(screen.getByRole('tab', { name: 'Overview' }));
    await user.click(screen.getByRole('button', { name: 'Create Stage' }));
    expect(await screen.findByText('Save failed')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Responsibilities' }));
    expect(screen.getByRole('checkbox', { name: 'Decision Makers: Architect' })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Create Stage' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create).toHaveBeenLastCalledWith(
      'stage',
      expect.objectContaining({
        id: 'my-stage',
        name: 'My stage',
        permissions: { decisionMakerRoles: ['architect'], contributorRoles: ['developer'] },
      }),
    );
    expect(await screen.findByTestId('location')).toHaveTextContent('/blocks/stage/my-stage');
  });

  it('shows SYSTEM stage responsibility defaults without editing controls', async () => {
    get.mockResolvedValue(
      block('system-stage', 'SYSTEM', {
        blockType: 'STAGE',
        permissions: { decisionMakerRoles: ['architect'], contributorRoles: [] },
      }),
    );
    list.mockImplementation((type) =>
      Promise.resolve({
        blocks: [],
        ...(type === 'stage' ? { businessRoles: [{ id: 'architect', name: 'Architect' }] } : {}),
      }),
    );
    const user = userEvent.setup();
    renderAt('/blocks/stage/system-stage');
    await user.click(await screen.findByRole('tab', { name: 'Responsibilities' }));
    expect(
      await screen.findByRole('checkbox', { name: 'Decision Makers: Architect' }),
    ).toBeChecked();
    for (const checkbox of screen.getAllByRole('checkbox')) expect(checkbox).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
  });

  it('ignores a late release body after switching to another version', async () => {
    let resolveOld!: (value: unknown) => void;
    const oldResponse = new Promise((resolve) => {
      resolveOld = resolve;
    });
    const detail = (releaseId: string, name: string) => ({
      block: fromRelease('reviewer', releaseId, { name }),
      body: name,
      script: '',
    });
    releaseBlock.mockImplementation((releaseId) =>
      releaseId === STABLE ? oldResponse : Promise.resolve(detail(OTHER, 'Current version')),
    );
    const user = userEvent.setup();
    render(
      <MemoryRouter
        initialEntries={[`/blocks/agent/reviewer?release=${encodeURIComponent(STABLE)}`]}
      >
        <Link to={`/blocks/agent/reviewer?release=${encodeURIComponent(OTHER)}`}>
          Switch version
        </Link>
        <Routes>
          <Route path="/blocks/:type/:id" element={<BlockEditor />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(releaseBlock).toHaveBeenCalledWith(STABLE, 'agent', 'reviewer'));
    await user.click(screen.getByRole('link', { name: 'Switch version' }));
    expect(await screen.findByDisplayValue('Current version')).toBeDisabled();
    await act(async () => {
      resolveOld(detail(STABLE, 'Previous version'));
    });
    expect(screen.queryByDisplayValue('Previous version')).not.toBeInTheDocument();
    expect(screen.getByDisplayValue('Current version')).toBeDisabled();
  });

  it('loads a ?release= block from the release, read-only, never from the library', async () => {
    releaseBlock.mockResolvedValue({
      block: fromRelease('security-reviewer', STABLE, { name: 'Security reviewer', hasBody: true }),
      body: '# Review for security',
      script: '',
    });

    renderAt(`/blocks/agent/security-reviewer?release=${encodeURIComponent(STABLE)}`);

    expect(await screen.findByText('Release · read-only')).toBeInTheDocument();
    expect(releaseBlock).toHaveBeenCalledWith(STABLE, 'agent', 'security-reviewer');
    expect(get).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('Security reviewer')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('names the stable release the stage pickers include', async () => {
    get.mockResolvedValue(block('my-stage', 'default', { blockType: 'STAGE', name: 'My stage' }));
    stableCatalog.mockResolvedValue({
      releaseId: STABLE,
      release: { releaseId: STABLE, upstreamVersion: '2.11.0' },
      contents: catalog(STABLE, '2.11.0', { agent: [fromRelease('security-reviewer')] }),
    });
    const user = userEvent.setup();

    renderAt('/blocks/stage/my-stage');
    await user.click(await screen.findByRole('tab', { name: 'Configuration' }));

    expect(await screen.findByTestId('picker-release-note')).toHaveTextContent(
      'The pickers include AI-DLC 2.11.0, the stable release new intents pin.',
    );
  });

  it('keeps a stage editable when its reference lists fail without a selected version', async () => {
    get.mockResolvedValue(block('my-stage', 'default', { blockType: 'STAGE', name: 'My stage' }));
    stableCatalog.mockRejectedValue(new Error('Network error'));
    const user = userEvent.setup();

    renderAt('/blocks/stage/my-stage');
    await user.click(await screen.findByRole('tab', { name: 'Configuration' }));

    await waitFor(() => expect(screen.getByRole('button', { name: /save/i })).toBeEnabled());
    expect(screen.queryByText(/before saving this stage/)).toBeNull();
  });

  it('keeps stage references on the newly selected version when the old catalog arrives late', async () => {
    let resolveOld!: (value: unknown) => void;
    const oldResponse = new Promise((resolve) => {
      resolveOld = resolve;
    });
    const selected = (releaseId: string, version: string) => ({
      releaseId,
      release: { releaseId, upstreamVersion: version },
      contents: catalog(releaseId, version, { agent: [] }),
    });
    get.mockResolvedValue(block('my-stage', 'default', { name: 'My stage' }));
    catalogRequest.mockImplementation((releaseId) =>
      releaseId === STABLE ? oldResponse : Promise.resolve(selected(OTHER, '2.11.3')),
    );
    const user = userEvent.setup();
    render(
      <MemoryRouter
        initialEntries={[`/blocks/stage/my-stage?libraryRelease=${encodeURIComponent(STABLE)}`]}
      >
        <Link to={`/blocks/stage/my-stage?libraryRelease=${encodeURIComponent(OTHER)}`}>
          Switch version
        </Link>
        <Routes>
          <Route path="/blocks/:type/:id" element={<BlockEditor />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(catalogRequest).toHaveBeenCalledWith(STABLE, expect.any(Array)));
    await user.click(screen.getByRole('link', { name: 'Switch version' }));
    await user.click(await screen.findByRole('tab', { name: 'Configuration' }));
    expect(await screen.findByTestId('picker-release-note')).toHaveTextContent('AI-DLC 2.11.3');
    await act(async () => {
      resolveOld(selected(STABLE, '2.11.0'));
    });
    expect(screen.getByTestId('picker-release-note')).toHaveTextContent('AI-DLC 2.11.3');
  });
});

it('keeps unsupported catalog writes disabled without labelling user blocks as SYSTEM', async () => {
  const item = block('view-only-agent', 'default', { authoringSupported: false });
  list.mockResolvedValue({ blocks: [item], authoringSupported: false });
  get.mockResolvedValue(item);
  renderAt('/blocks/agent');
  expect(await screen.findByRole('status')).toHaveTextContent('Authoring is not supported');
  expect(screen.getByRole('button', { name: 'New Agent' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Delete view-only-agent' })).toBeDisabled();
  await userEvent.click(screen.getByText('view-only-agent', { selector: 'h3' }));
  expect(await screen.findByRole('button', { name: 'Save' })).toBeDisabled();
  expect(screen.getByDisplayValue('view-only-agent')).toBeDisabled();
  expect(screen.queryByText('SYSTEM · read-only')).not.toBeInTheDocument();
  expect(update).not.toHaveBeenCalled();
});

it('checks authoring availability for a direct new-block URL', async () => {
  list.mockResolvedValue({ blocks: [], authoringSupported: false });
  renderAt('/blocks/agent/new');
  expect(await screen.findByRole('status')).toHaveTextContent('not supported');
  expect(screen.getByRole('button', { name: 'Create Agent' })).toBeDisabled();
  expect(create).not.toHaveBeenCalled();
});

it('does not let an old block-type response restore authoring or replace the current catalog', async () => {
  let finish!: (value: unknown) => void;
  list.mockImplementation((type) =>
    type === 'agent'
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve({ blocks: [block('current-rule', 'default')], authoringSupported: false }),
  );
  renderAt('/blocks/agent');
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  await userEvent.click(screen.getByRole('tab', { name: 'Rules' }));
  expect(await screen.findByText('current-rule', { selector: 'h3' })).toBeInTheDocument();
  await act(async () =>
    finish({ blocks: [block('late-agent', 'default')], authoringSupported: true }),
  );
  expect(screen.getByRole('button', { name: 'New Rule' })).toBeDisabled();
  expect(screen.queryByText('late-agent', { selector: 'h3' })).not.toBeInTheDocument();
});
