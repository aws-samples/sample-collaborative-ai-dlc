import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { GitProviderStatus } from '@/services/gitProvider';

const { getStatus, bind, unbind, providerStatus } = vi.hoisted(() => ({
  getStatus: vi.fn(),
  bind: vi.fn(),
  unbind: vi.fn(),
  providerStatus: { current: { connected: true } as GitProviderStatus },
}));

vi.mock('@/services/sourceControl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/sourceControl')>();
  return {
    ...actual,
    sourceControlService: { ...actual.sourceControlService, getStatus, bind, unbind },
  };
});
vi.mock('@/hooks/useGitProviderStatus', () => ({
  useGitProviderStatus: () => ({
    status: providerStatus.current,
    loading: false,
    error: null,
    refresh: vi.fn(),
  }),
}));
vi.mock('@/components/GitConnectButton', () => ({
  GitConnectButton: () => <span>connect-button</span>,
}));

import { SourceControlBindingSection } from './SourceControlBindingSection';
import type { Project } from '@/services/projects';

const REPO = 'group/web';
const project = {
  id: 'p1',
  gitProvider: 'gitlab',
  repos: [{ url: REPO, provider: 'gitlab' }],
} as unknown as Project;

const unbound = {
  ready: false,
  repositories: [
    {
      provider: 'gitlab',
      repo: REPO,
      authType: null,
      status: 'unbound',
      invalidReason: 'binding_required',
      capabilities: {},
      verifiedAt: null,
      updatedAt: null,
    },
  ],
};
const bound = {
  ready: true,
  repositories: [
    {
      ...unbound.repositories[0],
      authType: 'gitlab-platform',
      status: 'active',
      invalidReason: null,
      capabilities: { repositoryWrite: true },
      boundBy: 'Member Name',
      actor: 'platform-bot',
    },
  ],
};

const platform = (defaultAuthType: 'gitlab-oauth' | 'gitlab-platform') => ({
  connected: true,
  platformIdentity: { configured: true, defaultAuthType },
});

describe('SourceControlBindingSection, GitLab platform identity', () => {
  beforeEach(() => {
    getStatus.mockReset().mockResolvedValue(unbound);
    bind.mockReset().mockResolvedValue(bound);
    unbind.mockReset().mockResolvedValue(undefined);
    providerStatus.current = platform('gitlab-platform');
  });

  it('preselects the deployment default and binds without a delegation confirmation', async () => {
    render(<SourceControlBindingSection project={project} canEdit />);
    expect(
      await screen.findByText(
        /Commits and merge requests are made as the GitLab platform identity/,
      ),
    ).toBeInTheDocument();
    // The member still connects their own account, but delegates nothing.
    expect(screen.getByText('connect-button')).toBeInTheDocument();
    expect(screen.queryByText(/Delegate my connected identity/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Bind and verify' }));
    await waitFor(() => expect(bind).toHaveBeenCalledTimes(1));
    expect(bind).toHaveBeenCalledWith('p1', { gitlab: { authType: 'gitlab-platform' } });
    expect(await screen.findByText('platform-bot')).toBeInTheDocument();
  });

  it('keeps personal OAuth as the default when the deployment says so', async () => {
    providerStatus.current = platform('gitlab-oauth');
    render(<SourceControlBindingSection project={project} canEdit />);
    expect(await screen.findByText(/Delegate my connected identity/)).toBeInTheDocument();
    expect(
      screen.queryByText(/Commits and merge requests are made as the GitLab platform identity/),
    ).not.toBeInTheDocument();
  });

  it('keeps the way of an existing binding', async () => {
    providerStatus.current = platform('gitlab-oauth');
    getStatus.mockResolvedValue(bound);
    render(<SourceControlBindingSection project={project} canEdit />);
    expect(
      await screen.findByText(/You can bind only repositories your own GitLab account can push to/),
    ).toBeInTheDocument();
  });
});

describe('availableAuthOptions', () => {
  it('offers the GitLab platform identity only where the host has one, or a binding uses it', async () => {
    const { availableAuthOptions } = await vi.importActual<
      typeof import('@/services/sourceControl')
    >('@/services/sourceControl');
    const ways = (options: { authType: string }[]) => options.map((option) => option.authType);
    expect(ways(availableAuthOptions('gitlab'))).toEqual(['gitlab-oauth']);
    expect(ways(availableAuthOptions('gitlab', { platformIdentityConfigured: true }))).toEqual([
      'gitlab-oauth',
      'gitlab-platform',
    ]);
    expect(ways(availableAuthOptions('gitlab', { current: 'gitlab-platform' }))).toEqual([
      'gitlab-oauth',
      'gitlab-platform',
    ]);
    expect(ways(availableAuthOptions('github'))).toEqual(['github-app', 'github-oauth']);
  });
});
