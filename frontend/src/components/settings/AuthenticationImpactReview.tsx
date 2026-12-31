import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useEffect, useId, useRef } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import { useProjectsCache } from '@/hooks/useProjectsCache';
import { cn } from '@/lib/utils';
import type { AgentAuthImpactReview, AgentAuthModeView } from '@/services/agents';
import {
  appliesAtNextStart,
  notAffectedMessage,
  describeCandidate,
  summarizeImpact,
} from './agent-auth/impact';

type ReviewItem = AgentAuthImpactReview['items'][number];

const WORK_NOUNS: Record<string, string> = {
  get Execution() {
    return uiI18n.t('authenticationImpactReview.intentRun');
  },
  get AgentInvocation() {
    return uiI18n.t('authenticationImpactReview.runningAgent');
  },
  get AgentSelection() {
    return uiI18n.t('authenticationImpactReview.agentThatIsStarting');
  },
  get AgentConnectionHead() {
    return uiI18n.t('authenticationImpactReview.sharedConnection');
  },
  get EnvironmentRevision() {
    return uiI18n.t('authenticationImpactReview.publishedRuntimeEnvironment');
  },
  get Compose() {
    return uiI18n.t('authenticationImpactReview.aiDraft');
  },
  get QuorumEdit() {
    return uiI18n.t('authenticationImpactReview.discussionEdit');
  },
};

const OUTCOME_LABELS: Record<string, string> = {
  get continues() {
    return uiI18n.t('authenticationImpactReview.keepsWorking');
  },
  get 'loses-access'() {
    return uiI18n.t('authenticationImpactReview.willLoseAccess');
  },
  get repair() {
    return uiI18n.t('authenticationImpactReview.needsReconnecting');
  },
  get unknown() {
    return uiI18n.t('authenticationImpactReview.couldNotBeChecked');
  },
};

// Rendered only once a person opens the details, so space names load on demand.
function AffectedWorkList({ items }: { items: ReviewItem[] }) {
  const { t } = useTranslation();
  const { projects } = useProjectsCache();
  const spaceName = (projectId: string | null) =>
    projectId === null
      ? t('toolsRegistry.platform')
      : (projects.find((entry) => entry.project.id === projectId)?.project.name ??
        t('authenticationImpactReview.aSpace'));
  return (
    <ul className="mt-2 space-y-2">
      {items.map((item) => (
        <li key={item.key} className="rounded border bg-background p-2">
          <p className="font-medium">
            {spaceName(item.projectId)} ·{' '}
            {WORK_NOUNS[item.type] ?? t('authenticationImpactReview.workItem')}
            {item.status ? ` (${item.status.toLowerCase()})` : ''}
          </p>
          <p>{OUTCOME_LABELS[item.outcome] ?? t('authenticationImpactReview.effectUnknown')}</p>
          <p className="text-muted-foreground">
            {item.reason} {item.action}
          </p>
        </li>
      ))}
    </ul>
  );
}

/**
 * Confirmation for a server-prepared authentication change. Says in plain words
 * what the change does and, only when work that already started is affected,
 * which work and what to do. Technical detail stays behind "Show details".
 */
export function AuthenticationImpactReview({
  review,
  modes,
  applying,
  onApply,
  onCancel,
}: {
  review: AgentAuthImpactReview;
  modes?: readonly AgentAuthModeView[];
  applying: boolean;
  onApply: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  // The panel replaces the button that opened it; move focus so keyboard and
  // screen reader users land on the question instead of losing their place.
  useEffect(() => headingRef.current?.focus(), [review.id]);

  const change = describeCandidate(review.candidate, modes);
  // The same reading decides whether a key save asks at all (reviewHasNoImpact).
  const { warnings, notes, heading } = summarizeImpact(review);
  const startedWork = review.items.filter((item) => item.outcome !== 'next-start');
  const warn = heading !== null;

  return (
    <section
      aria-labelledby={headingId}
      className={cn(
        'space-y-3 rounded-md border p-4 text-sm',
        warn && 'border-agent-warning/50 bg-agent-warning/5',
      )}
    >
      <h4
        id={headingId}
        ref={headingRef}
        tabIndex={-1}
        className="flex items-center gap-2 font-medium focus:outline-none"
      >
        {warn && (
          <AlertTriangle className="h-4 w-4 shrink-0 text-agent-warning-fg" aria-hidden="true" />
        )}
        {heading ?? t('authenticationImpactReview.confirmThisChange')}
      </h4>
      <div className="space-y-1">
        {change.lines.map((line) => (
          <p key={line}>{line}</p>
        ))}
        {change.details.length > 0 && (
          <div className="break-all text-xs text-muted-foreground">
            {change.details.map((line) => (
              <p key={line.label}>
                {line.label}: {line.value}
              </p>
            ))}
          </div>
        )}
        <p className="text-muted-foreground">{appliesAtNextStart()}</p>
      </div>
      {warn ? (
        <ul className="list-disc space-y-1 pl-5">
          {[...warnings, ...notes].map((entry) => (
            <li key={entry.key}>
              {entry.text}{' '}
              {entry.action && <span className="text-muted-foreground">{entry.action}</span>}
            </li>
          ))}
        </ul>
      ) : notes.length > 0 ? (
        notes.map((entry) => <p key={entry.key}>{entry.text}</p>)
      ) : (
        <p>{notAffectedMessage()}</p>
      )}
      {/* The server's notes (evidence limits, an interrupted write) stay available. */}
      {(startedWork.length > 0 || review.limitations.length > 0) && (
        <Disclosure
          variant="inline"
          title={t('timelinePanel.showDetails')}
          className="block text-xs"
        >
          {startedWork.length > 0 && <AffectedWorkList items={startedWork} />}
          {review.limitations.map((limitation) => (
            <p key={limitation} className="mt-2 text-xs text-muted-foreground">
              {limitation}
            </p>
          ))}
        </Disclosure>
      )}
      <div className="flex gap-2">
        <Button type="button" size="sm" onClick={onApply} disabled={applying}>
          {applying
            ? t('jira.saving')
            : warn
              ? t('authenticationImpactReview.confirmAnyway')
              : t('authenticationImpactReview.confirmChange')}
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onCancel} disabled={applying}>
          {t('common.cancel')}
        </Button>
      </div>
    </section>
  );
}
