import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock('@/services/api', () => ({ api }));
import { queryClient } from '@/lib/queryClient';
import { TeamsAccountCard } from './TeamsAccountCard';
import { teamsAccountService, type TeamsAccountSettings } from '@/services/notificationSettings';

const PATH = '/users/me/notification-settings/teams';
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
    expect(screen.getByText('Connected')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Connect Microsoft Teams' })).toBeNull();
  });

  it('disconnects the account and offers to connect again', async () => {
    linked();
    const user = userEvent.setup();
    render(<TeamsAccountCard />);

    await user.click(await screen.findByRole('button', { name: 'Disconnect' }));

    expect(api.delete).toHaveBeenCalledWith(PATH, {});
    expect(await screen.findByRole('button', { name: 'Connect Microsoft Teams' })).toBeVisible();
    expect(screen.queryByText('Alice Example')).not.toBeInTheDocument();
  });

  it('offers to connect again when the administrator replaced the bot', async () => {
    stored = { available: true, connected: false, account: { displayName: 'Alice Example' } };
    render(<TeamsAccountCard />);

    expect(await screen.findByRole('button', { name: 'Connect Microsoft Teams' })).toBeVisible();
    expect(screen.getByText('Not connected')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
  });

  it('keeps the account visible and lets the person disconnect while the bot is disconnected', async () => {
    stored = { available: false, connected: false, account: { displayName: 'Alice Example' } };
    render(<TeamsAccountCard />);

    expect(await screen.findByText('Alice Example')).toBeVisible();
    expect(screen.getByText('Microsoft Teams is not connected on this platform.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Connect Microsoft Teams' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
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

  it('does not show a disconnected account as linked when the refresh fails', async () => {
    linked();
    const user = userEvent.setup();
    render(<TeamsAccountCard />);
    expect(await screen.findByText('Alice Example')).toBeVisible();
    api.get.mockRejectedValue(new Error('Unavailable'));

    await user.click(screen.getByRole('button', { name: 'Disconnect' }));

    expect(await screen.findByText(/Couldn't refresh your Microsoft Teams account/)).toBeVisible();
    expect(screen.queryByText('Alice Example')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect Microsoft Teams' })).toBeDisabled();
  });
});
