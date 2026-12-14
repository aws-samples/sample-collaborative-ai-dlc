import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';

const callback = vi.hoisted(() => vi.fn());
vi.mock('@/services/notificationSettings', () => ({
  slackNotificationSettingsService: { callback },
}));
import SlackCallback from './SlackCallback';

function Location() {
  return <output aria-label="location">{useLocation().search}</output>;
}
function mount(query: string) {
  render(
    <StrictMode>
      <MemoryRouter initialEntries={[`/slack/callback${query}`]}>
        <Location />
        <Routes>
          <Route path="/slack/callback" element={<SlackCallback />} />
          <Route path="/admin" element={<h1>Platform Admin</h1>} />
        </Routes>
      </MemoryRouter>
    </StrictMode>,
  );
}
beforeEach(() => {
  callback.mockReset().mockResolvedValue({});
});
afterEach(cleanup);

describe('Slack OAuth callback', () => {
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
