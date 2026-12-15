// Platform Admin → Notifications, on a stand-in for the Notification Settings
// service behind a mocked `@/services/api`. The stand-in keeps what was saved
// and answers with copies.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn() }));
vi.mock('@/services/api', () => ({ api, ApiError: class ApiError extends Error {} }));
vi.mock('../SlackNotificationsCard', () => ({ SlackNotificationsCard: () => <h2>Slack</h2> }));
vi.mock('../TeamsNotificationsCard', () => ({
  TeamsNotificationsCard: () => <h2>Microsoft Teams</h2>,
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { userId: 'admin-1', email: 'admin@example.com' } }),
}));

import { queryClient } from '@/lib/queryClient';
import type {
  NotificationChannel,
  PlatformNotificationSettings,
} from '@/services/notificationSettings';
import { NotificationsTab } from './NotificationsTab';

const PATH = '/admin/notification-settings';
const PUSH_PATH = `${PATH}/web-push`;
const GENERATED_AT = 1_800_000_000_000;

let stored: PlatformNotificationSettings;
let failing: Set<'read' | 'save' | 'push'>;
// How many key pairs the service generated.
let generated: number;

const webPush = (settings?: NotificationChannel['settings']): NotificationChannel => ({
  id: 'web-push',
  label: 'Browser push',
  description: 'A notification of your browser or device.',
  state: settings ? 'configured' : 'not_configured',
  ...(settings ? { settings } : {}),
});

