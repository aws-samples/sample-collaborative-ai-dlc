import { statusLabel } from '@/lib/statusModel';
import { useTranslation } from 'react-i18next';
import { uiI18n } from '@/lib/i18n';
// Intent Audit — process-evidence drill-down for one intent: what the agents
// READ from the business graph (the attention ledger), what derive-time
// enrichment cost, sensor findings, and derived advisories. This page is how
// an Admin judges whether the graph projection / enrichment toggle earn their
// keep: compact-read adoption vs. enrichment spend, per intent.
//
// Routed page following IntentGraphPage/IntentObservabilityPage: ids/loading
// from IntentContext, the audit DTO fetched lazily with a tiny module cache.

import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useIntent } from '@/contexts/IntentContext';
import { intentsService, type IntentAudit } from '@/services/intents';
import { useProjectCache } from '@/hooks/useProjectsCache';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Progress } from '@/components/ui/progress';
import { ArrowLeft, Boxes, Sparkles } from 'lucide-react';

const AUDIT_CACHE_MAX = 20;
const auditCache = new Map<string, IntentAudit>();

function trimAuditCache() {
  while (auditCache.size > AUDIT_CACHE_MAX) {
    const oldest = auditCache.keys().next().value!;
    auditCache.delete(oldest);
  }
}

const formatBytes = (n: number): string => {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} MB`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)} KB`;
  return `${n} B`;
};

const formatCount = (n: number): string => n.toLocaleString();

function SummaryStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="space-y-0.5">
      <div className="text-lg font-semibold tabular-nums">{value}</div>
      <div className="text-[11px] text-muted-foreground">{label}</div>
    </div>
  );
}

