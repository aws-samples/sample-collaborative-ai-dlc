import { useTranslation } from 'react-i18next';
import { FileQuestion } from 'lucide-react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';

/**
 * The one state every intent page (Overview, Work, Graph, Audit, Compose)
 * shows when the detail request answered 404/410: a gone intent is not a
 * connection problem, so there is nothing to retry — only a way back.
 */
export function IntentNotFoundState({
  spacePath,
  headingLevel = 1,
  className,
}: {
  spacePath: string;
  headingLevel?: 1 | 2 | 3;
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <EmptyState
      icon={FileQuestion}
      headingLevel={headingLevel}
      className={className ?? 'mx-auto mt-8 w-full max-w-lg'}
      title={t('intentNotFoundState.thisIntentNoLongerExists')}
      description={t('intentNotFoundState.itMayHaveBeenDeletedOrThe')}
      action={
        <Button asChild variant="outline" size="sm">
          <Link to={spacePath}>{t('intentNotFoundState.backToSpace')}</Link>
        </Button>
      }
    />
  );
}
