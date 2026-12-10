import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { AlertCircle, AtSign, X } from 'lucide-react';
import { cn } from '@/lib/utils';

// MentionToasts: lightweight in-app notification stack for
// discussion.mention events — online users only; offline/email delivery is a
// named v2 item. No toast library exists in the codebase, so this is a small
// self-contained fixed-position stack.

export interface MentionToast {
  id: string;
  discussionId: string;
  messageId: string;
  byName: string;
  excerpt: string;
  /** The sprint or intent the thread belongs to (the `sprintId` wire field). */
  scopeRootId: string;
  /** Where the thread lives. Absent for sprint threads and older backends. */
  projectId?: string;
  intentId?: string;
}

/**
 * `cancelled`: the jump was called off, so it neither opened nor failed. A
 * later jump took over, its notification was dismissed, or the user chose to
 * stay on a page with unsaved changes.
 */
export type MentionJumpOutcome = 'opened' | 'failed' | 'cancelled';

export const MENTION_TOAST_TTL_MS = 8000;
export const MENTION_JUMP_ERROR = 'Could not open the thread';

interface Props {
  toasts: MentionToast[];
  onOpen: (toast: MentionToast) => Promise<MentionJumpOutcome>;
  onDismiss: (id: string) => void;
}

function MentionToastItem({
  toast,
  onOpen,
  onDismiss,
}: {
  toast: MentionToast;
  onOpen: Props['onOpen'];
  onDismiss: Props['onDismiss'];
}) {
  const [status, setStatus] = useState<'idle' | 'pending' | 'error'>('idle');
  // State lags a fast double click; the ref is what stops a second jump.
  const pendingRef = useRef(false);

  // Only a toast nobody acted on expires: a jump in progress and an error
  // both stay until the jump succeeds or the user dismisses them.
  useEffect(() => {
    if (status !== 'idle') return;
    const timer = window.setTimeout(() => onDismiss(toast.id), MENTION_TOAST_TTL_MS);
    return () => clearTimeout(timer);
  }, [status, toast.id, onDismiss]);

  const jump = async () => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setStatus('pending');
    let outcome: MentionJumpOutcome;
    try {
      outcome = await onOpen(toast);
    } catch (err) {
      console.error('Failed to open the mentioned thread:', err);
      outcome = 'failed';
    }
    pendingRef.current = false;
    if (outcome === 'opened') onDismiss(toast.id);
    else setStatus(outcome === 'failed' ? 'error' : 'idle');
  };

  const pending = status === 'pending';

  return (
    <div
      data-testid="mention-toast"
      className="rounded-lg border bg-background shadow-lg p-3 flex gap-2 items-start animate-in slide-in-from-bottom-2 motion-reduce:animate-none"
    >
      <div className="h-6 w-6 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
        <AtSign className="h-3.5 w-3.5 text-primary" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-xs font-medium">{toast.byName} mentioned you</p>
        {toast.excerpt && (
          <p className="text-xs text-muted-foreground line-clamp-2 mt-0.5">{toast.excerpt}</p>
        )}
        {status === 'error' && (
          <p
            role="alert"
            data-testid="mention-toast-error"
            className="mt-1 flex items-center gap-1 text-xs font-medium text-foreground"
          >
            <AlertCircle className="h-3 w-3 shrink-0 text-destructive" aria-hidden="true" />
            {MENTION_JUMP_ERROR}
          </p>
        )}
        {/* aria-disabled (not disabled) keeps the button focusable while a jump runs. */}
        <Button
          variant="link"
          size="sm"
          className={cn('h-5 px-0 text-xs', pending && 'cursor-default opacity-60')}
          onClick={jump}
          aria-disabled={pending}
          aria-busy={pending}
          data-testid="mention-toast-jump-button"
        >
          Jump to thread
        </Button>
      </div>
      <Button
        variant="ghost"
        size="icon"
        className="h-5 w-5 shrink-0"
        onClick={() => onDismiss(toast.id)}
        aria-label="Dismiss"
        data-testid="mention-toast-dismiss-button"
      >
        <X className="h-3 w-3" />
      </Button>
    </div>
  );
}

export function MentionToasts({ toasts, onOpen, onDismiss }: Props) {
  if (toasts.length === 0) return null;
  return (
    <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 w-80">
      {toasts.map((t) => (
        <MentionToastItem key={t.id} toast={t} onOpen={onOpen} onDismiss={onDismiss} />
      ))}
    </div>
  );
}
