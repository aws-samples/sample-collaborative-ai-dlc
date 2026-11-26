import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Route, Routes, RouterProvider, useSearchParams } from 'react-router';
import { UnsavedChangesGuard } from '@/components/UnsavedChangesGuard';

const setOAuthConfig = vi.fn();

vi.mock('@/services/trackers', () => ({
  trackersService: {
    setOAuthConfig: (...args: unknown[]) => setOAuthConfig(...args),
  },
}));

import { OAuthAppConfigForm } from './OAuthAppConfigForm';

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const renderSetup = () =>
  render(<OAuthAppConfigForm providerId="github-issues" configured={false} onSaved={() => {}} />);

describe('OAuthAppConfigForm', () => {
  it('shows the callback URL for the deployment canonical origin, copyable, during setup', async () => {
    // The backend builds its redirect URI from the same canonical hostname, so
    // the value an admin pastes into the provider has to match it.
    vi.stubEnv('VITE_APP_ORIGIN', 'https://aidlc.example.com');
    renderSetup();

    expect(
      await screen.findByText('https://aidlc.example.com/github/callback'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy Callback URL' })).toBeInTheDocument();
  });

  it('shows the canonical callback URL even when browsed via another hostname', async () => {
    vi.stubEnv('VITE_APP_ORIGIN', 'https://aidlc.example.com');
    renderSetup();

    expect(screen.queryByText(`${window.location.origin}/github/callback`)).not.toBeInTheDocument();
  });

  it('warns that the callback URL differs from the browsing hostname during setup', () => {
    vi.stubEnv('VITE_APP_ORIGIN', 'https://aidlc.example.com');
    renderSetup();
    expect(screen.getByText(/not this deployment.s canonical hostname/)).toBeVisible();
    expect(screen.getByText('https://aidlc.example.com/github/callback')).toBeVisible();
  });

  it('shows no hostname warning for stored credentials, in the summary or while rotating', async () => {
    const user = userEvent.setup();
    vi.stubEnv('VITE_APP_ORIGIN', 'https://aidlc.example.com');
    render(<OAuthAppConfigForm providerId="jira-cloud" configured onSaved={() => {}} />);
    expect(screen.getByText('Credentials stored securely')).toBeVisible();
    expect(screen.queryByText(/not this deployment.s canonical hostname/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Rotate/ }));
    expect(screen.getByLabelText('Client ID')).toBeVisible();
    expect(screen.queryByText(/not this deployment.s canonical hostname/)).not.toBeInTheDocument();
  });

  it('shows no hostname warning on the canonical hostname', () => {
    vi.stubEnv('VITE_APP_ORIGIN', window.location.origin);
    renderSetup();
    expect(screen.queryByText(/not this deployment.s canonical hostname/)).not.toBeInTheDocument();
  });

  it('falls back to the browsing origin when no canonical origin is configured', async () => {
    vi.stubEnv('VITE_APP_ORIGIN', '');
    renderSetup();

    expect(
      await screen.findByText(`${window.location.origin}/github/callback`),
    ).toBeInTheDocument();
  });

  it('the setup guide is one click away and lists the registration steps', async () => {
    const user = userEvent.setup();
    renderSetup();

    expect(
      screen.queryByRole('link', { name: /GitHub Developer Settings/ }),
    ).not.toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: 'Setup guide' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('link', { name: /GitHub Developer Settings/ })).toBeVisible();
    expect(screen.getByText(/New OAuth App/)).toBeVisible();
  });

  it('stored credentials are a summary with Rotate; the callback URL stays reachable in Technical details', async () => {
    const user = userEvent.setup();
    vi.stubEnv('VITE_APP_ORIGIN', 'https://aidlc.example.com');
    render(<OAuthAppConfigForm providerId="gitlab-issues" configured onSaved={() => {}} />);

    expect(screen.getByText('Credentials stored securely')).toBeVisible();
    expect(screen.queryByLabelText('Client ID')).not.toBeInTheDocument();
    expect(screen.queryByText('https://aidlc.example.com/gitlab/callback')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Technical details' }));
    expect(screen.getByText('https://aidlc.example.com/gitlab/callback')).toBeVisible();

    await user.click(screen.getByRole('button', { name: /Rotate/ }));
    expect(screen.getByLabelText('Client ID')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Credentials stored securely')).toBeVisible();
  });

  it('a rotation saves, collapses back and confirms on the summary', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    setOAuthConfig.mockResolvedValue(undefined);
    render(<OAuthAppConfigForm providerId="gitlab-issues" configured onSaved={onSaved} />);

    await user.click(screen.getByRole('button', { name: /Rotate/ }));
    await user.type(screen.getByLabelText('Client ID'), 'id');
    await user.type(screen.getByLabelText('Client Secret'), 'secret');
    await user.click(screen.getByRole('button', { name: 'Save credentials' }));

    expect(setOAuthConfig).toHaveBeenCalledWith('gitlab-issues', 'id', 'secret');
    expect(await screen.findByText('Credentials updated')).toBeVisible();
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText('Client ID')).not.toBeInTheDocument();
  });

  it('typed credentials are guarded against leaving the tab (CF12)', async () => {
    const user = userEvent.setup();
    function Page() {
      const [, setSearchParams] = useSearchParams();
      return (
        <main>
          <OAuthAppConfigForm providerId="github-issues" configured={false} onSaved={() => {}} />
          <button type="button" onClick={() => setSearchParams({ tab: 'trackers' })}>
            Go to Trackers
          </button>
        </main>
      );
    }
    const router = createMemoryRouter(
      [
        {
          path: '*',
          element: (
            <UnsavedChangesGuard>
              <Routes>
                <Route path="/admin" element={<Page />} />
              </Routes>
            </UnsavedChangesGuard>
          ),
        },
      ],
      { initialEntries: ['/admin?tab=source-control'] },
    );
    render(<RouterProvider router={router} />);

    await user.type(screen.getByLabelText('Client ID'), 'abc');
    await user.click(screen.getByRole('button', { name: 'Go to Trackers' }));

    expect(await screen.findByRole('alertdialog')).toHaveTextContent('Discard unsaved changes?');
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(router.state.location.search).toBe('?tab=source-control');
    expect(screen.getByLabelText('Client ID')).toHaveValue('abc');
  });
});
