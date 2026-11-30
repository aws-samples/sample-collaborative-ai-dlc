// Platform-admin user management (Admin → User Management card).
// Backed by the cognito-users Lambda:
//   GET /admin/users                                — directory + role flags
//   PUT /admin/users/{username}/platform-admin      — grant/revoke the role
// Both endpoints are platform-admin gated on the backend.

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

export const adminUsersService = {
  list: (mode?: FetchMode) => queryClient.fetchQuery({ ...adminUsersQuery(), ...mode }),
  setPlatformAdmin: (username: string, isAdmin: boolean) =>
    afterWrite(
      api.put<{ username: string; platformAdmin: boolean }>(
        `/admin/users/${encodeURIComponent(username)}/platform-admin`,
        { isAdmin },
      ),
      qk.adminUsers(),
    ),
};
