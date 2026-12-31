import { useTranslation } from 'react-i18next';
import { uiI18n } from '@/lib/i18n';
// Shown next to a model picker whose list is not the current one: the lookup
// failed and the capabilities endpoint returned the last list it read
// (`source: 'cached'`). Without it a cached list looks current.

import type { ModelListSource } from '@/services/agents';

export const cachedModelListNote = () =>
  uiI18n.t('cachedModelListNote.couldNotReadTheCurrentModelList');
/** For the narrow per-tier table header. */
export const cachedModelListNoteShort = () =>
  uiI18n.t('cachedModelListNote.notCurrentLastListRead');

interface Props {
  source?: ModelListSource;
  short?: boolean;
  'data-testid'?: string;
}

export function CachedModelListNote({ source, short = false, 'data-testid': testId }: Props) {
  useTranslation();
  if (source !== 'cached') return null;
  return (
    <p data-testid={testId} className="text-[11px] font-normal text-muted-foreground">
      {short ? cachedModelListNoteShort() : cachedModelListNote()}
    </p>
  );
}
