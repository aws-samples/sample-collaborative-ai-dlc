import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge';
import { isNativeIntent } from '@/lib/nativeIntent';
import type { Intent } from '@/services/intents';
import { cn } from '@/lib/utils';

/**
 * Marks a native intent where intents are listed and in the header of its
 * page. It renders nothing for a platform intent, so a caller places it
 * without asking which kind of intent it has.
 */
export function NativeBadge({
  intent,
  className,
}: {
  intent: Pick<Intent, 'engine'> | null | undefined;
  className?: string;
}) {
  const { t } = useTranslation();
  if (!isNativeIntent(intent)) return null;
  return (
    <Badge
      variant="outline"
      size="sm"
      aria-label={t('work.nativeIntent')}
      data-testid="native-intent-badge"
      className={cn('shrink-0 font-medium text-muted-foreground', className)}
    >
      {t('work.native')}
    </Badge>
  );
}
