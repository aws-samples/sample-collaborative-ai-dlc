import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { act, render as renderWithQuery, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import {
  slackNotificationSettingsService,
  type SpaceNotificationChoices,
  type SpaceNotificationSettings,
  type SpaceNotificationChannel,
} from '@/services/notificationSettings';
import { NotificationsTab } from './NotificationsTab';

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock('@/services/api', () => ({ api, ApiError: class ApiError extends Error {} }));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { userId: 'me' } }),
}));

const SLACK: SpaceNotificationChannel = {
  id: 'slack',
  label: 'Slack',
  description: 'Notifications in Slack.',
  state: 'configured',
  channelId: '',
  destination: {
    label: 'Slack channel ID',
    description: 'Copy the channel ID from Slack.',
    placeholder: 'C0123456789',
    pattern: '^[CG][A-Z0-9]{1,127}$',
  },
};

// As the API sends the registered Teams channel (lambda/shared/notification-registry.js).
const TEAMS: SpaceNotificationChannel = {
  id: 'teams',
  label: 'Microsoft Teams',
  description: 'Microsoft Teams bot used for notifications.',
  state: 'configured',
  channelId: '',
  destination: {
    label: 'Microsoft Teams channel ID',
    description: 'Copy the channel ID from its link in Teams.',
    placeholder: '19:abc123@thread.tacv2',
    pattern: '^19:[A-Za-z0-9_\\-]{1,128}@thread\\.(tacv2|skype)$',
  },
};

const defaults = (): SpaceNotificationSettings => ({
  types: [
    {
      id: 'gate.pending',
      label: 'Gates',
      description: 'A gate needs review.',
      enabled: false,
      channels: ['slack'],
    },
    {
      id: 'question.pending',
      label: 'Questions',
      description: 'An agent needs answers.',
      enabled: false,
      channels: ['slack'],
    },
    {
      id: 'space.member.added',
      label: 'New space members',
      description: 'Someone joins.',
      enabled: false,
      channels: ['slack'],
    },
  ],
  channels: [],
});
const path = (id = 'one') => `/projects/${id}/notification-settings`;
const render = (ui: ReactElement) => renderWithQuery(ui, { wrapper: MemoryRouter });
let stored: SpaceNotificationSettings;

beforeEach(() => {
  queryClient.clear();
  api.post.mockReset().mockResolvedValue({});
  api.delete.mockReset().mockResolvedValue({});
  stored = defaults();
  api.get.mockReset().mockImplementation(async () => structuredClone(stored));
  api.put.mockReset().mockImplementation(async (_path: string, input: SpaceNotificationChoices) => {
    if (input.types)
      stored.types = stored.types.map((type) => ({ ...type, ...input.types![type.id] }));
    if (input.channels)
      stored.channels = stored.channels.map((channel) => ({
        ...channel,
        ...input.channels![channel.id],
      }));
    return { saved: true };
  });
});

const saveButton = () => screen.getByRole('button', { name: 'Save notifications' });
const channelSaveButton = () => screen.getByRole('button', { name: 'Save Slack channel' });
const channelField = () => screen.getByRole('textbox', { name: 'Slack channel ID' });
const ready = () => screen.findByRole('switch', { name: 'Gates' });
// The icon tile sits before the title block in the header of a settings card.
const iconOf = (title: string) =>
  screen.getByRole('heading', { name: title }).parentElement!.parentElement!
    .previousElementSibling!;
const configure = (channelId = 'C123456789') => {
  stored.channels = [{ ...SLACK, channelId }];
};

