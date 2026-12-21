import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
// Admin "User Management" card — lists every Cognito user and lets a platform
// admin grant/revoke the `platform-admin` role. The backend enforces the
// admin gate and rejects self-demotion (SELF_DEMOTION_FORBIDDEN), so the last
// administrator can never lock the platform out of its Admin page.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import {
  CheckCircle2,
  XCircle,
  Loader2,
  Users,
  ShieldCheck,
  Building2,
  Trash2,
} from 'lucide-react';
import { adminUsersService, type AdminUser, type AdminUserSpace } from '@/services/adminUsers';
import { useAuth } from '@/contexts/AuthContext';
import { ApiError } from '@/services/api';
import { SettingsCard } from '@/components/settings/SettingsCard';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
} from '@/components/ui/alert-dialog';

const initials = (u: AdminUser) => {
  const source = u.displayName || u.email || u.username;
  const parts = source
    .replace(/@.*$/, '')
    .split(/[\s._-]+/)
    .filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase();
};

function UserSpacesPreview({ user }: { user: AdminUser }) {
  const { t } = useTranslation();
  const [spaces, setSpaces] = useState<AdminUserSpace[] | null>(null);
  useEffect(() => {
    let ignore = false;
    setSpaces(null);
    adminUsersService.listSpaces(user.username, user.userId).then(
      (result) => {
        if (!ignore) setSpaces(result);
      },
      () => {
        // The preview is optional; a failed read must not block deletion.
      },
    );
    return () => {
      ignore = true;
    };
  }, [user.username, user.userId]);

  if (spaces === null) return null;
  if (spaces.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        {t('userManagementCard.thisUserDoesNotBelongToAny')}
      </p>
    );
  }
  return (
    <div className="space-y-2 text-sm">
      <p className="font-medium">
        {t('userManagementCard.spaces')}
        {spaces.length}
        {t('common.closeParen')}
      </p>
      <ul
        aria-label={t('userManagementCard.userSSpaces')}
        className="max-h-40 overflow-y-auto list-disc pl-5"
      >
        {spaces.map((space) => (
          <li key={space.id} className="break-words">
            {space.name}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function UserManagementCard() {
  const { t } = useTranslation();
  const { user: currentUser } = useAuth();
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  // Username of the row whose role toggle is in flight (one at a time).
  const [togglingUsername, setTogglingUsername] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AdminUser | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [blockingSpaces, setBlockingSpaces] = useState<Array<{ id: string; name: string }>>([]);

  const deleteUser = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    setBlockingSpaces([]);
    try {
      await adminUsersService.deleteUser(deleteTarget.username, deleteTarget.userId);
      setUsers((previous) => previous.filter((u) => u.userId !== deleteTarget.userId));
      setDeleteTarget(null);
    } catch (error) {
      setDeleteError(
        error instanceof Error ? error.message : t('userManagementCard.failedToDeleteUser'),
      );
      if (error instanceof ApiError && Array.isArray(error.body?.spaces)) {
        setBlockingSpaces(error.body.spaces as Array<{ id: string; name: string }>);
      }
    } finally {
      setDeleting(false);
    }
  };

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const list = await adminUsersService.list();
      // Admins first, then alphabetically by display name/email.
      list.sort((a, b) => {
        if (a.platformAdmin !== b.platformAdmin) return a.platformAdmin ? -1 : 1;
        return (a.displayName || a.email).localeCompare(b.displayName || b.email);
      });
      setUsers(list);
    } catch (e) {
      console.error('Failed to load users:', e);
      setLoadError(
        e instanceof Error ? e.message : uiI18n.t('userManagementCard.failedToLoadUsers'),
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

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

  const toggleAdmin = async (target: AdminUser) => {
    setTogglingUsername(target.username);
    setActionError(null);
    try {
      await adminUsersService.setPlatformAdmin(target.username, !target.platformAdmin);
      setUsers((prev) =>
        prev.map((u) =>
          u.username === target.username ? { ...u, platformAdmin: !target.platformAdmin } : u,
        ),
      );
    } catch (e) {
      console.error('Failed to update platform-admin role:', e);
      const body = e instanceof ApiError ? (e.body as { error?: string } | undefined) : undefined;
      setActionError(
        body?.error ||
          (e instanceof Error ? e.message : t('userManagementCard.failedToUpdateRole')),
      );
    } finally {
      setTogglingUsername(null);
    }
  };

  const isSelf = (u: AdminUser) => u.username === currentUser?.username;

  const adminCount = users.filter((u) => u.platformAdmin).length;

  return (
    <SettingsCard
      icon={<Users />}
      title={t('userManagementCard.userManagement')}
      badge={
        !loading &&
        !loadError && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium leading-4 text-muted-foreground">
            {users.length} {uiI18n.t('quantities.userLabel', { count: users.length })} ·{' '}
            {adminCount} {uiI18n.t('quantities.adminLabel', { count: adminCount })}
          </span>
        )
      }
      description={t('userManagementCard.manageUserAccountsCognitoRolesAndRoles')}
    >
      <div className="space-y-3">
        {loading ? (
          <div className="space-y-2">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        ) : loadError ? (
          <p className="text-xs text-destructive">{loadError}</p>
        ) : (
          <>
            <Input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={t('userManagementCard.filterByNameEmailOrUsername')}
              className="text-sm h-9"
            />
            {actionError && (
              <p className="text-xs text-destructive flex items-center gap-1">
                <XCircle className="h-3.5 w-3.5 shrink-0" /> {actionError}
              </p>
            )}
            <div className="rounded-lg border divide-y">
              {filtered.length === 0 ? (
                <p className="text-xs text-muted-foreground px-3 py-4">
                  {t('userManagementCard.noUsersMatch')}
                </p>
              ) : (
                filtered.map((u) => (
                  <div key={u.username} className="flex items-center gap-3 px-3.5 py-2.5">
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[11px] font-semibold text-primary">
                      {initials(u)}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-foreground truncate flex items-center gap-1.5">
                        {u.displayName || u.email || u.username}
                        {isSelf(u) && (
                          <span className="text-[10px] text-muted-foreground font-normal">
                            {t('userManagementCard.you')}
                          </span>
                        )}
                        {!u.enabled && (
                          <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                            {t('userManagementCard.disabled')}
                          </span>
                        )}
                        {u.accessGranted === false && (
                          <span className="rounded-full bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
                            {t('userManagementCard.accessDenied')}
                          </span>
                        )}
                      </p>
                      <div className="min-w-0 space-y-0.5 text-[11px] text-muted-foreground">
                        <p className="truncate">{u.email}</p>
                        {u.roleManagedExternally && (
                          <p className="flex min-w-0 items-center gap-1">
                            <Building2 className="h-3 w-3 shrink-0" />
                            <span className="truncate">
                              {t('userManagementCard.managedBy')}{' '}
                              {u.identityProvider || uiI18n.t('userManagementCard.enterpriseSso')}
                            </span>
                          </p>
                        )}
                      </div>
                    </div>
                    {u.platformAdmin && (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-agent-success/10 px-2 py-0.5 text-[10px] font-medium text-agent-success">
                        <ShieldCheck className="h-3 w-3" /> {t('userManagementCard.admin2')}
                      </span>
                    )}
                    {u.roleManagedExternally ? (
                      <span className="shrink-0 text-[11px] text-muted-foreground">
                        {t('userManagementCard.roleManagedBySSO')}
                      </span>
                    ) : (
                      <Button
                        size="sm"
                        variant={u.platformAdmin ? 'outline' : 'default'}
                        className="gap-1.5 shrink-0 h-7 text-xs"
                        disabled={togglingUsername !== null || (u.platformAdmin && isSelf(u))}
                        title={
                          u.platformAdmin && isSelf(u)
                            ? t('userManagementCard.youCannotRemoveYourOwnPlatformAdmin')
                            : undefined
                        }
                        onClick={() => toggleAdmin(u)}
                      >
                        {togglingUsername === u.username ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : u.platformAdmin ? (
                          <XCircle className="h-3.5 w-3.5" />
                        ) : (
                          <CheckCircle2 className="h-3.5 w-3.5" />
                        )}
                        {u.platformAdmin
                          ? t('userManagementCard.revokeAdmin')
                          : t('userManagementCard.makeAdmin')}
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7 shrink-0 text-muted-foreground hover:text-destructive"
                      disabled={isSelf(u) || togglingUsername !== null || deleting}
                      title={
                        isSelf(u)
                          ? t('userManagementCard.youCannotDeleteYourOwnAccount')
                          : t('userManagementCard.deleteUser')
                      }
                      aria-label={t('userManagementCard.deleteValue', {
                        value: u.displayName || u.email || u.username,
                      })}
                      onClick={() => {
                        setDeleteError(null);
                        setBlockingSpaces([]);
                        setDeleteTarget(u);
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </div>
      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('userManagementCard.deleteUser2')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('composer.delete')}{' '}
              {deleteTarget?.displayName || deleteTarget?.email || deleteTarget?.username}{' '}
              {t('userManagementCard.fromThePlatformAndRemoveTheirAccess')}
              {deleteTarget?.roleManagedExternally && (
                <> {t('userManagementCard.theirEnterpriseIdentityIsUnchangedIfTheir')}</>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteTarget && !deleting && !deleteError && (
            <UserSpacesPreview key={deleteTarget.userId} user={deleteTarget} />
          )}
          {deleteError && (
            <p role="alert" className="text-sm text-destructive">
              {deleteError}
            </p>
          )}
          {blockingSpaces.length > 0 && (
            <ul className="list-disc pl-5 text-sm">
              {blockingSpaces.map((space) => (
                <li key={space.id}>{space.name}</li>
              ))}
            </ul>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>{t('common.cancel')}</AlertDialogCancel>
            <Button variant="destructive" disabled={deleting} onClick={deleteUser}>
              {deleting ? t('space.deleting') : t('userManagementCard.deleteUser')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsCard>
  );
}
