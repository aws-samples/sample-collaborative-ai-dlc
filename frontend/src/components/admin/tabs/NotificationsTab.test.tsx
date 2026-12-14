// Platform Admin → Notifications, on a stand-in for the Notification Settings
// service behind a mocked `@/services/api`. The stand-in keeps what was saved
// and answers with copies.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('@/services/api', () => ({ api, ApiError: class ApiError extends Error {} }));
vi.mock('../SlackNotificationsCard', () => ({ SlackNotificationsCard: () => <h2>Slack</h2> }));

import { queryClient } from '@/lib/queryClient';
import type { PlatformNotificationSettings } from '@/services/notificationSettings';
import { NotificationsTab } from './NotificationsTab';

const PATH = '/admin/notification-settings';

let stored: PlatformNotificationSettings;
let failing: Set<'read' | 'save'>;

beforeEach(() => {
  queryClient.clear();
  stored = {
    retentionDays: 30,
    retentionLimits: { minDays: 7, maxDays: 90, defaultDays: 30 },
    channels: [],
  };
  failing = new Set();
  api.get.mockReset().mockImplementation(async (path: string) => {
    if (path !== PATH) throw new Error(`Unexpected GET ${path}`);
    if (failing.has('read')) throw new Error('Service unavailable');
    return structuredClone(stored);
  });
  api.put.mockReset().mockImplementation(async (path: string, body: unknown) => {
    if (path !== PATH) throw new Error(`Unexpected PUT ${path}`);
    if (failing.has('save')) throw new Error('Service unavailable');
    stored.retentionDays = (body as { retentionDays: number }).retentionDays;
    return structuredClone(stored);
  });
});

const field = () => screen.findByRole('spinbutton', { name: 'Keep notifications for (days)' });
const saveButton = () => screen.getByRole('button', { name: 'Save retention' });

describe('NotificationsTab', () => {
  it('announces loading, then shows the retention period with its limits and nothing else', async () => {
    render(<NotificationsTab />);

    expect(screen.getByRole('status', { name: 'Loading notification settings' })).toBeVisible();
    expect(await field()).toHaveValue(30);
    expect(screen.getByText(/From 7 to 90 days; 30 unless you change it\./)).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    // No channel is registered: the retention period is the only setting.
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Retention',
    ]);
  });

  it('saves a new period, and shows it after a reload', async () => {
    const user = userEvent.setup();
    const first = render(<NotificationsTab />);
    await user.clear(await field());
    await user.type(await field(), '14');

    await user.click(saveButton());

    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(api.put).toHaveBeenCalledExactlyOnceWith(PATH, { retentionDays: 14 });
    await waitFor(() => expect(saveButton()).toBeDisabled());

    first.unmount();
    queryClient.clear();
    render(<NotificationsTab />);
    expect(await field()).toHaveValue(14);
  });

  it.each(['6', '91', '14.5', ''])(
    'does not offer to save "%s", and says which periods are allowed',
    async (text) => {
      const user = userEvent.setup();
      render(<NotificationsTab />);
      await user.clear(await field());
      if (text) await user.type(await field(), text);

      expect(screen.getByRole('alert')).toHaveTextContent(
        'Enter a whole number of days from 7 to 90.',
      );
      expect(await field()).toHaveAttribute('aria-invalid', 'true');
      expect(saveButton()).toBeDisabled();
      expect(api.put).not.toHaveBeenCalled();
    },
  );

  it('keeps a failed save visible with the period that was entered', async () => {
    const user = userEvent.setup();
    failing.add('save');
    render(<NotificationsTab />);
    await user.clear(await field());
    await user.type(await field(), '60');

    await user.click(saveButton());

    expect(
      await screen.findByText("Couldn't save the retention period. Try again."),
    ).toBeInTheDocument();
    await act(async () => {});
    expect(await field()).toHaveValue(60);
    expect(saveButton()).toBeEnabled();
    expect(stored.retentionDays).toBe(30);
  });

  it('says that the settings could not be loaded, and loads them on "Try again"', async () => {
    const user = userEvent.setup();
    failing.add('read');
    render(<NotificationsTab />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load the notification settings.",
    );

    failing.clear();
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await field()).toHaveValue(30);
  });

  it('lists every registered channel with its state once there is one', async () => {
    stored.channels = [
      { id: 'push', label: 'Browser push', description: 'In the browser.', state: 'configured' },
      { id: 'slack', label: 'Slack', description: 'A direct message.', state: 'error' },
      { id: 'teams', label: 'Teams', description: 'A chat message.', state: 'not_configured' },
    ];
    render(<NotificationsTab />);
    await field();

    expect(screen.getByRole('heading', { level: 2, name: 'Delivery channels' })).toBeVisible();
    const states = screen
      .getAllByRole('listitem')
      .map((item) => [
        within(item).getByText(/Browser push|Slack|Teams/).textContent,
        item.querySelector('[data-tone]')?.textContent,
      ]);
    expect(states).toEqual([
      ['Browser push', 'Configured'],
      ['Teams', 'Not configured'],
    ]);
    expect(screen.getByRole('heading', { name: 'Slack' })).toBeVisible();
  });
});
