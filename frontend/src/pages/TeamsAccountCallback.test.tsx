import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';

const callback = vi.hoisted(() => vi.fn());
vi.mock('@/services/notificationSettings', () => ({
  teamsAccountService: { callback },
}));
import TeamsAccountCallback from './TeamsAccountCallback';

function Location() {
  return <output aria-label="location">{useLocation().search}</output>;
}
function mount(query: string) {
  render(
    <StrictMode>
      <MemoryRouter initialEntries={[`/teams/account/callback${query}`]}>
        <Location />
        <Routes>
          <Route path="/teams/account/callback" element={<TeamsAccountCallback />} />
          <Route path="/account/settings" element={<h1>Account settings</h1>} />
        </Routes>
      </MemoryRouter>
    </StrictMode>,
  );
}
beforeEach(() => {
  callback.mockReset().mockResolvedValue({});
});
afterEach(cleanup);

describe('Microsoft Teams account callback', () => {
  it('links the account once, removes the code from the address and returns to Account settings', async () => {
    mount('?code=one-use-code&state=test-state');

    expect(await screen.findByRole('heading', { name: 'Microsoft Teams connected' })).toBeVisible();
    expect(callback).toHaveBeenCalledExactlyOnceWith('one-use-code', 'test-state');
    expect(screen.getByLabelText('location')).toHaveTextContent('');
    expect(
      await screen.findByRole('heading', { name: 'Account settings' }, { timeout: 2500 }),
    ).toBeVisible();
  });

  it('shows a failed sign-in without exchanging a code or showing the text of Microsoft', async () => {
    mount('?error=server_error&error_description=AADSTS50000%3A+untrusted-text&state=s');

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The Microsoft sign-in was not completed.',
    );
    expect(screen.queryByText(/untrusted-text|AADSTS/)).not.toBeInTheDocument();
    expect(callback).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'Back to Account settings' })).toHaveAttribute(
      'href',
      '/account/settings',
    );
  });

  it.each(['consent_required', 'interaction_required'])(
    'asks the person to turn to an administrator when Microsoft answers %s',
    async (error) => {
      mount(`?error=${error}&error_description=AADSTS65001%3A+untrusted-text&state=s`);

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Your organization has to approve this app before you can connect Microsoft Teams. Ask your Microsoft administrator.',
      );
      expect(screen.queryByText(/untrusted-text|AADSTS/)).not.toBeInTheDocument();
      expect(callback).not.toHaveBeenCalled();
    },
  );

  it('says the sign-in was cancelled or not allowed when Microsoft answers access_denied', async () => {
    mount('?error=access_denied&error_description=AADSTS65004%3A+untrusted-text&state=s');

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The Microsoft sign-in was cancelled or not allowed. Try again from Account settings, or ask your Microsoft administrator to approve this app.',
    );
    expect(screen.queryByText(/untrusted-text|AADSTS/)).not.toBeInTheDocument();
    expect(callback).not.toHaveBeenCalled();
  });

  it('refuses an incomplete link without calling the server', async () => {
    mount('?code=one-use-code');

    expect(await screen.findByRole('alert')).toHaveTextContent('The sign-in link is incomplete.');
    expect(callback).not.toHaveBeenCalled();
  });

  it('shows the message of a failed exchange with a way back', async () => {
    callback.mockRejectedValueOnce(
      new Error(
        'Microsoft Teams changed on this platform. Connect Microsoft Teams again from Account settings.',
      ),
    );

    mount('?code=one-use-code&state=test-state');

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Microsoft Teams changed on this platform.',
    );
    expect(
      screen.getByRole('heading', { name: 'Microsoft Teams connection incomplete' }),
    ).toBeVisible();
    expect(callback).toHaveBeenCalledTimes(1);
  });
});
