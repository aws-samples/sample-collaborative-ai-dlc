import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PresenceAvatars } from './PresenceAvatars';

const people = (...names: string[]) =>
  new Map(names.map((name, i) => [i + 1, { name, color: '#3b82f6' }]));

describe('PresenceAvatars', () => {
  it('renders nothing when nobody else is here', () => {
    const { container } = render(<PresenceAvatars users={new Map()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the full name when the initial is hovered', async () => {
    render(<PresenceAvatars users={people('Ada Lovelace', 'Alan Turing')} />);
    const avatar = screen.getByRole('button', { name: 'Alan Turing' });
    expect(avatar).toHaveTextContent(/^A$/);
    expect(screen.queryByRole('tooltip')).toBeNull();
    await userEvent.hover(avatar);
    expect(await screen.findByRole('tooltip', { name: 'Alan Turing' })).toBeInTheDocument();
  });

  it('shows the full name on keyboard focus', async () => {
    render(<PresenceAvatars users={people('Ada Lovelace')} />);
    await userEvent.tab();
    expect(await screen.findByRole('tooltip', { name: 'Ada Lovelace' })).toBeInTheDocument();
  });

  it('names the people behind the overflow count', async () => {
    render(<PresenceAvatars users={people('Ada', 'Alan', 'Grace', 'Edsger')} maxVisible={2} />);
    const overflow = screen.getByText('+2');
    await userEvent.hover(overflow);
    expect(await screen.findByRole('tooltip', { name: 'Grace, Edsger' })).toBeInTheDocument();
  });

  it('labels a person without a name as Anonymous', () => {
    render(<PresenceAvatars users={people('')} />);
    expect(screen.getByRole('button', { name: 'Anonymous' })).toHaveTextContent('A');
  });
});
