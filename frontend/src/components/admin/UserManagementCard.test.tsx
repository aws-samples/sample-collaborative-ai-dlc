import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { ApiError } from '@/services/api';

const list = vi.fn();
const setPlatformAdmin = vi.fn();
const deleteUser = vi.fn();
const listSpaces = vi.fn();

vi.mock('@/services/adminUsers', () => ({
  adminUsersService: {
    list: (...args: unknown[]) => list(...args),
    setPlatformAdmin: (...args: unknown[]) => setPlatformAdmin(...args),
    deleteUser: (...args: unknown[]) => deleteUser(...args),
    listSpaces: (...args: unknown[]) => listSpaces(...args),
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
  deleteUser.mockReset().mockResolvedValue(undefined);
  listSpaces.mockReset().mockResolvedValue([]);
  list.mockResolvedValue(users);
});

describe('UserManagementCard role ownership', () => {
  it('marks federated roles read-only while retaining local Cognito controls', async () => {
    const user = userEvent.setup();
    render(<UserManagementCard />);

    expect(await screen.findAllByText('Managed by CorporateOIDC')).toHaveLength(2);
    expect(screen.getByText('Access denied')).toBeInTheDocument();

    const ssoRow = screen.getByText('SSO Admin').closest('li') as HTMLElement;
    expect(within(ssoRow).queryByRole('button', { name: /^(Make|Revoke) admin$/ })).toBeNull();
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

describe('UserManagementCard deletion', () => {
  it('blocks self deletion and confirms SSO deletion with the identity-provider explanation', async () => {
    render(<UserManagementCard />);
    expect(await screen.findByRole('button', { name: 'Delete Local Admin' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete SSO Admin' }));
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      'new account without any space memberships',
    );
    expect(deleteUser).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete user' }));
    await waitFor(() => expect(deleteUser).toHaveBeenCalledWith('CorporateOIDC_sso-1', 'sso-1'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Delete SSO Admin' })).not.toBeInTheDocument();
  });

  it('loads the selected user’s spaces only when opening the confirmation', async () => {
    listSpaces.mockResolvedValue([
      { id: 'a', name: 'Payments' },
      { id: 'b', name: 'Operations' },
    ]);
    render(<UserManagementCard />);
    const trash = await screen.findByRole('button', { name: 'Delete SSO Admin' });
    expect(listSpaces).not.toHaveBeenCalled();
    fireEvent.click(trash);
    const spaces = await screen.findByRole('list', { name: "User's spaces" });
    expect(
      within(spaces)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Payments', 'Operations']);
    expect(listSpaces).toHaveBeenCalledWith('CorporateOIDC_sso-1', 'sso-1');
    expect(deleteUser).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Delete user' })).toBeEnabled();
  });

  it('distinguishes a successfully loaded empty membership list', async () => {
    render(<UserManagementCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete SSO Admin' }));
    expect(await screen.findByText('This user does not belong to any spaces.')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: "User's spaces" })).not.toBeInTheDocument();
  });

  it('silently omits a failed space list and still allows deletion', async () => {
    listSpaces.mockRejectedValue(new Error('Space lookup unavailable'));
    render(<UserManagementCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete SSO Admin' }));
    await act(async () => {});
    expect(screen.queryByRole('list', { name: "User's spaces" })).not.toBeInTheDocument();
    expect(screen.queryByText('This user does not belong to any spaces.')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete user' }));
    await waitFor(() => expect(deleteUser).toHaveBeenCalledWith('CorporateOIDC_sso-1', 'sso-1'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });

  it('ignores an old space response after cancelling and opening another user', async () => {
    let resolveFirst!: (spaces: Array<{ id: string; name: string }>) => void;
    listSpaces
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce([{ id: 'new', name: 'New user space' }]);
    render(<UserManagementCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete SSO Admin' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Denied SSO User' }));
    expect(await screen.findByText('New user space')).toBeInTheDocument();
    await act(async () => {
      resolveFirst([{ id: 'old', name: 'Old user space' }]);
    });
    expect(screen.queryByText('Old user space')).not.toBeInTheDocument();
    expect(screen.getByText('New user space')).toBeInTheDocument();
    expect(listSpaces).toHaveBeenLastCalledWith('CorporateOIDC_sso-denied', 'sso-denied');
  });

  it('allows deletion while the preview is pending and ignores its late response', async () => {
    let resolveSpaces!: (spaces: Array<{ id: string; name: string }>) => void;
    listSpaces.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSpaces = resolve;
        }),
    );
    deleteUser.mockRejectedValueOnce(
      new ApiError(502, 'Space access was removed. Retry deletion.', { accessRemoved: true }),
    );
    render(<UserManagementCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete SSO Admin' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete user' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Space access was removed');
    await act(async () => {
      resolveSpaces([{ id: 'old', name: 'Removed space' }]);
    });
    expect(screen.queryByRole('list', { name: "User's spaces" })).not.toBeInTheDocument();
    expect(screen.queryByText('Removed space')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete user' })).toBeEnabled();
  });

  it('lists sole-Owner spaces and retains the user when deletion is blocked', async () => {
    deleteUser.mockRejectedValueOnce(
      new ApiError(409, 'Assign another Owner first.', {
        code: 'LAST_SPACE_OWNER',
        spaces: [
          { id: 'a', name: 'Payments' },
          { id: 'b', name: 'Operations' },
        ],
      }),
    );
    render(<UserManagementCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete SSO Admin' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete user' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Assign another Owner first.');
    expect(screen.getByText('Payments')).toBeInTheDocument();
    expect(screen.getByText('Operations')).toBeInTheDocument();
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
  });

  it('allows retry after access was removed but Cognito failed', async () => {
    deleteUser.mockRejectedValueOnce(
      new ApiError(
        502,
        'Space access was removed, but the account could not be deleted. Retry deletion.',
        { accessRemoved: true },
      ),
    );
    render(<UserManagementCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete SSO Admin' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete user' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Space access was removed');
    fireEvent.click(screen.getByRole('button', { name: 'Delete user' }));
    await waitFor(() => expect(deleteUser).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });
});
