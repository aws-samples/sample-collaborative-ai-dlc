import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
// Composer panel — start a composer session for the DRAFT (front mode from
// the shared draft text, report mode from an uploaded analysis report) and
// render its outcome. The proposal is DATA: "Apply" writes it into the SHARED
// draft selection (scope / composed grid), never directly into the intent —
// the draft auto-save + Start re-validate everything server-side.

import { useCallback, useEffect, useRef, useState } from 'react';
import { intentsService, type ComposeSession } from '@/services/intents';
import { CHOOSABLE_SCOPE_SETTINGS, type AidlcSettingValue } from '@/lib/aidlcSettings';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { AlertCircle, Check, FileUp, Info, Loader2, Sparkles } from 'lucide-react';
import type { AgentCli } from '@/services/projects';

interface Props {
  projectId: string;
  intentId: string;
  agentCli: AgentCli | null;
  disabled?: boolean;
  /**
   * Human accepts the proposal — write it into the shared draft selection. The
   * settings scope the proposal was validated against rides along with that
   * scope's authored defaults, so the accepted values are written for the
   * scope that really authors them and normalized against its own defaults.
   */
  onApply: (
    proposal: NonNullable<ComposeSession['proposal']>,
    settingsScope: string | null,
    settingsAuthored: Record<string, AidlcSettingValue> | null,
  ) => void;
}

const POLL_MS = 2500;

// The settings a proposal carries, in the methodology's own words. Guard Policy
// and two of the scope settings are choices a person can make for one intent
// here; the rest are shown as what the plan follows, so a proposed value is
// never silently absent from what the member reads before accepting.
const proposedSettingRows = (proposal: NonNullable<ComposeSession['proposal']>) => {
  const rows: { name: string; value: string; choosable: boolean }[] = [];
  if (proposal.guardPolicy != null) {
    rows.push({ name: 'guard_policy', value: String(proposal.guardPolicy), choosable: true });
  }
  for (const [name, value] of Object.entries(proposal.scopeSettings ?? {})) {
    rows.push({
      name,
      value: String(value),
      choosable: Object.hasOwn(CHOOSABLE_SCOPE_SETTINGS, name),
    });
  }
  return rows;
};

const summaryLine = (s: NonNullable<ComposeSession['validation']>['summary']) => {
  if (!s) return null;
  const parts = [
    uiI18n.t('composePanel.runsExecutedStagesOfTotalStagesStages', {
      executedStages: s.executedStages,
      totalStages: s.totalStages,
    }),
    uiI18n.t('quantities.approvalGate', { count: s.approvalGates }),
  ];
  if (s.perUnitStages > 0)
    parts.push(
      uiI18n.t('composePanel.perunitstagesFanOutPerUnitOfWork', { perUnitStages: s.perUnitStages }),
    );
  return parts.join(' · ');
};

