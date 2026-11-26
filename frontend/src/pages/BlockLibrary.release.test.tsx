// The block library and block editor with an AI-DLC release in play (#607).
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

// Row links are named by their visible cell (name, variant badge, source), so
// match on the leading block name.
const rowLink = (name: string) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);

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
const removeBlock = vi.fn();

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
      delete: (...a: unknown[]) => removeBlock(...a),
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
import { queryClient } from '@/lib/queryClient';
import { refreshAfterWrite } from '@/lib/afterWrite';
import { UnsavedChangesGuard } from '@/components/UnsavedChangesGuard';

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

const renderAt = (path: string) => {
  const router = createMemoryRouter(
    [
      {
        path: '*',
        element: (
          <UnsavedChangesGuard>
            <Routes>
              <Route path="/blocks/:type" element={<BlockLibrary />} />
              <Route path="/blocks/:type/:id" element={<BlockEditor />} />
            </Routes>
            <Location />
          </UnsavedChangesGuard>
        ),
      },
    ],
    { initialEntries: [path] },
  );
  return render(<RouterProvider router={router} />);
};

// Radix measures some controls; jsdom has no ResizeObserver.
beforeEach(() => {
  queryClient.clear();
});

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
    const user = userEvent.setup();

    renderAt('/blocks/agent');

    const section = await screen.findByTestId('release-blocks');
    expect(stableCatalog).toHaveBeenCalledWith(['agent']);
    // Collapsed by default (B1): the header answers "what is in here" without
    // repeating every block below the library.
    const trigger = within(section).getByRole('button', { name: 'Agents in AI-DLC 2.11.0' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(section).toHaveTextContent('Stable');
    // No counts in the header: what is in it shows once opened.
    expect(section).not.toHaveTextContent('2 agents');
    expect(section).not.toHaveTextContent('overridden by library');
    expect(
      screen.queryByRole('link', { name: rowLink('Security Reviewer') }),
    ).not.toBeInTheDocument();

    await user.click(trigger);
    expect(
      await screen.findByRole('link', { name: rowLink('Security Reviewer') }),
    ).toBeInTheDocument();
    // A library block with the same id is what a pinned intent runs.
    expect(section).toHaveTextContent('Replaced by the library block with this id');
    await user.click(within(section).getByRole('button', { name: 'Technical details' }));
    expect(section).toHaveTextContent(STABLE);
  });

  it('keeps the release section collapsed on every type without ?release=', async () => {
    stableCatalog.mockResolvedValue({
      releaseId: STABLE,
      release: { releaseId: STABLE, upstreamVersion: '2.11.0' },
      contents: catalog(STABLE, '2.11.0', {
        stage: [fromRelease('intent-capture', STABLE, { name: 'Intent Capture' })],
      }),
    });

    renderAt('/blocks/stage');

    const section = await screen.findByTestId('release-blocks');
    expect(
      within(section).getByRole('button', { name: 'Stages in AI-DLC 2.11.0' }),
    ).toHaveAttribute('aria-expanded', 'false');
    expect(section).not.toHaveTextContent('overridden');
    expect(screen.queryByText('Intent Capture')).not.toBeInTheDocument();
  });

  it('shows no release section while no stable release is in force', async () => {
    list.mockResolvedValue({ blocks: [block('team-agent', 'default', { name: 'Team agent' })] });

    renderAt('/blocks/agent');

    expect(await screen.findByText('Team Agent')).toBeInTheDocument();
    expect(screen.queryByTestId('release-blocks')).not.toBeInTheDocument();
  });

  it('wraps long stage names in library and release cards', async () => {
    const longName =
      'Discover stakeholder goals, system boundaries, and existing service contracts';
    list.mockResolvedValue({
      blocks: [block('long-stage-id', 'default', { name: longName })],
    });
    stableCatalog.mockResolvedValue({
      releaseId: STABLE,
      release: { releaseId: STABLE, upstreamVersion: '2.11.0' },
      contents: catalog(STABLE, '2.11.0', {
        stage: [fromRelease('release-long-stage', STABLE, { name: longName })],
      }),
    });

    renderAt('/blocks/stage');

    const libraryLink = await screen.findByRole('link', { name: rowLink(longName) });
    expect(libraryLink).toHaveClass('break-words');
    expect(libraryLink).toHaveTextContent(longName);
    expect(libraryLink.closest('table')).not.toBeNull();

    await userEvent.setup().click(screen.getByRole('button', { name: 'Stages in AI-DLC 2.11.0' }));
    const releaseLink = await within(screen.getByTestId('release-blocks')).findByRole('link', {
      name: rowLink(longName),
    });
    expect(releaseLink).toHaveClass('break-words');
    expect(releaseLink).toHaveTextContent(longName);
  });

  it('lists every block type as a tab and keeps the compact browse menu for narrow screens', async () => {
    const user = userEvent.setup();
    renderAt('/blocks/stage');

    expect(await screen.findByRole('tab', { name: 'Stages' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    // The selected type's tab controls the tabpanel that holds its table (axe aria-valid-attr-value).
    const panel = document.getElementById(
      screen.getByRole('tab', { name: 'Stages' }).getAttribute('aria-controls') ?? '',
    );
    expect(panel).toHaveAttribute('role', 'tabpanel');
    expect(panel).toHaveTextContent(/stages/i);
    for (const name of [
      'Agents',
      'Scopes',
      'Rules',
      'Sensors',
      'Artifacts',
      'Knowledge',
      'Skills',
      'Templates',
    ]) {
      expect(screen.getByRole('tab', { name })).toBeInTheDocument();
    }
    await user.click(screen.getByRole('tab', { name: 'Rules' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/blocks/rule');

    await user.click(screen.getByRole('button', { name: 'Rules — more block types' }));
    await user.click(screen.getByRole('menuitem', { name: 'Sensors' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/blocks/sensor');
    expect(await screen.findByLabelText('Search sensors')).toBeInTheDocument();
  });

  it('reads only the shown type, warms a hovered type once, and counts no tab', async () => {
    const counts: Record<string, number> = { stage: 3, agent: 2 };
    list.mockImplementation(async (type: string) => ({
      blocks: Array.from({ length: counts[type] ?? 0 }, (_, index) =>
        block(`${type}-${index}`, 'SYSTEM', { name: `${type} ${index}` }),
      ),
    }));
    const user = userEvent.setup();
    renderAt('/blocks/stage');

    await screen.findByRole('table', { name: 'Stages' });
    expect(screen.getByRole('tab', { name: 'Stages' })).not.toHaveTextContent(/\d/);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // No other type is read just because the library opened.
    expect(list.mock.calls.map(([type]) => type)).toEqual(['stage']);
    expect(screen.getByRole('tab', { name: 'Agents' })).not.toHaveTextContent(/\d/);

    const agentReads = () => list.mock.calls.filter(([type]) => type === 'agent').length;
    await user.hover(screen.getByRole('tab', { name: 'Agents' }));
    await waitFor(() => expect(agentReads()).toBe(1));
    expect(screen.getByRole('tab', { name: 'Agents' })).not.toHaveTextContent(/\d/);
    // Switching to the warmed tab renders at once and reads nothing more.
    await user.click(screen.getByRole('tab', { name: 'Agents' }));
    expect(screen.getByRole('table', { name: 'Agents' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: rowLink('Agent 0') })).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(agentReads()).toBe(1);
    expect(list.mock.calls.filter(([type]) => type === 'stage')).toHaveLength(1);
  });

  it('shows one table per type with the columns that help compare blocks', async () => {
    list.mockResolvedValue({
      blocks: [
        block('design-stage', 'SYSTEM', {
          blockType: 'STAGE',
          name: 'Application Design',
          phase: 'inception',
          updatedAt: '2026-11-06T13:51:04.267Z',
        }),
        block('team-stage', 'default', { blockType: 'STAGE', name: 'Team stage', phase: 'custom' }),
      ],
    });
    renderAt('/blocks/stage');

    const table = await screen.findByRole('table', { name: 'Stages' });
    for (const name of ['Name', 'Phase', 'Source', 'Updated']) {
      expect(within(table).getByRole('columnheader', { name })).toBeInTheDocument();
    }
    // The table is the answer; no "N stages · M in shared library" line above it.
    expect(screen.queryByText(/in shared library/)).not.toBeInTheDocument();
    expect(screen.queryByText('Details')).not.toBeInTheDocument();
    expect(screen.queryByText('design-stage')).not.toBeInTheDocument();

    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('Team Stage');
    expect(rows[0]).toHaveTextContent('Shared library');
    expect(rows[1]).toHaveTextContent('Application Design');
    expect(rows[1]).toHaveTextContent('Inception');
    expect(rows[1]).toHaveTextContent('System');
  });

  it('shows which stages produce each artifact instead of an empty description', async () => {
    list.mockResolvedValue({
      blocks: [
        block('api-documentation', 'SYSTEM', {
          blockType: 'ARTIFACT',
          name: 'Api Documentation',
          producedBy: ['functional-design', 'api-design'],
        }),
        block('orphan', 'SYSTEM', { blockType: 'ARTIFACT', name: 'Orphan' }),
      ],
    });
    renderAt('/blocks/artifact');

    const table = await screen.findByRole('table', { name: 'Artifacts' });
    expect(within(table).getByRole('columnheader', { name: 'Produced by' })).toBeInTheDocument();
    expect(within(table).queryByRole('columnheader', { name: 'Description' })).toBeNull();
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('API Documentation');
    expect(rows[0]).not.toHaveTextContent('Api Documentation');
    expect(rows[0]).toHaveTextContent('Functional Design, API Design');
    expect(rows[1]).toHaveTextContent('—');
  });

  it('names every row through one rule: acronyms, variant badges, no Title-cased slugs', async () => {
    list.mockResolvedValue({
      blocks: [
        block('nfr-design', 'SYSTEM', {
          blockType: 'STAGE',
          name: 'Nfr Design',
          phase: 'construction',
        }),
        block('ci-pipeline', 'SYSTEM', {
          blockType: 'STAGE',
          name: 'Ci Pipeline',
          phase: 'construction',
        }),
        block('collab-dev-stage-build-and-test', 'default', {
          blockType: 'STAGE',
          name: 'Build and Test (collab-dev)',
          phase: 'construction',
        }),
      ],
    });
    stableCatalog.mockResolvedValue({
      releaseId: STABLE,
      release: { releaseId: STABLE, upstreamVersion: '2.11.0' },
      contents: catalog(STABLE, '2.11.0', {
        stage: [fromRelease('build-and-test', STABLE, { name: 'Build And Test' })],
      }),
    });
    const user = userEvent.setup();
    renderAt('/blocks/stage');

    const table = await screen.findByRole('table', { name: 'Stages' });
    expect(within(table).getByText('NFR Design')).toBeInTheDocument();
    expect(within(table).getByText('CI Pipeline')).toBeInTheDocument();
    expect(within(table).queryByText('Nfr Design')).toBeNull();
    expect(within(table).queryByText('Ci Pipeline')).toBeNull();
    const variantRow = within(table).getByRole('link', {
      name: rowLink('Build and Test'),
    });
    expect(within(variantRow).getByText('Collab-dev')).toBeInTheDocument();
    expect(variantRow).not.toHaveTextContent('(collab-dev)');

    await user.click(screen.getByRole('button', { name: 'Stages in AI-DLC 2.11.0' }));
    expect(
      await within(screen.getByTestId('release-blocks')).findByRole('link', {
        name: rowLink('Build and Test'),
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Build And Test')).toBeNull();
  });

  it('names knowledge with acronyms and says which agent reads it instead of repeating the name', async () => {
    list.mockResolvedValue({
      blocks: [
        block('design-agent-accessibility-wcag', 'SYSTEM', {
          blockType: 'KNOWLEDGE',
          name: 'Accessibility Wcag',
          agentRef: 'aidlc-design-agent',
          description: 'Methodology knowledge: Accessibility Wcag (aidlc-design-agent).',
        }),
        block('shared-ai-dlc-principles', 'SYSTEM', {
          blockType: 'KNOWLEDGE',
          name: 'Ai Dlc Principles',
          agentRef: 'shared',
          description: 'Methodology knowledge: Ai Dlc Principles (aidlc-shared).',
        }),
        block('architect-agent-adr-template', 'SYSTEM', {
          blockType: 'KNOWLEDGE',
          name: 'Adr Template',
          description: 'Methodology knowledge: Adr Template (aidlc-architect-agent).',
        }),
      ],
    });
    renderAt('/blocks/knowledge');

    const table = await screen.findByRole('table', { name: 'Knowledge' });
    expect(within(table).getByRole('columnheader', { name: 'Read by' })).toBeInTheDocument();
    expect(within(table).queryByRole('columnheader', { name: 'Description' })).toBeNull();
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('Accessibility WCAG');
    expect(rows[0]).toHaveTextContent('Design Agent');
    expect(rows[0]).not.toHaveTextContent('Wcag');
    expect(rows[0]).not.toHaveTextContent('aidlc-design-agent');
    expect(rows[0]).not.toHaveTextContent('Methodology knowledge');
    expect(rows[1]).toHaveTextContent('ADR Template');
    expect(rows[1]).toHaveTextContent('Architect Agent');
    expect(rows[2]).toHaveTextContent('AI-DLC Principles');
    expect(rows[2]).toHaveTextContent('All agents');
    // "Knowledge" has no plural: a search caption counts items.
    await userEvent.setup().type(screen.getByLabelText(/^Search/), 'a');
    expect(await screen.findByText(/of 3 knowledge items match/)).toBeInTheDocument();
  });

  it('shows the layer a rule applies to and hides a description that only repeats the name', async () => {
    list.mockResolvedValue({
      blocks: [
        block('aidlc-org', 'SYSTEM', {
          blockType: 'RULE',
          name: 'Org',
          layer: 'org',
          description: 'Org rules.',
        }),
        block('aidlc-phase-construction', 'SYSTEM', {
          blockType: 'RULE',
          name: 'Phase Construction',
          layer: 'phase',
          phase: 'construction',
          description: 'Phase Construction rules.',
        }),
        block('house-style', 'default', {
          blockType: 'RULE',
          name: 'House style',
          description: 'Keep every module under 300 lines.',
        }),
        block('echo', 'default', { blockType: 'RULE', name: 'Echo', description: 'Echo.' }),
      ],
    });
    renderAt('/blocks/rule');

    const table = await screen.findByRole('table', { name: 'Rules' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('Echo');
    expect(rows[0]).not.toHaveTextContent('Echo.');
    expect(rows[1]).toHaveTextContent('House Style');
    expect(rows[1]).toHaveTextContent('Keep every module under 300 lines.');
    expect(rows[2]).toHaveTextContent('Org');
    expect(rows[2]).toHaveTextContent('Org layer');
    expect(rows[2]).not.toHaveTextContent('Org rules.');
    expect(rows[3]).toHaveTextContent('Construction phase');
    expect(rows[3]).not.toHaveTextContent('rules.');
  });

  it('shows a stage description under its name and pages long lists with "Show more"', async () => {
    const user = userEvent.setup();
    list.mockResolvedValue({
      blocks: [
        block('design-stage', 'SYSTEM', {
          blockType: 'STAGE',
          name: 'Application Design',
          phase: 'inception',
          description: 'Turns requirements into components and services.',
        }),
        ...Array.from({ length: 60 }, (_, index) =>
          block(`stage-${String(index).padStart(2, '0')}`, 'SYSTEM', {
            blockType: 'STAGE',
            name: `Stage ${String(index).padStart(2, '0')}`,
            phase: 'construction',
          }),
        ),
      ],
    });
    renderAt('/blocks/stage');

    const table = await screen.findByRole('table', { name: 'Stages' });
    expect(
      within(table).getByText('Turns requirements into components and services.'),
    ).toBeInTheDocument();
    expect(within(table).getAllByRole('row').slice(1)).toHaveLength(50);
    expect(screen.getByText('50 of 61 stages shown')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Show 11 more' }));
    expect(within(table).getAllByRole('row').slice(1)).toHaveLength(61);
    expect(screen.queryByRole('button', { name: /Show .* more/ })).toBeNull();
    expect(screen.queryByText(/stages shown/)).toBeNull();
  });

  it('opens the block when the row is clicked outside the name', async () => {
    list.mockResolvedValue({
      blocks: [block('quality-rule', 'default', { name: 'Quality rule' })],
    });
    const user = userEvent.setup();
    renderAt('/blocks/rule');

    await screen.findByRole('link', { name: rowLink('Quality Rule') });
    await user.click(screen.getByText('Shared library', { selector: 'td *' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/blocks/rule/quality-rule');
  });

  it('offers the id to copy on every row and deletion only on library blocks', async () => {
    list.mockResolvedValue({
      blocks: [
        block('system-rule', 'SYSTEM', { name: 'System rule' }),
        block('quality-rule', 'default', { name: 'Quality rule' }),
      ],
    });
    const user = userEvent.setup();
    renderAt('/blocks/rule');

    await screen.findByRole('link', { name: rowLink('System Rule') });
    await user.click(screen.getByRole('button', { name: 'Actions for rule System Rule' }));
    expect(screen.getByRole('menuitem', { name: 'Open' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Copy id' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Delete rule' })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');

    await user.click(screen.getByRole('button', { name: 'Actions for rule Quality Rule' }));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Open',
      'Copy id',
      'Delete rule',
    ]);
    expect(screen.getByRole('menuitem', { name: 'Delete rule' })).toHaveClass('text-destructive');
    await user.click(screen.getByRole('menuitem', { name: 'Open' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/blocks/rule/quality-rule');
  });

  it('keeps block deletion inside the secondary actions menu and confirmation', async () => {
    list.mockResolvedValue({
      blocks: [block('quality-rule', 'default', { name: 'Quality rule' })],
    });
    const user = userEvent.setup();
    renderAt('/blocks/rule');

    await screen.findByRole('link', { name: rowLink('Quality Rule') });
    await user.click(screen.getByRole('button', { name: 'Actions for rule Quality Rule' }));
    expect(screen.getByRole('menuitem', { name: 'Delete rule' })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Delete rule Quality Rule' }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: 'Delete rule' }));
    expect(await screen.findByRole('heading', { name: 'Delete rule' })).toBeInTheDocument();
  });

  it('keeps the confirmation open and says why when the delete fails', async () => {
    list.mockResolvedValue({
      blocks: [block('quality-rule', 'default', { name: 'Quality rule' })],
    });
    let fail!: (error: Error) => void;
    removeBlock.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const user = userEvent.setup();
    renderAt('/blocks/rule');

    await user.click(await screen.findByRole('button', { name: 'Actions for rule Quality Rule' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete rule' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));

    expect(await within(dialog).findByRole('button', { name: 'Deleting…' })).toBeDisabled();
    fail(new Error('Rule is referenced'));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Rule was not deleted. Rule is referenced',
    );
  });

  it('shows a retry instead of an empty state after the library fails to load', async () => {
    list
      .mockRejectedValueOnce(new Error('Service unavailable'))
      .mockResolvedValueOnce({ blocks: [block('available-agent', 'default')] });
    const user = userEvent.setup();

    renderAt('/blocks/agent');

    expect(await screen.findByText('Agents could not be loaded')).toBeInTheDocument();
    expect(screen.queryByText('No agents yet')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));

    expect(
      await screen.findByRole('link', { name: rowLink('Available Agent') }),
    ).toBeInTheDocument();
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
    await user.click(await screen.findByRole('button', { name: 'Agents in AI-DLC 2.11.0' }));
    expect(await screen.findByText('Security Reviewer')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Stages' }));

    // The stage read hasn't answered: the agent card must not linger under "Stages".
    expect(screen.queryByText('Security Reviewer')).not.toBeInTheDocument();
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
    expect(within(section).getByRole('button', { name: 'Stages in AI-DLC 2.9.0' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(section).not.toHaveTextContent('Stable');
    expect(
      await within(section).findByRole('link', { name: rowLink('Old Stage') }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back to stable' })).toBeInTheDocument();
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
    expect(section).toHaveTextContent('Used when you create a new stage');
    expect(within(section).getByRole('button', { name: 'Stages in AI-DLC 2.9.0' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(
      screen.queryByRole('button', { name: 'Create stage from this version' }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'New stage' }));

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
    await user.click(await screen.findByRole('button', { name: 'Agents in AI-DLC 2.11.0' }));
    await user.click(await screen.findByText('Security Reviewer'));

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
    await user.type(screen.getByPlaceholderText('Stage name'), 'Plain stage');
    await user.click(screen.getByRole('button', { name: 'Create stage' }));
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
    await user.type(screen.getByPlaceholderText('Stage name'), 'My stage');
    await user.click(screen.getByRole('tab', { name: 'Responsibilities' }));
    await waitFor(() =>
      expect(screen.getByRole('checkbox', { name: 'Decision Makers: Architect' })).toBeEnabled(),
    );
    await user.click(screen.getByRole('checkbox', { name: 'Decision Makers: Architect' }));
    await user.click(screen.getByRole('checkbox', { name: 'Contributors: Developer' }));
    // Switching tabs must not discard the responsibility draft.
    await user.click(screen.getByRole('tab', { name: 'Overview' }));
    await user.click(screen.getByRole('button', { name: 'Create stage' }));
    expect(await screen.findByText('Save failed')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Responsibilities' }));
    expect(screen.getByRole('checkbox', { name: 'Decision Makers: Architect' })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Create stage' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create).toHaveBeenLastCalledWith(
      'stage',
      expect.objectContaining({
        id: 'my-stage',
        name: 'My stage',
        permissions: { decisionMakerRoles: ['architect'], contributorRoles: ['developer'] },
      }),
    );
    // The editor leaves the new-stage route once the save guard settles.
    await waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent('/blocks/stage/my-stage'),
    );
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

  it('links field labels, preserves release context in tabs, and confirms a discard', async () => {
    get.mockResolvedValue(block('team-agent', 'default', { name: 'Team agent' }));
    contents.mockResolvedValue(catalog(STABLE, '2.11.0', { agent: [] }));
    const user = userEvent.setup();
    renderAt(`/blocks/agent/team-agent?libraryRelease=${encodeURIComponent(STABLE)}`);

    const nameField = await screen.findByLabelText('Name');
    expect(nameField).toHaveValue('Team agent');
    await user.clear(nameField);
    await user.type(nameField, 'Updated agent');
    await user.click(screen.getByRole('link', { name: 'Agents' }));

    expect(await screen.findByRole('alertdialog')).toHaveTextContent('Discard unsaved changes?');
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    await user.click(screen.getByRole('tab', { name: 'Configuration' }));
    expect(screen.getByTestId('location')).toHaveTextContent(
      `?libraryRelease=${encodeURIComponent(STABLE)}&tab=configuration`,
    );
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
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Current version' }),
    ).toBeInTheDocument();
    await act(async () => {
      resolveOld(detail(STABLE, 'Previous version'));
    });
    expect(screen.queryByText('Previous version')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Current version' })).toBeInTheDocument();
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
    // Release blocks read as a record (KeyValueList), not as a form: no form
    // controls anywhere on the page (B7, B2).
    const record = screen.getByText('Name').closest('dl');
    expect(record).not.toBeNull();
    expect(record).toHaveTextContent('Security reviewer');
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
    expect(document.querySelectorAll('input, textarea')).toHaveLength(0);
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

    await user.click(
      await screen.findByRole('button', { name: 'Where the pickers’ choices come from' }),
    );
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

    // Phase is a Select now; any free-text field proves the stage is still editable.
    expect(screen.getByRole('combobox', { name: 'Phase' })).toBeEnabled();
    await user.type(screen.getByLabelText('Inputs summary'), 'edited');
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
    await user.click(
      await screen.findByRole('button', { name: 'Where the pickers’ choices come from' }),
    );
    expect(await screen.findByTestId('picker-release-note')).toHaveTextContent('AI-DLC 2.11.3');
    await act(async () => {
      resolveOld(selected(STABLE, '2.11.0'));
    });
    expect(screen.getByTestId('picker-release-note')).toHaveTextContent('AI-DLC 2.11.3');
  });
});

// ── Cache-first library and editor (site-prefetch T3b) ──────────────────────

const renderRouter = (path: string) => {
  const router = createMemoryRouter(
    [
      {
        path: '*',
        element: (
          <UnsavedChangesGuard>
            <Routes>
              <Route path="/blocks/:type" element={<BlockLibrary />} />
              <Route path="/blocks/:type/:id" element={<BlockEditor />} />
            </Routes>
          </UnsavedChangesGuard>
        ),
      },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
};
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

describe('BlockLibrary and BlockEditor cache-first', () => {
  beforeEach(() => {
    stableCatalog.mockResolvedValue(null);
  });

  it('comes back to a cached library with no skeleton and no request', async () => {
    list.mockResolvedValue({ blocks: [block('team-agent', 'default', { name: 'Team agent' })] });
    get.mockResolvedValue(block('team-agent', 'default', { name: 'Team agent' }));
    const user = userEvent.setup();
    const router = renderRouter('/blocks/agent');

    await user.click(await screen.findByRole('link', { name: rowLink('Team Agent') }));
    expect(await screen.findByLabelText('Name')).toHaveValue('Team agent');
    await settle();
    const agentReads = () => list.mock.calls.filter(([type]) => type === 'agent').length;
    const before = agentReads();

    await act(async () => {
      await router.navigate(-1);
    });
    expect(screen.queryByRole('status', { name: 'Loading agents' })).toBeNull();
    expect(screen.getByRole('link', { name: rowLink('Team Agent') })).toBeInTheDocument();
    await settle();
    expect(agentReads()).toBe(before);
  });

  it('reads the body in parallel with the block when the library row says it has one', async () => {
    const listed = block('reviewer', 'default', { name: 'Reviewer', hasBody: true });
    list.mockResolvedValue({ blocks: [listed] });
    let finishBlock!: (value: unknown) => void;
    get.mockReturnValue(
      new Promise((resolve) => {
        finishBlock = resolve;
      }),
    );
    getBody.mockResolvedValue({ body: '# Review carefully' });
    const user = userEvent.setup();
    renderRouter('/blocks/agent');

    await user.click(await screen.findByRole('link', { name: rowLink('Reviewer') }));
    await waitFor(() => expect(getBody).toHaveBeenCalledTimes(1));
    expect(get).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status', { name: 'Loading agent' })).toBeInTheDocument();

    await act(async () => {
      finishBlock(listed);
    });
    expect(await screen.findByLabelText('Name')).toHaveValue('Reviewer');
    expect(getBody).toHaveBeenCalledTimes(1);
  });

  it('re-seeds a pristine form from a background refresh', async () => {
    get.mockResolvedValue(block('team-agent', 'default', { name: 'Team agent' }));
    renderRouter('/blocks/agent/team-agent');
    expect(await screen.findByLabelText('Name')).toHaveValue('Team agent');

    get.mockResolvedValue(
      block('team-agent', 'default', { name: 'Renamed elsewhere', version: 2 }),
    );
    await act(async () => {
      queryClient.invalidateQueries({ queryKey: ['blocks', 'agent'] });
    });
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue('Renamed elsewhere'));
    expect(screen.getByText('No unsaved changes')).toBeInTheDocument();
  });

  it('keeps the saved content while the reads after a save land one by one', async () => {
    const saved = block('team-agent', 'default', { name: 'Team agent', hasBody: true });
    get.mockResolvedValue(saved);
    getBody.mockResolvedValue({ body: '# Old' });
    // The service refreshes the block's reads after the write (afterWrite).
    update.mockImplementation(async () => {
      refreshAfterWrite(['blocks', 'agent']);
      return { ...saved, version: 2 };
    });
    const user = userEvent.setup();
    renderRouter('/blocks/agent/team-agent?tab=content');
    const persona = await screen.findByLabelText('Persona');
    await waitFor(() => expect(persona).toHaveValue('# Old'));

    // The block re-read answers at once; the body re-read is still on its way.
    let finishBody!: (value: unknown) => void;
    getBody.mockReturnValue(new Promise((resolve) => (finishBody = resolve)));
    get.mockResolvedValue({ ...saved, version: 2 });
    await user.clear(persona);
    await user.type(persona, '# New');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Changes saved.')).toBeInTheDocument();
    await settle();

    expect(screen.getByLabelText('Persona')).toHaveValue('# New');
    expect(screen.getByText('No unsaved changes')).toBeInTheDocument();
    await act(async () => finishBody({ body: '# New' }));
    expect(screen.getByLabelText('Persona')).toHaveValue('# New');
  });

  it('keeps a dirty draft through a background refresh', async () => {
    get.mockResolvedValue(block('team-agent', 'default', { name: 'Team agent' }));
    const user = userEvent.setup();
    renderRouter('/blocks/agent/team-agent');
    const name = await screen.findByLabelText('Name');
    await user.type(name, ' (draft)');

    get.mockResolvedValue(
      block('team-agent', 'default', { name: 'Renamed elsewhere', version: 2 }),
    );
    await act(async () => {
      queryClient.invalidateQueries({ queryKey: ['blocks', 'agent'] });
    });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await settle();
    expect(screen.getByLabelText('Name')).toHaveValue('Team agent (draft)');
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
  });
});
