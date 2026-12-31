import { act, fireEvent, render, screen } from '@/test/query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import { trackersService } from '@/services/trackers';
import JiraCallback from './JiraCallback';

const navigate = vi.hoisted(() => vi.fn());
vi.mock('react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useNavigate: () => navigate,
}));
vi.mock('@/services/trackers', () => ({
  trackersService: { finalizeJiraConnection: vi.fn() },
}));
// The exchange is sent as the person who is signed in.
vi.mock('@/services/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/auth')>()),
  authService: {
    resolveSession: async () => ({ session: { idToken: 'session-token' }, expired: false }),
  },
}));
const returnPath = '/space/project-1/settings?tab=trackers&addJiraProject=1';

beforeEach(() => {
  vi.useFakeTimers();
  navigate.mockReset();
  sessionStorage.clear();
  vi.mocked(trackersService.finalizeJiraConnection)
    .mockReset()
    .mockResolvedValue({ success: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function showCallback(response: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async () => Response.json(response)),
  );
  await act(async () => {
    render(
      <MemoryRouter initialEntries={['/trackers/callback/jira-cloud?code=example&state=example']}>
        <JiraCallback />
      </MemoryRouter>,
    );
  });
}

describe('Jira authorization return', () => {
  it('returns to the space wizard after authorization', async () => {
    sessionStorage.setItem('oauth_return_to', '/spaces/new?resumeJira=1');
    await showCallback({ success: true });
    await act(async () => vi.advanceTimersByTime(1200));
    expect(navigate).toHaveBeenCalledWith('/spaces/new?resumeJira=1', { replace: true });
  });
  it('resumes adding a project after single-site authorization', async () => {
    sessionStorage.setItem('oauth_return_to', returnPath);
    await showCallback({ success: true });
    await act(async () => vi.advanceTimersByTime(1200));
    expect(navigate).toHaveBeenCalledWith(returnPath, { replace: true });
    expect(sessionStorage.getItem('oauth_return_to')).toBeNull();
  });

  it('resumes adding a project after choosing an Atlassian site', async () => {
    sessionStorage.setItem('oauth_return_to', returnPath);
    await showCallback({
      pendingChoice: {
        ticket: 'example-ticket',
        resources: [
          {
            cloudId: 'site-1',
            name: 'Career Compass',
            host: 'example.atlassian.net',
          },
        ],
      },
    });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Connect' })));
    expect(trackersService.finalizeJiraConnection).toHaveBeenCalledWith('example-ticket', 'site-1');
    await act(async () => vi.advanceTimersByTime(1200));
    expect(navigate).toHaveBeenCalledWith(returnPath, { replace: true });
    expect(sessionStorage.getItem('oauth_return_to')).toBeNull();
  });

  it('never preselects a site and keeps Connect disabled until one is chosen', async () => {
    sessionStorage.setItem('oauth_return_to', returnPath);
    await showCallback({
      pendingChoice: {
        ticket: 'example-ticket',
        resources: [
          {
            cloudId: 'site-1',
            name: 'Career Compass',
            host: 'example.atlassian.net',
          },
          {
            cloudId: 'site-2',
            name: 'Other site',
            host: 'other.atlassian.net',
          },
        ],
      },
    });
    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(2);
    for (const radio of radios) expect(radio).not.toBeChecked();
    const connect = screen.getByRole('button', { name: 'Connect' });
    expect(connect).toBeDisabled();

    fireEvent.click(screen.getByRole('radio', { name: /Other site/ }));
    expect(connect).toBeEnabled();
    await act(async () => fireEvent.click(connect));
    expect(trackersService.finalizeJiraConnection).toHaveBeenCalledWith('example-ticket', 'site-2');
  });

  it.each([returnPath, null, '//example.com', 'https://example.com', '/account'])(
    'cancels site selection and clears the saved return path: %s',
    async (path) => {
      if (path) sessionStorage.setItem('oauth_return_to', path);
      await showCallback({
        pendingChoice: {
          ticket: 'example-ticket',
          resources: [
            {
              cloudId: 'site-1',
              name: 'Career Compass',
              host: 'example.atlassian.net',
            },
            {
              cloudId: 'site-2',
              name: 'Other site',
              host: 'other.atlassian.net',
            },
          ],
        },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(navigate).toHaveBeenCalledExactlyOnceWith(
        path === returnPath ? '/space/project-1/settings?tab=trackers' : '/dashboard',
        { replace: true },
      );
      expect(sessionStorage.getItem('oauth_return_to')).toBeNull();
      expect(trackersService.finalizeJiraConnection).not.toHaveBeenCalled();
    },
  );

  it.each([null, '//example.com', 'https://example.com'])(
    'uses the Spaces dashboard for a missing or external return path: %s',
    async (path) => {
      if (path) sessionStorage.setItem('oauth_return_to', path);
      await showCallback({ success: true });
      await act(async () => vi.advanceTimersByTime(1200));
      expect(navigate).toHaveBeenCalledWith('/dashboard', { replace: true });
    },
  );

  it('keeps authorization errors visible without returning to restart the flow', async () => {
    sessionStorage.setItem('oauth_return_to', returnPath);
    await showCallback({ error: 'Authorization failed' });
    expect(screen.getByText('Authorization failed')).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTime(5000));
    expect(navigate).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('oauth_return_to')).toBeNull();
  });

  it('clears the saved return path when the authorization code is missing', async () => {
    sessionStorage.setItem('oauth_return_to', returnPath);
    await act(async () => {
      render(
        <MemoryRouter initialEntries={['/trackers/callback/jira-cloud?error=access_denied']}>
          <JiraCallback />
        </MemoryRouter>,
      );
    });
    expect(screen.getByText('Authorization was not granted.')).toBeInTheDocument();
    expect(sessionStorage.getItem('oauth_return_to')).toBeNull();
  });
});
