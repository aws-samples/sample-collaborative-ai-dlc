// The composer's stage modal: a stage's content comes from where the composer
// resolved it (a release catalog or the live library).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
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
});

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
    expect(await screen.findByRole('button', { name: 'Save' })).toBeEnabled();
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
    const phase = await screen.findByPlaceholderText('ideation');
    await waitFor(() => expect(phase).toBeEnabled());
    await user.clear(phase);
    await user.type(phase, 'construction');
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
    const phase = await screen.findByPlaceholderText('ideation');
    await waitFor(() => expect(phase).toBeEnabled());
    await user.clear(phase);
    await user.type(phase, 'construction');
    await user.click(screen.getByRole('tab', { name: 'Responsibilities' }));
    await user.click(screen.getByRole('checkbox', { name: 'Decision Makers: Architect' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Placement failed')).toBeInTheDocument();

    // Restoring the original phase is a change from what the block now holds.
    await user.click(screen.getByRole('tab', { name: 'Overview' }));
    const restored = screen.getByPlaceholderText('ideation');
    await user.clear(restored);
    await user.type(restored, 'mine');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith(
      'stage',
      'requirements',
      expect.objectContaining({ phase: 'mine' }),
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
    const phase = await screen.findByPlaceholderText('ideation');
    await waitFor(() => expect(phase).toBeEnabled());
    await user.clear(phase);
    await user.type(phase, 'construction');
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
    const phase = await screen.findByPlaceholderText('ideation');
    await user.clear(phase);
    await user.type(phase, 'construction');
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

    expect(await screen.findByPlaceholderText('ideation')).toHaveValue('release-phase');
    expect(releaseBlock).toHaveBeenCalledWith(RELEASE, 'stage', 'requirements');
    expect(get).not.toHaveBeenCalled();
    expect(screen.getByText('Release requirements')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('ideation')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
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

    expect(await screen.findByPlaceholderText('ideation')).toHaveValue('inception');
    expect(screen.queryByText('Not found')).not.toBeInTheDocument();
  });

  it('keeps a user override live and editable', async () => {
    get.mockResolvedValue(stageBlock({ name: 'My requirements', phase: 'mine' }));
    update.mockResolvedValue({});
    const user = userEvent.setup();
    const { onSaved } = renderModal({ stageReleaseId: null });

    const phase = await screen.findByPlaceholderText('ideation');
    expect(phase).toHaveValue('mine');
    expect(releaseBlock).not.toHaveBeenCalled();
    await waitFor(() => expect(phase).toBeEnabled());
    await user.clear(phase);
    await user.type(phase, 'mine too');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(update).toHaveBeenCalledWith(
      'stage',
      'requirements',
      expect.objectContaining({ phase: 'mine too' }),
    );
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

    const phase = await screen.findByPlaceholderText('ideation');
    await waitFor(() => expect(phase).toBeEnabled());
    await user.clear(phase);
    await user.type(phase, 'edited');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Conflict')).toBeInTheDocument();
    expect(phase).toHaveValue('edited');
    expect(phase).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(update).toHaveBeenLastCalledWith(
      'stage',
      'requirements',
      expect.objectContaining({ phase: 'edited' }),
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

    const phase = await screen.findByPlaceholderText('ideation');
    await waitFor(() => expect(phase).toBeEnabled());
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

it('keeps a user stage read-only when platform catalog authoring is unavailable', async () => {
  get.mockResolvedValue(stageBlock({ authoringSupported: false }));
  renderModal();
  expect(await screen.findByRole('status')).toHaveTextContent('Catalog authoring is not supported');
  const save = screen.getByRole('button', { name: 'Save' });
  expect(save).toBeDisabled();
  expect(screen.queryByText('SYSTEM')).not.toBeInTheDocument();
  await userEvent.click(save);
  expect(update).not.toHaveBeenCalled();
});
