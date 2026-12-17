import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EditorView } from '@codemirror/view';
import { CollaborationPreview, createPreviewRoom, PREVIEW_GOAL } from './CollaborationPreview';

const rect = new DOMRect();
Object.defineProperties(Range.prototype, {
  getBoundingClientRect: { value: () => rect, configurable: true },
  getClientRects: {
    value: () => Object.assign([rect], { item: (index: number) => (index === 0 ? rect : null) }),
    configurable: true,
  },
});
Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
  value: vi.fn(),
  configurable: true,
});

afterEach(() => vi.restoreAllMocks());

it('links independent text and awareness state without duplicating content and releases both peers', () => {
  const room = createPreviewRoom();
  const [author, reviewer] = room.peers;
  try {
    expect(author.doc).not.toBe(reviewer.doc);
    expect(author.text.toString()).toBe(PREVIEW_GOAL);
    expect(reviewer.text.toString()).toBe(PREVIEW_GOAL);
    author.text.insert(author.text.length, '\nAuthor requirement.');
    reviewer.text.insert(0, 'Reviewer context.\n');
    expect(author.text.toString()).toBe(reviewer.text.toString());
    expect(author.text.toString()).toBe(`Reviewer context.\n${PREVIEW_GOAL}\nAuthor requirement.`);
    author.awareness.setLocalStateField('activity', 'editing');
    expect(reviewer.awareness.getStates().get(author.doc.clientID)?.activity).toBe('editing');
  } finally {
    room.destroy();
  }
  expect(author.doc.isDestroyed).toBe(true);
  expect(reviewer.doc.isDestroyed).toBe(true);
});

it('lets a user co-edit, discuss and record a demo decision without calling real services', async () => {
  const network = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('A preview must not contact application services'));
  const user = userEvent.setup();
  const { unmount } = render(
    <StrictMode>
      <CollaborationPreview />
    </StrictMode>,
  );
  const author = await screen.findByRole('textbox', { name: 'You (demo) shared goal' });
  const reviewer = screen.getByRole('textbox', { name: 'Reviewer (demo) shared goal' });
  const authorView = EditorView.findFromDOM(author)!;
  const reviewerView = EditorView.findFromDOM(reviewer)!;
  act(() => {
    authorView.dispatch({
      changes: { from: authorView.state.doc.length, insert: '\nKeep the existing theme.' },
    });
  });
  expect(reviewerView.state.doc.toString()).toContain('Keep the existing theme.');
  act(() => {
    reviewerView.dispatch({ changes: { from: 0, insert: 'Review scope: ' } });
  });
  expect(authorView.state.doc.toString()).toBe(reviewerView.state.doc.toString());

  await user.click(screen.getByRole('button', { name: 'Discuss together' }));
  fireEvent.change(screen.getByPlaceholderText('Write a message...'), {
    target: { value: 'Please include the docs build results.' },
  });
  await user.click(screen.getByRole('button', { name: 'Send message' }));
  expect(screen.getByText('Please include the docs build results.')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Review the plan' }));
  expect(screen.getByRole('button', { name: 'Submit answer' })).toBeDisabled();
  await user.click(screen.getByRole('radio', { name: 'Approve preview plan' }));
  await user.click(screen.getByRole('button', { name: 'Submit answer' }));
  await waitFor(() =>
    expect(screen.getByRole('status')).toHaveTextContent('No real run was approved or started.'),
  );
  await user.click(screen.getByRole('button', { name: 'Back to discussion' }));
  expect(screen.getByText('Demo decision:')).toBeInTheDocument();
  await user.click(screen.getByRole('tab', { name: 'Edit Together' }));
  expect(
    EditorView.findFromDOM(
      screen.getByRole('textbox', { name: 'You (demo) shared goal' }),
    )!.state.doc.toString(),
  ).toBe(`Review scope: ${PREVIEW_GOAL}\nKeep the existing theme.`);
  expect(network).not.toHaveBeenCalled();
  unmount();

  render(<CollaborationPreview />);
  expect(
    EditorView.findFromDOM(
      await screen.findByRole('textbox', { name: 'You (demo) shared goal' }),
    )!.state.doc.toString(),
  ).toBe(PREVIEW_GOAL);
  expect(network).not.toHaveBeenCalled();
});
