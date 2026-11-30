import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';

const list = vi.fn();
const setPlatformAdmin = vi.fn();

vi.mock('@/services/adminUsers', () => ({
  adminUsersService: {
    list: (...args: unknown[]) => list(...args),
    setPlatformAdmin: (...args: unknown[]) => setPlatformAdmin(...args),
  },
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { username: 'local-admin' } }),
}));

vi.mock('@/lib/settingsQueries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/settingsQueries')>();
  return {
    ...actual,
    adminUsersQuery: () => ({ ...actual.adminUsersQuery(), queryFn: () => list() }),
  };
});

import { UserManagementCard } from './UserManagementCard';

const users = [
  {
    userId: 'local-1',
    username: 'local-admin',
    email: 'local@example.com',
    displayName: 'Local Admin',
    enabled: true,
    status: 'CONFIRMED',
    platformAdmin: true,
    identitySource: 'cognito',
    mappedRoles: [],
    roleManagedExternally: false,
    accessGranted: true,
  },
  {
    userId: 'sso-1',
    username: 'CorporateOIDC_sso-1',
    email: 'sso@example.com',
    displayName: 'SSO Admin',
    enabled: true,
    status: 'EXTERNAL_PROVIDER',
    platformAdmin: true,
    identitySource: 'sso',
    identityProvider: 'CorporateOIDC',
    mappedRoles: ['platform-admin'],
    roleManagedExternally: true,
    accessGranted: true,
  },
  {
    userId: 'sso-denied',
    username: 'CorporateOIDC_sso-denied',
    email: 'denied@example.com',
    displayName: 'Denied SSO User',
    enabled: true,
    status: 'EXTERNAL_PROVIDER',
    platformAdmin: false,
    identitySource: 'sso',
    identityProvider: 'CorporateOIDC',
    mappedRoles: [],
    roleManagedExternally: true,
    accessGranted: false,
  },
  {
    userId: 'local-2',
    username: 'abishesh',
    email: 'abishesh@example.com',
    displayName: 'abishesh@example.com',
    enabled: true,
    status: 'CONFIRMED',
    platformAdmin: false,
    identitySource: 'cognito',
    mappedRoles: [],
    roleManagedExternally: false,
    accessGranted: true,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  list.mockResolvedValue(users);
});

describe('UserManagementCard role ownership', () => {
  it('marks federated roles read-only while retaining local Cognito controls', async () => {
    const user = userEvent.setup();
    render(<UserManagementCard />);

    expect(await screen.findAllByText('Managed by CorporateOIDC')).toHaveLength(2);
    expect(screen.getByText('Access denied')).toBeInTheDocument();

    const ssoRow = screen.getByText('SSO Admin').closest('li') as HTMLElement;
    expect(within(ssoRow).queryByRole('button')).toBeNull();
    expect(screen.queryByRole('button', { name: /Actions for/ })).toBeNull();

    const selfRow = screen.getByText('Local Admin').closest('li') as HTMLElement;
    const revoke = within(selfRow).getByRole('button', { name: 'Revoke admin' });
    expect(revoke).toBeDisabled();
    expect(revoke).toHaveAccessibleDescription('You cannot remove your own admin role');
    await user.click(revoke);
    expect(setPlatformAdmin).not.toHaveBeenCalled();
  });

  it('renders the single row action as an inline button, not a one-item menu', async () => {
    render(<UserManagementCard />);

    const row = (await screen.findByText('abishesh@example.com')).closest('li') as HTMLElement;
    expect(within(row).getByRole('button', { name: 'Make admin' })).toBeEnabled();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.queryByRole('button', { name: /Actions for/ })).toBeNull();
  });

  it('describes the card without infrastructure vocabulary', async () => {
    render(<UserManagementCard />);
    expect(await screen.findByText(/Choose who administers the platform/)).toBeInTheDocument();
    expect(screen.queryByText(/Cognito/)).toBeNull();
  });

  it('does not repeat the email when it is the only name a user has', async () => {
    render(<UserManagementCard />);

    const row = (await screen.findByText('abishesh@example.com')).closest('li');
    expect(row).not.toBeNull();
    expect(within(row as HTMLElement).getAllByText('abishesh@example.com')).toHaveLength(1);

    const named = screen.getByText('Local Admin').closest('li') as HTMLElement;
    expect(within(named).getByText('local@example.com')).toBeInTheDocument();
  });
});

describe('UserManagementCard role changes', () => {
  it('asks for confirmation naming the user before granting the admin role', async () => {
    const user = userEvent.setup();
    setPlatformAdmin.mockResolvedValue(undefined);
    render(<UserManagementCard />);

    const row = (await screen.findByText('abishesh@example.com')).closest('li') as HTMLElement;
    await user.click(within(row).getByRole('button', { name: 'Make admin' }));

    const dialog = await screen.findByRole('alertdialog', {
      name: 'Make abishesh@example.com a platform admin?',
    });
    expect(dialog).toHaveTextContent(/every space, user and platform setting/);
    await user.click(within(dialog).getByRole('button', { name: 'Make admin' }));

    await waitFor(() => expect(setPlatformAdmin).toHaveBeenCalledWith('abishesh', true));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(within(row).getByText('Admin')).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Revoke admin' })).toBeEnabled();
  });

  it('lets the admin keep the role from the dialog', async () => {
    const user = userEvent.setup();
    render(<UserManagementCard />);

    const row = (await screen.findByText('abishesh@example.com')).closest('li') as HTMLElement;
    await user.click(within(row).getByRole('button', { name: 'Make admin' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }),
    );

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(setPlatformAdmin).not.toHaveBeenCalled();
  });

  it('surfaces the backend refusal inline when revoking fails', async () => {
    const user = userEvent.setup();
    list.mockResolvedValue([
      ...users,
      {
        ...users[0],
        userId: 'local-3',
        username: 'other-admin',
        email: 'other@example.com',
        displayName: 'Other Admin',
      },
    ]);
    setPlatformAdmin.mockRejectedValue(new Error('SELF_DEMOTION_FORBIDDEN'));
    render(<UserManagementCard />);

    const row = (await screen.findByText('Other Admin')).closest('li') as HTMLElement;
    await user.click(within(row).getByRole('button', { name: 'Revoke admin' }));
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Revoke admin from Other Admin?',
    });
    await user.click(within(dialog).getByRole('button', { name: 'Revoke admin' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('SELF_DEMOTION_FORBIDDEN');
    expect(setPlatformAdmin).toHaveBeenCalledWith('other-admin', false);
  });
});
