import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { useCollaborativeStructuredAnswer } from './useCollaborativeStructuredAnswer';
import type { DraftAnswer } from '../services/questions';

const yjs = vi.hoisted(() => ({ doc: null as Y.Doc | null }));
const autoSave = vi.hoisted(() => ({
  getData: null as null | (() => DraftAnswer | null),
  onSave: null as null | ((data: DraftAnswer) => Promise<unknown>),
  enabled: false,
}));
const flushDocument = vi.fn().mockResolvedValue(undefined);
vi.mock('./useYjsDocument', () => ({
  useYjsDocument: () => ({
    doc: yjs.doc,
    synced: true,
    awareness: {},
    remoteUsers: new Map(),
    setCursor: vi.fn(),
    localRevision: 0,
    flushDocument,
    beforeDisconnect: vi.fn(),
    documentReadOnly: false,
  }),
}));
vi.mock('./useAutoSave', () => ({
  useAutoSave: (
    getData: () => DraftAnswer | null,
    onSave: (data: DraftAnswer) => Promise<unknown>,
    _deps: unknown[],
    options: { enabled: boolean },
  ) => {
    autoSave.getData = getData;
    autoSave.onSave = onSave;
    autoSave.enabled = options.enabled;
  },
}));

const scope = { kind: 'intent' as const, id: 'i1', projectId: 'p1' };

describe('useCollaborativeStructuredAnswer', () => {
  beforeEach(() => {
    yjs.doc = new Y.Doc();
    vi.clearAllMocks();
  });

  it('saves the shared note with the answer in the draft', async () => {
    const onAutoSave = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() =>
      useCollaborativeStructuredAnswer(scope, 'h1', 1, 'Ada', onAutoSave),
    );
    expect(autoSave.enabled).toBe(true);
    expect(autoSave.getData?.()).toEqual({
      answers: [{ selectedOptions: [], freeText: undefined }],
    });

    act(() => {
      result.current.setSelection(0, [1]);
      yjs.doc!.getText('agentNote').insert(0, 'Use the event bus');
    });
    expect(result.current.agentNote).toBe('Use the event bus');
    const draft = autoSave.getData?.();
    expect(draft).toEqual({
      answers: [{ selectedOptions: [1], freeText: undefined }],
      agentNote: 'Use the event bus',
    });
    // The note goes into the draft, not the submitted answer.
    expect(result.current.toStructuredAnswer()).toEqual({
      answers: [{ selectedOptions: [1], freeText: undefined }],
    });

    await autoSave.onSave?.(draft!);
    expect(flushDocument).toHaveBeenCalled();
    expect(onAutoSave).toHaveBeenCalledWith(draft);
  });

  it('restores the answer and note from a saved draft into an empty document', () => {
    const { result } = renderHook(() => useCollaborativeStructuredAnswer(scope, 'h1', 2, 'Ada'));
    expect(autoSave.enabled).toBe(false);
    act(() => {
      result.current.initFromDraft({
        answers: [{ selectedOptions: [0] }, { selectedOptions: [], freeText: 'half typed' }],
        agentNote: 'Use the event bus',
      });
    });
    expect(result.current.selections.get(0)).toEqual([0]);
    expect(result.current.freeTexts.get(1)).toBe('half typed');
    expect(result.current.agentNote).toBe('Use the event bus');
  });
});
