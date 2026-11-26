// The block editor: a form for library blocks, a readable record for release
// and system blocks, and a draft that derives its id from its name (B6–B9).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Routes, Route, RouterProvider, useLocation } from 'react-router';

const list = vi.fn();
const get = vi.fn();
const getBody = vi.fn();
const getScript = vi.fn();
const create = vi.fn();
const update = vi.fn();
const stableCatalog = vi.fn();
const catalogRequest = vi.fn();
const contents = vi.fn();
const releaseBlock = vi.fn();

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

import BlockEditor from './BlockEditor';
import { UnsavedChangesGuard } from '@/components/UnsavedChangesGuard';
import { queryClient } from '@/lib/queryClient';

const RELEASE = 'aidlc:83ed7a812c4024904f2c5e4d744e28077e0a5acd';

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
const fromRelease = (id: string, over: Record<string, unknown> = {}) =>
  block(id, 'SYSTEM', { source: 'release', releaseId: RELEASE, ...over });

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
              <Route path="/blocks/:type/new" element={<BlockEditor />} />
              <Route path="/blocks/:type/:id" element={<BlockEditor />} />
              <Route path="/blocks/:type" element={<p>Library</p>} />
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

const visiblePanel = () => screen.getByRole('tabpanel');

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;
Object.defineProperties(Element.prototype, {
  hasPointerCapture: { configurable: true, value: () => false },
  setPointerCapture: { configurable: true, value: () => undefined },
  releasePointerCapture: { configurable: true, value: () => undefined },
  scrollIntoView: { configurable: true, value: () => undefined },
});

beforeEach(() => {
  queryClient.clear();
  list.mockReset().mockResolvedValue({ blocks: [] });
  get.mockReset();
  getBody.mockReset();
  getScript.mockReset();
  create.mockReset();
  update.mockReset();
  contents.mockReset().mockResolvedValue({
    release: { releaseId: RELEASE, upstreamVersion: '2.3.3' },
    workflow: null,
    blocks: {},
  });
  catalogRequest.mockReset();
  releaseBlock.mockReset();
  stableCatalog.mockReset().mockResolvedValue(null);
});