export default function IntentAuditPage() {
  const { t: translate } = useTranslation();
  const { projectId, intentId, detail, loading: contextLoading, error: contextError } = useIntent();
  const navigate = useNavigate();
  const { project } = useProjectCache(projectId);

  const detailReady = Boolean(detail) && !contextLoading && !contextError;
  const key = `${projectId}#${intentId}#${detail?.intent.status ?? ''}#${detail?.intent.completedAt ?? ''}`;
  const [audit, setAudit] = useState<IntentAudit | null>(() => auditCache.get(key) ?? null);
  const [loading, setLoading] = useState(() => !auditCache.get(key));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!projectId || !intentId || !detailReady) return;
    let cancelled = false;
    const k = key;
    const hit = auditCache.get(k);
    if (hit) {
      setAudit(hit);
      setLoading(false);
    } else {
      setAudit(null);
      setLoading(true);
    }
    setError(null);
    intentsService
      .audit(projectId, intentId)
      .then((a) => {
        auditCache.set(k, a);
        trimAuditCache();
        if (!cancelled) setAudit(a);
      })
      .catch(() => {
        if (!cancelled) setError(uiI18n.t('intentAuditPage.failedToLoadIntentAudit'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, intentId, key, detailReady]);

  if (contextLoading || (!detail && !contextError) || (loading && !audit)) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-24 rounded-lg" />
        <Skeleton className="h-48 rounded-lg" />
      </div>
    );
  }

  if (contextError || error || !audit) {
    return (
      <div className="text-sm text-destructive">
        {contextError ?? error ?? translate('intentAuditPage.auditUnavailable')}
      </div>
    );
  }

  const { summary, graphReads, enrichment, derivation, promptContext, units, sensors, advisories } =
    audit;
  const environmentVerification =
    typeof audit.environment?.verification?.status === 'string'
      ? audit.environment.verification.status
      : 'UNKNOWN';
  const sharePct =
    enrichment.reads.compactShare != null ? Math.round(enrichment.reads.compactShare * 100) : null;
  const compliancePct =
    derivation.structuredBlocks.complianceRate != null
      ? Math.round(derivation.structuredBlocks.complianceRate * 100)
      : null;

  return (
    <div className="relative h-full overflow-y-auto">
      <div className="space-y-6">
        {/* ── HEADER ─────────────────────────────────────────────────── */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3 min-w-0">
            <button
              onClick={() => navigate(`/space/${projectId}/intent/${intentId}/observability`)}
              className="text-muted-foreground hover:text-foreground transition-colors"
              aria-label={translate('intentAuditPage.backToIntentExecution')}
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <h1 className="text-lg font-bold tracking-tight truncate">
              {project?.name ?? translate('space.singular')}
            </h1>
            <span className="text-xs text-muted-foreground truncate max-w-[240px]">
              {detail?.intent.title ?? intentId}
            </span>
            <Badge variant="outline" className="text-[10px] h-5 bg-muted/40">
              {translate('navigation.audit')}
            </Badge>
          </div>
        </div>

        {audit.completion &&
          ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(detail?.intent.status ?? '') && (
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">
                  {translate('intentAuditPage.completionConsistency')}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-xs">
                <p>
                  {audit.completion.state === 'unknown'
                    ? translate('intentAuditPage.unverified')
                    : uiI18n.resolvedLanguage === 'ja'
                      ? translate(
                          (
                            {
                              complete: 'work.completed',
                              partial: 'intentAuditPage.partial',
                              incomplete: 'intentAuditPage.incomplete',
                              aborted: 'intentAuditPage.aborted',
                            } as const
                          )[audit.completion.state],
                        )
                      : audit.completion.state}
                  : {audit.completion.integrated} {translate('questionEditor.of')}{' '}
                  {audit.completion.total} {translate('intentAuditPage.unitsVerifiedIntegrated')}{' '}
                  {audit.completion.skipped} {translate('intentAuditPage.explicitlyOmitted')}
                </p>
                {audit.completion.reason && (
                  <p className="text-muted-foreground">
                    {audit.completion.reason.replaceAll('_', ' ')}
                  </p>
                )}
                {audit.completion.unresolved.slice(0, 50).map((unit) => (
                  <p key={`${unit.sectionIndex}:${unit.slug}`}>
                    {translate('intentAuditPage.section')} {unit.sectionIndex} · {unit.slug}:{' '}
                    {uiI18n.resolvedLanguage === 'ja'
                      ? statusLabel('unit', unit.state)
                      : unit.state}
                    {unit.reason ? ` — ${unit.reason.replaceAll('_', ' ')}` : ''}
                  </p>
                ))}
                {audit.completion.unresolved.length > 50 && (
                  <p>{translate('intentAuditPage.moreUnresolvedUnitsAreAvailableInThe')}</p>
                )}
                <Link
                  className="text-primary underline"
                  to={`/space/${projectId}/intent/${intentId}`}
                >
                  {audit.completion.state === 'incomplete'
                    ? translate('intentAuditPage.reviewIntegratedWorkAndRemainingScope')
                    : translate('intentAuditPage.returnToTheIntentAndReviewRecorded')}
                </Link>
              </CardContent>
            </Card>
          )}

        {audit.environment && (
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-1.5 text-sm">
                <Boxes className="h-3.5 w-3.5" />
                {translate('wizard.environment')}
              </CardTitle>
            </CardHeader>
            <CardContent className="grid gap-4 text-xs sm:grid-cols-2 lg:grid-cols-5">
              <div>
                <div className="text-[11px] text-muted-foreground">
                  {translate('composer.name')}
                </div>
                <div className="mt-0.5 font-medium">{audit.environment.name}</div>
              </div>
              <div>
                <div className="text-[11px] text-muted-foreground">
                  {translate('environmentRevisionWorkspace.revision')}
                </div>
                <div className="mt-0.5 break-all font-mono">{audit.environment.revisionId}</div>
              </div>
              <div>
                <div className="text-[11px] text-muted-foreground">
                  {translate('environmentTab.imageDigest')}
                </div>
                <div className="mt-0.5 break-all font-mono">
                  {audit.environment.imageDigest ?? translate('aidlcReleasesTab.unavailable')}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-muted-foreground">
                  {translate('intentConfigurationDialog.endpoint')}
                </div>
                <div className="mt-0.5 break-all font-mono">
                  {audit.environment.runtimeEndpoint ??
                    translate('intentConfigurationDialog.default')}
                </div>
              </div>
              <div className="flex flex-wrap content-start gap-1.5">
                <Badge variant="outline" className="font-mono text-[10px]">
                  {translate('intentAuditPage.runtime')}{' '}
                  {audit.environment.runtimeVersion ?? uiI18n.t('intentAuditPage.legacy')}
                </Badge>
                <Badge variant="outline" className="font-mono text-[10px]">
                  {translate('environmentTab.compatibility')}{' '}
                  {audit.environment.compatibilityVersion}
                </Badge>
                <Badge variant="outline" className="font-mono text-[10px]">
                  {translate('intentAuditPage.verification')} {environmentVerification}
                </Badge>
              </div>
            </CardContent>
          </Card>
        )}

        {/* ── SUMMARY ────────────────────────────────────────────────── */}
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">{translate('intentAuditPage.processSummary')}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4 lg:grid-cols-8">
              <SummaryStat
                label={translate('composer.stages')}
                value={formatCount(summary.stageCount)}
              />
              <SummaryStat
                label={translate('timelineEvents.events')}
                value={formatCount(summary.eventCount)}
              />
              <SummaryStat
                label={translate('intentAuditPage.humanTasks')}
                value={formatCount(summary.humanTaskCount)}
              />
              <SummaryStat
                label={translate('intentAuditPage.metricSamples')}
                value={formatCount(summary.metricSamples)}
              />
              <SummaryStat
                label={translate('intentAuditPage.graphReads')}
                value={formatCount(summary.graphReadCalls)}
              />
              <SummaryStat
                label={translate('intentAuditPage.readVolume')}
                value={formatBytes(summary.graphReadBytes)}
              />
              <SummaryStat
                label={translate('intentAuditPage.sensorRuns')}
                value={formatCount(summary.sensorRuns)}
              />
              <SummaryStat
                label={translate('intentAuditPage.findings')}
                value={formatCount(summary.sensorFindings)}
              />
            </div>
          </CardContent>
        </Card>

        {/* ── ENRICHMENT & COMPACT-READ ADOPTION ─────────────────────── */}
        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <CardTitle className="text-sm flex items-center gap-1.5">
                <Sparkles className="h-3.5 w-3.5" />
                {translate('intentAuditPage.graphEnrichment')}
              </CardTitle>
              <Badge
                variant="outline"
                className={
                  enrichment.mode === 'llm'
                    ? 'text-[10px] h-5 bg-agent-running/10 text-agent-running border-agent-running/30'
                    : 'text-[10px] h-5 text-muted-foreground'
                }
              >
                {enrichment.mode === 'llm'
                  ? translate('intentAuditPage.llmSummariesOn')
                  : uiI18n.t('intentAuditPage.off')}
              </Badge>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              <SummaryStat
                label={translate('intentAuditPage.summaryCalls')}
                value={formatCount(enrichment.calls)}
              />
              <SummaryStat
                label={translate('intentAuditPage.enrichmentTokens')}
                value={formatCount(enrichment.tokensInput + enrichment.tokensOutput)}
              />
              <SummaryStat
                label={translate('intentAuditPage.enrichmentCredits')}
                value={enrichment.credits ? enrichment.credits.toFixed(2) : '0'}
              />
              <SummaryStat
                label={translate('intentAuditPage.compactReads')}
                value={`${formatCount(enrichment.reads.compactCalls)} / ${formatCount(
                  enrichment.reads.compactCalls + enrichment.reads.fullCalls,
                )}`}
              />
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                <span>
                  {translate('intentAuditPage.compactReadShare')}{' '}
                  {formatBytes(enrichment.reads.compactBytes)}{' '}
                  {translate('intentAuditPage.targetedVs')}{' '}
                  {formatBytes(enrichment.reads.fullBytes)}{' '}
                  {translate('intentAuditPage.fullDocument')}
                </span>
                <span className="tabular-nums">{sharePct != null ? `${sharePct}%` : '—'}</span>
              </div>
              <Progress value={sharePct ?? 0} className="h-1.5" />
              <p className="text-[11px] text-muted-foreground">
                {translate('intentAuditPage.highShareAgentsOrientViaSectionsItems')}
              </p>
            </div>
          </CardContent>
        </Card>

        {/* ── DERIVATION & STRUCTURE COMPLIANCE ──────────────────────── */}
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">
              {translate('intentAuditPage.graphDerivationStructureCompliance')}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              <SummaryStat
                label={translate('intentAuditPage.deriveRuns')}
                value={formatCount(derivation.runs)}
              />
              <SummaryStat
                label={translate('intentAuditPage.deriveFailures')}
                value={formatCount(derivation.failures)}
              />
              <SummaryStat
                label={translate('intentAuditPage.blocksChecked')}
                value={formatCount(derivation.structuredBlocks.checked)}
              />
              <SummaryStat
                label={translate('intentAuditPage.contractCompliance')}
                value={compliancePct != null ? `${compliancePct}%` : '—'}
              />
            </div>
            {derivation.structuredBlocks.checked > 0 && (
              <p className="text-[11px] text-muted-foreground">
                {translate('intentAuditPage.structuredBlocks')}{' '}
                {derivation.structuredBlocks.present} {translate('intentAuditPage.present')}{' '}
                {derivation.structuredBlocks.absent} {translate('intentAuditPage.absent')}{' '}
                {derivation.structuredBlocks.malformed}{' '}
                {translate('intentAuditPage.malformedAbsentBlocksMeanTypedGraphItems')}
              </p>
            )}
            {promptContext.samples > 0 && (
              <p className="text-[11px] text-muted-foreground">
                {translate('intentAuditPage.promptContextWriteSide')} {promptContext.samples}{' '}
                {translate('intentAuditPage.freshStagePromptS')}{' '}
                {formatBytes(promptContext.promptBytes)} {translate('intentAuditPage.totalAvg')}{' '}
                {formatBytes(promptContext.avgPromptBytes ?? 0)}
                {translate('intentAuditPage.ofWhich')}{' '}
                {formatBytes(promptContext.compiledContextBytes)}{' '}
                {translate('intentAuditPage.wasCompiledGraphContextWeighThisCost')}
              </p>
            )}
          </CardContent>
        </Card>

        {/* ── READS BY TOOL ──────────────────────────────────────────── */}
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">
              {translate('intentAuditPage.graphReadsByTool')}
            </CardTitle>
          </CardHeader>
          <CardContent>
            {graphReads.byTool.length === 0 ? (
              <span className="text-xs text-muted-foreground">
                {translate('intentAuditPage.noGraphReadsRecorded')}
              </span>
            ) : (
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-muted-foreground border-b">
                    <th className="py-1.5 font-medium">{translate('intentAuditPage.tool')}</th>
                    <th className="py-1.5 font-medium text-right">
                      {translate('intentAuditPage.calls')}
                    </th>
                    <th className="py-1.5 font-medium text-right">
                      {translate('intentAuditPage.bytes')}
                    </th>
                    <th className="py-1.5 font-medium text-right">
                      {translate('intentAuditPage.results')}
                    </th>
                    <th className="py-1.5 font-medium text-right">
                      {translate('intentAuditPage.avgBytesCall')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {graphReads.byTool.map((t) => (
                    <tr key={t.tool} className="border-b border-border/50 last:border-0">
                      <td className="py-1.5 font-mono">{t.tool}</td>
                      <td className="py-1.5 text-right tabular-nums">{formatCount(t.calls)}</td>
                      <td className="py-1.5 text-right tabular-nums">{formatBytes(t.bytes)}</td>
                      <td className="py-1.5 text-right tabular-nums">
                        {formatCount(t.resultCount)}
                      </td>
                      <td className="py-1.5 text-right tabular-nums">
                        {formatBytes(Math.round(t.bytes / Math.max(1, t.calls)))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardContent>
        </Card>

        {/* ── PER-UNIT LANE SPLIT ────────────────────────────────────── */}
        {units.length > 0 && (
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm">{translate('intentAuditPage.unitLanes')}</CardTitle>
            </CardHeader>
            <CardContent>
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-muted-foreground border-b">
                    <th className="py-1.5 font-medium">{translate('graphNodePanel.unit')}</th>
                    <th className="py-1.5 font-medium text-right">
                      {translate('intentAuditPage.reads')}
                    </th>
                    <th className="py-1.5 font-medium text-right">
                      {translate('intentAuditPage.readBytes')}
                    </th>
                    <th className="py-1.5 font-medium text-right">
                      {translate('intentAuditPage.tokensIn')}
                    </th>
                    <th className="py-1.5 font-medium text-right">
                      {translate('intentAuditPage.tokensOut')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {units.map((u) => (
                    <tr key={u.unitSlug} className="border-b border-border/50 last:border-0">
                      <td className="py-1.5 font-mono">{u.unitSlug}</td>
                      <td className="py-1.5 text-right tabular-nums">{formatCount(u.readCalls)}</td>
                      <td className="py-1.5 text-right tabular-nums">{formatBytes(u.readBytes)}</td>
                      <td className="py-1.5 text-right tabular-nums">
                        {formatCount(u.tokensInput)}
                      </td>
                      <td className="py-1.5 text-right tabular-nums">
                        {formatCount(u.tokensOutput)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </CardContent>
          </Card>
        )}

        {/* ── ADVISORIES + SENSOR FINDINGS ───────────────────────────── */}
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">
              {translate('intentAuditPage.advisoriesSensorFindings')}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {advisories.length === 0 && sensors.findings.length === 0 ? (
              <span className="text-xs text-muted-foreground">
                {translate('intentAuditPage.nothingFlagged')}
              </span>
            ) : (
              <>
                {advisories.map((a, i) => (
                  <div key={`adv-${i}`} className="flex items-start gap-2 text-xs">
                    <Badge
                      variant="outline"
                      className={
                        a.severity === 'blocking'
                          ? 'text-[10px] h-5 shrink-0 bg-destructive/10 text-destructive border-destructive/30'
                          : 'text-[10px] h-5 shrink-0 bg-muted/40'
                      }
                    >
                      {a.kind}
                    </Badge>
                    <span className="text-muted-foreground">{a.summary}</span>
                  </div>
                ))}
              </>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
