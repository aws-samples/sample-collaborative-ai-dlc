import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { useIntent } from '@/contexts/IntentContext';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { RotateCcw } from 'lucide-react';
import { useReturnFocus } from '@/components/intent/useReturnFocus';

// ---------------------------------------------------------------------------
// WaitingCard — rich "parked, waiting on human" state with context + actions.
// ---------------------------------------------------------------------------

export interface WaitingCardProps {
  intent: NonNullable<ReturnType<typeof useIntent>['detail']>['intent'];
  gates: ReturnType<typeof useIntent>['gates'];
  stageRows: ReturnType<typeof useIntent>['stageRows'];
  stageNameOf: ReturnType<typeof useIntent>['stageNameOf'];
  mayControlStage: ReturnType<typeof useIntent>['mayControlStage'];
  rewindIntent: ReturnType<typeof useIntent>['rewindIntent'];
}

export function WaitingCard({
  intent,
  gates,
  stageRows,
  stageNameOf,
  rewindIntent,
  mayControlStage,
}: WaitingCardProps) {
  const { t } = useTranslation();
  const [confirmRestart, setConfirmRestart] = useState(false);
  const returnFocusAfterRestart = useReturnFocus(confirmRestart);
  const [guidanceOpen, setGuidanceOpen] = useState(false);
  const [guidance, setGuidance] = useState('');
  const [rewinding, setRewinding] = useState(false);
  const [rewindError, setRewindError] = useState<string | null>(null);

  const activeGate =
    gates.find((g) => g.humanTaskId === intent.pendingHumanTaskId) ??
    gates.findLast((g) => g.status === 'pending') ??
    null;

  const parkedRow = stageRows.find((r) => r.state === 'WAITING_FOR_HUMAN') ?? null;
  const stageId = parkedRow?.stageId ?? intent.currentStage ?? '';
  const displayStageName = parkedRow?.stageInstanceId
    ? stageNameOf(parkedRow.stageInstanceId)
    : stageId;

  let questionPreview: string | null = null;
  if (activeGate) {
    if (activeGate.prompt) {
      questionPreview = activeGate.prompt;
    } else if (activeGate.kind === 'question' && activeGate.questions) {
      try {
        const parsed: { text?: string }[] = JSON.parse(activeGate.questions);
        if (Array.isArray(parsed) && parsed.length > 0) {
          questionPreview = parsed[0].text ?? null;
          if (questionPreview && parsed.length > 1) {
            questionPreview = t('waitingCard.moreQuestions', {
              count: parsed.length - 1,
              questionPreview,
            });
          }
        }
      } catch {
        questionPreview = null;
      }
    }
  }

  const handleRestart = async () => {
    setRewindError(null);
    setRewinding(true);
    try {
      await rewindIntent(stageId);
      setConfirmRestart(false);
    } catch (err) {
      setRewindError(err instanceof Error ? err.message : t('waitingCard.failedToRestartStage'));
    } finally {
      setRewinding(false);
    }
  };

  const handleRestartWithGuidance = async () => {
    if (!guidance.trim()) return;
    setRewindError(null);
    setRewinding(true);
    try {
      await rewindIntent(stageId, guidance.trim());
      setGuidanceOpen(false);
      setGuidance('');
    } catch (err) {
      setRewindError(err instanceof Error ? err.message : t('waitingCard.failedToRestartStage'));
    } finally {
      setRewinding(false);
    }
  };

  return (
    <div className="rounded-lg border border-agent-waiting/30 bg-agent-waiting/[0.05] px-4 py-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 rounded-full bg-agent-waiting" />
            <span className="text-sm font-semibold text-agent-waiting-fg">
              {t('waitingCard.waitingForYourInput')}
            </span>
          </div>
          {displayStageName && (
            <p className="text-xs text-muted-foreground">
              {t('waitingCard.stage')}{' '}
              <span className="font-medium text-foreground/80">{displayStageName}</span>
            </p>
          )}
          {questionPreview && (
            <p className="text-xs text-muted-foreground italic">&ldquo;{questionPreview}&rdquo;</p>
          )}
        </div>
      </div>

      <div className="mt-3 flex items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          className="h-7 gap-1.5 text-xs"
          disabled={rewinding || !stageId || !mayControlStage(stageId)}
          onClick={() => {
            setRewindError(null);
            setConfirmRestart(true);
          }}
        >
          <RotateCcw className="h-3 w-3" />
          {t('waitingCard.restartStage')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="h-7 gap-1.5 text-xs"
          disabled={rewinding || !stageId || !mayControlStage(stageId)}
          onClick={() => {
            setRewindError(null);
            setGuidanceOpen(true);
          }}
        >
          <RotateCcw className="h-3 w-3" />
          {t('waitingCard.restartWithGuidance')}
        </Button>
      </div>

      {/* Confirm restart */}
      <AlertDialog
        open={confirmRestart}
        onOpenChange={(o) => {
          if (!rewinding) {
            setConfirmRestart(o);
            if (o) setRewindError(null);
          }
        }}
      >
        <AlertDialogContent onCloseAutoFocus={returnFocusAfterRestart}>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('waitingCard.restartStage')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('waitingCard.thisWillRewindTheRunToRe')}
              {displayStageName || stageId}
              {t('waitingCard.fromScratchAnyPendingQuestionsForThis')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {rewindError && !guidanceOpen && (
            <p className="text-xs text-destructive">{rewindError}</p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={rewinding}>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={handleRestart} disabled={rewinding}>
              {rewinding ? t('stageDetail.restarting') : t('stageDetail.restart')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Restart with guidance dialog */}
      <Dialog
        open={guidanceOpen}
        onOpenChange={(o) => {
          if (!rewinding) {
            setGuidanceOpen(o);
            if (o) setRewindError(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('waitingCard.restartWithGuidance')}</DialogTitle>
            <DialogDescription>
              {t('waitingCard.tellTheAgentWhatToDoDifferently')}
            </DialogDescription>
          </DialogHeader>
          <Textarea
            value={guidance}
            onChange={(e) => setGuidance(e.target.value)}
            placeholder={t('waitingCard.eGUseTheExistingEventBus')}
            rows={3}
            className="text-sm"
            aria-label={t('waitingCard.guidanceForTheRestartedStage')}
          />
          {rewindError && guidanceOpen && <p className="text-xs text-destructive">{rewindError}</p>}
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="ghost" size="sm" disabled={rewinding}>
                {t('common.cancel')}
              </Button>
            </DialogClose>
            <Button
              size="sm"
              disabled={!guidance.trim() || rewinding}
              onClick={handleRestartWithGuidance}
            >
              {rewinding ? t('stageDetail.restarting') : t('stageDetail.restart')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
