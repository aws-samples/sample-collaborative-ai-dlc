import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

import { UserManagementCard } from './UserManagementCard';

beforeEach(() => {
  vi.clearAllMocks();
  deleteUser.mockReset().mockResolvedValue(undefined);
  listSpaces.mockReset().mockResolvedValue([]);
  list.mockResolvedValue([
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
  ]);
});

describe('UserManagementCard role ownership', () => {
  it('confirms application-only retirement without claiming to delete or recreate the Entra identity', async () => {
    list.mockResolvedValue([
      {
        userId: 'app-user',
        username: 'app-user',
        email: 'member@example.invalid',
        displayName: 'App Member',
        enabled: false,
        status: 'REMOVAL_PENDING',
        platformAdmin: false,
        identitySource: 'sso',
        identityProvider: 'Microsoft Entra ID',
        mappedRoles: [],
        roleManagedExternally: true,
        accessGranted: false,
        deletionMode: 'application-access',
        retirementPending: true,
      },
    ]);
    render(<UserManagementCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove access for App Member' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('Their Entra identity is not deleted');
    expect(dialog).toHaveTextContent('subsequent sign-in here stays blocked');
    expect(dialog).not.toHaveTextContent('return as a new account');
    expect(screen.getByText(/Access removal is pending/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove access' }));
    await waitFor(() => expect(deleteUser).toHaveBeenCalledWith('app-user', 'app-user'));
  });

  it('marks federated roles read-only while retaining local Cognito controls', async () => {
    render(<UserManagementCard />);

    expect(await screen.findAllByText('Managed by CorporateOIDC')).toHaveLength(2);
    expect(screen.getAllByText('Role managed by SSO')).toHaveLength(2);
    expect(screen.getByText('access denied')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Revoke admin' })).toBeDisabled();
    expect(setPlatformAdmin).not.toHaveBeenCalled();
  });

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
