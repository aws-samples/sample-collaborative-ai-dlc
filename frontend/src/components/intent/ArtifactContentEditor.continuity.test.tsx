import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import { seedYjsDocumentIfEmpty } from '@/lib/yjsSeed';
import type { IntentArtifact } from '@/services/intents';
import { ArtifactContentEditor } from './ArtifactContentEditor';

// The artifact editor with the real shared editor (CodeMirror bound to Yjs).
// Only the transport, the save scheduling and the page context are replaced, so
// the tests drive what the page feeds the editor after a save, a background
// reload of the artifact body and a reconnect.

const page = vi.hoisted(() => ({
  synced: true,
  documentReadOnly: false,
  decide: true,
  spaceReadOnly: false,
  autosaveEnabled: false,
  autosave: null as null | (() => Promise<unknown>),
}));
const rooms = new Map<string, { doc: Y.Doc; awareness: Awareness }>();
const noRemoteUsers = new Map();
const reload = vi.fn(async () => {});
const saveContent = vi.fn(async (..._args: unknown[]) => {});
const onDone = vi.fn();
const epoch = '00000000-0000-4000-8000-000000000001';

vi.mock('@/contexts/IntentContext', () => ({
  useIntent: () => ({
    projectId: 'p1',
    intentId: 'i1',
    reload: () => reload(),
    stageAccess: () => ({ decide: page.decide }),
  }),
}));
vi.mock('@/contexts/SpacePermissionsContext', () => ({
  useSpacePermissions: () => ({ readOnly: page.spaceReadOnly }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { displayName: 'Reviewer' } }),
}));
vi.mock('@/services/intents', () => ({
  intentsService: {
    artifactEditState: async () => ({ editRevision: '1', collaborationEpoch: epoch }),
    updateArtifactContent: (...args: unknown[]) => saveContent(...args),
  },
}));
vi.mock('@/hooks/useYjsDocument', () => ({
  useYjsDocument: (docId: string, userName: string) => {
    let room = rooms.get(docId);
    if (!room) {
      const doc = new Y.Doc();
      const awareness = new Awareness(doc);
      awareness.setLocalStateField('user', {
        name: userName,
        color: '#3b82f6',
        colorLight: '#3b82f633',
      });
      room = { doc, awareness };
      rooms.set(docId, room);
    }
    return {
      doc: room.doc,
      synced: page.synced,
      documentReadOnly: page.documentReadOnly,
      awareness: room.awareness,
      remoteUsers: noRemoteUsers,
      localRevision: 0,
      flushDocument: async () => {},
      beforeDisconnect: () => () => {},
    };
  },
}));
vi.mock('@/hooks/useAutoSave', () => ({
  useAutoSave: (
    _read: unknown,
    save: () => Promise<unknown>,
    _deps: unknown,
    options: { enabled: boolean },
  ) => {
    page.autosave = save;
    page.autosaveEnabled = options.enabled;
    return { flush: save };
  },
}));
vi.mock('@/lib/yjsSeed', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/yjsSeed')>();
  return { ...actual, seedYjsDocumentIfEmpty: vi.fn(actual.seedYjsDocumentIfEmpty) };
});

const rect = {
  x: 0,
  y: 0,
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  width: 0,
  height: 0,
  toJSON: () => ({}),
} as DOMRect;

Object.defineProperties(Range.prototype, {
  getBoundingClientRect: { value: () => rect, configurable: true },
  getClientRects: {
    value: () => Object.assign([rect], { item: (index: number) => (index === 0 ? rect : null) }),
    configurable: true,
  },
});

const stored = 'First line\nSecond line\nThird line';
const artifact: IntentArtifact = {
  id: 'requirements',
  contentKey: 'requirements-key',
  collaborationKey: 'requirements',
  collaborationEpoch: epoch,
  editRevision: '1',
  content: stored,
  title: 'Requirements',
  artifactType: 'requirements',
  createdByExecutionId: 'i1',
  createdByStageInstanceId: 'si-requirements',
  createdAt: null,
};

// After a save the page drops the cached body until the new revision is fetched.
const bodyReloading = (revision: string): IntentArtifact => ({
  ...artifact,
  editRevision: revision,
  content: undefined,
});
const bodyReloaded = (revision: string, content: string): IntentArtifact => ({
  ...artifact,
  editRevision: revision,
  content,
});

