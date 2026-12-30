import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock('@/services/api', () => ({ api }));
import { queryClient } from '@/lib/queryClient';
import { SlackNotificationsCard } from './SlackNotificationsCard';
import type { SlackNotificationSettings } from '@/services/notificationSettings';

const PATH = '/admin/notification-settings/slack';
let stored: SlackNotificationSettings;
beforeEach(() => {
  queryClient.clear();
  vi.clearAllMocks();
  stored = {
    revision: 0,
    state: 'not_configured',
    appConfigured: false,
    clientId: null,
    repliesEnabled: false,
    typedReplies: false,
    workspace: null,
    checkedAt: null,
    issue: null,
    redirectUri: 'https://canonical.example.com/slack/callback',
  };
  api.get.mockImplementation(async () => structuredClone(stored));
  api.put.mockImplementation(async (_path, { revision, clientId }) => {
    stored = { ...stored, revision: revision + 1, clientId, appConfigured: true };
    return structuredClone(stored);
  });
  api.post.mockImplementation(async () => {
    stored.checkedAt = Date.now();
    return structuredClone(stored);
  });
  api.delete.mockImplementation(async () => {
    stored = { ...stored, revision: stored.revision + 1, state: 'not_configured', workspace: null };
  });
});
const configured = (connected = false) => {
  stored = {
    ...stored,
    revision: 1,
    appConfigured: true,
    clientId: '123.456',
    ...(connected
      ? { state: 'configured' as const, workspace: { id: 'T123', name: 'Test workspace' } }
      : {}),
  };
};
const enterCredentials = async () => {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText('Client ID'), '123.456');
  await user.type(screen.getByLabelText('Client Secret'), 'test-client-secret');
  return user;
};

