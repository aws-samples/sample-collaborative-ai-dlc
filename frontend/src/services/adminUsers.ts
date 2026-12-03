// Platform-admin user management (Admin → User Management card).
// Backed by the cognito-users Lambda:
//   GET /admin/users                                — directory + role flags
//   GET /admin/users/{username}/spaces              — space membership preview
//   PUT /admin/users/{username}/platform-admin      — grant/revoke the role
//   DELETE /admin/users/{username}                 — delete account and space access
// All endpoints are platform-admin gated on the backend.

import { api } from './api';
import { queryClient, type FetchMode } from '../lib/queryClient';
import { afterWrite } from '../lib/afterWrite';
import { qk } from '../lib/queryKeys';
import { adminUsersQuery } from '../lib/settingsQueries';
import type { UserPoolIdentity } from './projects';

export interface AdminUser extends UserPoolIdentity {
  // Cognito username — the key for group operations (distinct from the sub).
  username: string;
  platformAdmin: boolean;
  mappedRoles: string[];
  roleManagedExternally: boolean;
  accessGranted: boolean;
}

export interface AdminUserSpace {
  id: string;
  name: string;
}

export const adminUsersService = {
  list: (mode?: FetchMode) => queryClient.fetchQuery({ ...adminUsersQuery(), ...mode }),
  listSpaces: (username: string, userId: string) =>
    api.get<AdminUserSpace[]>(
      `/admin/users/${encodeURIComponent(username)}/spaces?userId=${encodeURIComponent(userId)}`,
    ),
  deleteUser: (username: string, userId: string) =>
    afterWrite(
      api.delete(`/admin/users/${encodeURIComponent(username)}`, { userId }),
      qk.adminUsers(),
    ),
  setPlatformAdmin: (username: string, isAdmin: boolean) =>
    afterWrite(
      api.put<{ username: string; platformAdmin: boolean }>(
        `/admin/users/${encodeURIComponent(username)}/platform-admin`,
        { isAdmin },
      ),
      qk.adminUsers(),
    ),
};
