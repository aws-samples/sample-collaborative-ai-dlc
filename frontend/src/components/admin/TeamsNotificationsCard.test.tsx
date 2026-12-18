import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock('@/services/api', () => ({ api }));
import { queryClient } from '@/lib/queryClient';
import { TeamsNotificationsCard } from './TeamsNotificationsCard';
import type { TeamsNotificationSettings } from '@/services/notificationSettings';

const PATH = '/admin/notification-settings/teams';
const TENANT = '11111111-2222-3333-4444-555555555555';
const CLIENT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
let stored: TeamsNotificationSettings;

beforeEach(() => {
  queryClient.clear();
  vi.clearAllMocks();
  stored = {
    revision: 0,
    state: 'not_configured',
    appConfigured: false,
    tenantId: null,
    clientId: null,
    checkedAt: null,
    issue: null,
    accountRedirectUri: 'https://platform.example.com/teams/account/callback',
  };
  api.get.mockImplementation(async () => structuredClone(stored));
  api.put.mockImplementation(async (_path, { revision, tenantId, clientId }) => {
    stored = {
      ...stored,
      revision: revision + 1,
      state: 'configured',
      appConfigured: true,
      tenantId,
      clientId,
    };
    return structuredClone(stored);
  });
  api.post.mockImplementation(async () => {
    stored = { ...stored, state: 'configured', issue: null, checkedAt: Date.now() };
    return structuredClone(stored);
  });
  api.delete.mockImplementation(async () => {
    stored = { ...stored, revision: stored.revision + 1, state: 'not_configured' };
  });
});

const connected = () => {
  stored = {
    ...stored,
    revision: 1,
    state: 'configured',
    appConfigured: true,
    tenantId: TENANT,
    clientId: CLIENT,
  };
};

const enterCredentials = async () => {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText('Directory (tenant) ID'), ` ${TENANT} `);
  await user.type(screen.getByLabelText('App (client) ID'), CLIENT);
  await user.type(screen.getByLabelText('Client secret'), 'test-client-secret');
  return user;
};