const surface = () => screen.getByRole('textbox');
const doneButton = () => screen.getByRole('button', { name: 'Done' });
const sharedText = (key = 'requirements', documentEpoch = epoch) =>
  rooms.get(`intent-artifact-i1-${key}-epoch-${documentEpoch}`)!.doc.getText('content');
const liveText = () => sharedText().toString();
const selectionOf = (view: EditorView) => [
  view.state.selection.main.anchor,
  view.state.selection.main.head,
];
const select = (view: EditorView, anchor: number, head = anchor) =>
  act(() => view.dispatch({ selection: { anchor, head } }));
// jsdom has no text-input pipeline. Text is entered through the paste event,
// which CodeMirror handles itself: it honours read-only and inserts at the
// selection, as typed input does.
const enterText = (editor: HTMLElement, text: string) =>
  fireEvent.paste(editor, { clipboardData: { getData: () => text } });
const pressEnter = (editor: HTMLElement) =>
  fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' });
const undo = (editor: HTMLElement) =>
  fireEvent.keyDown(editor, { key: 'z', code: 'KeyZ', ctrlKey: true });
const autosave = () =>
  act(async () => {
    await page.autosave!();
  });

function openEditor(initial: IntentArtifact = artifact) {
  const { container, rerender } = render(
    <ArtifactContentEditor artifact={initial} onDone={onDone} />,
  );
  return {
    container,
    show: (next: IntentArtifact) =>
      rerender(<ArtifactContentEditor artifact={next} onDone={onDone} />),
  };
}

const heldSelection = [6, 16];
const heldScroll = 24;

/** A live editor with focus, a selection range and a scroll offset. */
function openLiveEditorWithPlace() {
  const editor = openEditor();
  const element = surface();
  const view = EditorView.findFromDOM(element)!;
  act(() => view.focus());
  select(view, heldSelection[0], heldSelection[1]);
  view.scrollDOM.scrollTop = heldScroll;
  return { ...editor, element, view };
}

function expectSameSurface(element: HTMLElement, view: EditorView) {
  expect(surface()).toBe(element);
  expect(EditorView.findFromDOM(element)).toBe(view);
}

function expectSamePlace(element: HTMLElement, view: EditorView, selection = heldSelection) {
  expectSameSurface(element, view);
  expect(element).toHaveFocus();
  expect(selectionOf(view)).toEqual(selection);
  expect(view.scrollDOM.scrollTop).toBe(heldScroll);
}

function expectEditable(element: HTMLElement) {
  expect(element).toHaveAttribute('contenteditable', 'true');
  expect(element).not.toHaveAttribute('aria-readonly');
}

function expectReadOnly(element: HTMLElement) {
  expect(element).toHaveAttribute('contenteditable', 'false');
  expect(element).toHaveAttribute('aria-readonly', 'true');
}

// An editor that is locked while it has focus stays editable for the browser,
// which would otherwise move focus away from it (jsdom never does); the editor
// itself takes no input.
function expectLockedInPlace(element: HTMLElement) {
  expect(element).toHaveAttribute('contenteditable', 'true');
  expect(element).toHaveAttribute('aria-readonly', 'true');
}

beforeEach(() => {
  Object.assign(page, {
    synced: true,
    documentReadOnly: false,
    decide: true,
    spaceReadOnly: false,
    autosaveEnabled: false,
    autosave: null,
  });
  reload.mockClear();
  saveContent.mockClear();
  onDone.mockClear();
  vi.mocked(seedYjsDocumentIfEmpty).mockClear();
});

afterEach(() => {
  cleanup();
  for (const room of rooms.values()) {
    room.awareness.destroy();
    room.doc.destroy();
  }
  rooms.clear();
});

