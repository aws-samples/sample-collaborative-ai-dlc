import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  it('expands the shared feedback in a fullscreen dialog without replacing the editor or its text', async () => {
    const shared = createSharedText('Review notes');
    const { container, unmount } = render(
      <CollaborativeTextarea
        yText={shared.text}
        awareness={shared.awareness}
        aria-label="Feedback"
        rows={4}
        expandable
      />,
    );
    const editor = screen.getByRole('textbox', { name: 'Feedback' });
    const host = container.querySelector<HTMLElement>('[data-collaborative-editor]')!;
    const toggle = screen.getByRole('button', { name: 'Expand' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveAttribute('aria-controls', host.id);
    expect(host).toHaveStyle({ height: '6rem' });

    fireEvent.click(toggle);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toBeInTheDocument();
    expect(dialog.querySelector('[data-collaborative-editor-fullscreen]')).toContainElement(editor);
    expect(shared.text.toString()).toBe('Review notes');

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(host).toContainElement(editor);
    expect(host).toHaveStyle({ height: '6rem' });
    await waitFor(() => expect(toggle).toHaveFocus());
    unmount();
    shared.awareness.destroy();
    shared.doc.destroy();
  });

  it('preserves the labeled native field and its selection while expanding and closing', async () => {
    const { rerender } = render(
      <>
        <label htmlFor="feedback">Feedback</label>
        <CollaborativeTextarea
          id="feedback"
          rows={4}
          value="Review notes"
          placeholder="Write feedback"
          expandable
        />
      </>,
    );
    const field = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Feedback' });
    expect(field).toHaveAttribute('rows', '4');
    field.setSelectionRange(2, 5);

    const toggle = screen.getByRole('button', { name: 'Expand' });
    fireEvent.click(toggle);
    const dialog = screen.getByRole('dialog', { name: 'Write feedback' });
    expect(within(dialog).getByRole('textbox', { name: 'Feedback' })).toBe(field);
    expect(field).toHaveValue('Review notes');
    expect([field.selectionStart, field.selectionEnd]).toEqual([2, 5]);
    field.setSelectionRange(3, 8);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Feedback' })).toBe(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([3, 8]);
    expect(field).toHaveAttribute('rows', '4');
    await waitFor(() => expect(toggle).toHaveFocus());

    rerender(<CollaborativeTextarea aria-label="Feedback" singleLine expandable />);
    expect(screen.queryByRole('button', { name: 'Expand' })).not.toBeInTheDocument();
  });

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
});