export function ComposePanel({ projectId, intentId, agentCli, disabled, onApply }: Props) {
  const { t } = useTranslation();
  const [sessions, setSessions] = useState<ComposeSession[]>([]);
  const [instructions, setInstructions] = useState('');
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [appliedId, setAppliedId] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const latest = sessions.length ? sessions[sessions.length - 1] : null;
  const pending = latest?.state === 'PENDING';

  // Seed from the store, then poll while a session is pending (compose runs
  // in the background container; polling keeps this panel dependency-free of
  // the intent WS provider).
  const reload = useCallback(async () => {
    try {
      const { composes } = await intentsService.listComposes(projectId, intentId);
      setSessions(composes);
    } catch {
      /* seed/poll is best-effort — the next action surfaces real errors */
    }
  }, [projectId, intentId]);

  useEffect(() => {
    reload();
  }, [reload]);

  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(reload, POLL_MS);
    return () => window.clearInterval(timer);
  }, [pending, reload]);

  const startCompose = async (input: { reportKey?: string } = {}) => {
    setBusy(true);
    setError(null);
    try {
      const session = await intentsService.compose(projectId, intentId, {
        ...(agentCli ? { agentCli } : {}),
        ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
        ...input,
      });
      setSessions((prev) => [...prev, session]);
      setAppliedId(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('composePanel.composeFailed'));
    } finally {
      setBusy(false);
    }
  };

  const uploadReport = async (file: File) => {
    setUploading(true);
    setError(null);
    try {
      const { uploadUrl, key } = await intentsService.composeReportUpload(projectId, intentId);
      const put = await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: await file.text(),
      });
      if (!put.ok)
        throw new Error(uiI18n.t('composePanel.reportUploadFailedStatus', { status: put.status }));
      await startCompose({ reportKey: key });
    } catch (e) {
      setError(e instanceof Error ? e.message : t('composePanel.reportUploadFailed'));
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <div className="border rounded-md p-3 space-y-3" data-testid="compose-panel">
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-muted-foreground" />
          <Label className="text-sm font-medium">{t('composePanel.composeWithAI')}</Label>
        </div>
        <p className="text-xs text-muted-foreground">
          {t('composePanel.agentWillEvaluateAndProposeMostAppropriate')}
        </p>
      </div>

      <div className="flex gap-2">
        <Input
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
          placeholder={t('composePanel.optionalSteeringEGKeepItLean')}
          className="text-sm"
          disabled={disabled || !agentCli || busy || pending}
          data-testid="compose-instructions"
        />
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          className="hidden"
          data-testid="compose-report-file"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) uploadReport(file);
          }}
        />
        <Button
          type="button"
          variant="outline"
          onClick={() => fileRef.current?.click()}
          disabled={disabled || !agentCli || busy || pending || uploading}
          title={t('composePanel.composeFromAnAnalysisReportJSONE')}
          data-testid="compose-report"
        >
          {uploading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <FileUp className="h-3.5 w-3.5" />
          )}
        </Button>
        <Button
          type="button"
          variant="secondary"
          onClick={() => startCompose()}
          disabled={disabled || !agentCli || busy || pending || uploading}
          data-testid="compose-start"
        >
          {busy || pending ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" /> : null}
          {pending ? t('composePanel.composing') : t('navigation.compose')}
        </Button>
      </div>

      {error && (
        <p className="flex items-start gap-1.5 text-xs text-destructive">
          <AlertCircle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
          {error}
        </p>
      )}

      {latest?.state === 'FAILED' && (
        <div
          className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs"
          data-testid="compose-failed"
        >
          <span className="font-medium text-destructive">{t('composePanel.composeFailed2')}</span>{' '}
          {latest.failureReason ?? uiI18n.t('common.unknownReason')}{' '}
          {t('composePanel.refineThePromptOrSteerAndRetry')}
        </div>
      )}

      {latest?.state === 'COMPLETED' && latest.proposal && (
        <div
          className="rounded-md border bg-muted/30 px-3 py-2.5 space-y-2"
          data-testid="compose-proposal"
        >
          <div className="flex items-center gap-2 text-sm">
            <span className="font-medium">
              {latest.proposal.mode === 'matched'
                ? t('composePanel.proposedScopeScope', { scope: latest.proposal.scope })
                : t('composePanel.proposedCustomGridScope', { scope: latest.proposal.scope })}
            </span>
            {latest.source === 'match' && (
              <span className="text-[10px] uppercase tracking-wide rounded bg-muted px-1.5 py-0.5 text-muted-foreground">
                {t('composePanel.keywordMatch')}
              </span>
            )}
            {typeof latest.proposal.confidence === 'number' && latest.source !== 'match' && (
              <span className="text-xs text-muted-foreground">
                {t('composePanel.confidence')} {Math.round(latest.proposal.confidence * 100)}%
              </span>
            )}
          </div>
          {latest.validation?.summary && (
            <p className="text-xs text-foreground" data-testid="proposal-summary">
              {summaryLine(latest.validation.summary)}
            </p>
          )}
          {proposedSettingRows(latest.proposal).length > 0 && (
            <div className="space-y-1" data-testid="proposal-settings">
              <p className="text-xs font-medium">{t('composePanel.proposedAIDLCSettings')}</p>
              <ul className="text-xs text-muted-foreground space-y-0.5">
                {proposedSettingRows(latest.proposal).map((row) => (
                  <li key={row.name}>
                    <span className="text-foreground">
                      {row.name}: {row.value}
                    </span>
                    {row.choosable
                      ? uiI18n.t('composePanel.appliedToThisIntentWhenYouAccept')
                      : uiI18n.t('composePanel.keptAsTheScopeSetsItThis')}
                  </li>
                ))}
              </ul>
              {latest.proposal.baseScope && (
                <p className="text-xs text-muted-foreground">
                  {t('composePanel.baseScope')} {latest.proposal.baseScope}
                  {latest.proposal.creationDepth
                    ? uiI18n.t('composePanel.depthCreationDepth', {
                        creationDepth: latest.proposal.creationDepth,
                      })
                    : ''}
                </p>
              )}
            </div>
          )}
          {latest.proposal.rationale.length > 0 && (
            <ul className="text-xs text-muted-foreground list-disc pl-4 space-y-0.5">
              {latest.proposal.rationale.slice(0, 8).map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          )}
          {(latest.validation?.warnings?.length ?? 0) > 0 && (
            <p className="flex items-start gap-1.5 text-xs text-sky-700 dark:text-sky-300">
              <Info className="h-3.5 w-3.5 mt-0.5 shrink-0" />
              {(() => {
                const s = latest.validation!.summary;
                const excluded = s ? s.totalStages - s.executedStages : 0;
                return excluded > 0
                  ? uiI18n.t('quantities.excludedStages', {
                      count: excluded,
                      scope: latest.proposal.scope,
                    })
                  : t('composePanel.someStagesAreIntentionallyExcludedFromThis', {
                      scope: latest.proposal.scope,
                    });
              })()}
            </p>
          )}
          <div className="flex items-center gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              onClick={() => {
                // Apply is a local, synchronous, total operation: the card is
                // Applied because the transaction committed, not because a
                // request was started.
                onApply(
                  latest.proposal!,
                  latest.settingsScope ?? null,
                  latest.settingsAuthored ?? null,
                );
                setAppliedId(latest.composeId);
              }}
              disabled={disabled || appliedId === latest.composeId}
              data-testid="proposal-apply"
            >
              {appliedId === latest.composeId ? (
                <>
                  <Check className="h-3.5 w-3.5 mr-1" /> {t('composePanel.applied')}
                </>
              ) : (
                t('composePanel.applyProposal')
              )}
            </Button>
            <span className="text-[11px] text-muted-foreground">
              {t('composePanel.applyingOnlyUpdatesThisDraftReviewAnd')}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
