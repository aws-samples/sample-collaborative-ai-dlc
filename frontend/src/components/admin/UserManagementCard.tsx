// Admin "User Management" card — lists every Cognito user and lets a platform
// admin grant/revoke the `platform-admin` role. The backend enforces the
// admin gate and rejects self-demotion (SELF_DEMOTION_FORBIDDEN), so the last
// administrator can never lock the platform out of its Admin page.

import { useMemo, useState } from 'react';
import { Building2, Loader2, ShieldCheck, ShieldOff, Users } from 'lucide-react';
import { RefreshIndicator } from '@/components/settings/RefreshIndicator';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { useSettingsQuery } from '@/components/settings/useSettingsQuery';
import { Alert } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ErrorState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useAuth } from '@/contexts/AuthContext';
import { adminUsersQuery } from '@/lib/settingsQueries';
import { adminUsersService, type AdminUser } from '@/services/adminUsers';
import { ApiError } from '@/services/api';

const SELF_REVOKE_REASON = 'You cannot remove your own admin role';

const displayLabel = (u: AdminUser) => u.displayName || u.email || u.username;

// The email is a second line only when it adds information (CF19).
const secondaryEmail = (u: AdminUser) =>
  u.email && u.email !== displayLabel(u) ? u.email : undefined;

const initials = (u: AdminUser) => {
  const parts = displayLabel(u)
    .replace(/@.*$/, '')
    .split(/[\s._-]+/)
    .filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase();
};

const ADMIN_USERS = adminUsersQuery();

// Admins first, then by name. Sorted copy: the cached list is shared.
const sortUsers = (list: AdminUser[]) =>
  list.toSorted((a, b) => {
    if (a.platformAdmin !== b.platformAdmin) return a.platformAdmin ? -1 : 1;
    return displayLabel(a).localeCompare(displayLabel(b));
  });

interface PendingChange {
  user: AdminUser;
  grant: boolean;
}

