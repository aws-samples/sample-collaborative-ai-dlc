import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock('@/services/api', () => ({ api }));
import { queryClient } from '@/lib/queryClient';
import { TeamsAccountCard } from './TeamsAccountCard';
import { NotificationSettingsCard } from './NotificationSettingsCard';
import { teamsAccountService, type TeamsAccountSettings } from '@/services/notificationSettings';

const PATH = '/users/me/notification-settings/teams';
const CHOICES = '/users/me/notification-settings';
const AUTHORIZE_URL = 'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize?state=s';
let stored: TeamsAccountSettings;
let assign: ReturnType<typeof vi.fn>;

beforeEach(() => {
  queryClient.clear();
  vi.clearAllMocks();
  stored = { available: true, connected: false, account: null };
  assign = vi.fn();
  vi.stubGlobal('location', { href: 'http://localhost/account/settings', assign });
  api.get.mockImplementation(async () => structuredClone(stored));
  api.post.mockImplementation(async (path: string) => {
    if (path.endsWith('/authorize')) return { url: AUTHORIZE_URL };
    stored = { available: true, connected: true, account: { displayName: 'Alice Example' } };
    return structuredClone(stored);
  });
  api.delete.mockImplementation(async () => {
    stored = { available: true, connected: false, account: null };
    return structuredClone(stored);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const linked = () => {
  stored = { available: true, connected: true, account: { displayName: 'Alice Example' } };
};

describe('Microsoft Teams account card', () => {
  it('offers Teams in the notification settings once linked, and no longer once unlinked', async () => {
    const user = userEvent.setup();
    // The server offers Teams to a person only with a link to the bot that
    // is connected now (lambda/shared/notification-settings.js).
    api.get.mockImplementation(async (path: string) => {
      if (path === PATH) return structuredClone(stored);
      if (path === CHOICES)
        return {
          channels: [
            {
              id: 'teams',
              label: 'Microsoft Teams',
              description: 'Microsoft Teams bot used for notifications.',
              state: stored.connected ? 'configured' : 'not_configured',
            },
          ],
          types: [
            {
              id: 'discussion.mention',
              label: 'Mentions',
              description: 'Somebody mentions you.',
              enabled: true,
              channels: [],
            },
          ],
        };
      throw new Error(`Unexpected path ${path}`);
    });
    const teamsBox = () => screen.queryByRole('checkbox', { name: 'Mentions: Microsoft Teams' });
    render(
      <>
        <NotificationSettingsCard />
        <TeamsAccountCard />
      </>,
    );
    expect(await screen.findByRole('button', { name: 'Connect Microsoft Teams' })).toBeVisible();
    expect(teamsBox()).not.toBeInTheDocument();

    await act(() => teamsAccountService.callback('code', 'state'));

    const checkbox = await screen.findByRole('checkbox', { name: 'Mentions: Microsoft Teams' });
    expect(checkbox).not.toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    await waitFor(() => expect(teamsBox()).not.toBeInTheDocument());
  });

  it('is hidden while no administrator connected Microsoft Teams', async () => {
    stored = { available: false, connected: false, account: null };

    const { container } = render(<TeamsAccountCard />);

    await waitFor(() => expect(api.get).toHaveBeenCalledWith(PATH, expect.anything()));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('sends the person to the Microsoft sign-in from the connect button', async () => {
    const user = userEvent.setup();
    render(<TeamsAccountCard />);

    await user.click(await screen.findByRole('button', { name: 'Connect Microsoft Teams' }));

    expect(api.post).toHaveBeenCalledWith(`${PATH}/authorize`, {});
    expect(assign).toHaveBeenCalledWith(AUTHORIZE_URL);
  });

  it('shows the Microsoft icon only as decoration and never the Microsoft sign-in wording', async () => {
    const { container } = render(<TeamsAccountCard />);

    const button = await screen.findByRole('button', { name: 'Connect Microsoft Teams' });

    expect(button.querySelector('svg[aria-label="Microsoft"]')?.closest('[aria-hidden]')).not.toBe(
      null,
    );
    expect(screen.queryByRole('img', { name: 'Microsoft' })).toBeNull();
    expect(container).not.toHaveTextContent(/Sign in with Microsoft/);
  });

  it('shows the linked account by name once the callback linked it', async () => {
    render(<TeamsAccountCard />);
    await screen.findByRole('button', { name: 'Connect Microsoft Teams' });

    await act(() => teamsAccountService.callback('code', 'state'));

    expect(await screen.findByText('Alice Example')).toBeVisible();
    expect(screen.getByText('Linked')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Connect Microsoft Teams' })).toBeNull();
  });

  it('says where messages arrive once linked, and whom to ask when none do', async () => {
    linked();
    render(<TeamsAccountCard />);

    expect(
      await screen.findByText(
        'Messages arrive in your chat with the bot in Microsoft Teams. If none arrive, ask your Teams administrator to install the Teams app of the bot for you, or add it yourself in Teams.',
      ),
    ).toBeVisible();
  });

  it('does not say where messages arrive while the account does not count', async () => {
    stored = { available: true, connected: false, account: { displayName: 'Alice Example' } };
    render(<TeamsAccountCard />);

    await screen.findByRole('button', { name: 'Connect Microsoft Teams' });
    expect(screen.queryByText(/Messages arrive in your chat/)).not.toBeInTheDocument();
  });

  it('unlinks the account and offers to connect again', async () => {
    linked();
    const user = userEvent.setup();
    render(<TeamsAccountCard />);

    await user.click(await screen.findByRole('button', { name: 'Unlink' }));

    expect(api.delete).toHaveBeenCalledWith(PATH, {});
    expect(await screen.findByRole('button', { name: 'Connect Microsoft Teams' })).toBeVisible();
    expect(screen.queryByText('Alice Example')).not.toBeInTheDocument();
  });

  it('offers to connect again when the administrator replaced the bot', async () => {
    stored = { available: true, connected: false, account: { displayName: 'Alice Example' } };
    render(<TeamsAccountCard />);

    expect(await screen.findByRole('button', { name: 'Connect Microsoft Teams' })).toBeVisible();
    expect(screen.getByText('Not linked')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Unlink' })).toBeEnabled();
  });

  it('keeps the account visible and lets the person unlink while the bot is disconnected', async () => {
    stored = { available: false, connected: false, account: { displayName: 'Alice Example' } };
    render(<TeamsAccountCard />);

    expect(await screen.findByText('Alice Example')).toBeVisible();
    expect(screen.getByText('Microsoft Teams is not connected on this platform.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Connect Microsoft Teams' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Unlink' })).toBeEnabled();
  });

  it('shows the message of a failed connect without leaving the page', async () => {
    api.post.mockRejectedValueOnce(new Error('Microsoft Entra ID could not be reached.'));
    const user = userEvent.setup();
    render(<TeamsAccountCard />);

    await user.click(await screen.findByRole('button', { name: 'Connect Microsoft Teams' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Microsoft Entra ID could not be reached.',
    );
    expect(assign).not.toHaveBeenCalled();
  });

  it('does not show an unlinked account as linked when the refresh fails', async () => {
    linked();
    const user = userEvent.setup();
    render(<TeamsAccountCard />);
    expect(await screen.findByText('Alice Example')).toBeVisible();
    api.get.mockRejectedValue(new Error('Unavailable'));

    await user.click(screen.getByRole('button', { name: 'Unlink' }));

    expect(await screen.findByText(/Couldn't refresh your Microsoft Teams account/)).toBeVisible();
    expect(screen.queryByText('Alice Example')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect Microsoft Teams' })).toBeDisabled();
  });

  it('moves the focus to the connect button after an unlink', async () => {
    linked();
    const user = userEvent.setup();
    render(<TeamsAccountCard />);

    await user.click(await screen.findByRole('button', { name: 'Unlink' }));

    const connect = await screen.findByRole('button', { name: 'Connect Microsoft Teams' });
    await waitFor(() => expect(document.activeElement).toBe(connect));
  });

  it('moves the focus to the card title when the connect button cannot be used after an unlink', async () => {
    linked();
    const user = userEvent.setup();
    render(<TeamsAccountCard />);
    await screen.findByText('Alice Example');
    api.get.mockRejectedValue(new Error('Unavailable'));

    await user.click(screen.getByRole('button', { name: 'Unlink' }));

    const title = screen.getByRole('heading', { name: 'Microsoft Teams' });
    await waitFor(() => expect(title).toContainElement(document.activeElement as HTMLElement));
  });

  it('says when the account could not be loaded and loads it again on request', async () => {
    api.get.mockRejectedValue(new Error('Unavailable'));
    const user = userEvent.setup();
    render(<TeamsAccountCard />);

    expect(await screen.findByRole('alert', {}, { timeout: 3000 })).toHaveTextContent(
      "Couldn't load your Microsoft Teams account.",
    );
    api.get.mockImplementation(async () => structuredClone(stored));
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('button', { name: 'Connect Microsoft Teams' })).toBeVisible();
  });
});
