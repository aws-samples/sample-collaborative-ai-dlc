import { StrictMode } from 'react';
import { render, screen, waitFor } from '@/test/query';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';

import { GitOAuthCallback } from './GitOAuthCallback';
import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';

// The exchange is sent as the person who is signed in.
vi.mock('@/services/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/auth')>()),
  authService: {
    resolveSession: async () => ({ session: { idToken: 'session-token' }, expired: false }),
  },
}));
const answer = (body: unknown, status = 200) =>
  vi.fn().mockImplementation(async () => Response.json(body, { status }));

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

it('returns successful Git authorization to the saved space wizard', async () => {
  vi.stubGlobal('fetch', answer({ success: true }));
  sessionStorage.setItem('oauth_return_to', '/spaces/new?resumeGit=1');
  const reposKey = qk.gitRepositoryList('bitbucket');
  queryClient.setQueryData(reposKey, { pages: [{ repos: [], nextPage: null }], pageParams: [1] });
  show('code=sample&state=s', 'bitbucket');
  await waitFor(
    () =>
      expect(screen.getByTestId('current-location')).toHaveTextContent('/spaces/new?resumeGit=1'),
    { timeout: 3000 },
  );
  expect(queryClient.getQueryData(reposKey)).toBeUndefined();
});

it('clears discovery only for the reauthorized GitLab host', async () => {
  vi.stubGlobal('fetch', answer({ success: true, instance: 'git.example.org' }));
  const changed = qk.gitRepositorySearch('gitlab', 'git.example.org', 'repo');
  const unchanged = qk.gitRepositorySearch('gitlab', undefined, 'repo');
  queryClient.setQueryData(changed, []);
  queryClient.setQueryData(unchanged, []);
  show('code=sample&state=s', 'gitlab-issues');
  await waitFor(() => expect(screen.getByRole('heading', { name: /connected$/ })).toBeVisible());
  await waitFor(() => expect(queryClient.getQueryData(changed)).toBeUndefined());
  expect(queryClient.getQueryData(unchanged)).toEqual([]);
});

it.each([
  ['github-issues', 'source-control'],
  ['gitlab-issues', 'general'],
  ['bitbucket', 'source-control'],
  ['bitbucket', 'general'],
  ['azure-devops', 'source-control'],
])('returns successful %s authorization to the %s settings tab', async (provider, tab) => {
  vi.stubGlobal('fetch', answer({ success: true }));
  const returnTo = `/space/example/settings?tab=${tab}`;
  sessionStorage.setItem('oauth_return_to', returnTo);
  show('code=sample&state=s', provider);
  await waitFor(() => expect(screen.getByTestId('current-location')).toHaveTextContent(returnTo), {
    timeout: 3000,
  });
  expect(sessionStorage.getItem('oauth_return_to')).toBeNull();
});

it('returns declined Git authorization to the connection step without restarting OAuth', () => {
  const exchange = vi.fn();
  vi.stubGlobal('fetch', exchange);
  sessionStorage.setItem('oauth_return_to', '/spaces/new?resumeGit=1');
  show('error=access_denied', 'bitbucket');
  expect(screen.getByRole('link')).toHaveAttribute('href', '/spaces/new?resumeGit=error');
  expect(exchange).not.toHaveBeenCalled();
});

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
  const exchange = answer({ success: true });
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
  {
    params: { error: 'access_denied' },
    message: 'Authorization was not granted.',
  },
  {
    params: {},
    message: 'The authorization link is incomplete. Start the connection again.',
  },
])('shows "$message" without exchanging credentials', ({ params, message }) => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  show(new URLSearchParams(params).toString(), 'azure-devops');
  expect(screen.getByText(message)).toBeInTheDocument();
  expect(fetch).not.toHaveBeenCalled();
});

it('sends a long Entra code and signed state in the POST body, with the session', async () => {
  const fetch = answer({ error: 'Example exchange error' }, 400);
  vi.stubGlobal('fetch', fetch);
  const params = { code: `${'x'.repeat(2500)}+/=`, state: 'signed+/=state' };
  show(new URLSearchParams({ ...params, session_state: 'unneeded' }).toString(), 'azure-devops');
  expect(await screen.findByText('Example exchange error')).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    `${import.meta.env.VITE_API_BASE_URL}/azure-devops/callback`,
    {
      method: 'POST',
      body: new URLSearchParams(params),
      referrerPolicy: 'no-referrer',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        Authorization: 'Bearer session-token',
      },
    },
  );
});

it.each(['github', 'gitlab', 'bitbucket'])(
  'keeps the %s GET callback and sends it with the session',
  async (provider) => {
    const fetch = answer({ error: 'Example exchange error' }, 400);
    vi.stubGlobal('fetch', fetch);
    show(
      new URLSearchParams({
        code: 'example+code',
        state: 'signed/state',
      }).toString(),
      `${provider}-issues`,
    );
    expect(await screen.findByText('Example exchange error')).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `${import.meta.env.VITE_API_BASE_URL}/${provider}/callback?code=example%2Bcode&state=signed%2Fstate`,
      { headers: { 'Content-Type': 'application/json', Authorization: 'Bearer session-token' } },
    );
  },
);

it('shows why the API refused an authorization that another account started', async () => {
  const refusal = 'This authorization was started by another account. Start the connection again.';
  vi.stubGlobal('fetch', answer({ error: refusal }, 403));
  show('code=sample&state=s');
  expect(await screen.findByText(refusal)).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'GitHub connection incomplete' })).toBeVisible();
});

it("shows the general text for an answer that is not the API's", async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async () => new Response('<html>Forbidden</html>', { status: 403 })),
  );
  show('code=sample&state=s');
  expect(
    await screen.findByText('Could not connect to GitHub. Try again from settings.'),
  ).toBeInTheDocument();
});

it('without a settings page to resume, continues the Create space flow on the Spaces dashboard', async () => {
  vi.stubGlobal('fetch', answer({ success: true }));
  show('code=sample&state=s');
  await waitFor(
    () =>
      expect(screen.getByTestId('current-location')).toHaveTextContent(
        '/dashboard?reopenCreateSpace=1&gitProvider=github',
      ),
    { timeout: 3000 },
  );
});

it.each(['github', 'gitlab'])(
  'carries the %s instance back to the Create space flow',
  async (provider) => {
    vi.stubGlobal('fetch', answer({ success: true, instance: 'git.example.org' }));
    render(
      <MemoryRouter initialEntries={[`/${provider}/callback?code=sample&state=s`]}>
        <CurrentLocation />
        <GitOAuthCallback trackerProviderId={`${provider}-issues`} />
      </MemoryRouter>,
    );
    await waitFor(
      () =>
        expect(screen.getByTestId('current-location')).toHaveTextContent(
          `/dashboard?reopenCreateSpace=1&gitProvider=${provider}&${provider}Instance=git.example.org`,
        ),
      { timeout: 3000 },
    );
  },
);

it('labels the error return by its destination', () => {
  vi.stubGlobal('fetch', vi.fn());
  show('error=access_denied');
  expect(screen.getByRole('link', { name: 'Back to spaces' })).toHaveAttribute(
    'href',
    '/dashboard',
  );
});
