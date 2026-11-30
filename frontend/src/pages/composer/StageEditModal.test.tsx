// The composer's stage modal: a stage's content comes from where the composer
// resolved it (a release catalog or the live library).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { ComponentProps } from 'react';

const get = vi.fn();
const update = vi.fn();
const releaseBlock = vi.fn();
const loadOptions = vi.fn();

vi.mock('@/services/blocks', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/blocks')>();
  return {
    ...original,
    blocksService: {
      get: (...a: unknown[]) => get(...a),
      update: (...a: unknown[]) => update(...a),
    },
  };
});
vi.mock('@/services/aidlcReleases', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/aidlcReleases')>();
  return {
    ...original,
    aidlcReleasesService: { block: (...a: unknown[]) => releaseBlock(...a) },
  };
});
vi.mock('@/components/blocks/stageReferenceOptions', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@/components/blocks/stageReferenceOptions')>();
  return { ...original, loadStageReferenceOptions: (...a: unknown[]) => loadOptions(...a) };
});

import { StageEditModal } from './StageEditModal';

const RELEASE = 'aidlc:2.11.0';

const stageBlock = (over: Record<string, unknown> = {}) => ({
  id: 'requirements',
  blockId: 'requirements',
  blockType: 'stage',
  tenantId: 'default',
  name: 'Requirements',
  version: 1,
  readOnly: false,
  hasBody: false,
  bodyBytes: 0,
  hasScript: false,
  scriptBytes: 0,
  createdAt: '',
  updatedAt: '',
  phase: 'inception',
  ...over,
});

const renderModal = (
  props: {
    stageReleaseId?: string | null;
    libraryReleaseId?: string | null;
    onSaved?: () => void;
    responsibilities?: ComponentProps<typeof StageEditModal>['responsibilities'];
  } = {},
) => {
  const onClose = vi.fn();
  const onSaved = props.onSaved ?? vi.fn();
  render(
    <MemoryRouter>
      <StageEditModal
        stageId="requirements"
        stageReleaseId={props.stageReleaseId ?? null}
        libraryReleaseId={props.libraryReleaseId === undefined ? RELEASE : props.libraryReleaseId}
        onClose={onClose}
        onSaved={onSaved}
        responsibilities={props.responsibilities}
      />
    </MemoryRouter>,
  );
  return { onClose, onSaved };
};

beforeEach(() => {
  get.mockReset();
  update.mockReset();
  releaseBlock.mockReset();
  loadOptions.mockReset().mockResolvedValue({ options: {}, release: null });
  // Radix Select uses browser APIs that jsdom does not implement.
  window.HTMLElement.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
  window.HTMLElement.prototype.setPointerCapture = vi.fn();
  window.HTMLElement.prototype.releasePointerCapture = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});

// The phase is a select over the standard phases (plus a custom current one).
const choosePhase = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  const phase = await screen.findByRole('combobox', { name: 'Phase' });
  await waitFor(() => expect(phase).toBeEnabled());
  await user.click(phase);
  await user.click(screen.getByRole('option', { name }));
};

