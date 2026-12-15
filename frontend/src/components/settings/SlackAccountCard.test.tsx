import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock('@/services/api', () => ({ api }));
import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import { SlackAccountCard } from './SlackAccountCard';
import { NotificationSettingsCard } from './NotificationSettingsCard';
import { slackAccountService, type SlackAccountSettings } from '@/services/notificationSettings';

const PATH = '/users/me/notification-settings/slack';
const CHOICES = '/users/me/notification-settings';
let stored: SlackAccountSettings;
let selected: string[];
beforeEach(() => {
  queryClient.clear();
  vi.clearAllMocks();
  stored = {
    available: true,
    connected: false,
    workspace: { id: 'T123', name: 'Our workspace' },
    account: null,
  };
  selected = ['slack'];
  api.get.mockImplementation(async (path: string) => {
    if (path === PATH) return structuredClone(stored);
    if (path === CHOICES)
      return {
        channels: [
          {
            id: 'slack',
            label: 'Slack',
            description: 'A Slack notification.',
            state: stored.connected ? 'configured' : 'not_configured',
          },
        ],
        types: [
          {
            id: 'discussion.mention',
            label: 'Mentions',
            description: 'Somebody mentions you.',
            enabled: true,
            channels: stored.connected ? selected : [],
          },
        ],
      };
    throw new Error(`Unexpected path ${path}`);
  });
  api.post.mockImplementation(async () => {
    stored.connected = true;
    stored.account = { userId: 'U123', displayName: 'Alice', workspaceId: 'T123' };
    return structuredClone(stored);
  });
  api.delete.mockImplementation(async () => {
    stored.connected = false;
    stored.account = null;
    return structuredClone(stored);
  });
  api.put.mockImplementation(async (_path, { types }) => {
    selected = types['discussion.mention'].channels;
    return {};
  });
});

describe('personal Slack settings', () => {
  it('offers verified sign-in without a username field, then enables the channel choices after linking', async () => {
    const user = userEvent.setup();
    render(
      <>
        <NotificationSettingsCard />
        <SlackAccountCard />
      </>,
    );
    expect(await screen.findByRole('button', { name: 'Sign in with Slack' })).toBeVisible();
    expect(
      screen.getByText('Sign in to Our workspace to verify your Slack account.'),
    ).toBeVisible();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Mentions: Slack' })).not.toBeInTheDocument();
    await act(() => slackAccountService.callback('code', 'state'));
    expect(await screen.findByText('Alice')).toBeVisible();
    const checkbox = await screen.findByRole('checkbox', { name: 'Mentions: Slack' });
    expect(checkbox).toBeChecked();
    await user.click(checkbox);
    await user.click(screen.getByRole('button', { name: 'Save notifications' }));
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith(CHOICES, {
        types: { 'discussion.mention': { enabled: true, channels: [] } },
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    expect(await screen.findByRole('button', { name: 'Sign in with Slack' })).toBeVisible();
    await waitFor(() =>
      expect(screen.queryByRole('checkbox', { name: 'Mentions: Slack' })).not.toBeInTheDocument(),
    );
    expect(api.delete).toHaveBeenCalledWith(PATH, {});
  });

  it('hides the connection card when admin has not connected Slack', async () => {
    stored.available = false;
    stored.workspace = null;
    const { container } = render(<SlackAccountCard />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('keeps the linked identity visible and allows unlinking while the platform is disconnected', async () => {
    stored.available = false;
    stored.account = { userId: 'U123', displayName: 'Alice', workspaceId: 'T123' };
    render(<SlackAccountCard />);
    expect(await screen.findByText('Alice')).toBeVisible();
    expect(screen.getByText('Slack is not connected on this platform.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Unlink' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Sign in with Slack' })).not.toBeInTheDocument();
  });

  it('shows safe authorization and unlink failures without changing the account', async () => {
    const user = userEvent.setup();
    api.post.mockRejectedValueOnce(new Error('Slack could not be reached.'));
    render(<SlackAccountCard />);
    await user.click(await screen.findByRole('button', { name: 'Sign in with Slack' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Slack could not be reached.');
    expect(api.post).toHaveBeenCalledWith(`${PATH}/authorize`, {});
    await act(() => slackAccountService.callback('code', 'state'));
    api.delete.mockRejectedValueOnce(new Error('Try again later.'));
    await user.click(await screen.findByRole('button', { name: 'Unlink' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Try again later.');
    expect(screen.getByText('Alice')).toBeVisible();
  });

  it('restarts an account read begun during unlink so the old link cannot return', async () => {
    stored.connected = true;
    stored.account = { userId: 'U123', displayName: 'Alice', workspaceId: 'T123' };
    let finish!: () => void;
    api.delete.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => {
            stored.connected = false;
            stored.account = null;
            resolve({});
          };
        }),
    );
    const write = slackAccountService.disconnect();
    let oldRead!: (data: SlackAccountSettings) => void;
    api.get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          oldRead = resolve;
        }),
    );
    render(<SlackAccountCard />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    const previous = structuredClone(stored);
    await act(async () => {
      finish();
      await write;
    });
    expect(await screen.findByRole('button', { name: 'Sign in with Slack' })).toBeVisible();
    await act(async () => oldRead(previous));
    expect(
      queryClient.getQueryData<SlackAccountSettings>(qk.personalSlackAccount())?.account,
    ).toBeNull();
  });

  it('does not show a successful unlink as still linked when the refresh fails', async () => {
    const user = userEvent.setup();
    stored.connected = true;
    stored.account = { userId: 'U123', displayName: 'Alice', workspaceId: 'T123' };
    render(<SlackAccountCard />);
    expect(await screen.findByText('Alice')).toBeVisible();
    api.get.mockRejectedValue(new Error('Unavailable'));
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    expect(await screen.findByText(/Couldn't refresh your Slack account/)).toBeVisible();
    expect(screen.getByText('Not linked')).toBeVisible();
    expect(screen.queryByText('Alice')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Unlink' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in with Slack' })).toBeDisabled();
    api.get.mockResolvedValue(structuredClone(stored));
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Sign in with Slack' })).toBeEnabled(),
    );
  });
});