describe('ArtifactContentEditor with the real shared editor', () => {
  describe('saves and background reloads of the artifact body', () => {
    it('keeps the editing surface, focus, selection and scroll offset through its own autosave and the reload (FR1.1)', async () => {
      const { show, element, view } = openLiveEditorWithPlace();
      select(view, stored.length);
      enterText(element, ' typed');
      await autosave();
      expect(saveContent).toHaveBeenLastCalledWith(
        'p1',
        'i1',
        'requirements-key',
        `${stored} typed`,
        epoch,
        '1',
      );
      select(view, heldSelection[0], heldSelection[1]);

      show(bodyReloading('2'));
      expectSamePlace(element, view);

      show(bodyReloaded('2', `${stored} typed`));
      expectSamePlace(element, view);
      expect(liveText()).toBe(`${stored} typed`);
    });

    it('does not take focus when the body is reloaded while another control has it (FR1.1)', () => {
      const { show } = openEditor();
      const element = surface();
      const view = EditorView.findFromDOM(element)!;
      act(() => doneButton().focus());

      show(bodyReloading('2'));
      show(bodyReloaded('2', stored));

      expectSameSurface(element, view);
      expect(doneButton()).toHaveFocus();
    });

    it('stays editable and keeps every character entered while the body is reloading (FR1.2)', async () => {
      const { show, element, view } = openLiveEditorWithPlace();
      select(view, stored.length);

      show(bodyReloading('2'));
      expectSameSurface(element, view);
      expectEditable(element);
      expect(page.autosaveEnabled).toBe(true);
      enterText(element, ' one');
      enterText(element, ' two');
      expect(liveText()).toBe(`${stored} one two`);

      // The body that comes back is older than the live text: it is not applied.
      show(bodyReloaded('2', stored));
      expect(liveText()).toBe(`${stored} one two`);

      await autosave();
      expect(saveContent).toHaveBeenLastCalledWith(
        'p1',
        'i1',
        'requirements-key',
        `${stored} one two`,
        epoch,
        '1',
      );
    });

    it('does not switch the hint text to "Loading…" while the body is reloading (FR1.2)', () => {
      const empty: IntentArtifact = { ...artifact, content: '' };
      const { container, show } = openEditor(empty);
      const element = surface();
      expect(container.querySelector('.cm-placeholder')).toHaveTextContent(
        'Document content (markdown)…',
      );

      show({ ...empty, editRevision: '2', content: undefined });

      expect(surface()).toBe(element);
      expect(container.querySelector('.cm-placeholder')).toHaveTextContent(
        'Document content (markdown)…',
      );
      expect(container).not.toHaveTextContent('Loading…');
    });

    it('undoes the last own change made before the reload (FR1.3)', () => {
      const { show, element, view } = openLiveEditorWithPlace();
      select(view, stored.length);
      enterText(element, ' typed');

      show(bodyReloading('2'));
      show(bodyReloaded('2', `${stored} typed`));
      undo(element);

      expectSameSurface(element, view);
      expect(liveText()).toBe(stored);
    });

    it('keeps Done usable while the body is reloading: it saves the current text and leaves editing (FR1.4)', async () => {
      const { show, element, view } = openLiveEditorWithPlace();
      select(view, stored.length);

      show(bodyReloading('2'));
      enterText(element, ' final');
      expect(doneButton()).toBeEnabled();
      await act(async () => fireEvent.click(doneButton()));

      expect(saveContent).toHaveBeenLastCalledWith(
        'p1',
        'i1',
        'requirements-key',
        `${stored} final`,
        epoch,
        '1',
      );
      expect(reload).toHaveBeenCalledOnce();
      expect(onDone).toHaveBeenCalledOnce();
    });

    it.each(['error', 'too_large'] as const)(
      'does not lock a live editor when the background reload reports "%s" (FR1.5)',
      async (reason) => {
        const { show, element, view } = openLiveEditorWithPlace();

        show({ ...artifact, editRevision: '2', content: null, contentUnavailable: reason });

        expectSamePlace(element, view);
        expectEditable(element);
        expect(doneButton()).toBeEnabled();
        expect(liveText()).toBe(stored);
        expect(screen.queryByText(/couldn't be loaded|too large to load here/)).toBeNull();
        expect(page.autosaveEnabled).toBe(true);

        select(view, stored.length);
        enterText(element, ' more');
        await autosave();
        expect(saveContent).toHaveBeenLastCalledWith(
          'p1',
          'i1',
          'requirements-key',
          `${stored} more`,
          epoch,
          '1',
        );
      },
    );

    it("keeps the place, and the caret at its character, when a collaborator's save reloads the body (FR1.6)", () => {
      const { show, element, view } = openLiveEditorWithPlace();
      select(view, 6);

      const peer = new Y.Doc();
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(sharedText().doc!));
      peer.getText('content').insert(0, 'REMOTE ');
      act(() => Y.applyUpdate(sharedText().doc!, Y.encodeStateAsUpdate(peer)));
      peer.destroy();
      show(bodyReloading('2'));
      show(bodyReloaded('2', `REMOTE ${stored}`));

      expectSamePlace(element, view, [13, 13]);
      expectEditable(element);
      enterText(element, 'X');
      expect(liveText()).toBe('REMOTE First Xline\nSecond line\nThird line');
    });
  });

  describe('reconnect of the collaboration connection', () => {
    it('is read-only, shows "Connecting…" and enters nothing while the connection is down (FR3.1)', () => {
      const { show, element, view } = openLiveEditorWithPlace();

      page.synced = false;
      show(artifact);

      expectSameSurface(element, view);
      expectLockedInPlace(element);
      expect(screen.getByText('Connecting…')).toBeInTheDocument();
      expect(doneButton()).toBeDisabled();
      enterText(element, 'dropped');
      pressEnter(element);
      expect(liveText()).toBe(stored);
    });

    it('keeps the editing surface, focus, selection, scroll offset and undo history through a reconnect (FR3.2)', () => {
      const { show, element, view } = openLiveEditorWithPlace();
      select(view, stored.length);
      enterText(element, ' typed');
      select(view, heldSelection[0], heldSelection[1]);

      page.synced = false;
      show(artifact);
      expectSamePlace(element, view);
      expectLockedInPlace(element);
      undo(element);
      expect(liveText()).toBe(`${stored} typed`);

      page.synced = true;
      show(artifact);
      expectSamePlace(element, view);

      undo(element);
      expect(liveText()).toBe(stored);
    });

    it('is editable again without a click and enters the next character at the held caret (FR3.3)', () => {
      const { show, element, view } = openLiveEditorWithPlace();
      select(view, 6);

      page.synced = false;
      show(artifact);
      page.synced = true;
      show(artifact);

      expectEditable(element);
      expect(element).toHaveFocus();
      enterText(element, 'X');
      expect(liveText()).toBe('First Xline\nSecond line\nThird line');
    });

    it('does not seed the shared document again after a reconnect or a reload (FR3.4)', () => {
      const { show, element, view } = openLiveEditorWithPlace();
      expect(seedYjsDocumentIfEmpty).toHaveBeenCalledOnce();
      select(view, 0, stored.length);
      enterText(element, 'Rewritten');

      page.synced = false;
      show(artifact);
      page.synced = true;
      show(artifact);
      expect(liveText()).toBe('Rewritten');

      // An emptied document stays empty: the stored body is not written back.
      act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length } }));
      show(bodyReloading('2'));
      show(bodyReloaded('2', stored));
      page.synced = false;
      show(bodyReloaded('2', stored));
      page.synced = true;
      show(bodyReloaded('2', stored));

      expect(liveText()).toBe('');
      expect(seedYjsDocumentIfEmpty).toHaveBeenCalledOnce();
    });
  });

  describe('safety rules', () => {
    it('waits for the stored body and the connection before seeding once (FR4.1)', () => {
      page.synced = false;
      const loading: IntentArtifact = { ...artifact, content: undefined };
      const { container, show } = openEditor(loading);
      const hint = () => container.querySelector('.cm-placeholder');
      expectReadOnly(surface());
      expect(hint()).toHaveTextContent('Connecting…');
      expect(doneButton()).toBeDisabled();

      page.synced = true;
      show(loading);
      expectReadOnly(surface());
      expect(hint()).toHaveTextContent('Loading…');
      expect(doneButton()).toBeDisabled();
      expect(seedYjsDocumentIfEmpty).not.toHaveBeenCalled();
      expect(liveText()).toBe('');

      show(artifact);
      expectEditable(surface());
      expect(doneButton()).toBeEnabled();
      expect(liveText()).toBe(stored);

      show(bodyReloading('2'));
      show(bodyReloaded('2', stored));
      expect(seedYjsDocumentIfEmpty).toHaveBeenCalledOnce();
      expect(liveText()).toBe(stored);
    });

    it('does not seed a loaded body before the connection is synchronised (FR4.1)', () => {
      page.synced = false;
      const { show } = openEditor();
      expectReadOnly(surface());
      expect(seedYjsDocumentIfEmpty).not.toHaveBeenCalled();
      expect(liveText()).toBe('');

      page.synced = true;
      show(artifact);
      expectEditable(surface());
      expect(seedYjsDocumentIfEmpty).toHaveBeenCalledOnce();
      expect(liveText()).toBe(stored);
    });

    it.each([
      { reason: 'too_large', message: /too large to load here/ },
      { reason: 'error', message: /couldn't be loaded/ },
    ] as const)(
      'never seeds or saves a body that could not be loaded at opening ($reason) (FR4.2)',
      ({ reason, message }) => {
        const { container } = openEditor({
          ...artifact,
          content: null,
          contentUnavailable: reason,
        });

        expectReadOnly(surface());
        expect(container.querySelector('.cm-placeholder')).toHaveTextContent(
          'Editing is unavailable',
        );
        expect(screen.getByText(message)).toBeInTheDocument();
        expect(doneButton()).toBeDisabled();
        enterText(surface(), 'dropped');
        expect(liveText()).toBe('');
        expect(seedYjsDocumentIfEmpty).not.toHaveBeenCalled();
        expect(saveContent).not.toHaveBeenCalled();

        if (reason === 'error') {
          fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
          expect(reload).toHaveBeenCalledOnce();
        } else {
          expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
        }
      },
    );

    const restrictions = [
      {
        rule: 'the person has no decide permission on the stage',
        apply: () => {
          page.decide = false;
        },
      },
      {
        rule: 'the space is read-only',
        apply: () => {
          page.spaceReadOnly = true;
        },
      },
      {
        rule: 'the shared document is read-only',
        apply: () => {
          page.documentReadOnly = true;
        },
      },
    ];

    it.each(restrictions)('opens read-only when $rule (FR4.3)', ({ apply }) => {
      apply();
      openEditor();

      expectReadOnly(surface());
      expect(doneButton()).toBeDisabled();
      expect(seedYjsDocumentIfEmpty).not.toHaveBeenCalled();
    });

    it.each(restrictions)('locks a live editor when $rule (FR4.3)', ({ apply }) => {
      const { show, element, view } = openLiveEditorWithPlace();

      apply();
      show(artifact);

      expectSameSurface(element, view);
      expectLockedInPlace(element);
      expect(doneButton()).toBeDisabled();
      enterText(element, 'dropped');
      expect(liveText()).toBe(stored);
    });

    it('starts fresh for another document and for another collaboration epoch (FR4.4)', () => {
      const { container, show } = openLiveEditorWithPlace();
      const hint = () => container.querySelector('.cm-placeholder');
      const design: IntentArtifact = {
        ...artifact,
        id: 'design',
        contentKey: 'design-key',
        collaborationKey: 'design',
        content: undefined,
      };

      show(design);
      expectReadOnly(surface());
      expect(hint()).toHaveTextContent('Loading…');
      expect(doneButton()).toBeDisabled();
      expect(sharedText('design').toString()).toBe('');

      show({ ...design, content: '# Design' });
      expectEditable(surface());
      expect(sharedText('design').toString()).toBe('# Design');
      expect(seedYjsDocumentIfEmpty).toHaveBeenCalledTimes(2);

      const nextEpoch = '00000000-0000-4000-8000-000000000002';
      show({
        ...artifact,
        collaborationEpoch: nextEpoch,
        content: null,
        contentUnavailable: 'error',
      });
      expectReadOnly(surface());
      expect(hint()).toHaveTextContent('Editing is unavailable');
      expect(screen.getByText(/couldn't be loaded/)).toBeInTheDocument();
      expect(doneButton()).toBeDisabled();
      expect(sharedText('requirements', nextEpoch).toString()).toBe('');
      expect(seedYjsDocumentIfEmpty).toHaveBeenCalledTimes(2);
    });
  });
});
