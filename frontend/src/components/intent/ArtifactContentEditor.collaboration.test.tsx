import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { useCollaborativeArtifactContent } from '@/hooks/useCollaborativeArtifactContent';
import { ArtifactContentEditor } from './ArtifactContentEditor';
import type { IntentArtifact } from '@/services/intents';

const rooms = new Map<string, Y.Doc>();
let persisted = 'Initial';
let revision = 0;
const epoch = '00000000-0000-4000-8000-000000000001';
const saveContent = vi.fn(
  async (
    _project: string,
    _intent: string,
    _reference: string,
    value: string,
    _epoch: string | null,
    expected: string | null,
  ) => {
    expect(expected).toBe(String(revision));
    persisted = value;
    revision++;
  },
);

vi.mock('@/contexts/IntentContext', () => ({
  useIntent: () => ({
    projectId: 'p1',
    intentId: 'i1',
    reload: async () => {},
    stageAccess: () => ({ decide: true }),
  }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { displayName: 'New tab' } }),
}));
vi.mock('@/services/intents', () => ({
  intentsService: {
    artifactEditState: async () => ({ editRevision: String(revision), collaborationEpoch: epoch }),
    updateArtifactContent: (...args: Parameters<typeof saveContent>) => saveContent(...args),
  },
}));
// Real Yjs state and artifact hook, with an in-memory transport keyed by room.
// Only scheduling is replaced: tests explicitly flush the business projection.
vi.mock('@/hooks/useYjsDocument', () => ({
  useYjsDocument: (docId: string) => {
    if (!rooms.has(docId)) rooms.set(docId, new Y.Doc());
    return {
      doc: rooms.get(docId),
      synced: true,
      documentReadOnly: false,
      awareness: null,
      remoteUsers: new Map(),
      localRevision: 0,
      flushDocument: async () => {},
      beforeDisconnect: () => () => {},
    };
  },
}));
vi.mock('@/hooks/useAutoSave', () => ({
  useAutoSave: (_read: unknown, save: () => Promise<unknown>) => ({ flush: save }),
}));
vi.mock('@/components/CollaborativeTextarea', () => ({
  CollaborativeTextarea: ({ yText, value }: { yText: Y.Text; value: string }) => (
    <textarea
      aria-label="content"
      value={value}
      onChange={(event) => {
        yText.doc!.transact(() => {
          yText.delete(0, yText.length);
          yText.insert(0, event.target.value);
        });
      }}
    />
  ),
}));

afterEach(() => {
  for (const doc of rooms.values()) doc.destroy();
  rooms.clear();
  saveContent.mockClear();
  persisted = 'Initial';
  revision = 0;
});

it('preserves edits between an old tab and a refreshed tab through both autosave paths', async () => {
  const artifact: IntentArtifact = {
    id: 'design',
    contentKey: 'logical-design',
    collaborationKey: 'design',
    collaborationEpoch: epoch,
    content: 'Initial',
    title: 'Design',
    artifactType: 'design',
    createdByExecutionId: 'i1',
    createdByStageInstanceId: 'si-design',
    createdAt: null,
  };
  // The pre-rollout client always used the authored id as its room component.
  const oldTab = renderHook(() =>
    useCollaborativeArtifactContent({
      projectId: 'p1',
      intentId: 'i1',
      artifactId: artifact.id,
      collaborationEpoch: epoch,
      userName: 'Old tab',
      enabled: true,
      readSaveVersion: async () => String(revision),
      onAutoSave: (value, version) =>
        saveContent('p1', 'i1', artifact.id, value, epoch, version ?? null),
    }),
  );
  act(() => oldTab.result.current.initContent('Initial'));
  act(() => oldTab.result.current.setContent('Initial\nOld edit'));
  await act(() => oldTab.result.current.flush());

  const onDone = vi.fn();
  render(<ArtifactContentEditor artifact={artifact} onDone={onDone} />);
  expect(screen.getByLabelText('content')).toHaveValue('Initial\nOld edit');
  fireEvent.change(screen.getByLabelText('content'), {
    target: { value: 'Initial\nOld edit\nNew edit' },
  });
  expect(oldTab.result.current.content).toBe('Initial\nOld edit\nNew edit');
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Done' })));
  expect(onDone).toHaveBeenCalledOnce();
  expect(persisted).toBe('Initial\nOld edit\nNew edit');

  act(() => oldTab.result.current.setContent(`${oldTab.result.current.content}\nOld follow-up`));
  await act(() => oldTab.result.current.flush());
  expect(persisted).toBe('Initial\nOld edit\nNew edit\nOld follow-up');
  expect(screen.getByLabelText('content')).toHaveValue(persisted);
  expect(saveContent.mock.calls.map((call) => call[2])).toEqual([
    'design',
    'logical-design',
    'design',
  ]);
  expect(rooms.size).toBe(1);
});