describe('space notifications', () => {
  it('follows admin connection, disconnect and reconnect without losing space choices', async () => {
    stored.types[0].enabled = true;
    render(<NotificationsTab projectId="one" canEdit />);
    expect(await ready()).toBeDisabled();
    configure();
    await act(() => slackNotificationSettingsService.callback('test-code', 'test-state'));
    await waitFor(() => expect(channelField()).toHaveValue('C123456789'));
    expect(await ready()).toBeEnabled();
    expect(screen.getByRole('checkbox', { name: 'Gates: Slack' })).toBeChecked();

    stored.channels = [];
    await act(() => slackNotificationSettingsService.disconnect(2));
    await waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument());
    expect(await ready()).toBeDisabled();
    expect(await ready()).toBeChecked();

    configure();
    await act(() => slackNotificationSettingsService.callback('new-code', 'new-state'));
    await waitFor(() => expect(channelField()).toHaveValue('C123456789'));
    expect(await ready()).toBeEnabled();
    expect(screen.getByRole('checkbox', { name: 'Gates: Slack' })).toBeChecked();
    expect(api.put).not.toHaveBeenCalled();
  });

  it('restarts a space read begun during an admin write and ignores its old provider state', async () => {
    let finishCheck!: (value: object) => void;
    api.post.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCheck = resolve;
        }),
    );
    const check = slackNotificationSettingsService.check(2);
    let finishOldRead!: (value: SpaceNotificationSettings) => void;
    api.get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOldRead = resolve;
        }),
    );
    render(<NotificationsTab projectId="one" canEdit />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    configure();
    await act(async () => {
      finishCheck({});
      await check;
    });
    await waitFor(() => expect(channelField()).toHaveValue('C123456789'));
    await act(async () => {
      finishOldRead(defaults());
    });
    expect(await ready()).toBeEnabled();
    expect(channelField()).toHaveValue('C123456789');
  });

  it('shows all kinds off and disables every control while Slack is not configured', async () => {
    const user = userEvent.setup();
    render(<NotificationsTab projectId="one" canEdit />);
    expect(
      screen.getByRole('status', { name: 'Loading space notification settings' }),
    ).toBeVisible();
    await ready();
    for (const toggle of screen.getAllByRole('switch')) {
      expect(toggle).not.toBeChecked();
      expect(toggle).toBeDisabled();
      await user.click(toggle);
      expect(toggle).not.toBeChecked();
    }
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    expect(screen.queryByText('Slack')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.getByText(/administrator must configure a delivery channel/)).toBeVisible();
    expect(api.put).not.toHaveBeenCalled();
    expect(api.get).toHaveBeenCalledWith(path(), { signal: expect.any(AbortSignal) });
  });

  it('gives each switch the description of its kind', async () => {
    render(<NotificationsTab projectId="one" canEdit />);

    expect(await ready()).toHaveAccessibleDescription('A gate needs review.');
    expect(screen.getByRole('switch', { name: 'Questions' })).toHaveAccessibleDescription(
      'An agent needs answers.',
    );
    expect(screen.getByRole('switch', { name: 'New space members' })).toHaveAccessibleDescription(
      'Someone joins.',
    );
  });

  it('keeps saved choices visible but disabled when Slack has an error', async () => {
    stored.channels = [{ ...SLACK, state: 'error', channelId: 'C123456789' }];
    stored.types[0].enabled = true;
    render(<NotificationsTab projectId="one" canEdit />);
    expect(await ready()).toBeChecked();
    expect(await ready()).toBeDisabled();
    expect(screen.queryByText('Slack')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });

  it('lets members view configured settings without changing them', async () => {
    configure();
    stored.types[0].enabled = true;
    render(<NotificationsTab projectId="one" canEdit={false} />);
    await ready();
    expect(channelField()).toBeDisabled();
    for (const toggle of screen.getAllByRole('switch')) expect(toggle).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Gates: Slack' })).toBeDisabled();
    expect(saveButton()).toBeDisabled();
    expect(channelSaveButton()).toBeDisabled();
  });

  it('enables choices once admin configures the provider and saves its destination separately', async () => {
    configure('');
    const user = userEvent.setup();
    const first = render(<NotificationsTab projectId="one" canEdit />);
    expect(await ready()).toBeEnabled();
    expect(saveButton()).toBeDisabled();
    await user.type(channelField(), '#team');
    expect(channelSaveButton()).toBeDisabled();
    await user.clear(channelField());
    await user.type(channelField(), 'C123456789');
    await user.click(channelSaveButton());
    expect(await screen.findByText('Saved')).toBeVisible();
    expect(api.put).toHaveBeenCalledExactlyOnceWith(path(), {
      channels: { slack: { channelId: 'C123456789' } },
    });
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Gates' })).toBeEnabled());
    await user.click(await ready());
    expect(screen.getByRole('checkbox', { name: 'Gates: Slack' })).toBeChecked();
    await user.click(saveButton());
    await waitFor(() =>
      expect(api.put).toHaveBeenLastCalledWith(path(), {
        types: {
          'gate.pending': { enabled: true, channels: ['slack'] },
          'question.pending': { enabled: false, channels: ['slack'] },
          'space.member.added': { enabled: false, channels: ['slack'] },
        },
      }),
    );
    await waitFor(() => expect(saveButton()).toBeDisabled());
    first.unmount();
    queryClient.clear();
    render(<NotificationsTab projectId="one" canEdit />);
    expect(await ready()).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Gates: Slack' })).toBeChecked();
    expect(channelField()).toHaveValue('C123456789');
  });

  describe('a destination that is not valid', () => {
    const error = () => screen.queryByText('Enter a valid destination for Slack.');
    const renderTab = async () => {
      configure('');
      render(<NotificationsTab projectId="one" canEdit />);
      await ready();
    };

    it('is not reported while the person types', async () => {
      const user = userEvent.setup();
      await renderTab();

      await user.type(channelField(), '#team');

      expect(error()).not.toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(channelField()).not.toBeInvalid();
      expect(channelSaveButton()).toBeDisabled();
    });

    it('is reported once the person leaves the field', async () => {
      const user = userEvent.setup();
      await renderTab();
      await user.type(channelField(), '#team');

      await user.tab();

      expect(error()).toHaveAttribute('aria-live', 'polite');
      expect(channelField()).toBeInvalid();
      expect(channelField()).toHaveAccessibleDescription(
        'Copy the channel ID from Slack. Enter a valid destination for Slack.',
      );
    });

    it('stays reported on a click back into the field, and goes once the person types', async () => {
      const user = userEvent.setup();
      await renderTab();
      await user.type(channelField(), '#team');
      await user.tab();

      await user.click(channelField());
      expect(error()).toBeInTheDocument();
      await user.type(channelField(), 'x');

      expect(error()).not.toBeInTheDocument();
    });

    it('is not reported when the person leaves the field with a valid one', async () => {
      const user = userEvent.setup();
      await renderTab();
      await user.type(channelField(), '#team');
      await user.tab();

      await user.clear(channelField());
      await user.type(channelField(), 'C123456789');
      await user.tab();

      expect(error()).not.toBeInTheDocument();
      expect(channelField()).not.toBeInvalid();
      expect(channelField()).toHaveAccessibleDescription('Copy the channel ID from Slack.');
      expect(channelSaveButton()).toBeEnabled();
    });
  });

  it('shows at once that a saved destination is not valid', async () => {
    configure('#old-name');
    render(<NotificationsTab projectId="one" canEdit />);
    await ready();

    expect(screen.getByText('Enter a valid destination for Slack.')).toBeInTheDocument();
    expect(channelField()).toBeInvalid();
  });

  it('retains a failed save for retry', async () => {
    configure();
    api.put.mockRejectedValueOnce(new Error('unavailable'));
    const user = userEvent.setup();
    render(<NotificationsTab projectId="one" canEdit />);
    await user.click(await ready());
    await user.click(saveButton());
    expect(
      await screen.findByText("Couldn't save space notification settings. Try again."),
    ).toBeVisible();
    expect(channelField()).toHaveValue('C123456789');
    await user.click(saveButton());
    expect(await screen.findByText('Saved')).toBeVisible();
  });

  it('shows another Owner’s later changes after saving and does not restore the old draft', async () => {
    configure();
    const user = userEvent.setup();
    render(<NotificationsTab projectId="one" canEdit />);
    await user.click(await ready());
    await user.click(saveButton());
    expect(await screen.findByText('Saved')).toBeVisible();

    stored.channels[0].channelId = 'C987654321';
    stored.types[0].enabled = false;
    await act(() =>
      queryClient.invalidateQueries({ queryKey: qk.spaceNotificationSettings('one') }),
    );
    await waitFor(() => expect(channelField()).toHaveValue('C987654321'));
    expect(await ready()).not.toBeChecked();
    await user.click(screen.getByRole('switch', { name: 'Questions' }));
    await user.click(saveButton());
    await waitFor(() =>
      expect(api.put).toHaveBeenLastCalledWith(path(), {
        types: {
          'gate.pending': { enabled: false, channels: ['slack'] },
          'question.pending': { enabled: true, channels: ['slack'] },
          'space.member.added': { enabled: false, channels: ['slack'] },
        },
      }),
    );
  });

  it('offers retry when loading fails', async () => {
    api.get.mockRejectedValue(new Error('unavailable'));
    render(<NotificationsTab projectId="one" canEdit />);
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load");
    api.get.mockResolvedValue(defaults());
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(await ready()).toBeDisabled();
  });

  it('confirms a successful save when reload fails and retries only the read', async () => {
    configure();
    const user = userEvent.setup();
    render(<NotificationsTab projectId="one" canEdit />);
    await ready();
    await user.clear(channelField());
    await user.type(channelField(), 'C987654321');
    api.get.mockRejectedValue(new Error('read unavailable'));
    await user.click(channelSaveButton());
    expect(
      await screen.findByText(/Your settings were saved, but couldn't be reloaded/),
    ).toBeVisible();
    expect(screen.getByText('Saved')).toBeVisible();
    expect(channelField()).toHaveValue('C987654321');
    expect(saveButton()).toBeDisabled();
    expect(channelField()).toBeDisabled();
    api.get.mockImplementation(async () => structuredClone(stored));
    await user.click(screen.getByRole('button', { name: 'Reload settings' }));
    await waitFor(() => expect(channelField()).toBeEnabled());
    expect(saveButton()).toBeDisabled();
    expect(api.put).toHaveBeenCalledTimes(1);
  });

  it('does not carry a draft or late save feedback into another space', async () => {
    configure();
    api.get.mockImplementation(async (requestedPath: string) =>
      requestedPath === path('two') ? defaults() : structuredClone(stored),
    );
    let finishSave!: (value: SpaceNotificationSettings) => void;
    api.put.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishSave = resolve;
        }),
    );
    const user = userEvent.setup();
    const view = render(<NotificationsTab projectId="one" canEdit />);
    await user.click(await ready());
    await user.click(saveButton());
    queryClient.setQueryData(qk.spaceNotificationSettings('two'), defaults());
    view.rerender(<NotificationsTab projectId="two" canEdit />);
    expect(await ready()).not.toBeChecked();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    await act(async () => {
      finishSave(stored);
    });
    expect(screen.queryByText('Saved')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('remembers per-kind channel choices when toggling a kind off and on', async () => {
    configure();
    const user = userEvent.setup();
    const view = render(<NotificationsTab projectId="one" canEdit />);
    await user.click(await ready());
    await user.click(screen.getByRole('switch', { name: 'Questions' }));
    await user.click(screen.getByRole('checkbox', { name: 'Gates: Slack' }));
    await user.click(await ready());
    expect(screen.queryByRole('checkbox', { name: 'Gates: Slack' })).not.toBeInTheDocument();
    await user.click(await ready());
    expect(screen.getByRole('checkbox', { name: 'Gates: Slack' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Questions: Slack' })).toBeChecked();
    await user.click(saveButton());
    expect(await screen.findByText('Saved')).toBeVisible();
    expect(api.put).toHaveBeenLastCalledWith(path(), {
      types: {
        'gate.pending': { enabled: true, channels: [] },
        'question.pending': { enabled: true, channels: ['slack'] },
        'space.member.added': { enabled: false, channels: ['slack'] },
      },
    });
    view.unmount();
    queryClient.clear();
    render(<NotificationsTab projectId="one" canEdit />);
    expect(await ready()).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Gates: Slack' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Questions: Slack' })).toBeChecked();
  });

  it('saving either card keeps unsaved changes in the other card', async () => {
    configure();
    const user = userEvent.setup();
    render(<NotificationsTab projectId="one" canEdit />);
    await user.click(await ready());
    await user.clear(channelField());
    await user.type(channelField(), 'C987654321');
    await user.click(channelSaveButton());
    expect(await screen.findByText('Saved')).toBeVisible();
    await waitFor(() => expect(saveButton()).toBeEnabled());
    expect(await ready()).toBeChecked();
    expect(stored.types[0].enabled).toBe(false);
    expect(api.put).toHaveBeenLastCalledWith(path(), {
      channels: { slack: { channelId: 'C987654321' } },
    });
    await user.clear(channelField());
    await user.type(channelField(), 'C555555555');
    await user.click(saveButton());
    await waitFor(() => expect(channelSaveButton()).toBeEnabled());
    expect(channelField()).toHaveValue('C555555555');
    expect(stored.channels[0].channelId).toBe('C987654321');
    expect(stored.types[0].enabled).toBe(true);
  });

  it('updates provider options and setup cards from admin configuration without changing the page', async () => {
    const user = userEvent.setup();
    render(<NotificationsTab projectId="one" canEdit />);
    expect(await ready()).toBeDisabled();
    expect(screen.queryByText('Slack')).not.toBeInTheDocument();
    configure('');
    await act(() =>
      queryClient.invalidateQueries({ queryKey: qk.spaceNotificationSettings('one') }),
    );
    expect(await ready()).toBeEnabled();
    await user.click(await ready());
    expect(screen.getByRole('checkbox', { name: 'Gates: Slack' })).toBeChecked();
    expect(channelField()).toBeEnabled();

    // Provider metadata comes from the API; this is a stand-in for any other provider.
    stored.channels.push({
      id: 'chat',
      label: 'Chat',
      description: 'Notifications in Chat.',
      state: 'configured',
      channelId: '',
      destination: {
        label: 'Chat channel ID',
        description: 'Test destination.',
        placeholder: 'test-chat-1',
        pattern: '^test-chat-[0-9]+$',
      },
    });
    await act(() =>
      queryClient.invalidateQueries({ queryKey: qk.spaceNotificationSettings('one') }),
    );
    const chat = screen.getByRole('checkbox', { name: 'Gates: Chat' });
    expect(chat).not.toBeChecked();
    await user.click(chat);
    await user.type(screen.getByRole('textbox', { name: 'Chat channel ID' }), 'test-chat-1');
    await user.click(screen.getByRole('button', { name: 'Save Chat channel' }));
    expect(await screen.findByText('Saved')).toBeVisible();
    expect(api.put).toHaveBeenLastCalledWith(path(), {
      channels: { chat: { channelId: 'test-chat-1' } },
    });
    await waitFor(() => expect(saveButton()).toBeEnabled());
    await user.click(saveButton());
    await waitFor(() =>
      expect(stored.types[0]).toMatchObject({ enabled: true, channels: ['slack', 'chat'] }),
    );

    stored.channels = [];
    await act(() =>
      queryClient.invalidateQueries({ queryKey: qk.spaceNotificationSettings('one') }),
    );
    expect(await ready()).toBeChecked();
    expect(await ready()).toBeDisabled();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });
});

