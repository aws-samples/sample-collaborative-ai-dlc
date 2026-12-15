// The Notifications page: the list of the panel under the bell, with room for
// every entry the person loads.

import { PageHeader } from '@/components/ui/page-header';
import { NotificationList } from '@/components/notifications/NotificationList';

export default function Notifications() {
  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader title="Notifications" className="mb-6" />
      <NotificationList headingLevel={2} className="rounded-lg border bg-card" />
    </div>
  );
}