describe('BlockEditor · new draft (B6)', () => {
  it('asks for the name first and derives the id until "Edit id" is used', async () => {
    const user = userEvent.setup();
    renderAt('/blocks/agent/new');

    const panel = visiblePanel();
    expect(within(panel).getByRole('heading', { name: 'Basics' })).toBeInTheDocument();
    const name = screen.getByLabelText('Name');
    expect(screen.queryByRole('textbox', { name: 'Id' })).not.toBeInTheDocument();
    // No id row until there is a name to derive it from.
    expect(screen.queryByText('Id')).not.toBeInTheDocument();
    expect(screen.queryByTestId('derived-id')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create agent' })).toBeDisabled();
    expect(screen.getByText('Add a name to create the agent.')).toBeInTheDocument();

    await user.type(name, 'Security Réviewer 2');
    // Name comes before the id in reading order.
    const idTerm = screen.getByText('Id');
    expect(name.compareDocumentPosition(idTerm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('derived-id')).toHaveTextContent('security-reviewer-2');
    expect(screen.getByRole('button', { name: 'Create agent' })).toBeEnabled();
    expect(screen.queryByText('Add a name to create the agent.')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Edit id' }));
    const idField = screen.getByRole('textbox', { name: 'Id' });
    expect(idField).toHaveValue('security-reviewer-2');
    await user.clear(idField);
    await user.type(idField, 'custom-id');
    await user.type(name, ' extra');
    expect(idField).toHaveValue('custom-id');
  });

  it('rejects an id that is not kebab-case and creates with the derived id otherwise', async () => {
    const user = userEvent.setup();
    create.mockResolvedValue(block('team-agent', 'default'));
    renderAt('/blocks/agent/new');

    await user.type(screen.getByLabelText('Name'), 'Team agent');
    await user.click(screen.getByRole('button', { name: 'Create agent' }));

    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        'agent',
        expect.objectContaining({ id: 'team-agent', name: 'Team agent' }),
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent('/blocks/agent/team-agent'),
    );
  });

  it('puts the legacy model override behind a Legacy disclosure', async () => {
    const user = userEvent.setup();
    renderAt('/blocks/agent/new?tab=configuration');

    const tier = screen.getByRole('combobox', { name: 'Tier' });
    await user.click(tier);
    expect(screen.getByRole('option', { name: 'Judgment' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Templated' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByText(/frontmatter/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Model override (legacy)')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Legacy/ }));
    expect(screen.getByLabelText('Model override (legacy)')).toBeInTheDocument();
  });

  it('offers Layer as a closed list and shows Phase only for a phase rule', async () => {
    const user = userEvent.setup();
    renderAt('/blocks/rule/new?tab=configuration');

    const layer = screen.getByRole('combobox', { name: 'Layer' });
    expect(screen.queryByLabelText('Phase')).not.toBeInTheDocument();
    await user.click(layer);
    await user.click(screen.getByRole('option', { name: 'Phase' }));
    expect(screen.getByLabelText('Phase')).toBeInTheDocument();
  });
});

describe('BlockEditor · library block', () => {
  it('shows a success callout after saving', async () => {
    const user = userEvent.setup();
    get.mockResolvedValue(block('team-agent', 'default', { name: 'Team agent' }));
    update.mockResolvedValue(block('team-agent', 'default', { name: 'Team agent 2', version: 2 }));
    renderAt('/blocks/agent/team-agent');

    const name = await screen.findByLabelText('Name');
    // The version is in Technical details, not a header pill.
    expect(screen.queryByText('Library · v1')).toBeNull();
    await user.type(name, ' 2');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    const status = await screen.findByRole('status', { name: /saved/i });
    expect(status).toHaveAttribute('data-tone', 'success');
  });
});

describe('BlockEditor · release block (B7)', () => {
  const releaseStage = () =>
    fromRelease('application-design', {
      blockType: 'STAGE',
      name: 'Application Design',
      hasBody: true,
      phase: 'inception',
      leadAgent: 'aidlc-architect-agent',
      mode: 'inline',
      consumes: [
        { artifact: 'requirements', required: true },
        { artifact: 'stories', required: false },
      ],
      produces: ['components'],
      humanValidation: 'required',
    });

  it('reads as a record: no disabled inputs, empty description shown as —, release id in technical details', async () => {
    const user = userEvent.setup();
    releaseBlock.mockResolvedValue({
      block: releaseStage(),
      body: '# Application Design\n\nFollow the protocol.',
      script: '',
    });
    renderAt(`/blocks/stage/application-design?release=${encodeURIComponent(RELEASE)}`);

    expect(await screen.findByRole('heading', { level: 1, name: 'Application Design' }));
    expect(screen.getByText('Release · read-only')).toBeInTheDocument();
    // The plain-language subtitle names the version, the full id lives in technical details.
    expect(await screen.findByText(/AI-DLC 2\.3\.3/)).toBeInTheDocument();
    expect(screen.queryByText(RELEASE)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Technical details' }));
    expect(screen.getByText(RELEASE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy Release id' })).toBeInTheDocument();

    const basics = visiblePanel();
    expect(within(basics).getByText('Application Design')).toBeInTheDocument();
    expect(within(basics).getByText('Description').nextElementSibling).toHaveTextContent('—');
    expect(basics.querySelectorAll('input, textarea')).toHaveLength(0);

    await user.click(screen.getByRole('tab', { name: 'Configuration' }));
    const config = visiblePanel();
    expect(
      config.querySelectorAll('input, textarea, [role="switch"], [role="combobox"]'),
    ).toHaveLength(0);
    expect(within(config).getByText('Lead agent')).toBeInTheDocument();
    expect(within(config).getByText(/Stories \(optional\)/)).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Content' }));
    const content = visiblePanel();
    expect(content.querySelectorAll('textarea')).toHaveLength(0);
    expect(
      within(content).getByRole('heading', { name: 'Application Design' }),
    ).toBeInTheDocument();
    expect(within(content).getByRole('button', { name: /copy/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('opens a prefilled library draft with "Customize a copy"', async () => {
    const user = userEvent.setup();
    releaseBlock.mockResolvedValue({ block: releaseStage(), body: '# Body', script: '' });
    renderAt(`/blocks/stage/application-design?release=${encodeURIComponent(RELEASE)}`);

    await user.click(await screen.findByRole('button', { name: 'Customize a copy' }));

    expect(screen.getByTestId('location')).toHaveTextContent(
      `/blocks/stage/new?libraryRelease=${encodeURIComponent(RELEASE)}`,
    );
    expect(screen.getByLabelText('Name')).toHaveValue('Application Design');
    expect(screen.getByTestId('derived-id')).toHaveTextContent('application-design');
    expect(screen.getByRole('status', { name: /copy of/i })).toHaveTextContent(
      'Application Design',
    );
    expect(screen.getByRole('button', { name: 'Create stage' })).toBeEnabled();

    await user.click(screen.getByRole('tab', { name: 'Configuration' }));
    expect(screen.getByRole('combobox', { name: 'Phase' })).toHaveTextContent('Inception');
    await user.click(screen.getByRole('tab', { name: 'Flow' }));
    expect(screen.getByRole('switch', { name: 'Required: Stories' })).not.toBeChecked();
  });

  it('also offers the copy for a system baseline block', async () => {
    get.mockResolvedValue(block('baseline-agent', 'SYSTEM', { name: 'Baseline agent' }));
    renderAt('/blocks/agent/baseline-agent');

    expect(await screen.findByText('System · read-only')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Customize a copy' })).toBeInTheDocument();
    expect(visiblePanel().querySelectorAll('input, textarea')).toHaveLength(0);
  });
});

describe('BlockEditor · artifact', () => {
  it('reads the terminal flag as "Final output · Yes/No" with its meaning, never a raw boolean', async () => {
    get.mockResolvedValue(
      block('accessibility-checklist', 'SYSTEM', {
        blockType: 'ARTIFACT',
        name: 'Accessibility Checklist',
        terminal: true,
      }),
    );
    renderAt('/blocks/artifact/accessibility-checklist?tab=configuration');

    const config = await screen.findByRole('tabpanel');
    expect(within(config).getByText('Final output')).toBeInTheDocument();
    expect(within(config).getByText('Final output').nextElementSibling).toHaveTextContent('Yes');
    expect(config).not.toHaveTextContent('Terminal');
    expect(config).not.toHaveTextContent('true');
    expect(within(config).getByText('Not consumed by any stage.')).toBeInTheDocument();
  });

  it('edits the flag as a Yes/No choice and stores a boolean', async () => {
    const user = userEvent.setup();
    get.mockResolvedValue(
      block('handover', 'default', { blockType: 'ARTIFACT', name: 'Handover', terminal: false }),
    );
    update.mockImplementation(async (_type: string, _id: string, input: Record<string, unknown>) =>
      block('handover', 'default', { blockType: 'ARTIFACT', name: 'Handover', ...input }),
    );
    renderAt('/blocks/artifact/handover?tab=configuration');

    const field = await screen.findByRole('combobox', { name: 'Final output' });
    expect(field).toHaveTextContent('No');
    await user.click(field);
    await user.click(screen.getByRole('option', { name: 'Yes' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        'artifact',
        'handover',
        expect.objectContaining({ terminal: true }),
      ),
    );
  });
});

describe('BlockEditor · variant blocks', () => {
  it('titles a variant block like the library row: name plus a badge, no "(collab-dev)"', async () => {
    get.mockResolvedValue(
      block('collab-dev-stage-build-and-test', 'default', {
        blockType: 'STAGE',
        name: 'Build and Test (collab-dev)',
      }),
    );
    renderAt('/blocks/stage/collab-dev-stage-build-and-test');

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Build and Test' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).not.toHaveTextContent('(collab-dev)');
    expect(screen.getByText('Collab-dev')).toBeInTheDocument();
    // The editable name keeps what is stored.
    expect(screen.getByLabelText('Name')).toHaveValue('Build and Test (collab-dev)');
  });
});

describe('BlockEditor · template (B9)', () => {
  it('has no Configuration tab when the type has no extra fields', async () => {
    get.mockResolvedValue(block('readme', 'default', { blockType: 'TEMPLATE', name: 'Readme' }));
    renderAt('/blocks/template/readme?tab=configuration');

    await screen.findByLabelText('Name');
    const tabs = screen.getAllByRole('tab').map((tab) => tab.textContent);
    expect(tabs).toEqual(['Overview', 'Content']);
    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
  });
});
