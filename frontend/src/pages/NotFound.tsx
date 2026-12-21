import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router';
import { Compass } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';

export default function NotFound() {
  const { t } = useTranslation();
  const { pathname } = useLocation();

  return (
    <div className="mx-auto w-full max-w-3xl p-4 sm:p-6">
      <EmptyState
        icon={Compass}
        headingLevel={1}
        title={t('notFound.thisPageDoesnTExist')}
        description={
          <>
            {t('notFound.theAddressMayBeMistypedOrThe')}
            <code className="mt-2 block break-all font-mono text-xs text-foreground/80">
              {pathname}
            </code>
          </>
        }
        action={
          <Button asChild>
            <Link to="/dashboard">{t('notFound.goToSpaces')}</Link>
          </Button>
        }
      />
    </div>
  );
}
