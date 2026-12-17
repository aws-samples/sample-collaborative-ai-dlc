// The Notifications card of the account settings, on a stand-in for the
// Notification Settings service behind a mocked `@/services/api`. The stand-in
// keeps what was saved and answers with copies, so the card shows a change
// only after it reads the service again.
//
// `persistentCache` holds one identity per document and this file is one
// document: only the last test binds a person.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('@/services/api', () => ({ api, ApiError: class ApiError extends Error {} }));

import { bindUserCache, endUserCache } from '@/lib/persistentCache';
import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import type {
  NotificationChannel,
  NotificationTypeChoices,
  UserNotificationSettings,
} from '@/services/notificationSettings';
import { NotificationSettingsCard } from './NotificationSettingsCard';

const PATH = '/users/me/notification-settings';

const PUSH: NotificationChannel = {
  id: 'push',
  label: 'Browser push',
  description: 'A notification of your browser.',
  state: 'configured',
};
const SLACK: NotificationChannel = {
  id: 'slack',
  label: 'Slack',
  description: 'A direct message in Slack.',
  state: 'not_configured',
};

const settingsOf = (
  channels: NotificationChannel[] = [],
  chosen: Record<string, string[]> = {},
): UserNotificationSettings => ({
  types: [
    {
      id: 'discussion.mention',
      label: 'Mentions',
      description: 'Somebody mentions you in a discussion of an intent.',
      enabled: true,
      channels: chosen['discussion.mention'] ?? [],
    },
    {
      id: 'discussion.reply',
      label: 'Replies',
      description: 'Somebody replies in a discussion thread of a space you belong to.',
      enabled: true,
      channels: chosen['discussion.reply'] ?? [],
    },
  ],
  channels,
});

// What the service holds for the caller, and whether its next request fails.
let stored: UserNotificationSettings;
let failing: Set<'read' | 'save'>;

const answer = () => structuredClone(stored);
const apply = (types: NotificationTypeChoices) => {
  for (const type of stored.types) {
    const choice = types[type.id];
    if (!choice) continue;
    type.enabled = choice.enabled;
    if (choice.channels) type.channels = [...choice.channels];
  }
};

beforeEach(() => {
  queryClient.clear();
  stored = settingsOf();
  failing = new Set();
  api.get.mockReset().mockImplementation(async (path: string) => {
    if (path !== PATH) throw new Error(`Unexpected GET ${path}`);
    if (failing.has('read')) throw new Error('Service unavailable');
    return answer();
  });
  api.put.mockReset().mockImplementation(async (path: string, body: unknown) => {
    if (path !== PATH) throw new Error(`Unexpected PUT ${path}`);
    if (failing.has('save')) throw new Error('Service unavailable');
    apply((body as { types: NotificationTypeChoices }).types);
    return answer();
  });
});

const kind = (name: string) => screen.findByRole('switch', { name });
const saveButton = () => screen.getByRole('button', { name: 'Save notifications' });
const channelBox = (name: string) => screen.queryByRole('checkbox', { name });

