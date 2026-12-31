import { useTranslation } from 'react-i18next';
// The bell of the app header: the unread count of the signed-in person and
// the panel with their most recent notifications.

import { useId, useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Bell } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { notificationUnreadCountQuery } from '@/lib/notificationQueries';
import { querySessionOpen } from '@/lib/queryClient';
import { NotificationList } from './NotificationList';
import { NotificationThreadOpener } from './NotificationThreadOpener';

export function NotificationBell() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const titleId = useId();
  // A failed refresh keeps the last count: the header shows no error.
  const { data: unreadCount = 0 } = useQuery({
    ...notificationUnreadCountQuery(),
    enabled: querySessionOpen,
  });
  const close = () => setOpen(false);

  return (
    <>
      <NotificationThreadOpener />
      <Popover open={open} onOpenChange={setOpen}>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="relative h-7 w-7"
                aria-label={
                  unreadCount > 0
                    ? t('notifications.unreadLabel', { unreadCount })
                    : t('navigation.notifications')
                }
                data-testid="notification-bell"
              >
                <Bell className="h-4 w-4" aria-hidden="true" />
                {unreadCount > 0 && (
                  <span
                    aria-hidden="true"
                    data-testid="notification-bell-badge"
                    className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-2xs font-medium leading-none text-primary-foreground"
                  >
                    {unreadCount > 99 ? '99+' : unreadCount}
                  </span>
                )}
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent>{t('navigation.notifications')}</TooltipContent>
        </Tooltip>
        <PopoverContent
          align="end"
          aria-labelledby={titleId}
          className="flex max-h-[min(32rem,calc(100vh-4rem))] w-[min(24rem,calc(100vw-1rem))] flex-col p-0"
          data-testid="notification-panel"
        >
          <NotificationList
            title={
              <h2 id={titleId} className="text-sm font-semibold">
                {t('navigation.notifications')}
              </h2>
            }
            onNavigate={close}
            className="flex-1"
          />
          <div className="border-t px-3 py-2 text-center">
            <Link
              to="/notifications"
              onClick={close}
              className="inline-flex min-h-6 items-center rounded-sm text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('notifications.all')}
            </Link>
          </div>
        </PopoverContent>
      </Popover>
    </>
  );
}
