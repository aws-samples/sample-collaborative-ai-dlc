import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const getAuthUrl = vi.hoisted(() => vi.fn());
vi.mock('../services/gitProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/gitProvider')>()),
  getGitProviderService: () => ({
    getAuthUrl,
    disconnect: vi.fn(),
  }),
  trackerIdForGitProvider: () => 'github-issues',
}));

vi.mock('@/hooks/useTrackerProviders', () => ({
  useTrackerProviders: () => ({
    providers: [{ id: 'github-issues', configured: true }],
    loading: false,
    failed: false,
  }),
}));

import { GitConnectButton } from './GitConnectButton';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('GitConnectButton', () => {
  it('explains the GHES email prerequisite before starting OAuth', () => {
    render(
      <GitConnectButton
        provider="github"
        instance="git.example.org:8443"
        connected={false}
        onDisconnect={vi.fn()}
      />,
    );
    expect(screen.getByText(/Before connecting, set a verified primary email/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'GitHub Enterprise email settings' })).toHaveAttribute(
      'href',
      'https://git.example.org:8443/settings/emails',
    );
    expect(getAuthUrl).not.toHaveBeenCalled();
  });

  it('does not show the GHES email prerequisite for GitHub.com', () => {
    render(<GitConnectButton provider="github" connected={false} onDisconnect={vi.fn()} />);
    expect(
      screen.queryByText(/Before connecting, set a verified primary email/),
    ).not.toBeInTheDocument();
  });

  it('saves wizard choices before redirecting a connected account to authorization', async () => {
    const location = { href: 'http://localhost/spaces/new' };
    vi.stubGlobal('location', location);
    getAuthUrl.mockResolvedValue({ url: 'https://bitbucket.org/oauth' });
    const beforeConnect = vi.fn(() => expect(location.href).toBe('http://localhost/spaces/new'));
    render(
      <GitConnectButton
        provider="bitbucket"
        connected
        allowReconnect
        beforeConnect={beforeConnect}
        onDisconnect={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Disconnect' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect Bitbucket' }));
    await waitFor(() => expect(location.href).toBe('https://bitbucket.org/oauth'));
    expect(beforeConnect).toHaveBeenCalledOnce();
  });

  it('keeps the wizard open and explains when its choices cannot be saved', async () => {
    const location = { href: 'http://localhost/spaces/new' };
    vi.stubGlobal('location', location);
    getAuthUrl.mockResolvedValue({ url: 'https://bitbucket.org/oauth' });
    render(
      <GitConnectButton
        provider="bitbucket"
        connected={false}
        reauthorizationRequired
        beforeConnect={() => {
          throw new Error('Could not save your space choices.');
        }}
        onDisconnect={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reauthorize Bitbucket' }));
    expect(await screen.findByText('Could not save your space choices.')).toBeVisible();
    expect(location.href).toBe('http://localhost/spaces/new');
    expect(screen.getByRole('button', { name: 'Reauthorize Bitbucket' })).toBeEnabled();
  });

  it('prompts an existing GitHub connection to grant missing scopes', () => {
    render(
      <GitConnectButton
        provider="github"
        connected={false}
        reauthorizationRequired
        missingScopes={['workflow']}
        onDisconnect={() => {}}
      />,
    );

    expect(screen.getByRole('button', { name: 'Reauthorize GitHub' })).toBeInTheDocument();
    expect(screen.getByText(/grant workflow permission/)).toBeInTheDocument();
  });

  it('keeps the normal connected state when reauthorization is not required', () => {
    render(<GitConnectButton provider="github" connected onDisconnect={() => {}} />);

    expect(screen.getByText('GitHub Connected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeInTheDocument();
  });
});
