import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConversationLanguageField } from './ConversationLanguageField';

beforeEach(() => {
  window.HTMLElement.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
  window.HTMLElement.prototype.setPointerCapture = vi.fn();
  window.HTMLElement.prototype.releasePointerCapture = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(cleanup);

const picker = () => screen.getByRole('combobox', { name: 'Output language' });
const tagInput = () => screen.getByLabelText('Output language tag') as HTMLInputElement;
const choose = async (name: string | RegExp) => {
  await userEvent.click(picker());
  await userEvent.click(await screen.findByRole('option', { name }));
};

describe('ConversationLanguageField', () => {
  it('commits the tag of a language picked by name', async () => {
    const onChange = vi.fn();
    render(<ConversationLanguageField value={null} onChange={onChange} />);
    await choose(/^Portuguese \(Brazil\) — português \(Brasil\)/);
    expect(onChange).toHaveBeenCalledWith('pt-BR');
  });

  it('shows a listed language by name, with the preview', () => {
    render(<ConversationLanguageField value="ko" onChange={vi.fn()} />);
    expect(picker()).toHaveTextContent('Korean — 한국어');
    expect(screen.getByText(/in Korean — 한국어;/)).toBeTruthy();
    expect(screen.queryByLabelText('Output language tag')).toBeNull();
  });

  it('commits null when the default is picked', async () => {
    const onChange = vi.fn();
    render(<ConversationLanguageField value="ko" onChange={onChange} />);
    await choose('Default (not set)');
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it('words the help text with the same label as the list', () => {
    render(<ConversationLanguageField value="pt-BR" onChange={vi.fn()} />);
    expect(
      screen.getByText(
        'Agents write artifacts, questions and summaries in Portuguese (Brazil) — português (Brasil); code and commit messages stay in English.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Brazilian/)).toBeNull();
  });

  it('opens Other with the tag of a language the list does not offer', () => {
    render(<ConversationLanguageField value="ca" onChange={vi.fn()} />);
    expect(picker()).toHaveTextContent('Other (BCP 47 tag)…');
    expect(tagInput().value).toBe('ca');
    expect(screen.getByText(/Catalan — català/)).toBeTruthy();
  });

  it('commits a validated, canonicalized tag typed under Other', async () => {
    const onChange = vi.fn();
    render(<ConversationLanguageField value={null} onChange={onChange} />);
    await choose('Other (BCP 47 tag)…');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(tagInput(), { target: { value: 'pt-ao' } });
    fireEvent.blur(tagInput());
    expect(onChange).toHaveBeenCalledWith('pt-AO');
    expect(tagInput().value).toBe('pt-AO');
  });

  it('does not commit on an IME-confirming Enter, but commits on a plain Enter', async () => {
    const onChange = vi.fn();
    render(<ConversationLanguageField value={null} onChange={onChange} />);
    await choose('Other (BCP 47 tag)…');
    fireEvent.change(tagInput(), { target: { value: 'ja' } });
    fireEvent.keyDown(tagInput(), { key: 'Enter', isComposing: true });
    fireEvent.keyDown(tagInput(), { key: 'Enter', keyCode: 229 });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(tagInput(), { key: 'Enter', keyCode: 13 });
    expect(onChange).toHaveBeenCalledWith('ja');
  });

  it('does not commit a name typed as a tag and names the problem', async () => {
    const onChange = vi.fn();
    render(<ConversationLanguageField value={null} onChange={onChange} />);
    await choose('Other (BCP 47 tag)…');
    fireEvent.change(tagInput(), { target: { value: 'portuguese' } });
    fireEvent.blur(tagInput());
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByText(/is not a well-formed BCP 47 language tag/)).toBeTruthy();
  });

  it('commits null when the Other field is emptied', () => {
    const onChange = vi.fn();
    render(<ConversationLanguageField value="ca" onChange={onChange} />);
    fireEvent.change(tagInput(), { target: { value: '' } });
    fireEvent.blur(tagInput());
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it('commits the typed tag on Enter', async () => {
    const onChange = vi.fn();
    render(<ConversationLanguageField value={null} onChange={onChange} />);
    await choose('Other (BCP 47 tag)…');
    fireEvent.change(tagInput(), { target: { value: 'gl' } });
    fireEvent.keyDown(tagInput(), { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('gl');
  });

  it('closes Other and clears when Default is picked', async () => {
    const onChange = vi.fn();
    const { rerender } = render(<ConversationLanguageField value="ca" onChange={onChange} />);
    await choose('Default (not set)');
    expect(onChange).toHaveBeenCalledWith(null);
    rerender(<ConversationLanguageField value={null} onChange={onChange} />);
    expect(screen.queryByLabelText('Output language tag')).toBeNull();
    expect(picker()).toHaveTextContent('Default (not set)');
  });

  it('disables the picker and the Other field', () => {
    render(<ConversationLanguageField value="ca" disabled onChange={vi.fn()} />);
    expect(picker()).toBeDisabled();
    expect(tagInput()).toBeDisabled();
  });

  it('reports a pending invalid tag and its correction', async () => {
    const onInvalidChange = vi.fn();
    render(
      <ConversationLanguageField
        value={null}
        onChange={vi.fn()}
        onInvalidChange={onInvalidChange}
      />,
    );
    await choose('Other (BCP 47 tag)…');
    fireEvent.change(tagInput(), { target: { value: 'portuguese' } });
    fireEvent.blur(tagInput());
    expect(onInvalidChange).toHaveBeenLastCalledWith(true);
    fireEvent.change(tagInput(), { target: { value: 'pt-AO' } });
    expect(onInvalidChange).toHaveBeenLastCalledWith(false);
  });

  it('follows a peer edit while the member is not typing', () => {
    const { rerender } = render(<ConversationLanguageField value="ca" onChange={vi.fn()} />);
    rerender(<ConversationLanguageField value="eu" onChange={vi.fn()} />);
    expect(tagInput().value).toBe('eu');
    rerender(<ConversationLanguageField value="ja" onChange={vi.fn()} />);
    expect(picker()).toHaveTextContent('Japanese — 日本語');
    expect(screen.queryByLabelText('Output language tag')).toBeNull();
  });

  it('adopts a peer edit when the member leaves the Other field untouched', () => {
    const onChange = vi.fn();
    const { rerender } = render(<ConversationLanguageField value="ca" onChange={onChange} />);
    fireEvent.focus(tagInput());
    rerender(<ConversationLanguageField value="eu" onChange={onChange} />);
    fireEvent.blur(tagInput());
    expect(onChange).not.toHaveBeenCalled();
    expect(tagInput().value).toBe('eu');
  });

  it('still commits what the member typed after a peer edit', () => {
    const onChange = vi.fn();
    const { rerender } = render(<ConversationLanguageField value="ca" onChange={onChange} />);
    fireEvent.focus(tagInput());
    rerender(<ConversationLanguageField value="eu" onChange={onChange} />);
    fireEvent.change(tagInput(), { target: { value: 'gl' } });
    fireEvent.blur(tagInput());
    expect(onChange).toHaveBeenCalledWith('gl');
  });

  // A peer's pick of a listed language or Default used to unmount the Other
  // field under the member's cursor and drop the pending edit.
  it.each([
    ['a listed language', 'ja'],
    ['Default', null],
  ])('keeps the Other field while the member types and a peer picks %s', async (_, peer) => {
    const onChange = vi.fn();
    const { rerender } = render(<ConversationLanguageField value="ca" onChange={onChange} />);
    await userEvent.click(tagInput());
    await userEvent.clear(tagInput());
    await userEvent.type(tagInput(), 'g');
    rerender(<ConversationLanguageField value={peer} onChange={onChange} />);
    expect(document.activeElement).toBe(tagInput());
    await userEvent.type(tagInput(), 'l');
    expect(tagInput().value).toBe('gl');
    await userEvent.tab();
    expect(onChange).toHaveBeenLastCalledWith('gl');
  });

  it.each([
    ['a listed language', 'ja', 'Japanese — 日本語'],
    ['Default', null, 'Default (not set)'],
  ])(
    'adopts a peer pick of %s when the member leaves the field untouched',
    async (_, peer, shown) => {
      const onChange = vi.fn();
      const { rerender } = render(<ConversationLanguageField value="ca" onChange={onChange} />);
      await userEvent.click(tagInput());
      rerender(<ConversationLanguageField value={peer} onChange={onChange} />);
      expect(document.activeElement).toBe(tagInput());
      await userEvent.tab();
      expect(onChange).not.toHaveBeenCalled();
      expect(picker()).toHaveTextContent(shown);
      expect(screen.queryByLabelText('Output language tag')).toBeNull();
    },
  );

  it('keeps an invalid edit and its error in view after a peer picks a listed language', async () => {
    const onChange = vi.fn();
    const onInvalidChange = vi.fn();
    const { rerender } = render(
      <ConversationLanguageField
        value="ca"
        onChange={onChange}
        onInvalidChange={onInvalidChange}
      />,
    );
    await userEvent.click(tagInput());
    await userEvent.clear(tagInput());
    await userEvent.type(tagInput(), 'portuguese');
    rerender(
      <ConversationLanguageField
        value="ja"
        onChange={onChange}
        onInvalidChange={onInvalidChange}
      />,
    );
    await userEvent.tab();
    expect(onChange).not.toHaveBeenCalled();
    expect(tagInput().value).toBe('portuguese');
    expect(screen.getByText(/BCP 47/, { selector: '.text-destructive' })).toBeTruthy();
    expect(onInvalidChange).toHaveBeenLastCalledWith(true);
  });

  it('closes an Other field the member opened when the shared value changes before an untouched blur', async () => {
    const { rerender } = render(<ConversationLanguageField value="ja" onChange={vi.fn()} />);
    await choose('Other (BCP 47 tag)…');
    await userEvent.click(tagInput());
    rerender(<ConversationLanguageField value="ko" onChange={vi.fn()} />);
    await userEvent.tab();
    expect(picker()).toHaveTextContent('Korean — 한국어');
    expect(screen.queryByLabelText('Output language tag')).toBeNull();
  });

  it('keeps an Other field the member opened after an untouched blur with no shared change', async () => {
    render(<ConversationLanguageField value={null} onChange={vi.fn()} />);
    await choose('Other (BCP 47 tag)…');
    await userEvent.click(tagInput());
    await userEvent.tab();
    expect(tagInput()).toBeTruthy();
  });

  it('follows the shared value again when the field is disabled while focused', async () => {
    const onChange = vi.fn();
    const { rerender } = render(<ConversationLanguageField value="ca" onChange={onChange} />);
    await userEvent.click(tagInput());
    await userEvent.type(tagInput(), 'x');
    rerender(<ConversationLanguageField value="ca" onChange={onChange} disabled />);
    rerender(<ConversationLanguageField value="ja" onChange={onChange} disabled />);
    expect(picker()).toHaveTextContent('Japanese — 日本語');
    expect(screen.queryByLabelText('Output language tag')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });
});