describe('Microsoft Teams admin card', () => {
  it('shows the Microsoft icon beside the title, hidden from screen readers', async () => {
    const { container } = render(<TeamsNotificationsCard />);

    await screen.findByLabelText('Client secret');
    const icon = container.querySelector('svg[aria-label="Microsoft"]');
    expect(icon).not.toBeNull();
    expect(icon?.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(screen.queryByRole('img', { name: 'Microsoft' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Microsoft Teams' })).toBeInTheDocument();
  });

  it('asks for the three bot credentials, with the secret hidden, before it can save', async () => {
    render(<TeamsNotificationsCard />);

    expect(await screen.findByLabelText('Client secret')).toHaveAttribute('type', 'password');
    expect(screen.getByRole('button', { name: 'Save and connect' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Check connection' })).not.toBeInTheDocument();
  });

  it('saves the trimmed credentials and then shows the stored IDs without the secret', async () => {
    render(<TeamsNotificationsCard />);
    const user = await enterCredentials();

    await user.click(screen.getByRole('button', { name: 'Save and connect' }));

    expect(api.put).toHaveBeenCalledWith(`${PATH}/app`, {
      revision: 0,
      tenantId: TENANT,
      clientId: CLIENT,
      clientSecret: 'test-client-secret',
    });
    expect(await screen.findByText(TENANT)).toBeVisible();
    expect(screen.getByText('Client secret stored securely')).toBeVisible();
    expect(screen.queryByLabelText('Client secret')).not.toBeInTheDocument();
    expect(screen.getByText('Configured')).toBeVisible();
  });

  it('keeps what was entered and shows the reason when Microsoft rejects the credentials', async () => {
    api.put.mockRejectedValueOnce(new Error('Check the client secret.'));
    render(<TeamsNotificationsCard />);
    const user = await enterCredentials();

    await user.click(screen.getByRole('button', { name: 'Save and connect' }));

    expect(await screen.findByText('Check the client secret.')).toBeVisible();
    expect(screen.getByLabelText('Client secret')).toHaveValue('test-client-secret');
    expect(screen.queryByText('Client secret stored securely')).not.toBeInTheDocument();
  });

  it('opens empty fields to replace the credentials and keeps the stored ones on Cancel', async () => {
    connected();
    const user = userEvent.setup();
    render(<TeamsNotificationsCard />);

    await user.click(await screen.findByRole('button', { name: 'Replace credentials' }));
    await user.type(screen.getByLabelText('Client secret'), 'discard-this');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.getByText('Client secret stored securely')).toBeVisible();
    expect(api.put).not.toHaveBeenCalled();
  });

  it('shows the issue of a failed check with the state that needs attention', async () => {
    connected();
    api.post.mockImplementationOnce(async () => {
      stored = {
        ...stored,
        state: 'error',
        issue: { code: 'TEAMS_CREDENTIALS_REJECTED', message: 'Check the client secret.' },
      };
      return structuredClone(stored);
    });
    const user = userEvent.setup();
    render(<TeamsNotificationsCard />);

    await user.click(await screen.findByRole('button', { name: 'Check connection' }));

    expect(api.post).toHaveBeenCalledWith(`${PATH}/check`, { revision: 1 });
    expect(await screen.findByText('Check the client secret.')).toBeVisible();
    expect(screen.getByText('Needs attention')).toBeVisible();
    expect(screen.queryByText('Microsoft Teams connection is working.')).not.toBeInTheDocument();
  });

  it('shows the conflict of a save that another admin overtook and keeps the form', async () => {
    api.put.mockRejectedValueOnce(
      new Error('Microsoft Teams settings changed. Reload and try again.'),
    );
    render(<TeamsNotificationsCard />);
    const user = await enterCredentials();

    await user.click(screen.getByRole('button', { name: 'Save and connect' }));

    expect(
      await screen.findByText('Microsoft Teams settings changed. Reload and try again.'),
    ).toBeVisible();
    expect(screen.getByLabelText('Client secret')).toHaveValue('test-client-secret');
  });

  it('keeps the bot configured and shows the issue when Microsoft cannot be reached', async () => {
    connected();
    api.post.mockImplementationOnce(async () => {
      stored = {
        ...stored,
        issue: {
          code: 'TEAMS_UNAVAILABLE',
          message: 'Microsoft Entra ID could not be reached. Try again later.',
        },
      };
      return structuredClone(stored);
    });
    const user = userEvent.setup();
    render(<TeamsNotificationsCard />);

    await user.click(await screen.findByRole('button', { name: 'Check connection' }));

    expect(
      await screen.findByText('Microsoft Entra ID could not be reached. Try again later.'),
    ).toBeVisible();
    expect(screen.getByText('Configured')).toBeVisible();
    expect(screen.queryByText('Microsoft Teams connection is working.')).not.toBeInTheDocument();
  });

  it('reports a working connection after a check', async () => {
    connected();
    const user = userEvent.setup();
    render(<TeamsNotificationsCard />);

    await user.click(await screen.findByRole('button', { name: 'Check connection' }));

    expect(await screen.findByRole('status')).toHaveTextContent(
      'Microsoft Teams connection is working.',
    );
  });

  it('confirms a disconnect, keeps the credentials and offers to connect again', async () => {
    connected();
    const user = userEvent.setup();
    render(<TeamsNotificationsCard />);

    await user.click(await screen.findByRole('button', { name: 'Disconnect' }));
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Disconnect' }),
    );

    expect(api.delete).toHaveBeenCalledWith(PATH, { revision: 1 });
    expect(await screen.findByRole('button', { name: 'Connect' })).toBeVisible();
    expect(screen.getByText('Client secret stored securely')).toBeVisible();
  });

  it('shows the account redirect URI to register, with a copy button', async () => {
    connected();
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<TeamsNotificationsCard />);

    await user.click(await screen.findByRole('button', { name: 'Setup guide' }));
    await user.click(screen.getByRole('button', { name: 'Copy Account redirect URI' }));

    expect(screen.getByText(/add the redirect URI below/)).toBeVisible();
    expect(screen.getByText('https://platform.example.com/teams/account/callback')).toBeVisible();
    expect(writeText).toHaveBeenCalledWith('https://platform.example.com/teams/account/callback');
  });

  it('leaves the account redirect URI out while the server has none', async () => {
    connected();
    stored.accountRedirectUri = null;
    const user = userEvent.setup();
    render(<TeamsNotificationsCard />);

    await user.click(await screen.findByRole('button', { name: 'Setup guide' }));

    expect(screen.queryByText('Account redirect URI')).not.toBeInTheDocument();
    expect(screen.queryByText(/add the redirect URI below/)).not.toBeInTheDocument();
  });

  it('links the steps for the Teams app of the bot, after the app registration and the Azure Bot', async () => {
    connected();
    const user = userEvent.setup();
    render(<TeamsNotificationsCard />);

    await user.click(await screen.findByRole('button', { name: 'Setup guide' }));

    const steps = screen.getAllByRole('listitem').map(({ textContent }) => textContent);
    expect(steps[0]).toMatch(/^In Microsoft Entra ID, register an app/);
    expect(steps[1]).toMatch(/^Create an Azure Bot resource .* uses this app registration/);
    expect(steps[2]).toMatch(/^Create and install the Teams app of the bot/);
    expect(
      screen.getByRole('link', { name: 'Create and install the Teams app of the bot' }),
    ).toHaveAttribute(
      'href',
      'https://github.com/aws-samples/sample-collaborative-ai-dlc/blob/main/docs/getting-started/setup.md#set-up-the-microsoft-side',
    );
  });

  it('blocks changes while a refresh failed and offers to try again', async () => {
    connected();
    render(<TeamsNotificationsCard />);
    await screen.findByText(TENANT);
    api.get.mockRejectedValue(new Error('offline'));

    await act(() => queryClient.refetchQueries());

    expect(await screen.findByText(/Couldn't refresh Microsoft Teams settings/)).toBeVisible();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Check connection' })).toBeDisabled(),
    );
  });
});
