// Platform-admin user management (Admin → User Management card).
// Existing routes are served by Cognito or the selected platform identity adapter:
//   GET /admin/users                                — directory + role flags
//   GET /admin/users/{username}/spaces              — space membership preview
//   PUT /admin/users/{username}/platform-admin      — grant/revoke the role
//   DELETE /admin/users/{username}                 — delete account and space access
// All endpoints are platform-admin gated on the backend.

import { api } from './api';
import type { UserPoolIdentity } from './projects';

export interface AdminUser extends UserPoolIdentity {
  // Identity-adapter route key: Cognito username or an Entra application user ID.
  username: string;
  platformAdmin: boolean;
  mappedRoles: string[];
  roleManagedExternally: boolean;
  accessGranted: boolean;
  deletionMode?: 'application-access';
  retirementPending?: boolean;
  platformRoleObserved?: boolean;
}

export interface AdminUserSpace {
  id: string;
  name: string;
}

export const adminUsersService = {
  list: () => api.get<AdminUser[]>('/admin/users'),
  listSpaces: (username: string, userId: string) =>
    api.get<AdminUserSpace[]>(
      `/admin/users/${encodeURIComponent(username)}/spaces?userId=${encodeURIComponent(userId)}`,
    ),
  deleteUser: (username: string, userId: string) =>
    api.delete(`/admin/users/${encodeURIComponent(username)}`, { userId }),
  setPlatformAdmin: (username: string, isAdmin: boolean) =>
    api.put<{ username: string; platformAdmin: boolean }>(
      `/admin/users/${encodeURIComponent(username)}/platform-admin`,
      { isAdmin },
    ),
};
