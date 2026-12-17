import { Info } from 'lucide-react';
import type { Intent } from '@/services/intents';
import { intentExecutionDisabledReason } from '@/lib/intentActions';

export function IntentExecutionNotice({
  intent,
}: {
  intent?: Pick<Intent, 'executionEnabled' | 'readOnly'> | null;
}) {
  const reason = intentExecutionDisabledReason(intent);
  if (!reason) return null;
  return (
    <div
      role="status"
      className="flex items-start gap-2 rounded bg-neutral-100 p-4 text-sm text-neutral-600 dark:bg-black dark:text-white"
    >
      <Info aria-hidden="true" className="h-6 w-6 shrink-0" />
      <p>{reason} Saved documents and history remain available.</p>
    </div>
  );
}