export function UserManagementCard() {
  const { user: currentUser } = useAuth();
  const query = useSettingsQuery(ADMIN_USERS);
  const users = useMemo(() => sortUsers(query.data ?? []), [query.data]);
  const loading = query.loading;
  const loadError =
    query.data === undefined && query.error
      ? query.error instanceof Error
        ? query.error.message
        : 'Failed to load users'
      : null;
  const [filter, setFilter] = useState('');
  const [pending, setPending] = useState<PendingChange | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const retry = () => void query.reload();

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return users;
    return users.filter(
      (u) =>
        u.email.toLowerCase().includes(q) ||
        u.displayName.toLowerCase().includes(q) ||
        u.username.toLowerCase().includes(q),
    );
  }, [users, filter]);

  const confirmChange = async () => {
    if (!pending) return;
    const { user: target, grant } = pending;
    setSubmitting(true);
    setActionError(null);
    try {
      await adminUsersService.setPlatformAdmin(target.username, grant);
      // Patch the cached list with the answer; setData supersedes the reread
      // the write started, and the patch equals what the server now holds.
      query.setData((prev) =>
        prev.map((u) => (u.username === target.username ? { ...u, platformAdmin: grant } : u)),
      );
    } catch (e) {
      console.error('Failed to update platform-admin role:', e);
      const body = e instanceof ApiError ? (e.body as { error?: string } | undefined) : undefined;
      setActionError(body?.error || (e instanceof Error ? e.message : 'Failed to update role'));
    } finally {
      setSubmitting(false);
      setPending(null);
    }
  };

  // The signed-in identity may carry the sub where the user pool row carries
  // the username (or the reverse); either match is the same person.
  const isSelf = (u: AdminUser) =>
    Boolean(currentUser) &&
    (u.username === currentUser?.username || u.userId === currentUser?.userId);

  // A row offers at most one action, as an inline button.
  const renderRoleAction = (u: AdminUser) => {
    // A role managed by SSO already says "Managed by <provider>".
    if (u.roleManagedExternally) return null;
    const grant = !u.platformAdmin;
    const disabledReason = !grant && isSelf(u) ? SELF_REVOKE_REASON : undefined;
    const reasonId = disabledReason ? `user-action-reason-${u.username}` : undefined;
    return (
      <>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={Boolean(disabledReason)}
          title={disabledReason}
          aria-describedby={reasonId}
          onClick={() => setPending({ user: u, grant })}
          className={
            !grant && !disabledReason ? 'text-destructive hover:text-destructive' : undefined
          }
        >
          {grant ? <ShieldCheck aria-hidden="true" /> : <ShieldOff aria-hidden="true" />}
          {grant ? 'Make admin' : 'Revoke admin'}
        </Button>
        {reasonId ? (
          <span id={reasonId} className="sr-only">
            {disabledReason}
          </span>
        ) : null}
      </>
    );
  };

  const pendingLabel = pending ? displayLabel(pending.user) : '';
  const pendingEmail = pending ? secondaryEmail(pending.user) : undefined;
  const pendingWho = pendingEmail ? `${pendingLabel} (${pendingEmail})` : pendingLabel;

  return (
    <SettingsCard
      icon={<Users />}
      title="User Management"
      badge={!loading && !loadError ? <RefreshIndicator active={query.refreshing} /> : null}
      description="Choose who administers the platform. Roles from your company directory are shown read-only."
    >
      <div className="space-y-3">
        {loading ? (
          <div className="space-y-2">
            <Skeleton label="Loading users" className="h-9 w-full" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        ) : loadError ? (
          <ErrorState
            size="section"
            title="Couldn't load users"
            description={loadError}
            onRetry={retry}
          />
        ) : (
          <>
            <Input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter by name, email or username…"
              aria-label="Filter users"
              className="h-9 text-sm"
            />
            {actionError ? (
              <Alert
                tone="danger"
                live
                title="The role was not changed"
                action={
                  <Button size="xs" variant="ghost" onClick={() => setActionError(null)}>
                    Dismiss
                  </Button>
                }
              >
                <p className="text-xs">{actionError}</p>
              </Alert>
            ) : null}
            <ul aria-label="Users" className="divide-y rounded-lg border">
              {filtered.length === 0 ? (
                <li className="px-3 py-4 text-xs text-muted-foreground">No users match.</li>
              ) : (
                filtered.map((u) => {
                  const label = displayLabel(u);
                  const email = secondaryEmail(u);
                  return (
                    <li key={u.username} className="group flex items-center gap-3 px-3.5 py-2.5">
                      <div
                        aria-hidden="true"
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-2xs font-semibold text-primary"
                      >
                        {initials(u)}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-sm font-medium text-foreground">
                          <span className="max-w-full truncate">{label}</span>
                          {isSelf(u) ? (
                            <span className="shrink-0 text-2xs font-normal text-muted-foreground">
                              (you)
                            </span>
                          ) : null}
                          {!u.enabled ? (
                            <Badge variant="secondary" size="sm">
                              Disabled
                            </Badge>
                          ) : null}
                          {u.accessGranted === false ? (
                            <Badge variant="warning" size="sm">
                              Access denied
                            </Badge>
                          ) : null}
                          {u.platformAdmin ? (
                            <Badge
                              size="sm"
                              className="border-transparent bg-agent-success/15 text-agent-success-fg"
                            >
                              <ShieldCheck aria-hidden="true" /> Admin
                            </Badge>
                          ) : null}
                        </p>
                        {email || u.roleManagedExternally ? (
                          <div className="min-w-0 space-y-0.5 text-xs text-muted-foreground">
                            {email ? <p className="truncate">{email}</p> : null}
                            {u.roleManagedExternally ? (
                              <p className="flex min-w-0 items-center gap-1">
                                <Building2 aria-hidden="true" className="h-3 w-3 shrink-0" />
                                <span className="truncate">
                                  Managed by {u.identityProvider || 'enterprise SSO'}
                                </span>
                              </p>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center">{renderRoleAction(u)}</div>
                    </li>
                  );
                })
              )}
            </ul>
          </>
        )}
      </div>

      <AlertDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && !submitting) setPending(null);
        }}
      >
        {pending ? (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {pending.grant
                  ? `Make ${pendingLabel} a platform admin?`
                  : `Revoke admin from ${pendingLabel}?`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {pending.grant
                  ? `${pendingWho} will be able to manage every space, user and platform setting.`
                  : `${pendingWho} will lose access to Platform Admin and keep only their space memberships.`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={submitting}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant={pending.grant ? 'default' : 'destructive'}
                disabled={submitting}
                aria-busy={submitting || undefined}
                onClick={(event) => {
                  event.preventDefault();
                  void confirmChange();
                }}
              >
                {submitting ? (
                  <Loader2 aria-hidden="true" className="motion-safe:animate-spin" />
                ) : null}
                {pending.grant ? 'Make admin' : 'Revoke admin'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        ) : null}
      </AlertDialog>
    </SettingsCard>
  );
}
