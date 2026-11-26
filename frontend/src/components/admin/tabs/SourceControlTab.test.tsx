import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import type { TrackerProviderStatus } from '@/services/trackers';
import type { GitHubAdminConfig } from '@/services/gitProvider';
import type { CodeCommitAdminConfig } from '@/services/codecommit';

const getGitHubConfig = vi.fn();
const getCodeCommitConfig = vi.fn();
vi.mock('@/services/gitProvider', () => ({
  githubAdminService: { getConfig: (...args: unknown[]) => getGitHubConfig(...args) },
}));
vi.mock('@/services/codecommit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/codecommit')>();
  return {
    ...actual,
    codecommitAdminService: { getConfig: (...args: unknown[]) => getCodeCommitConfig(...args) },
  };
});
vi.mock('../GitHubSourceControlCard', () => ({
  GitHubSourceControlCard: ({
    config,
    onSaved,
  }: {
    config: GitHubAdminConfig;
    onSaved: (fresh: GitHubAdminConfig) => void;
  }) => (
    <div data-testid="github-app-method" data-app-id={config.appId ?? ''}>
      <button
        type="button"
        onClick={() =>
          onSaved({
            ...config,
            appId: '42',
            privateKeySet: true,
            appConfigured: true,
            appIdentity: 'aidlc-app',
          })
        }
      >
        Report GitHub App saved
      </button>
    </div>
  ),
}));
vi.mock('../CodeCommitSourceControlCard', () => ({
  CodeCommitSourceControlCard: ({
    config,
    onSaved,
  }: {
    config: CodeCommitAdminConfig;
    onSaved: (fresh: CodeCommitAdminConfig) => void;
  }) => (
    <div data-testid="codecommit-method" data-region={config.region ?? ''}>
      <button
        type="button"
        onClick={() =>
          onSaved({
            ...config,
            roleArn: 'arn:aws:iam::123456789012:role/aidlc',
            region: 'eu-west-1',
          })
        }
      >
        Report CodeCommit saved
      </button>
    </div>
  ),
}));
vi.mock('../PrStrategyCard', () => ({
  PrStrategyCard: () => <div data-testid="pr-strategy" />,
}));
const oauthForm = vi.hoisted(() => ({ real: false }));
vi.mock('../OAuthAppConfigForm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../OAuthAppConfigForm')>();
  return {
    OAuthAppConfigForm: (props: Parameters<typeof actual.OAuthAppConfigForm>[0]) =>
      oauthForm.real ? (
        <actual.OAuthAppConfigForm {...props} />
      ) : (
        <div data-testid={`oauth-${props.providerId}`} data-configured={String(props.configured)} />
      ),
  };
});

vi.mock('@/lib/settingsQueries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/settingsQueries')>();
  return {
    ...actual,
    githubAdminConfigQuery: () => ({
      ...actual.githubAdminConfigQuery(),
      queryFn: () => getGitHubConfig(),
    }),
    codecommitAdminConfigQuery: () => ({
      ...actual.codecommitAdminConfigQuery(),
      queryFn: () => getCodeCommitConfig(),
    }),
  };
});

import { SourceControlTab } from './SourceControlTab';
import { ApiError } from '@/services/api';

type OAuthSlot = 'github-issues' | 'gitlab-issues' | 'bitbucket-issues' | 'azure-devops';
const providers = (configured: Partial<Record<OAuthSlot, boolean>>): TrackerProviderStatus[] =>
  (['github-issues', 'gitlab-issues', 'bitbucket-issues', 'azure-devops'] as const).map((id) => ({
    id,
    label: id,
    instances: [id],
    configured: configured[id] ?? false,
  }));

const githubConfig = (overrides: Partial<GitHubAdminConfig> = {}): GitHubAdminConfig => ({
  oauthConfigured: false,
  appId: null,
  privateKeySet: false,
  appConfigured: false,
  appIdentity: null,
  ...overrides,
});
const codecommitConfig = (
  overrides: Partial<CodeCommitAdminConfig> = {},
): CodeCommitAdminConfig => ({
  principals: ['arn:aws:iam::999999999999:role/aidlc-credential-broker'],
  externalId: 'aidlc:0f8fad5b-d9cb-469f-a165-70867728950e',
  trustPolicy: {},
  permissionsPolicy: {},
  regions: ['eu-west-1'],
  roleArn: null,
  region: null,
  ...overrides,
});