describe('StageEditModal stage provenance', () => {
  it('saves only the placement when its responsibilities are the only change', async () => {
    const blockPermissions = { decisionMakerRoles: ['developer'], contributorRoles: [] };
    get.mockResolvedValue(stageBlock({ permissions: blockPermissions }));
    update.mockResolvedValue({});
    const saveResponsibilities = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    const { onSaved } = renderModal({
      responsibilities: {
        permissions: { decisionMakerRoles: ['architect'], contributorRoles: [] },
        roles: [{ id: 'architect', name: 'Architect' }],
        readOnly: false,
        onSave: saveResponsibilities,
      },
    });
    // Nothing changed yet, so there is nothing to save.
    expect(await screen.findByRole('button', { name: 'Save' })).toBeDisabled();
    await user.click(screen.getByRole('tab', { name: 'Responsibilities' }));
    expect(screen.getByRole('checkbox', { name: 'Decision Makers: Architect' })).toBeChecked();
    for (const checkbox of screen.getAllByRole('checkbox')) expect(checkbox).toBeEnabled();
    await user.click(screen.getByRole('checkbox', { name: 'Contributors: Architect' }));
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const permissions = { decisionMakerRoles: ['architect'], contributorRoles: ['architect'] };
    // A new block version would be shared by every workflow and could replace
    // another author's edit, so an unchanged block is not saved.
    expect(update).not.toHaveBeenCalled();
    expect(saveResponsibilities).toHaveBeenCalledWith(permissions);
  });

  it('retries only the placement after the block saved and the placement failed', async () => {
    get.mockResolvedValue(stageBlock({ phase: 'mine' }));
    update.mockResolvedValue({});
    const saveResponsibilities = vi
      .fn()
      .mockRejectedValueOnce(new Error('Placement failed'))
      .mockResolvedValue(undefined);
    const user = userEvent.setup();
    const { onSaved } = renderModal({
      responsibilities: {
        permissions: null,
        roles: [{ id: 'architect', name: 'Architect' }],
        readOnly: false,
        onSave: saveResponsibilities,
      },
    });
    await choosePhase(user, 'Construction');
    await user.click(screen.getByRole('tab', { name: 'Responsibilities' }));
    await user.click(screen.getByRole('checkbox', { name: 'Decision Makers: Architect' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Placement failed')).toBeInTheDocument();
    expect(update).toHaveBeenCalledTimes(1);

    // The block already holds the new phase: a retry saves only the placement.
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(update).toHaveBeenCalledTimes(1);
    expect(saveResponsibilities).toHaveBeenCalledTimes(2);
  });

  it('saves a block correction made after the placement save failed', async () => {
    // Loaded as Inception: going back to it after the block saved Construction
    // is a change from what the block now holds, not from what was loaded.
    get.mockResolvedValue(stageBlock({ phase: 'inception' }));
    update.mockResolvedValue({});
    const saveResponsibilities = vi
      .fn()
      .mockRejectedValueOnce(new Error('Placement failed'))
      .mockResolvedValue(undefined);
    const user = userEvent.setup();
    const { onSaved } = renderModal({
      responsibilities: {
        permissions: null,
        roles: [{ id: 'architect', name: 'Architect' }],
        readOnly: false,
        onSave: saveResponsibilities,
      },
    });
    await choosePhase(user, 'Construction');
    await user.click(screen.getByRole('tab', { name: 'Responsibilities' }));
    await user.click(screen.getByRole('checkbox', { name: 'Decision Makers: Architect' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Placement failed')).toBeInTheDocument();

    // A correction is a change from what the block now holds.
    await user.click(screen.getByRole('tab', { name: 'Phase & agents' }));
    await choosePhase(user, 'Inception');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith(
      'stage',
      'requirements',
      expect.objectContaining({ phase: 'inception' }),
    );
  });

  it('saves the block and the placement when both change', async () => {
    get.mockResolvedValue(stageBlock({ phase: 'mine' }));
    update.mockResolvedValue({});
    const saveResponsibilities = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    const { onSaved } = renderModal({
      responsibilities: {
        permissions: null,
        roles: [{ id: 'architect', name: 'Architect' }],
        readOnly: false,
        onSave: saveResponsibilities,
      },
    });
    await choosePhase(user, 'Construction');
    await user.click(screen.getByRole('tab', { name: 'Responsibilities' }));
    await user.click(screen.getByRole('checkbox', { name: 'Decision Makers: Architect' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(update).toHaveBeenCalledWith(
      'stage',
      'requirements',
      expect.objectContaining({ phase: 'construction' }),
    );
    expect(saveResponsibilities).toHaveBeenCalledWith({
      decisionMakerRoles: ['architect'],
      contributorRoles: [],
    });
  });

  it('keeps placement responsibilities locked in a read-only workflow while saving other block fields', async () => {
    const blockPermissions = { decisionMakerRoles: ['developer'], contributorRoles: [] };
    get.mockResolvedValue(stageBlock({ permissions: blockPermissions }));
    update.mockResolvedValue({});
    const saveResponsibilities = vi
      .fn()
      .mockRejectedValue(new Error('SYSTEM workflows are read-only'));
    const user = userEvent.setup();
    const { onSaved } = renderModal({
      responsibilities: {
        permissions: { decisionMakerRoles: ['architect'], contributorRoles: [] },
        roles: [{ id: 'architect', name: 'Architect' }],
        readOnly: true,
        onSave: saveResponsibilities,
      },
    });
    await choosePhase(user, 'Construction');
    await user.click(screen.getByRole('tab', { name: 'Responsibilities' }));
    const checkbox = screen.getByRole('checkbox', { name: 'Contributors: Architect' });
    expect(checkbox).toBeDisabled();
    await user.click(checkbox);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(saveResponsibilities).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(
      'stage',
      'requirements',
      expect.objectContaining({ phase: 'construction', permissions: blockPermissions }),
    );
  });

  it('shows the release copy of a release-origin stage, not a live stage with the same id', async () => {
    get.mockResolvedValue(stageBlock({ name: 'Live requirements', phase: 'live-phase' }));
    releaseBlock.mockResolvedValue({
      block: stageBlock({
        tenantId: 'SYSTEM',
        readOnly: true,
        name: 'Release requirements',
        phase: 'release-phase',
        source: 'release',
        releaseId: RELEASE,
      }),
      body: '',
      script: '',
    });
    renderModal({ stageReleaseId: RELEASE });

    expect(await screen.findByText('Release Phase')).toBeInTheDocument();
    expect(releaseBlock).toHaveBeenCalledWith(RELEASE, 'stage', 'requirements');
    expect(get).not.toHaveBeenCalled();
    expect(screen.getByText('Release requirements')).toBeInTheDocument();
    // Read-only means a readable list, not a form of disabled fields.
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(document.querySelectorAll('input:disabled, textarea:disabled')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('describes a read-only stage in plain words instead of chips', async () => {
    releaseBlock.mockResolvedValue({
      block: stageBlock({
        tenantId: 'SYSTEM',
        readOnly: true,
        name: 'Intent Capture',
        description: 'Turn the request into an intent statement.',
        phase: 'ideation',
        leadAgent: 'aidlc-product-agent',
        supportAgents: ['aidlc-architect-agent'],
        mode: 'inline',
        execution: 'ALWAYS',
        forEach: null,
        consumes: [],
        produces: ['intent-statement', 'stakeholder-map', 'intent-capture-questions'],
        requires: ['workspace-detection'],
        humanValidation: 'required',
        source: 'release',
        releaseId: RELEASE,
      }),
      body: '',
      script: '',
    });
    renderModal({ stageReleaseId: RELEASE });

    const dialog = await screen.findByRole('dialog');
    await screen.findByText('Ideation');
    expect(dialog).toHaveTextContent('Turn the request into an intent statement.');
    expect(screen.getByText('Lead agent').nextElementSibling).toHaveTextContent(
      'AI-DLC Product Agent',
    );
    expect(screen.getByText('Human approval').nextElementSibling).toHaveTextContent(
      'Required for every run',
    );
    expect(screen.getByText('Runs as').nextElementSibling).toHaveTextContent(
      'Inline, once per intent',
    );
    expect(screen.getByText('Artifacts consumed').nextElementSibling).toHaveTextContent('None');
    expect(screen.getByText('Artifacts produced').nextElementSibling).toHaveTextContent(
      'Intent Statement, Stakeholder Map, Intent Capture Questions',
    );
    // The same summary as the editor's: a system stage keeps its dependencies.
    expect(screen.getByText('Dependency stages').nextElementSibling).toHaveTextContent(
      'Workspace Detection',
    );
    expect(dialog).not.toHaveTextContent('human-gated');
    expect(dialog).not.toHaveTextContent('aidlc-product-agent');
    expect(dialog).not.toHaveTextContent('0 in / 3 out');
    expect(screen.getByRole('button', { name: 'Customize in Block Library' })).toBeInTheDocument();
    expect(screen.getByText('Release', { selector: 'span' })).toBeInTheDocument();
  });

  it('loads a release-only stage from the release', async () => {
    get.mockRejectedValue(new Error('Not found'));
    releaseBlock.mockResolvedValue({
      block: stageBlock({
        tenantId: 'SYSTEM',
        readOnly: true,
        source: 'release',
        releaseId: RELEASE,
      }),
      body: '',
      script: '',
    });
    renderModal({ stageReleaseId: RELEASE });

    expect(await screen.findByText('Inception')).toBeInTheDocument();
    expect(screen.queryByText('Not found')).not.toBeInTheDocument();
  });

  it('keeps a user override live and editable', async () => {
    get.mockResolvedValue(stageBlock({ name: 'My requirements', phase: 'mine' }));
    update.mockResolvedValue({});
    const user = userEvent.setup();
    const { onSaved } = renderModal({ stageReleaseId: null });

    const phase = await screen.findByRole('combobox', { name: 'Phase' });
    expect(phase).toHaveTextContent('Mine');
    expect(releaseBlock).not.toHaveBeenCalled();
    await waitFor(() => expect(phase).toBeEnabled());
    // Nothing changed yet, so there is nothing to save.
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(screen.getByText('No changes yet')).toBeInTheDocument();
    await user.click(phase);
    await user.click(screen.getByRole('option', { name: 'Construction' }));
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(update).toHaveBeenCalledWith(
      'stage',
      'requirements',
      expect.objectContaining({ phase: 'construction' }),
    );
  });

  it('opens an editable stage on its form, without a summary repeating it', async () => {
    get.mockResolvedValue(stageBlock({ phase: 'inception', humanValidation: 'required' }));
    renderModal({ stageReleaseId: null });

    await screen.findByRole('combobox', { name: 'Phase' });
    expect(screen.queryByRole('button', { name: 'Summary' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Human approval required/)).not.toBeInTheDocument();
  });
});

// A failed save is recoverable: the member keeps what they typed and can retry.
// Only a stage or reference catalog that could not be loaded blocks editing.
describe('StageEditModal save failure', () => {
  it('keeps the form editable and retries after a failed save', async () => {
    get.mockResolvedValue(stageBlock({ phase: 'mine' }));
    update.mockRejectedValueOnce(new Error('Conflict')).mockResolvedValueOnce({});
    const user = userEvent.setup();
    const { onSaved } = renderModal({ stageReleaseId: null });

    const inputs = await screen.findByLabelText('Inputs summary');
    await waitFor(() => expect(inputs).toBeEnabled());
    await user.clear(inputs);
    await user.type(inputs, 'edited');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Conflict')).toBeInTheDocument();
    expect(inputs).toHaveValue('edited');
    expect(inputs).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(update).toHaveBeenLastCalledWith(
      'stage',
      'requirements',
      expect.objectContaining({ inputs: 'edited' }),
    );
  });
});

// Without a selected version the pickers are a convenience: a failed load
// leaves them empty and typed ids still save, as before versions existed.
describe('StageEditModal reference lists', () => {
  it('keeps editing and saving open when the lists fail without a selected version', async () => {
    get.mockResolvedValue(stageBlock({ phase: 'mine' }));
    update.mockResolvedValue({});
    loadOptions.mockRejectedValue(new Error('Network error'));
    const user = userEvent.setup();
    const { onSaved } = renderModal({ stageReleaseId: null, libraryReleaseId: null });

    const inputs = await screen.findByLabelText('Inputs summary');
    await waitFor(() => expect(inputs).toBeEnabled());
    await user.type(inputs, '2');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it('still blocks saving when the selected version cannot be loaded', async () => {
    get.mockResolvedValue(stageBlock({ phase: 'mine' }));
    loadOptions.mockRejectedValue(new Error('Network error'));
    renderModal({ stageReleaseId: null });

    expect(
      await screen.findByText(/The selected AI-DLC version could not be loaded/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });
});