describe('Slack admin card', () => {
  it('follows the GitLab form and shows the canonical callback in its setup guide', async () => {
    const user = userEvent.setup();
    render(<SlackNotificationsCard />);
    expect(await screen.findByLabelText('Client Secret')).toHaveAttribute('type', 'password');
    expect(screen.getByRole('button', { name: 'Save credentials' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Add to Slack' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Setup guide' }));
    expect(screen.getByText(stored.redirectUri)).toBeVisible();
    expect(screen.getByText('chat:write')).toBeVisible();
  });
  it('saves app credentials, clears the secret and then offers Add to Slack', async () => {
    render(<SlackNotificationsCard />);
    const user = await enterCredentials();
    await user.click(screen.getByRole('button', { name: 'Save credentials' }));
    expect(api.put).toHaveBeenCalledWith(`${PATH}/app`, {
      revision: 0,
      clientId: '123.456',
      clientSecret: 'test-client-secret',
    });
    expect(await screen.findByRole('button', { name: 'Add to Slack' })).toBeVisible();
    expect(screen.getByText('Not configured')).toBeVisible();
    expect(screen.queryByLabelText('Client Secret')).not.toBeInTheDocument();
    expect(screen.getByText('Credentials updated')).toBeVisible();
  });
  it('sends a signing secret with the credentials and shows that replies are on', async () => {
    api.put.mockImplementationOnce(async (_path, { revision, clientId }) => {
      stored = {
        ...stored,
        revision: revision + 1,
        clientId,
        appConfigured: true,
        repliesEnabled: true,
      };
      return structuredClone(stored);
    });
    render(<SlackNotificationsCard />);
    const user = await enterCredentials();
    await user.type(screen.getByLabelText('Signing Secret (optional)'), 'test-signing-secret');
    await user.click(screen.getByRole('button', { name: 'Save credentials' }));
    expect(api.put).toHaveBeenCalledWith(`${PATH}/app`, {
      revision: 0,
      clientId: '123.456',
      clientSecret: 'test-client-secret',
      signingSecret: 'test-signing-secret',
    });
    expect(await screen.findByText('Replies from Slack are on.')).toBeVisible();
  });
  it('shows the Interactivity Request URL and how to turn replies on', async () => {
    configured(true);
    const user = userEvent.setup();
    render(<SlackNotificationsCard />);
    expect(await screen.findByText(/Replies from Slack are off/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Setup guide' }));
    expect(screen.getByText('https://canonical.example.com/api/slack/interactions')).toBeVisible();
  });
  it('asks for the permission to read messages only when typed replies are turned on', async () => {
    configured(true);
    stored.repliesEnabled = true;
    api.post.mockRejectedValue(new Error('stop before leaving the page'));
    const user = userEvent.setup();
    render(<SlackNotificationsCard />);
    const reconnect = await screen.findByRole('button', { name: 'Reconnect' });
    await user.click(reconnect);
    expect(api.post).toHaveBeenLastCalledWith(`${PATH}/authorize`, {
      revision: 1,
      typedReplies: false,
    });
    await user.click(screen.getByRole('switch', { name: 'Typed replies' }));
    await user.click(reconnect);
    expect(api.post).toHaveBeenLastCalledWith(`${PATH}/authorize`, {
      revision: 1,
      typedReplies: true,
    });
  });
  it('opens empty replacement fields on Rotate and clears them on Cancel', async () => {
    configured();
    const user = userEvent.setup();
    render(<SlackNotificationsCard />);
    await user.click(await screen.findByRole('button', { name: 'Rotate' }));
    expect(screen.getByLabelText('Client Secret')).toHaveValue('');
    await user.type(screen.getByLabelText('Client Secret'), 'discard-this');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Rotate' }));
    expect(screen.getByLabelText('Client Secret')).toHaveValue('');
    expect(api.put).not.toHaveBeenCalled();
  });
  it('shows a failed save without claiming that credentials were stored', async () => {
    api.put.mockRejectedValueOnce(new Error('Settings changed. Reload and try again.'));
    render(<SlackNotificationsCard />);
    const user = await enterCredentials();
    await user.click(screen.getByRole('button', { name: 'Save credentials' }));
    expect(await screen.findByText('Settings changed. Reload and try again.')).toBeVisible();
    expect(screen.getByLabelText('Client Secret')).toHaveValue('test-client-secret');
    expect(screen.queryByRole('button', { name: 'Add to Slack' })).not.toBeInTheDocument();
  });
  it('keeps successful-save feedback distinct from a failed refresh', async () => {
    api.put.mockImplementationOnce(async () => {
      api.get.mockRejectedValue(new Error('offline'));
      return { ...stored, appConfigured: true, revision: 1 };
    });
    render(<SlackNotificationsCard />);
    const user = await enterCredentials();
    await user.click(screen.getByRole('button', { name: 'Save credentials' }));
    expect(await screen.findByText('Saved')).toBeVisible();
    expect(await screen.findByText(/Couldn't refresh Slack settings/)).toBeVisible();
    expect(screen.getByLabelText('Client Secret')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Save credentials' })).toBeDisabled();
  });
  it('dismisses successful feedback without changing the Slack connection', async () => {
    configured(true);
    const user = userEvent.setup();
    render(<SlackNotificationsCard />);
    await user.click(await screen.findByRole('button', { name: 'Check connection' }));
    await user.click(await screen.findByRole('button', { name: 'Dismiss message' }));
    expect(screen.queryByText('Slack connection is working.')).not.toBeInTheDocument();
    expect(screen.getByText('Configured')).toBeVisible();
    expect(screen.getByText('Test workspace')).toBeVisible();
    expect(api.delete).not.toHaveBeenCalled();
  });
  it('reports a successful connection check and clears it if the next check fails', async () => {
    configured(true);
    const user = userEvent.setup();
    render(<SlackNotificationsCard />);
    await user.click(await screen.findByRole('button', { name: 'Check connection' }));
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('Slack connection is working.');
    expect(status).toHaveAttribute('data-tone', 'success');

    api.post.mockRejectedValueOnce(new Error('Slack could not be reached. Try again later.'));
    await user.click(screen.getByRole('button', { name: 'Check connection' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Slack could not be reached. Try again later.',
    );
    expect(screen.queryByText('Slack connection is working.')).not.toBeInTheDocument();
  });
  it('checks the connection and displays a safe provider failure', async () => {
    configured(true);
    api.post.mockImplementationOnce(async () => {
      stored.issue = {
        code: 'token_revoked',
        message: 'The Slack token was revoked. Reconnect Slack.',
      };
      stored.state = 'error';
      return structuredClone(stored);
    });
    const user = userEvent.setup();
    render(<SlackNotificationsCard />);
    await user.click(await screen.findByRole('button', { name: 'Check connection' }));
    expect(api.post).toHaveBeenCalledWith(`${PATH}/check`, { revision: 1 });
    expect(await screen.findByText('The Slack token was revoked. Reconnect Slack.')).toBeVisible();
    expect(screen.getByText('Needs attention')).toBeVisible();
    expect(screen.queryByText('Slack connection is working.')).not.toBeInTheDocument();
  });
  it('confirms disconnect and keeps app setup available', async () => {
    configured(true);
    const user = userEvent.setup();
    render(<SlackNotificationsCard />);
    expect(await screen.findByText('Test workspace')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Disconnect' }));
    const dialog = screen.getByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    expect(api.delete).toHaveBeenCalledWith(PATH, { revision: 1 });
    expect(await screen.findByRole('button', { name: 'Add to Slack' })).toBeVisible();
    expect(screen.getByText('Credentials stored securely')).toBeVisible();
    await waitFor(() => expect(screen.queryByText('Test workspace')).not.toBeInTheDocument());
  });
});
