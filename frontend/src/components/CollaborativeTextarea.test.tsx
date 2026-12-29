import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import * as Y from 'yjs';
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { CollaborativeTextarea } from './CollaborativeTextarea';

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

const createSharedText = (initial = '', name = 'Test user', color = '#3b82f6') => {
  const doc = new Y.Doc();
  const text = doc.getText('content');
  if (initial) text.insert(0, initial);
  const awareness = new Awareness(doc);
  awareness.setLocalStateField('user', {
    name,
    color,
    colorLight: `${color}33`,
  });
  return { doc, text, awareness };
};

describe('CollaborativeTextarea', () => {
  it.each([true, false])(
    'exposes required state on the shared textbox (singleLine=%s)',
    (singleLine) => {
      const shared = createSharedText('Brief');
      const { unmount } = render(
        <CollaborativeTextarea
          yText={shared.text}
          awareness={shared.awareness}
          aria-label="Brief"
          required
          singleLine={singleLine}
        />,
      );
      const editor = screen.getByRole('textbox', { name: 'Brief' });
      expect(editor).toHaveAttribute('contenteditable', 'true');
      expect(editor).toBeRequired();
      unmount();
      shared.awareness.destroy();
      shared.doc.destroy();
    },
  );

  it.each([true, false])(
    'keeps required state in the fallback control (singleLine=%s)',
    (singleLine) => {
      const { rerender } = render(
        <CollaborativeTextarea aria-label="Brief" singleLine={singleLine} required />,
      );
      expect(screen.getByRole('textbox', { name: 'Brief' })).toBeRequired();
      rerender(<CollaborativeTextarea aria-label="Brief" singleLine={singleLine} />);
      expect(screen.getByRole('textbox', { name: 'Brief' })).not.toBeRequired();
    },
  );

  it('styles the focused selection with the theme token, not the CodeMirror base colour', () => {
    const shared = createSharedText('hello world');
    const { unmount } = render(
      <CollaborativeTextarea
        yText={shared.text}
        awareness={shared.awareness}
        aria-label="Shared"
      />,
    );
    const css = [
      ...[...document.querySelectorAll('style')].map((style) => style.textContent ?? ''),
      ...(document.adoptedStyleSheets ?? []).flatMap((sheet) =>
        [...sheet.cssRules].map((rule) => rule.cssText),
      ),
    ].join('\n');
    // Same selector as the base theme's focused rule (#d7d4f0), so this override
    // wins on specificity; jsdom cannot compute that, the browser check does.
    expect(css).toMatch(
      /\.cm-focused > \.cm-scroller > \.cm-selectionLayer \.cm-selectionBackground[^{]*\{[^}]*var\(--selection\)/,
    );
    unmount();
    shared.awareness.destroy();
    shared.doc.destroy();
  });

  it('draws the focus ring on the editor host, since focus lands on the inner content', () => {
    const shared = createSharedText();
    const { container, unmount } = render(
      <CollaborativeTextarea
        yText={shared.text}
        awareness={shared.awareness}
        aria-label="Shared"
      />,
    );
    const host = container.querySelector('[data-collaborative-editor]');
    expect(host).toHaveClass('focus-within:ring-1', 'focus-within:ring-ring');
    unmount();
    shared.awareness.destroy();
    shared.doc.destroy();
  });

  it('keeps the local caret anchored when a remote insertion arrives', () => {
    const shared = createSharedText('hello world');
    const wholeValueChange = vi.fn();

    const { unmount } = render(
      <CollaborativeTextarea
        yText={shared.text}
        awareness={shared.awareness}
        onChange={wholeValueChange}
        aria-label="Shared content"
        rows={3}
      />,
    );

    const editor = screen.getByRole('textbox');
    const view = EditorView.findFromDOM(editor);
    expect(view).not.toBeNull();
    view!.focus();
    view!.dispatch({ selection: { anchor: 6 } });

    // A peer inserts before this user's caret. The Yjs/CodeMirror binding
    // transforms the local selection through that remote transaction.
    shared.text.insert(0, 'REMOTE ');
    const cursorAfterRemoteEdit = view!.state.selection.main.head;
    view!.dispatch({ changes: { from: cursorAfterRemoteEdit, insert: 'X' } });

    expect(shared.text.toString()).toBe('REMOTE hello Xworld');
    expect(wholeValueChange).not.toHaveBeenCalled();
    const cursor = shared.awareness.getLocalState()?.cursor;
    expect(cursor).toMatchObject({ anchor: expect.any(Object), head: expect.any(Object) });

    unmount();
    shared.awareness.destroy();
    shared.doc.destroy();
  });

  it('converges concurrent inserts at the same position without overwriting either peer', () => {
    const alice = createSharedText('shared:');
    const bob = createSharedText();
    Y.applyUpdate(bob.doc, Y.encodeStateAsUpdate(alice.doc));

    const beforeAlice = Y.encodeStateVector(alice.doc);
    const beforeBob = Y.encodeStateVector(bob.doc);

    const { unmount } = render(
      <>
        <CollaborativeTextarea
          yText={alice.text}
          awareness={alice.awareness}
          aria-label="Alice editor"
          singleLine
        />
        <CollaborativeTextarea
          yText={bob.text}
          awareness={bob.awareness}
          aria-label="Bob editor"
          singleLine
        />
      </>,
    );

    const aliceView = EditorView.findFromDOM(
      screen.getByRole('textbox', { name: 'Alice editor' }),
    )!;
    const bobView = EditorView.findFromDOM(screen.getByRole('textbox', { name: 'Bob editor' }))!;
    aliceView.dispatch({ changes: { from: aliceView.state.doc.length, insert: 'Alice' } });
    bobView.dispatch({ changes: { from: bobView.state.doc.length, insert: 'Bob' } });

    const aliceUpdate = Y.encodeStateAsUpdate(alice.doc, beforeBob);
    const bobUpdate = Y.encodeStateAsUpdate(bob.doc, beforeAlice);
    Y.applyUpdate(alice.doc, bobUpdate);
    Y.applyUpdate(bob.doc, aliceUpdate);

    expect(alice.text.toString()).toBe(bob.text.toString());
    expect(alice.text.toString()).toContain('Alice');
    expect(alice.text.toString()).toContain('Bob');

    unmount();
    alice.awareness.destroy();
    bob.awareness.destroy();
    alice.doc.destroy();
    bob.doc.destroy();
  });

  it('does not insert a newline when Enter is pressed in a single-line editor', () => {
    const shared = createSharedText('Shared title');

    const { unmount } = render(
      <CollaborativeTextarea
        yText={shared.text}
        awareness={shared.awareness}
        aria-label="Intent title"
        singleLine
      />,
    );

    const editor = screen.getByRole('textbox', { name: 'Intent title' });
    const view = EditorView.findFromDOM(editor)!;
    view.focus();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' });

    expect(shared.text.toString()).toBe('Shared title');
    expect(view.state.doc.lines).toBe(1);

    unmount();
    shared.awareness.destroy();
    shared.doc.destroy();
  });

  it('shows who is editing and where their remote cursor is', () => {
    const alice = createSharedText('First line\nSecond line', 'Alice');
    const bob = createSharedText('', 'Bob', '#ef4444');
    Y.applyUpdate(bob.doc, Y.encodeStateAsUpdate(alice.doc));

    const cursor = Y.createRelativePositionFromTypeIndex(bob.text, 11);
    bob.awareness.setLocalStateField('cursor', { anchor: cursor, head: cursor });
    applyAwarenessUpdate(
      alice.awareness,
      encodeAwarenessUpdate(bob.awareness, [bob.doc.clientID]),
      'test',
    );

    const { unmount, container } = render(
      <CollaborativeTextarea
        yText={alice.text}
        awareness={alice.awareness}
        aria-label="Alice editor"
        rows={5}
      />,
    );

    expect(container.querySelector('.cm-ySelectionInfo')).toHaveTextContent('Bob');
    expect(screen.getByRole('button', { name: 'Bob · L2' })).toHaveAttribute(
      'title',
      "Show Bob's cursor",
    );

    unmount();
    alice.awareness.destroy();
    bob.awareness.destroy();
    alice.doc.destroy();
    bob.doc.destroy();
  });

  it('hides the placeholder while the empty editor is focused', async () => {
    const shared = createSharedText();

    const { unmount, container } = render(
      <CollaborativeTextarea
        yText={shared.text}
        awareness={shared.awareness}
        aria-label="Prompt"
        placeholder="Describe the intent in detail…"
        rows={5}
      />,
    );

    const placeholder = container.querySelector<HTMLElement>('.cm-placeholder')!;
    expect(placeholder).toHaveTextContent('Describe the intent in detail…');
    expect(getComputedStyle(placeholder).visibility).not.toBe('hidden');

    const view = EditorView.findFromDOM(screen.getByRole('textbox'))!;
    view.focus();
    await waitFor(() => expect(view.dom).toHaveClass('cm-focused'));
    expect(getComputedStyle(container.querySelector('.cm-placeholder')!).visibility).toBe('hidden');

    view.contentDOM.blur();
    await waitFor(() => expect(view.dom).not.toHaveClass('cm-focused'));
    expect(getComputedStyle(container.querySelector('.cm-placeholder')!).visibility).not.toBe(
      'hidden',
    );

    unmount();
    shared.awareness.destroy();
    shared.doc.destroy();
  });

  it('clears the native placeholder on focus in the non-shared fallback', () => {
    render(<CollaborativeTextarea aria-label="Prompt" placeholder="Describe…" rows={5} />);
    expect(screen.getByRole('textbox')).toHaveClass('focus:placeholder:text-transparent');
  });

  describe('placeholder and lock changes on an existing editor', () => {
    // jsdom has no text-input pipeline. Text is entered through the paste event,
    // which CodeMirror handles itself: it honours read-only and inserts at the
    // selection, as typed input does.
    const enterText = (editor: HTMLElement, text: string) =>
      fireEvent.paste(editor, { clipboardData: { getData: () => text } });
    const selectionOf = (view: EditorView) => [
      view.state.selection.main.anchor,
      view.state.selection.main.head,
    ];
    const pressUndo = (editor: HTMLElement) =>
      fireEvent.keyDown(editor, { key: 'z', code: 'KeyZ', ctrlKey: true });
    const pressRedo = (editor: HTMLElement) =>
      fireEvent.keyDown(editor, { key: 'y', code: 'KeyY', ctrlKey: true });
    // What a browser sends for its own Undo and Redo (Edit menu, or the keys
    // pressed outside the editor).
    const browserHistory = (editor: HTMLElement, inputType: 'historyUndo' | 'historyRedo') =>
      fireEvent(
        editor,
        new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true }),
      );

    function renderShared(
      initial: string,
      props: { placeholder?: string; disabled?: boolean } = {},
    ) {
      const shared = createSharedText(initial);
      const editorWith = (next: { placeholder?: string; disabled?: boolean }) => (
        <CollaborativeTextarea
          yText={shared.text}
          awareness={shared.awareness}
          aria-label="Shared content"
          {...next}
        />
      );
      const { container, rerender, unmount } = render(editorWith(props));
      const editor = screen.getByRole('textbox');
      return {
        shared,
        container,
        editor,
        view: EditorView.findFromDOM(editor)!,
        update: (next: { placeholder?: string; disabled?: boolean }) => rerender(editorWith(next)),
        dispose: () => {
          unmount();
          shared.awareness.destroy();
          shared.doc.destroy();
        },
      };
    }

    it.each([
      { change: 'to another text', before: 'Loading…', after: 'Document content…' },
      { change: 'to none', before: 'Loading…', after: undefined },
      { change: 'from none to a text', before: undefined, after: 'Connecting…' },
    ])(
      'keeps the editing surface, focus, selection, scroll offset and undo history when the placeholder changes $change',
      ({ before, after }) => {
        const { shared, editor, view, update, dispose } = renderShared('hello world', {
          placeholder: before,
        });
        view.focus();
        view.dispatch({ selection: { anchor: 11 } });
        enterText(editor, ' again');
        view.dispatch({ selection: { anchor: 2, head: 7 } });
        view.scrollDOM.scrollTop = 30;

        update({ placeholder: after });

        expect(screen.getByRole('textbox')).toBe(editor);
        expect(EditorView.findFromDOM(editor)).toBe(view);
        expect(editor).toHaveFocus();
        expect(selectionOf(view)).toEqual([2, 7]);
        expect(view.scrollDOM.scrollTop).toBe(30);
        fireEvent.keyDown(editor, { key: 'z', code: 'KeyZ', ctrlKey: true });
        expect(shared.text.toString()).toBe('hello world');

        dispose();
      },
    );

    it('shows the new placeholder in place of the old one, and none while focused', async () => {
      const { container, editor, view, update, dispose } = renderShared('', {
        placeholder: 'Loading…',
      });
      const placeholders = () => container.querySelectorAll<HTMLElement>('.cm-placeholder');
      expect(placeholders()[0]).toHaveTextContent('Loading…');

      update({ placeholder: 'Document content…' });
      expect(screen.getByRole('textbox')).toBe(editor);
      expect(placeholders()).toHaveLength(1);
      expect(placeholders()[0]).toHaveTextContent('Document content…');
      expect(container).not.toHaveTextContent('Loading…');

      update({});
      expect(placeholders()).toHaveLength(0);

      update({ placeholder: 'Connecting…' });
      expect(placeholders()).toHaveLength(1);
      expect(placeholders()[0]).toHaveTextContent('Connecting…');
      expect(getComputedStyle(placeholders()[0]).visibility).not.toBe('hidden');

      view.focus();
      await waitFor(() => expect(view.dom).toHaveClass('cm-focused'));
      update({ placeholder: 'Document content…' });
      expect(placeholders()).toHaveLength(1);
      expect(getComputedStyle(placeholders()[0]).visibility).toBe('hidden');

      dispose();
    });

    it('locks and unlocks in place, keeps the selection and ignores input while locked', () => {
      const { shared, editor, view, update, dispose } = renderShared('hello world');
      view.focus();
      view.dispatch({ selection: { anchor: 2, head: 7 } });

      update({ disabled: true });
      expect(screen.getByRole('textbox')).toBe(editor);
      expect(EditorView.findFromDOM(editor)).toBe(view);
      expect(editor).toHaveAttribute('aria-readonly', 'true');
      expect(selectionOf(view)).toEqual([2, 7]);
      enterText(editor, 'dropped');
      fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' });
      expect(shared.text.toString()).toBe('hello world');

      update({ disabled: false });
      expect(screen.getByRole('textbox')).toBe(editor);
      expect(editor).toHaveAttribute('contenteditable', 'true');
      expect(editor).not.toHaveAttribute('aria-readonly');
      expect(selectionOf(view)).toEqual([2, 7]);
      enterText(editor, 'J');
      expect(shared.text.toString()).toBe('heJorld');

      dispose();
    });

    it('keeps an editor that is locked while it has focus editable for the browser', () => {
      const { editor, view, update, dispose } = renderShared('hello world');
      view.focus();

      // A browser moves focus away from content the moment it stops being
      // editable. jsdom never does, so asserting focus would pass either way:
      // what counts is that the attribute stays as it is while the lock lasts.
      update({ disabled: true });
      expect(editor).toHaveAttribute('contenteditable', 'true');
      expect(editor).toHaveAttribute('aria-readonly', 'true');
      expect(editor).not.toHaveAttribute('tabindex');

      update({ disabled: false });
      expect(editor).toHaveAttribute('contenteditable', 'true');
      expect(editor).not.toHaveAttribute('aria-readonly');

      dispose();
    });

    it.each([
      { state: 'has focus', leave: false },
      { state: 'does not have focus', leave: true },
    ])('leaves the undo history alone while a locked editor $state', ({ leave }) => {
      const { shared, editor, view, update, dispose } = renderShared('hello world');
      view.focus();
      view.dispatch({ selection: { anchor: 11 } });
      enterText(editor, ' again');
      if (leave) editor.blur();

      update({ disabled: true });
      pressUndo(editor);
      browserHistory(editor, 'historyUndo');
      expect(shared.text.toString()).toBe('hello world again');

      update({ disabled: false });
      pressUndo(editor);
      expect(shared.text.toString()).toBe('hello world');

      update({ disabled: true });
      pressRedo(editor);
      browserHistory(editor, 'historyRedo');
      expect(shared.text.toString()).toBe('hello world');

      update({ disabled: false });
      browserHistory(editor, 'historyRedo');
      expect(shared.text.toString()).toBe('hello world again');

      dispose();
    });

    it('leaves a locked editor that did not have focus out of the focus order', () => {
      const { editor, update, dispose } = renderShared('hello world');

      update({ disabled: true });
      expect(editor).toHaveAttribute('contenteditable', 'false');
      expect(editor).not.toHaveAttribute('tabindex');

      dispose();
    });
  });
  describe('full-size editor', () => {
    const enterText = (editor: HTMLElement, text: string) =>
      fireEvent.paste(editor, { clipboardData: { getData: () => text } });
    const pressUndo = (editor: HTMLElement) =>
      fireEvent.keyDown(editor, { key: 'z', code: 'KeyZ', ctrlKey: true });
    const openButton = () =>
      screen.getByRole('button', { name: 'Open full-size editor: Feedback for the agent' });

    const renderExpandable = (initial = '') => {
      const shared = createSharedText(initial);
      const { unmount } = render(
        <CollaborativeTextarea
          id="review-feedback"
          yText={shared.text}
          awareness={shared.awareness}
          fullSizeTitle="Feedback for the agent"
        />,
      );
      const editor = screen.getByRole('textbox');
      return {
        shared,
        editor,
        view: EditorView.findFromDOM(editor)!,
        dispose: () => {
          unmount();
          shared.awareness.destroy();
          shared.doc.destroy();
        },
      };
    };

    it('moves the one editor into the dialog and back, with its text and undo history', async () => {
      const { shared, editor, view, dispose } = renderExpandable('Keep the vault');
      const field = editor.closest('[data-collaborative-editor]');
      view.focus();
      view.dispatch({ selection: { anchor: 4 } });
      enterText(editor, ' all of');
      expect(shared.text.toString()).toBe('Keep all of the vault');

      fireEvent.click(openButton());
      const dialog = await screen.findByRole('dialog', { name: 'Feedback for the agent' });
      // The same editor, not a second one on the same text.
      expect(screen.getAllByRole('textbox')).toEqual([editor]);
      expect(dialog).toContainElement(editor);
      await waitFor(() => expect(view.hasFocus).toBe(true));

      // jsdom has no caret to keep through the move (a real browser has; see
      // the test plan of the change), so the test puts it back where it was.
      view.dispatch({ selection: { anchor: 11 } });
      enterText(editor, ' and');
      expect(shared.text.toString()).toBe('Keep all of and the vault');

      fireEvent.keyDown(editor, { key: 'Escape', code: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(field).toContainElement(editor);
      expect(shared.text.toString()).toBe('Keep all of and the vault');

      // What was written in the dialog and before it is one history.
      pressUndo(editor);
      pressUndo(editor);
      expect(shared.text.toString()).toBe('Keep the vault');

      dispose();
    });

    it('offers the dialog only on a shared multi-line field that names one', () => {
      const shared = createSharedText();
      const { rerender, unmount } = render(
        <CollaborativeTextarea yText={shared.text} awareness={shared.awareness} />,
      );
      const noButton = () =>
        expect(screen.queryByRole('button', { name: /full-size editor/ })).not.toBeInTheDocument();
      noButton();

      rerender(
        <CollaborativeTextarea
          yText={shared.text}
          awareness={shared.awareness}
          fullSizeTitle="Feedback for the agent"
          singleLine
        />,
      );
      noButton();

      // The plain fallback is not moved between hosts: it gets no button.
      rerender(<CollaborativeTextarea fullSizeTitle="Feedback for the agent" />);
      noButton();

      unmount();
      shared.awareness.destroy();
      shared.doc.destroy();
    });

    it('lets a locked field be read in full size without taking input', async () => {
      const shared = createSharedText('Decided: tokens only');
      const { unmount } = render(
        <CollaborativeTextarea
          yText={shared.text}
          awareness={shared.awareness}
          fullSizeTitle="Feedback for the agent"
          disabled
        />,
      );
      fireEvent.click(openButton());
      const dialog = await screen.findByRole('dialog', { name: 'Feedback for the agent' });
      const editor = screen.getByRole('textbox');
      expect(dialog).toContainElement(editor);
      enterText(editor, 'more');
      expect(shared.text.toString()).toBe('Decided: tokens only');

      unmount();
      shared.awareness.destroy();
      shared.doc.destroy();
    });
  });
});