beforeEach(() => {
  queryClient.clear();
  stored = {
    retentionDays: 30,
    retentionLimits: { minDays: 7, maxDays: 90, defaultDays: 30 },
    channels: [],
  };
  failing = new Set();
  generated = 0;
  api.get.mockReset().mockImplementation(async (path: string) => {
    if (path !== PATH) throw new Error(`Unexpected GET ${path}`);
    if (failing.has('read')) throw new Error('Service unavailable');
    return structuredClone(stored);
  });
  api.put.mockReset().mockImplementation(async (path: string, body: unknown) => {
    if (path === PUSH_PATH) {
      if (failing.has('push')) throw new Error('Service unavailable');
      const channel = stored.channels.find(({ id }) => id === 'web-push');
      if (!channel?.settings) throw new Error('No key pair');
      channel.settings.contact = (body as { contact: string }).contact;
      return structuredClone(stored);
    }
    if (path !== PATH) throw new Error(`Unexpected PUT ${path}`);
    if (failing.has('save')) throw new Error('Service unavailable');
    stored.retentionDays = (body as { retentionDays: number }).retentionDays;
    return structuredClone(stored);
  });
  // The service keeps the private key to itself: an answer holds the public
  // key only.
  api.post.mockReset().mockImplementation(async (path: string, body: unknown) => {
    if (path !== `${PUSH_PATH}/keys`) throw new Error(`Unexpected POST ${path}`);
    if (failing.has('push')) throw new Error('Service unavailable');
    generated += 1;
    stored.channels = stored.channels.map((channel) =>
      channel.id === 'web-push'
        ? webPush({
            publicKey: `public-key-${generated}`,
            contact: (body as { contact: string }).contact,
            generatedAt: GENERATED_AT + generated,
            generatedBy: 'admin-1',
          })
        : channel,
    );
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
      { id: 'email', label: 'Email', description: 'A mail.', state: 'not_configured' },
    ];
    render(<NotificationsTab />);
    await field();

    expect(screen.getByRole('heading', { level: 2, name: 'Delivery channels' })).toBeVisible();
    const states = screen
      .getAllByRole('listitem')
      .map((item) => [
        within(item).getByText(/Browser push|Slack|Teams|Email/).textContent,
        item.querySelector('[data-tone]')?.textContent,
      ]);
    expect(states).toEqual([
      ['Browser push', 'Configured'],
      ['Email', 'Not configured'],
    ]);
    expect(screen.getByRole('heading', { name: 'Slack' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Microsoft Teams' })).toBeVisible();
  });
});

describe('the set-up of browser push', () => {
  const contact = () => screen.findByRole('textbox', { name: 'Contact' });
  const keyState = () => screen.getByTestId('browser-push-key-state');
  // The state next to the title of the card; the list of channels shows one too.
  const state = async () =>
    (await screen.findByRole('heading', { level: 2, name: 'Browser push' })).parentElement!;
  const withKeys = () => {
    stored.channels = [
      webPush({
        publicKey: 'public-key-0',
        contact: 'mailto:platform@example.com',
        generatedAt: GENERATED_AT,
        generatedBy: 'admin-1',
      }),
    ];
  };

  it('generates the key pair in the application, with the address of the administrator as the contact', async () => {
    const user = userEvent.setup();
    stored.channels = [webPush()];
    render(<NotificationsTab />);

    expect(await contact()).toHaveValue('mailto:admin@example.com');
    expect(keyState()).toHaveTextContent('No key pair yet.');
    expect(within(await state()).getByText('Not configured')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Generate key pair' }));

    expect(await screen.findByText('Key pair generated')).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledExactlyOnceWith(`${PUSH_PATH}/keys`, {
      contact: 'mailto:admin@example.com',
    });
    await waitFor(() => expect(keyState()).toHaveTextContent('A key pair exists.'));
    expect(keyState()).toHaveTextContent('The private key is stored as a secret and is not shown.');
    expect(within(await state()).getByText('Configured')).toBeInTheDocument();
    // From here on a further key pair is asked about first.
    expect(screen.queryByRole('button', { name: 'Generate key pair' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Generate a new key pair' })).toBeEnabled();
  });

  it.each(['', 'admin@example.com', 'http://example.com/contact', 'mailto:admin'])(
    'does not offer to generate with the contact "%s"',
    async (text) => {
      const user = userEvent.setup();
      stored.channels = [webPush()];
      render(<NotificationsTab />);
      await user.clear(await contact());
      if (text) await user.type(await contact(), text);

      expect(screen.getByRole('alert')).toHaveTextContent(
        'Enter an address that starts with mailto: or https://.',
      );
      expect(screen.getByRole('button', { name: 'Generate key pair' })).toBeDisabled();
    },
  );

  it('asks before it generates a key pair again, and does nothing on "Cancel"', async () => {
    const user = userEvent.setup();
    withKeys();
    render(<NotificationsTab />);
    await contact();

    await user.click(screen.getByRole('button', { name: 'Generate a new key pair' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Generate a new key pair?' });
    expect(dialog).toHaveTextContent(
      'Every device that has browser push turned on stops receiving it',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(api.post).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Generate a new key pair' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Generate a new key pair',
      }),
    );

    expect(await screen.findByText('Key pair generated')).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledExactlyOnceWith(`${PUSH_PATH}/keys`, {
      contact: 'mailto:platform@example.com',
    });
    expect(generated).toBe(1);
  });

  it('saves another contact without a new key pair', async () => {
    const user = userEvent.setup();
    withKeys();
    render(<NotificationsTab />);
    const save = () => screen.getByRole('button', { name: 'Save contact' });
    expect(await contact()).toHaveValue('mailto:platform@example.com');
    expect(save()).toBeDisabled();

    await user.clear(await contact());
    await user.type(await contact(), 'https://example.com/contact');
    await user.click(save());

    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(api.put).toHaveBeenCalledExactlyOnceWith(PUSH_PATH, {
      contact: 'https://example.com/contact',
    });
    expect(api.post).not.toHaveBeenCalled();
    await waitFor(() => expect(save()).toBeDisabled());
    expect(await contact()).toHaveValue('https://example.com/contact');
  });

  it('keeps a failed change visible', async () => {
    const user = userEvent.setup();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    stored.channels = [webPush()];
    failing.add('push');
    render(<NotificationsTab />);
    await contact();

    await user.click(screen.getByRole('button', { name: 'Generate key pair' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't change the set-up of browser push. Try again.",
    );
    expect(keyState()).toHaveTextContent('No key pair yet.');
    expect(screen.getByRole('button', { name: 'Generate key pair' })).toBeEnabled();
    vi.restoreAllMocks();
  });
});