describe('the Microsoft Teams channel of a space', () => {
  it('shows the Microsoft logo on the Teams card, hidden from screen readers', async () => {
    stored.channels = [TEAMS];
    render(<NotificationsTab projectId="one" canEdit />);

    await screen.findByRole('heading', { name: 'Microsoft Teams' });
    const logo = iconOf('Microsoft Teams').querySelector('svg[aria-label="Microsoft"]');

    expect(logo).not.toBeNull();
    expect(logo?.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(screen.queryByRole('img', { name: 'Microsoft' })).toBeNull();
  });

  it('keeps the Slack logo on the Slack card', async () => {
    stored.channels = [SLACK, TEAMS];
    render(<NotificationsTab projectId="one" canEdit />);

    await screen.findByRole('heading', { name: 'Slack' });
    const logo = iconOf('Slack').querySelector('svg');

    expect(logo?.getAttribute('viewBox')).toBe('4 4 24 24');
  });

  it('shows the generic icon for a channel without a logo', async () => {
    stored.channels = [{ ...TEAMS, id: 'chat', label: 'Chat' }];
    render(<NotificationsTab projectId="one" canEdit />);

    await screen.findByRole('heading', { name: 'Chat' });

    expect(iconOf('Chat').querySelector('svg.lucide-send')).not.toBeNull();
  });

  it('refuses the channel link and saves the channel ID', async () => {
    const user = userEvent.setup();
    stored.channels = [TEAMS];
    render(<NotificationsTab projectId="one" canEdit />);
    const field = await screen.findByRole('textbox', { name: 'Microsoft Teams channel ID' });
    const save = screen.getByRole('button', { name: 'Save Microsoft Teams channel' });

    await user.type(field, 'https://teams.microsoft.com/l/channel/19%3Aabc%40thread.tacv2/General');
    await user.tab();
    expect(field).toHaveAccessibleDescription(
      expect.stringContaining('Enter a valid destination for Microsoft Teams.'),
    );
    expect(save).toBeDisabled();

    await user.clear(field);
    await user.type(field, '19:abc123@thread.tacv2');
    await user.click(save);

    expect(await screen.findByText('Saved')).toBeVisible();
    expect(api.put).toHaveBeenLastCalledWith(path(), {
      channels: { teams: { channelId: '19:abc123@thread.tacv2' } },
    });
  });
});
