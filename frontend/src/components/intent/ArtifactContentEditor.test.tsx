import { fireEvent, render, screen } from '@/test/query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntentArtifact } from '@/services/intents';
import type { useCollaborativeArtifactContent } from '@/hooks/useCollaborativeArtifactContent';

const initContent = vi.fn();
const reload = vi.fn();
const readState = vi.fn();
const saveContent = vi.fn();
let editorOptions: Parameters<typeof useCollaborativeArtifactContent>[0];

vi.mock('@/contexts/IntentContext', () => ({
  useIntent: () => ({
    projectId: 'p1',
    intentId: 'i1',
    reload,
    stageAccess: () => ({ edit: true, decide: true }),
  }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { displayName: 'Ada' } }),
}));
vi.mock('@/services/intents', () => ({
  intentsService: {
    artifactEditState: (...args: unknown[]) => readState(...args),
    updateArtifactContent: (...args: unknown[]) => saveContent(...args),
  },
}));
vi.mock('@/hooks/useCollaborativeArtifactContent', () => ({
  useCollaborativeArtifactContent: (options: typeof editorOptions) => {
    editorOptions = options;
    return {
      content: '',
      contentText: null,
      initContent,
      synced: true,
      awareness: null,
      remoteUsers: new Map(),
      flush: vi.fn(),
    };
  },
}));
vi.mock('@/components/CollaborativeTextarea', () => ({
  CollaborativeTextarea: ({
    placeholder,
    disabled,
  }: {
    placeholder: string;
    disabled: boolean;
  }) => <textarea aria-label="content" placeholder={placeholder} disabled={disabled} />,
}));

import { ArtifactContentEditor } from './ArtifactContentEditor';

const artifact: IntentArtifact = {
  id: 'design',
  artifactType: 'design',
  title: 'Design',
  createdByExecutionId: 'i1',
  createdByStageInstanceId: 'si-design',
  createdAt: '2026-01-01T00:00:00.000Z',
};

describe('ArtifactContentEditor', () => {
  beforeEach(() => {
    initContent.mockReset();
    reload.mockReset();
    readState.mockReset().mockResolvedValue({ editRevision: null, collaborationEpoch: null });
    saveContent.mockReset().mockResolvedValue({});
  });

  it('uses the selected lane for collaboration, edit-state reads and saves', async () => {
    const { rerender } = render(
      <ArtifactContentEditor
        artifact={{
          ...artifact,
          contentKey: 'alpha-key',
          collaborationKey: 'alpha-key',
          content: '# Alpha',
        }}
        onDone={vi.fn()}
      />,
    );
    expect(editorOptions.artifactId).toBe('alpha-key');
    rerender(
      <ArtifactContentEditor
        artifact={{
          ...artifact,
          contentKey: 'beta-key',
          collaborationKey: 'beta-key',
          content: '# Beta',
        }}
        onDone={vi.fn()}
      />,
    );
    expect(editorOptions.artifactId).toBe('beta-key');
    await editorOptions.readSaveVersion!();
    await editorOptions.onAutoSave!('# Edited beta', null);
    expect(readState).toHaveBeenCalledWith('p1', 'i1', 'beta-key');
    expect(saveContent).toHaveBeenCalledWith('p1', 'i1', 'beta-key', '# Edited beta', null, null);
    expect(initContent).toHaveBeenLastCalledWith('# Beta');
  });

  it('keeps the authored-id room while using the logical address for API requests', async () => {
    render(
      <ArtifactContentEditor
        artifact={{
          ...artifact,
          contentKey: 'logical-key',
          collaborationKey: artifact.id,
          content: '# Design',
        }}
        onDone={vi.fn()}
      />,
    );
    expect(editorOptions.artifactId).toBe(artifact.id);
    await editorOptions.readSaveVersion!();
    await editorOptions.onAutoSave!('# Updated', null);
    expect(readState).toHaveBeenCalledWith('p1', 'i1', 'logical-key');
    expect(saveContent).toHaveBeenCalledWith('p1', 'i1', 'logical-key', '# Updated', null, null);
  });

  it('waits for the artifact body before seeding the shared document', () => {
    const { rerender } = render(<ArtifactContentEditor artifact={artifact} onDone={vi.fn()} />);
    expect(initContent).not.toHaveBeenCalled();
    expect(screen.getByLabelText('content')).toBeDisabled();
    expect(screen.getByLabelText('content')).toHaveAttribute('placeholder', 'Loading…');

    rerender(
      <ArtifactContentEditor artifact={{ ...artifact, content: '# Design' }} onDone={vi.fn()} />,
    );
    expect(initContent).toHaveBeenCalledExactlyOnceWith('# Design');
    expect(screen.getByLabelText('content')).toBeEnabled();
  });

  it('never seeds or saves a body that is too large to load', () => {
    render(
      <ArtifactContentEditor
        artifact={{ ...artifact, content: null, contentUnavailable: 'too_large' }}
        onDone={vi.fn()}
      />,
    );
    expect(initContent).not.toHaveBeenCalled();
    expect(screen.getByLabelText('content')).toBeDisabled();
    expect(screen.getByRole('button', { name: /Done/ })).toBeDisabled();
    expect(screen.getByText(/too large to load here/)).toBeInTheDocument();
  });

  it('offers a retry when the body failed to load', () => {
    render(
      <ArtifactContentEditor
        artifact={{ ...artifact, content: null, contentUnavailable: 'error' }}
        onDone={vi.fn()}
      />,
    );
    expect(initContent).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Done/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(reload).toHaveBeenCalledOnce();
  });
});
