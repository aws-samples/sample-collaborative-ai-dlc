import { useTranslation } from 'react-i18next';
import { TechnicalDetails } from '@/components/ui/technical-details';
import { describeFailure, failureDetail } from '@/lib/failureReasons';
import { isNativeIntent } from '@/lib/nativeIntent';
import type { Intent } from '@/services/intents';

/**
 * A failed stage keeps the recorded reason in its detail. A native intent has
 * no stage, so the reason goes below the line that reports the failure, on Work
 * and on Overview: the code, and what was recorded beside it when that says
 * more than the code and the sentence of the line. The recorded text keeps its
 * lines, which can be the last ones a failing script printed.
 */
export function NativeFailureDetails({
  intent,
}: {
  intent: Pick<Intent, 'engine' | 'status' | 'failure' | 'failureReason'>;
}) {
  const { t } = useTranslation();
  if (!isNativeIntent(intent) || intent.status !== 'FAILED') return null;
  const failure = describeFailure(
    intent.failure?.code,
    intent.failure?.message ?? intent.failureReason,
    { native: true },
  );
  const items = [
    ...(failureDetail(failure)
      ? [
          {
            label: t('nativeFailureDetails.error'),
            value: failure.technical,
            copy: true,
            multiline: true,
          },
        ]
      : []),
    ...(failure.code ? [{ label: t('graphTypes.code'), value: failure.code }] : []),
  ];
  if (items.length === 0) return null;
  // Pulled up to the line above it, which the page sets a section apart from.
  return <TechnicalDetails className="-mt-4" items={items} />;
}
