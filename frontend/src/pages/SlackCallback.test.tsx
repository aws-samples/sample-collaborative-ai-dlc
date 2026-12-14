import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';

const callback = vi.hoisted(() => vi.fn());
const accountCallback = vi.hoisted(() => vi.fn());
vi.mock('@/services/notificationSettings', () => ({
  slackNotificationSettingsService: { callback },
  slackAccountService: { callback: accountCallback },
}));
import SlackCallback from './SlackCallback';

function Location() {
  return <output aria-label="location">{useLocation().search}</output>;
}
function mount(query: string, personal = false) {
  const path = personal ? '/slack/account/callback' : '/slack/callback';
  render(
    <StrictMode>
      <MemoryRouter initialEntries={[`${path}${query}`]}>
        <Location />
        <Routes>
          <Route path={path} element={<SlackCallback personal={personal} />} />
          <Route path="/admin" element={<h1>Platform Admin</h1>} />
          <Route path="/account/settings" element={<h1>Account settings</h1>} />
        </Routes>
      </MemoryRouter>
    </StrictMode>,
  );
}
beforeEach(() => {
  callback.mockReset().mockResolvedValue({});
  accountCallback.mockReset().mockResolvedValue({});
});
afterEach(cleanup);

describe('Slack OAuth callback', () => {
  it('links a personal account once and returns to Account settings', async () => {
    mount('?code=personal-code&state=personal-state', true);
    expect(await screen.findByRole('heading', { name: 'Slack connected' })).toBeVisible();
    expect(accountCallback).toHaveBeenCalledExactlyOnceWith('personal-code', 'personal-state');
    expect(callback).not.toHaveBeenCalled();
    expect(screen.getByLabelText('location')).toHaveTextContent('');
    expect(
      await screen.findByRole('heading', { name: 'Account settings' }, { timeout: 2500 }),
    ).toBeVisible();
  });
  it('returns a cancelled personal link to Account settings without exchanging a code', async () => {
    mount('?error=access_denied&error_description=untrusted-text', true);
    expect(await screen.findByRole('link', { name: 'Back to Account settings' })).toHaveAttribute(
      'href',
      '/account/settings',
    );
    expect(accountCallback).not.toHaveBeenCalled();
    expect(screen.queryByText('untrusted-text')).not.toBeInTheDocument();
  });
  it('exchanges once under StrictMode, removes query parameters and returns to admin notifications', async () => {
    mount('?code=one-use-code&state=test-state');
    expect(await screen.findByRole('heading', { name: 'Slack connected' })).toBeVisible();
    expect(callback).toHaveBeenCalledExactlyOnceWith('one-use-code', 'test-state');
    expect(screen.getByLabelText('location')).toHaveTextContent('');
    expect(
      await screen.findByRole('heading', { name: 'Platform Admin' }, { timeout: 2500 }),
    ).toBeVisible();
    expect(screen.getByLabelText('location')).toHaveTextContent('?tab=notifications');
  });
  it('handles cancellation without exchanging a code or displaying Slack-supplied error text', async () => {
    mount('?error=access_denied&error_description=untrusted-text');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Slack authorization was not approved.',
    );
    expect(screen.queryByText('untrusted-text')).not.toBeInTheDocument();
    expect(callback).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'Back to Platform Admin' })).toHaveAttribute(
      'href',
      '/admin?tab=notifications',
    );
  });
  it('shows a failed exchange with a way back to settings', async () => {
    callback.mockRejectedValueOnce(new Error('Slack settings changed. Reload and try again.'));
    mount('?code=one-use-code&state=test-state');
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Slack settings changed.'),
    );
    expect(callback).toHaveBeenCalledTimes(1);
  });
});