const renderTab = (
  props: Partial<Parameters<typeof SourceControlTab>[0]> & {
    providers?: TrackerProviderStatus[];
  } = {},
) =>
  render(
    <SourceControlTab
      providers={props.providers ?? providers({})}
      providersLoading={props.providersLoading ?? false}
      providersFailed={props.providersFailed}
      onProvidersChanged={props.onProvidersChanged ?? vi.fn()}
    />,
  );

const trigger = (name: string | RegExp) => screen.getByRole('button', { name });
const expanded = (name: string | RegExp) => trigger(name).getAttribute('aria-expanded');
/** Titles of the top-level option cards, in document order. */
const featuredTitles = () =>
  [
    ...document.querySelectorAll(
      '[data-slot="config-section"] > [data-slot="disclosure"]:not([data-variant="section"])',
    ),
  ].map((card) => card.querySelector('[data-slot="disclosure-title"]')?.textContent?.trim());

beforeEach(() => {
  vi.clearAllMocks();
  oauthForm.real = false;
  vi.stubEnv('VITE_APP_ORIGIN', '');
  getGitHubConfig.mockResolvedValue(githubConfig());
  getCodeCommitConfig.mockResolvedValue(codecommitConfig());
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('SourceControlTab — one question per screen', () => {
  it('nothing configured: one empty state with a single primary action, every option grouped below', async () => {
    renderTab();

    expect(await screen.findByText('Connect a code host')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Connect GitHub' })).toBeVisible();
    // GitHub OAuth is the primary action, so the group counts the four others only.
    const group = trigger('Other code hosts and methods');
    expect(group).toHaveAttribute('aria-expanded', 'false');
    // No option is open, so no credential form is mounted.
    expect(screen.queryByTestId('oauth-github-issues')).not.toBeInTheDocument();
    expect(screen.queryByTestId('github-app-method')).not.toBeInTheDocument();
    expect(screen.queryByTestId('codecommit-method')).not.toBeInTheDocument();
    // No status summary when nothing is set up: the empty state is the answer.
    expect(screen.queryByText(/\d (configured|incomplete)/)).not.toBeInTheDocument();
    expect(screen.getByTestId('pr-strategy')).toBeVisible();
  });

  it('the primary action opens the GitHub OAuth setup and keeps the other options grouped', async () => {
    const user = userEvent.setup();
    renderTab();

    await user.click(await screen.findByRole('button', { name: 'Connect GitHub' }));

    expect(screen.queryByText('Connect a code host')).not.toBeInTheDocument();
    expect(expanded('GitHub OAuth app')).toBe('true');
    expect(screen.getByTestId('oauth-github-issues')).toHaveAttribute('data-configured', 'false');
    expect(trigger('Other code hosts and methods')).toHaveAttribute('aria-expanded', 'false');

    // Closing the started option returns to the empty state.
    await user.click(trigger('GitHub OAuth app'));
    expect(screen.getByText('Connect a code host')).toBeVisible();
  });

  it('the alternatives stay findable: opening the group reveals collapsed rows with their forms one click away', async () => {
    const user = userEvent.setup();
    renderTab();

    await user.click(await screen.findByRole('button', { name: 'Other code hosts and methods' }));
    for (const name of [
      'GitHub App',
      'GitLab OAuth app',
      'Bitbucket OAuth app',
      'Azure Repos',
      'AWS CodeCommit',
    ]) {
      expect(trigger(name)).toHaveAttribute('aria-expanded', 'false');
    }
    expect(screen.queryByRole('button', { name: 'GitHub OAuth app' })).not.toBeInTheDocument();
    await user.click(trigger('Bitbucket OAuth app'));
    expect(screen.getByTestId('oauth-bitbucket-issues')).toBeVisible();
    expect(screen.queryByTestId('oauth-gitlab-issues')).not.toBeInTheDocument();
  });

  it('one configured host is open first; the unused hosts are collapsed into one group', async () => {
    renderTab({ providers: providers({ 'gitlab-issues': true }) });

    expect(await screen.findByRole('button', { name: 'GitLab OAuth app' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.getByTestId('oauth-gitlab-issues')).toBeVisible();
    expect(featuredTitles()).toEqual(['GitLab OAuth app']);
    expect(trigger('Other code hosts and methods')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Connect a code host')).not.toBeInTheDocument();
  });

  it('everything configured: each method is open and nothing is grouped', async () => {
    getGitHubConfig.mockResolvedValue(
      githubConfig({
        appId: '123456',
        privateKeySet: true,
        appConfigured: true,
        appIdentity: 'aidlc-app',
      }),
    );
    getCodeCommitConfig.mockResolvedValue(
      codecommitConfig({ roleArn: 'arn:aws:iam::000000000000:role/fixture', region: 'eu-west-1' }),
    );
    renderTab({
      providers: providers({
        'github-issues': true,
        'gitlab-issues': true,
        'bitbucket-issues': true,
        'azure-devops': true,
      }),
    });

    expect(await screen.findByText('aidlc-app')).toBeVisible();
    expect(featuredTitles()).toEqual([
      'GitHub OAuth app',
      'GitHub App',
      'GitLab OAuth app',
      'Bitbucket OAuth app',
      'Azure Repos',
      'AWS CodeCommit',
    ]);
    for (const name of featuredTitles()) expect(expanded(name as string)).toBe('true');
    expect(screen.queryByRole('button', { name: /Other code hosts/ })).not.toBeInTheDocument();
    // Truthful compact values in the headers.
    expect(screen.getByText('aidlc-app')).toBeVisible();
    expect(screen.getByText('eu-west-1')).toBeVisible();
  });

  it('an incomplete GitHub App stays collapsed with a warning and a next step', async () => {
    getGitHubConfig.mockResolvedValue(githubConfig({ privateKeySet: true }));
    renderTab({ providers: providers({ 'github-issues': true }) });

    const app = await screen.findByRole('button', { name: 'GitHub App' });
    expect(app).toHaveAttribute('aria-expanded', 'false');
    expect(expanded('GitHub OAuth app')).toBe('true');
    expect(screen.getByText('Setup incomplete')).toBeVisible();
    expect(screen.getByText('Add the App ID to finish, or clear the stored key.')).toBeVisible();
    expect(featuredTitles()).toEqual(['GitHub OAuth app', 'GitHub App']);
    expect(trigger('Other code hosts')).toHaveAttribute('aria-expanded', 'false');
  });

  it('a GitHub App that fails verification is open with its reason', async () => {
    getGitHubConfig.mockResolvedValue(
      githubConfig({
        appId: '123',
        privateKeySet: true,
        appConfigurationError: 'GitHub App credentials are invalid',
      }),
    );
    renderTab({ providers: providers({ 'github-issues': true }) });

    expect(await screen.findByText('Needs attention')).toBeVisible();
    expect(expanded('GitHub App')).toBe('true');
    expect(screen.getByTestId('github-app-method')).toBeVisible();
    // Needs-attention items come first so the problem is seen before the healthy method.
    expect(featuredTitles()).toEqual(['GitHub App', 'GitHub OAuth app']);
  });

  it('GitHub App status unavailable: warning pill + Retry visible without expanding; Retry reloads', async () => {
    const user = userEvent.setup();
    getGitHubConfig.mockRejectedValueOnce(new Error('fixture failure')).mockResolvedValueOnce(
      githubConfig({
        appId: '1',
        privateKeySet: true,
        appConfigured: true,
        appIdentity: 'aidlc-app',
      }),
    );
    renderTab({ providers: providers({ 'github-issues': true }) });

    const app = await screen.findByRole('button', { name: 'GitHub App' });
    expect(app).toHaveAttribute('aria-expanded', 'false');
    const card = app.closest('[data-slot="disclosure"]') as HTMLElement;
    expect(within(card).getByText('Status unavailable')).toBeVisible();
    expect(within(card).getByText('Status unavailable').closest('[data-tone]')).toHaveAttribute(
      'data-tone',
      'warning',
    );
    expect(screen.queryByText('Not configured')).not.toBeInTheDocument();

    await user.click(within(card).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(getGitHubConfig).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('aidlc-app')).toBeVisible();
    expect(expanded('GitHub App')).toBe('true');
  });

  it('expands a validated App when that is the only configured method', async () => {
    const user = userEvent.setup();
    getGitHubConfig.mockResolvedValue(
      githubConfig({
        appId: '123456',
        privateKeySet: true,
        appConfigured: true,
        appIdentity: 'aidlc-app',
      }),
    );
    renderTab();

    expect(await screen.findByRole('button', { name: 'GitHub App' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.getByTestId('github-app-method')).toBeVisible();
    expect(screen.getByText('aidlc-app')).toBeVisible();
    expect(featuredTitles()).toEqual(['GitHub App']);
    const group = trigger(/^Other code hosts/);
    expect(group).toHaveAttribute('aria-expanded', 'false');
    expect(
      trigger('GitHub App').compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'GitHub OAuth app' })).not.toBeInTheDocument();
    await user.click(group);
    expect(expanded('GitHub OAuth app')).toBe('false');
    expect(screen.queryByTestId('oauth-github-issues')).not.toBeInTheDocument();
  });

  it('does not turn a missing provider status into a false “No credentials” state', async () => {
    const user = userEvent.setup();
    renderTab({
      providers: providers({}).filter((provider) => provider.id !== 'gitlab-issues'),
    });

    const gitlab = await screen.findByRole('button', { name: 'GitLab OAuth app' });
    expect(gitlab).toHaveAttribute('aria-expanded', 'false');
    const card = gitlab.closest('[data-slot="disclosure"]') as HTMLElement;
    expect(within(card).getByText('Status unavailable')).toBeVisible();
    expect(within(card).queryByText('Not configured')).not.toBeInTheDocument();

    await user.click(gitlab);
    expect(
      within(card).getByText(
        /status could not be checked\. Retry before changing these credentials/i,
      ),
    ).toBeVisible();
    expect(screen.queryByTestId('oauth-gitlab-issues')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Client ID')).not.toBeInTheDocument();
  });

  it('a non-admin CodeCommit read (403) shows status unavailable and never the principals or external id', async () => {
    getCodeCommitConfig.mockRejectedValue(new Error('Platform admin required'));
    renderTab();

    const cc = await screen.findByRole('button', { name: 'AWS CodeCommit' });
    const card = cc.closest('[data-slot="disclosure"]') as HTMLElement;
    expect(within(card).getByText('Status unavailable')).toBeVisible();
    expect(within(card).getByRole('button', { name: 'Retry' })).toBeVisible();
    expect(screen.queryByText(/aidlc-credential-broker/)).not.toBeInTheDocument();
    expect(screen.queryByText(/0f8fad5b/)).not.toBeInTheDocument();
  });

  it('a non-admin (403) sees an error, never the principals or external id', async () => {
    const user = userEvent.setup();
    getCodeCommitConfig.mockRejectedValue(new ApiError(403, 'Platform admin required', {}));
    renderTab();

    const cc = await screen.findByRole('button', { name: 'AWS CodeCommit' });
    const card = cc.closest('[data-slot="disclosure"]') as HTMLElement;
    expect(within(card).getByText('Status unavailable')).toBeVisible();
    expect(within(card).queryByText('Not configured')).not.toBeInTheDocument();

    await user.click(cc);
    expect(within(card).getByText(/Platform admin required/)).toBeVisible();
    expect(screen.queryByTestId('codecommit-method')).not.toBeInTheDocument();
    expect(screen.queryByText(/aidlc-credential-broker/)).not.toBeInTheDocument();
    expect(screen.queryByText(/0f8fad5b/)).not.toBeInTheDocument();
  });

  it('can retry a failed CodeCommit status read and does not label the method unconfigured', async () => {
    const user = userEvent.setup();
    getCodeCommitConfig
      .mockRejectedValueOnce(new Error('Temporary outage'))
      .mockResolvedValueOnce(
        codecommitConfig({ roleArn: 'arn:aws:iam::123456789012:role/aidlc', region: 'eu-west-1' }),
      );
    renderTab();

    const cc = await screen.findByRole('button', { name: 'AWS CodeCommit' });
    const card = cc.closest('[data-slot="disclosure"]') as HTMLElement;
    expect(within(card).getByText('Status unavailable')).toBeVisible();
    expect(screen.queryByText('Not configured')).not.toBeInTheDocument();

    await user.click(within(card).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(getCodeCommitConfig).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('codecommit-method')).toHaveAttribute(
      'data-region',
      'eu-west-1',
    );
    expect(expanded('AWS CodeCommit')).toBe('true');
  });

  it('a tracker-provider failure is an alert above the section, not a replacement of it', async () => {
    const user = userEvent.setup();
    const onProvidersChanged = vi.fn();
    getGitHubConfig.mockResolvedValue(
      githubConfig({
        appId: '1',
        privateKeySet: true,
        appConfigured: true,
        appIdentity: 'aidlc-app',
      }),
    );
    renderTab({ providers: [], providersFailed: true, onProvidersChanged });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Code host statuses could not be loaded');
    // The methods that do not depend on that call keep working.
    expect(expanded('GitHub App')).toBe('true');
    expect(screen.getByTestId('github-app-method')).toBeVisible();
    expect(trigger('Other code hosts')).toBeInTheDocument();
    // The OAuth slots are honest about what is unknown and stay collapsed.
    for (const name of ['GitHub OAuth app', 'GitLab OAuth app', 'Bitbucket OAuth app']) {
      expect(trigger(name)).toHaveAttribute('aria-expanded', 'false');
    }
    expect(screen.getAllByText('Status unavailable')).toHaveLength(4);
    expect(screen.queryByText('Not configured')).not.toBeInTheDocument();

    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(onProvidersChanged).toHaveBeenCalledTimes(1);
  });

  it('keeps a stable order after a save: the new method joins the configured ones without reshuffling them', async () => {
    const user = userEvent.setup();
    renderTab({ providers: providers({ 'gitlab-issues': true }) });

    await screen.findByRole('button', { name: 'GitLab OAuth app' });
    await user.click(trigger('Other code hosts and methods'));
    await user.click(trigger('AWS CodeCommit'));
    await user.click(screen.getByRole('button', { name: 'Report CodeCommit saved' }));

    await waitFor(() => expect(featuredTitles()).toEqual(['GitLab OAuth app', 'AWS CodeCommit']));
    expect(expanded('AWS CodeCommit')).toBe('true');
    expect(screen.getByText('eu-west-1')).toBeVisible();
    expect(trigger('Other code hosts and methods')).toBeInTheDocument();
  });

  it('shows a layout skeleton until the first status read of every method settles', async () => {
    let resolveGitHub: (value: GitHubAdminConfig) => void = () => {};
    getGitHubConfig.mockReturnValue(
      new Promise<GitHubAdminConfig>((resolve) => {
        resolveGitHub = resolve;
      }),
    );
    renderTab({ providers: [], providersLoading: true });

    expect(screen.getAllByRole('status').length).toBeGreaterThan(0);
    expect(screen.queryByText('Connect a code host')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Other code hosts/ })).not.toBeInTheDocument();
    resolveGitHub(githubConfig());
  });
});

describe('SourceControlTab — hostname warning with the real OAuth form', () => {
  beforeEach(() => {
    oauthForm.real = true;
    vi.stubEnv('VITE_APP_ORIGIN', 'https://aidlc.example.com');
  });

  it('warns once, in the GitHub OAuth setup, on a non-canonical hostname', async () => {
    const user = userEvent.setup();
    renderTab();

    await user.click(await screen.findByRole('button', { name: 'Connect GitHub' }));

    expect(screen.getAllByText(/not this deployment.s canonical hostname/)).toHaveLength(1);
    expect(screen.getByText('https://aidlc.example.com/github/callback')).toBeVisible();
  });

  it('shows no hostname warning when every OAuth app is stored', async () => {
    renderTab({
      providers: providers({
        'github-issues': true,
        'gitlab-issues': true,
        'bitbucket-issues': true,
        'azure-devops': true,
      }),
    });

    expect(await screen.findAllByText('Credentials stored securely')).toHaveLength(4);
    expect(screen.queryByText(/not this deployment.s canonical hostname/)).not.toBeInTheDocument();
  });
});