describe('NotificationSettingsCard', () => {
  it('announces loading, then lists every kind with what is in force and says that no channel is available', async () => {
    render(<NotificationSettingsCard />);

    expect(screen.getByRole('status', { name: 'Loading notification settings' })).toBeVisible();
    expect(await kind('Mentions')).toBeChecked();
    expect(await kind('Replies')).toBeChecked();
    expect(
      screen.getByText('Somebody mentions you in a discussion of an intent.'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/A kind you switch off no longer reaches you: not under the bell/),
    ).toBeInTheDocument();
    expect(screen.getByTestId('notification-settings-no-channels')).toHaveTextContent(
      'No delivery channel is available on this platform yet, so the kinds you switch on reach you under the bell only.',
    );
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    expect(api.get).toHaveBeenCalledWith(PATH, { signal: expect.any(AbortSignal) });
  });

  it('gives each switch the description of its kind', async () => {
    render(<NotificationSettingsCard />);

    expect(await kind('Mentions')).toHaveAccessibleDescription(
      'Somebody mentions you in a discussion of an intent.',
    );
    expect(await kind('Replies')).toHaveAccessibleDescription(
      'Somebody replies in a discussion thread of a space you belong to.',
    );
  });

  it('saves every kind without channels while none is available, and shows the saved choice after a reload', async () => {
    const user = userEvent.setup();
    const first = render(<NotificationSettingsCard />);
    await user.click(await kind('Replies'));
    expect(saveButton()).toBeEnabled();

    await user.click(saveButton());

    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(api.put).toHaveBeenCalledExactlyOnceWith(PATH, {
      types: { 'discussion.mention': { enabled: true }, 'discussion.reply': { enabled: false } },
    });
    await waitFor(() => expect(saveButton()).toBeDisabled());

    first.unmount();
    queryClient.clear();
    render(<NotificationSettingsCard />);
    expect(await kind('Replies')).not.toBeChecked();
    expect(await kind('Mentions')).toBeChecked();
  });

  it('is unchanged again when a choice is put back, and sends nothing', async () => {
    const user = userEvent.setup();
    render(<NotificationSettingsCard />);

    await user.click(await kind('Mentions'));
    await user.click(await kind('Mentions'));

    expect(saveButton()).toBeDisabled();
    expect(api.put).not.toHaveBeenCalled();
  });

  it('offers the configured channels of an enabled kind, and lists the others as not available without a control', async () => {
    const user = userEvent.setup();
    stored = settingsOf([PUSH, SLACK], { 'discussion.mention': ['push'] });
    render(<NotificationSettingsCard />);
    await kind('Mentions');

    const channels = screen.getByRole('list', { name: 'Delivery channels' });
    expect(within(channels).getByText('Available')).toBeInTheDocument();
    expect(within(channels).getByText('Not available')).toBeInTheDocument();
    expect(screen.queryByTestId('notification-settings-no-channels')).not.toBeInTheDocument();
    expect(channelBox('Mentions: Browser push')).toBeChecked();
    expect(channelBox('Replies: Browser push')).not.toBeChecked();
    expect(channelBox('Mentions: Slack')).not.toBeInTheDocument();

    await user.click(channelBox('Replies: Browser push')!);
    await user.click(saveButton());

    await screen.findByText('Saved');
    expect(api.put).toHaveBeenCalledExactlyOnceWith(PATH, {
      types: {
        'discussion.mention': { enabled: true, channels: ['push'] },
        'discussion.reply': { enabled: true, channels: ['push'] },
      },
    });
  });

  it('hides the channels of a kind that is switched off, and brings the choice back with it', async () => {
    const user = userEvent.setup();
    stored = settingsOf([PUSH], { 'discussion.mention': ['push'] });
    render(<NotificationSettingsCard />);

    await user.click(await kind('Mentions'));
    expect(channelBox('Mentions: Browser push')).not.toBeInTheDocument();
    expect(channelBox('Replies: Browser push')).toBeInTheDocument();

    await user.click(await kind('Mentions'));
    expect(channelBox('Mentions: Browser push')).toBeChecked();
  });

  it('keeps a failed save visible with the choice, and saves it on the next try', async () => {
    const user = userEvent.setup();
    failing.add('save');
    render(<NotificationSettingsCard />);
    await user.click(await kind('Replies'));

    await user.click(saveButton());

    expect(
      await screen.findByText("Couldn't save your notification settings. Try again."),
    ).toBeInTheDocument();
    await act(async () => {});
    expect(await kind('Replies')).not.toBeChecked();
    expect(saveButton()).toBeEnabled();
    expect(stored.types[1].enabled).toBe(true);

    failing.clear();
    await user.click(saveButton());

    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(stored.types[1].enabled).toBe(false);
  });

  it('says that the settings could not be loaded, and loads them on "Try again"', async () => {
    const user = userEvent.setup();
    failing.add('read');
    render(<NotificationSettingsCard />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load your notification settings.",
    );
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();

    failing.clear();
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await kind('Mentions')).toBeChecked();
  });

  // Harder than the app, which never reopens a session in the same document:
  // here the next person is bound while the save of the earlier one is open.
  it('does not show the next person the late answer of a save of the person before', async () => {
    const user = userEvent.setup();
    let answerSaveOfA: (settings: UserNotificationSettings) => void = () => {};
    api.put.mockImplementation(
      () =>
        new Promise((resolve) => {
          answerSaveOfA = resolve;
        }),
    );
    const first = render(<NotificationSettingsCard key="person-a" />);
    await user.click(await kind('Mentions'));
    await user.click(saveButton());
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));

    act(() => endUserCache('user-switch'));
    first.unmount();
    expect(bindUserCache('person-b')).toBe('bound');
    // Person B has replies switched off and mentions on.
    stored.types[1].enabled = false;
    render(<NotificationSettingsCard key="person-b" />);
    expect(await kind('Replies')).not.toBeChecked();

    const ofA = settingsOf();
    ofA.types[0].enabled = false;
    await act(async () => answerSaveOfA(ofA));
    await act(async () => {});

    expect(await kind('Mentions')).toBeChecked();
    expect(await kind('Replies')).not.toBeChecked();
    expect(saveButton()).toBeDisabled();
    expect(
      queryClient
        .getQueryData<UserNotificationSettings>(qk.personalNotificationSettings())
        ?.types.map(({ enabled }) => enabled),
    ).toEqual([true, false]);
  });
});
