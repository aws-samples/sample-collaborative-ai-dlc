import { StrictMode } from 'react';
import { render, screen, waitFor } from '@/test/query';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const layout = vi.hoisted(() => ({ panelsInline: false }));
vi.mock('@/hooks/usePanelsInline', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/usePanelsInline')>()),
  usePanelsInline: () => layout.panelsInline,
}));

import { GitOAuthCallback } from './GitOAuthCallback';

beforeEach(() => {
  layout.panelsInline = false;
});
afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});
function CurrentLocation() {
  const { pathname, search } = useLocation();
  return <span data-testid="current-location">{pathname + search}</span>;
}
function show(query: string, provider = 'github-issues') {
  render(
    <StrictMode>
      <MemoryRouter initialEntries={[`/${provider.replace(/-issues$/, '')}/callback?${query}`]}>
        <CurrentLocation />
        <GitOAuthCallback trackerProviderId={provider} />
      </MemoryRouter>
    </StrictMode>,
  );
}

it('returns a declined connection to its settings tab without restarting the picker', () => {
  const exchange = vi.fn();
  vi.stubGlobal('fetch', exchange);
  sessionStorage.setItem(
    'oauth_return_to',
    '/space/example/settings?tab=trackers&addJiraProject=1#connections',
  );
  show('error=access_denied');
  expect(screen.getByText('Authorization was not granted.')).toBeVisible();
  expect(screen.getByRole('link', { name: 'Back to space settings' })).toHaveAttribute(
    'href',
    '/space/example/settings?tab=trackers#connections',
  );
  expect(exchange).not.toHaveBeenCalled();
});

it('exchanges a single-use code once when effects replay, and keeps query values intact', async () => {
  const exchange = vi.fn().mockResolvedValue({ json: async () => ({ success: true }) });
  vi.stubGlobal('fetch', exchange);
  show('code=sample%2Bcode&state=a%26b');
  await waitFor(() => expect(screen.getByRole('heading', { name: /connected$/ })).toBeVisible());
  expect(exchange).toHaveBeenCalledTimes(1);
  expect(exchange.mock.calls[0][0]).toContain('code=sample%2Bcode&state=a%26b');
});

it.each<{ params: Record<string, string>; message: string }>([
  {
    params: {
      error: 'invalid_client',
      error_description: 'AADSTS650052: Missing service principal.',
    },
    message: 'AADSTS650052: Missing service principal.',
  },
  { params: { error: 'access_denied' }, message: 'Authorization was not granted.' },
  { params: {}, message: 'The authorization link is incomplete. Start the connection again.' },
])('shows "$message" without exchanging credentials', ({ params, message }) => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  show(new URLSearchParams(params).toString(), 'azure-devops');
  expect(screen.getByText(message)).toBeInTheDocument();
  expect(fetch).not.toHaveBeenCalled();
});

it('sends a long Entra code and signed state in the POST body', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ error: 'Example exchange error' }));
  vi.stubGlobal('fetch', fetch);
  const params = { code: `${'x'.repeat(2500)}+/=`, state: 'signed+/=state' };
  show(new URLSearchParams({ ...params, session_state: 'unneeded' }).toString(), 'azure-devops');
  expect(await screen.findByText('Example exchange error')).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    `${import.meta.env.VITE_API_BASE_URL}/azure-devops/callback`,
    { method: 'POST', body: new URLSearchParams(params), referrerPolicy: 'no-referrer' },
  );
});

it.each(['github', 'gitlab', 'bitbucket'])('keeps the %s GET callback', async (provider) => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ error: 'Example exchange error' }));
  vi.stubGlobal('fetch', fetch);
  show(
    new URLSearchParams({ code: 'example+code', state: 'signed/state' }).toString(),
    `${provider}-issues`,
  );
  expect(await screen.findByText('Example exchange error')).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    `${import.meta.env.VITE_API_BASE_URL}/${provider}/callback?code=example%2Bcode&state=signed%2Fstate`,
  );
});

it.each([
  [false, '/spaces'],
  [true, '/dashboard'],
])(
  'without a settings page to resume, continues the Create space flow where the spaces are (inline: %s)',
  async (panelsInline, home) => {
    layout.panelsInline = panelsInline;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json: async () => ({ success: true }) }));
    show('code=sample&state=s');
    await waitFor(
      () =>
        expect(screen.getByTestId('current-location')).toHaveTextContent(
          `${home}?reopenCreateSpace=1&gitProvider=github`,
        ),
      { timeout: 3000 },
    );
  },
);

it('carries the self-managed GitLab instance back to the Create space flow', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      json: async () => ({ success: true, instance: 'git.example.org' }),
    }),
  );
  render(
    <MemoryRouter initialEntries={['/gitlab/callback?code=sample&state=s']}>
      <CurrentLocation />
      <GitOAuthCallback trackerProviderId="gitlab-issues" />
    </MemoryRouter>,
  );
  await waitFor(
    () =>
      expect(screen.getByTestId('current-location')).toHaveTextContent(
        '/spaces?reopenCreateSpace=1&gitProvider=gitlab&gitlabInstance=git.example.org',
      ),
    { timeout: 3000 },
  );
});

it('labels the error return by its destination', () => {
  layout.panelsInline = true;
  vi.stubGlobal('fetch', vi.fn());
  show('error=access_denied');
  expect(screen.getByRole('link', { name: 'Back to My work' })).toHaveAttribute(
    'href',
    '/dashboard',
  );
});
