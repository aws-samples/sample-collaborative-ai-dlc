import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import * as React from 'react';
import { Link } from 'react-router';
import {
  Ban,
  CircleCheck,
  CircleX,
  ExternalLink,
  Hourglass,
  LoaderCircle,
  MessageCircleQuestion,
  PencilLine,
  Play,
  RotateCcw,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { Alert, type AlertProps } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { gateTabLabel } from '@/components/intent/PendingQuestionsTabs';
import { displayStageName } from '@/lib/displayNames';
import { describeFailure } from '@/lib/failureReasons';
import { isNativeIntent } from '@/lib/nativeIntent';
import { formatCost, summarizeCost } from '@/lib/metricAggregation';
import { ageLabel, deriveIntentStatus, latestActivityAt } from '@/lib/statusModel';
import { gitRepoSlug } from '@/services/gitProvider';
import type { IntentDetail, IntentGate, IntentStage } from '@/services/intents';
import { cn } from '@/lib/utils';

export interface IntentOutcomeLinks {
  /** Where "View activity" goes (Overview → Work). */
  details?: string;
  /** Agent output for a failed run ("Open logs"). */
  logs?: string;
  /** DRAFT: the compose page ("Continue composing"). */
  compose?: string;
  /** Per-gate destination when no `onAnswer` is given (validation → /review/:id). */
  gate?: (gate: IntentGate) => string;
}

export interface IntentOutcomeAction {
  onClick: () => void;
  pending?: boolean;
  disabled?: boolean;
}

export interface IntentOutcomeActions {
  /** Rewind to `stageId`; the line, the button and its confirmation name that stage. */
  restartFromStage?: IntentOutcomeAction & { stageId: string };
  /**
   * Start the intent again: a platform intent runs its workflow from the
   * beginning ("Restart workflow"), a native intent resumes its run ("Resume").
   */
  startAgain?: IntentOutcomeAction;
  /** Re-send a recorded answer whose callback failed (`intent.resumeRequired`). */
  resume?: IntentOutcomeAction;
  /** Inspect or retry publication after success (secondary). */
  checkDelivery?: IntentOutcomeAction;
}

/**
 * One line that says where the run stands, with at most one action: the
 * details (decisions, documents, errors) live on the Work page and in the
 * stage list, not here.
 */
export interface IntentOutcomeCalloutProps {
  detail: IntentDetail;
  /** Injected clock for ages and durations. */
  now?: number | Date;
  /** Newest event/stage/output timestamp the caller knows; merged with the detail's own. */
  lastActivityAt?: string | null;
  /** Compiled node name for a stage id; falls back to the humanized slug. */
  stageNameOf?: (stageId: string) => string | null | undefined;
  /** Opens the gate card in place; when absent, `links.gate` renders a link instead. */
  onAnswer?: (gateId: string) => void;
  /** Whether the reader may answer the gate; otherwise the line only says what is open. Default: yes. */
  canAnswer?: (gate: IntentGate) => boolean;
  links?: IntentOutcomeLinks;
  actions?: IntentOutcomeActions;
  className?: string;
}

export type IntentOutcomeKind =
  | 'draft'
  | 'created'
  | 'running'
  | 'stalled'
  | 'waiting'
  | 'waiting_engine'
  | 'resume_required'
  | 'delivery_required'
  | 'failed'
  | 'succeeded'
  | 'cancelled';

type Tone = NonNullable<AlertProps['tone']>;

interface Surface {
  tone: Tone;
  className?: string;
  icon: LucideIcon;
  iconClassName?: string;
}

const SURFACE: Record<IntentOutcomeKind, Surface> = {
  draft: { tone: 'neutral', icon: PencilLine },
  created: { tone: 'info', icon: Hourglass },
  running: {
    tone: 'info',
    className: 'border-agent-running/30 bg-agent-running/5',
    icon: LoaderCircle,
    iconClassName: 'text-agent-running-fg',
  },
  stalled: { tone: 'warning', icon: TriangleAlert },
  waiting: {
    tone: 'neutral',
    className: 'border-agent-waiting/30 bg-agent-waiting/10',
    icon: MessageCircleQuestion,
    iconClassName: 'text-agent-waiting-fg',
  },
  waiting_engine: { tone: 'info', icon: Hourglass },
  resume_required: { tone: 'warning', icon: TriangleAlert },
  delivery_required: { tone: 'warning', icon: TriangleAlert },
  failed: { tone: 'danger', icon: CircleX },
  succeeded: { tone: 'success', icon: CircleCheck },
  cancelled: { tone: 'neutral', icon: Ban },
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function formatElapsed(ms: number): string {
  if (ms < MINUTE) return uiI18n.t('status.underMinute');
  if (ms < HOUR) return uiI18n.t('status.minutes', { value: Math.floor(ms / MINUTE) });
  if (ms < DAY) {
    const hours = Math.floor(ms / HOUR);
    const minutes = Math.floor((ms % HOUR) / MINUTE);
    return minutes
      ? uiI18n.t('intentOutcomeCallout.hoursHMinutesMin', { hours, minutes })
      : uiI18n.t('intentOutcomeCallout.hoursH', { hours });
  }
  const days = Math.floor(ms / DAY);
  const hours = Math.floor((ms % DAY) / HOUR);
  return hours
    ? uiI18n.t('intentOutcomeCallout.valueHoursH', {
        value: uiI18n.t('quantities.day', { count: days }),
        hours,
      })
    : uiI18n.t('quantities.day', { count: days });
}

const toMs = (value: string | null | undefined) => {
  const ms = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
};

const repoShortName = (repository: string | null | undefined) =>
  repository ? (gitRepoSlug(repository).split('/').pop() ?? repository) : null;

interface PullRequestLink {
  key: string;
  href: string;
  label: string;
}

function pullRequestLinks(detail: IntentDetail): PullRequestLink[] {
  const links: PullRequestLink[] = [];
  const seen = new Set<string>();
  const push = (
    href: string | null | undefined,
    number: string | number | null,
    repo: string | null,
  ) => {
    if (!href || seen.has(href)) return;
    seen.add(href);
    const short = repoShortName(repo);
    const numberLabel =
      number != null && number !== '' ? `PR #${number}` : uiI18n.t('deliveryStatus.pullRequest');
    links.push({ key: href, href, label: short ? `${numberLabel} · ${short}` : numberLabel });
  };
  for (const pr of detail.pullRequests ?? []) push(pr.prUrl, pr.prNumber, pr.repository);
  for (const repo of detail.delivery?.repositories ?? []) {
    if (repo.pr) push(repo.pr.prUrl, repo.pr.prNumber, repo.repoId);
  }
  return links;
}

export const GATE_VERB: Record<IntentGate['kind'], string> = {
  get question() {
    return uiI18n.t('graphNodePanel.answer');
  },
  get validation() {
    return uiI18n.t('navigation.review');
  },
  get approval() {
    return uiI18n.t('intentOutcomeCallout.decide');
  },
  get 'review-verdict'() {
    return uiI18n.t('intentOutcomeCallout.decide');
  },
};

export const GATE_NOUN: Record<IntentGate['kind'], 'question' | 'review' | 'decision'> = {
  question: 'question',
  validation: 'review',
  approval: 'decision',
  'review-verdict': 'decision',
};

export type OpenDecision =
  | { kind: 'gate'; gate: IntentGate; stage: IntentStage | undefined; since: string | null }
  | { kind: 'stage'; stage: IntentStage; since: string | null };

/**
 * What the reader can act on, oldest first; the first item's `since` is the
 * header age. Pending gates when there are any. Only without one do the
 * stages still parked (WAITING_FOR_HUMAN, their gate answered or withdrawn but
 * never resumed) count: next to an open question they are the stage it waits
 * on, not a second decision.
 */
export function openDecisions(detail: Pick<IntentDetail, 'stages' | 'gates'>): OpenDecision[] {
  const { stages, gates } = detail;
  const stageById = new Map(stages.map((s) => [s.stageInstanceId, s]));
  const items: OpenDecision[] = gates
    .filter((gate) => gate.status === 'pending')
    .map((gate) => {
      const stage = gate.stageInstanceId ? stageById.get(gate.stageInstanceId) : undefined;
      return { kind: 'gate', gate, stage, since: gate.createdAt ?? stage?.parkedAt ?? null };
    });
  if (items.length === 0) {
    for (const stage of stages) {
      if (stage.state !== 'WAITING_FOR_HUMAN') continue;
      items.push({
        kind: 'stage',
        stage,
        since: stage.parkedAt ?? stage.updatedAt ?? stage.startedAt ?? null,
      });
    }
  }
  return items.toSorted((a, b) => (toMs(a.since) ?? Infinity) - (toMs(b.since) ?? Infinity));
}

interface Confirmation {
  title: string;
  description: string;
  confirm: string;
}

function ActionButton({
  action,
  variant = 'outline',
  icon: Icon,
  confirm,
  children,
}: {
  action: IntentOutcomeAction;
  variant?: 'default' | 'outline' | 'ghost';
  icon?: LucideIcon;
  confirm?: Confirmation;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  const button = (
    <Button
      type="button"
      size="sm"
      variant={variant}
      loading={action.pending}
      disabled={action.disabled}
      onClick={confirm ? undefined : action.onClick}
    >
      {Icon ? <Icon aria-hidden="true" /> : null}
      {children}
    </Button>
  );
  if (!confirm) return button;
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger asChild>{button}</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{confirm.title}</AlertDialogTitle>
          <AlertDialogDescription>{confirm.description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('intent.keepRun')}</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              setOpen(false);
              action.onClick();
            }}
          >
            {confirm.confirm}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function LinkButton({
  to,
  variant = 'outline',
  children,
}: {
  to: string;
  variant?: 'default' | 'outline' | 'ghost';
  children: React.ReactNode;
}) {
  return (
    <Button asChild size="sm" variant={variant}>
      <Link to={to}>{children}</Link>
    </Button>
  );
}

function ExternalLinkButton({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Button asChild size="sm" variant="outline">
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
        <ExternalLink aria-hidden="true" className="size-3.5 text-muted-foreground" />
      </a>
    </Button>
  );
}

export function IntentOutcomeCallout({
  detail,
  now = Date.now(),
  lastActivityAt,
  stageNameOf,
  onAnswer,
  canAnswer = () => true,
  links = {},
  actions = {},
  className,
}: IntentOutcomeCalloutProps) {
  const { t } = useTranslation();
  const { intent, stages, gates } = detail;
  const stageName = (stageId: string) => displayStageName(stageId, stageNameOf?.(stageId));

  const activity = latestActivityAt([
    lastActivityAt,
    ...stages.map((s) => s.updatedAt ?? s.completedAt ?? s.startedAt),
    ...detail.events.map((e) => e.timestamp),
    intent.updatedAt,
    intent.createdAt,
  ]);
  const derived = deriveIntentStatus(intent, { now, lastActivityAt: activity, gates });

  let kind: IntentOutcomeKind;
  let title: string;
  let action: React.ReactNode = null;
  let pulse = false;

  const currentStageId =
    intent.currentStage ?? stages.find((s) => s.state === 'RUNNING')?.stageId ?? null;
  // A native intent has no stage rows yet, so no wording may place it at one.
  const native = isNativeIntent(intent);
  const beforeItRan = native
    ? uiI18n.t('intentOutcomeCallout.theRunStarted')
    : uiI18n.t('intentOutcomeCallout.theFirstStage');
  const failedEarly = native
    ? t('work.failed')
    : t('intentOutcomeCallout.failedBeforeTheFirstStage');

  // Every attempt's metrics: the intent's spend so far, not one run's.
  const spentSoFar = summarizeCost(detail.metrics);
  const costSentence =
    spentSoFar && spentSoFar.priced
      ? uiI18n.t('intentOutcomeCallout.soFarThisIntentHasCostValue', {
          value: spentSoFar.estimated ? uiI18n.t('intentOutcomeCallout.about') : '',
          valueNext: formatCost(spentSoFar.totalCost, spentSoFar.currency),
        })
      : '';
  const restartWorkflowConfirm: Confirmation = {
    title: t('intentOutcomeCallout.restartThisWorkflowFromTheBeginning'),
    description: uiI18n.t('intentOutcomeCallout.aNewRunStartsAndAgentsBegin', {
      value:
        intent.status === 'FAILED'
          ? uiI18n.t('intentActivityPanel.failed')
          : uiI18n.t('intentOutcomeCallout.currentRun'),
      costSentence,
    }),
    confirm: t('intentOutcomeCallout.restartWorkflow'),
  };
  // A native intent has no workflow to replay: starting it again resumes its
  // run in the workspace it has, and the wording names neither.
  const resumeRunConfirm: Confirmation = {
    title: t('intentOutcomeCallout.resumeThisRun'),
    description: t('intentOutcomeCallout.theAgentStartsAgainInTheSameWorkspace', { costSentence }),
    confirm: t('intentOutcomeCallout.resume'),
  };
  const restartStageConfirm = (stageId: string): Confirmation => ({
    title: t('intentOutcomeCallout.restartFromValue', { value: stageName(stageId) }),
    description: t('intentOutcomeCallout.agentsRunThisStageAndEverythingAfter', { costSentence }),
    confirm: t('intentOutcomeCallout.restartFromThisStage'),
  });
  // Restart from the stage when the caller allows it, else the whole workflow,
  // or the run of a native intent.
  const restartStage = actions.restartFromStage;
  const restartAction = () =>
    restartStage ? (
      <ActionButton
        action={restartStage}
        variant="default"
        icon={RotateCcw}
        confirm={restartStageConfirm(restartStage.stageId)}
      >
        {t('intentOutcomeCallout.restartFrom')} {stageName(restartStage.stageId)}
      </ActionButton>
    ) : actions.startAgain ? (
      <ActionButton
        action={actions.startAgain}
        variant="default"
        icon={Play}
        confirm={native ? resumeRunConfirm : restartWorkflowConfirm}
      >
        {native ? t('intentOutcomeCallout.resume') : t('intentOutcomeCallout.restartWorkflow')}
      </ActionButton>
    ) : null;
  const pullRequest = pullRequestLinks(detail)[0];
  const pullRequestAction = pullRequest ? (
    <ExternalLinkButton href={pullRequest.href}>{pullRequest.label}</ExternalLinkButton>
  ) : null;

  switch (intent.status) {
    case 'DRAFT': {
      kind = 'draft';
      title = t('intentOutcomeCallout.draftNotStartedYet');
      action = links.compose ? (
        <LinkButton to={links.compose} variant="default">
          {t('intentOutcomeCallout.continueComposing')}
        </LinkButton>
      ) : null;
      break;
    }

    case 'CREATED':
    case 'RUNNING':
    case 'WAITING': {
      const resumeRequired =
        intent.status !== 'CREATED' &&
        (Boolean(intent.resumeRequired) || gates.some((g) => g.resumeAvailable === true));
      const open = intent.status === 'CREATED' ? [] : openDecisions(detail);
      const pending = open.filter((d) => d.kind === 'gate');
      const resumeAction = actions.resume ? (
        <ActionButton action={actions.resume} variant="default" icon={Play}>
          {t('intent.resumeRun')}
        </ActionButton>
      ) : null;

      if (pending.length > 0) {
        kind = 'waiting';
        // Only the gates this reader may answer are "yours"; without any, the
        // line says what is open and the action only opens it.
        const mine = pending.filter((d) => canAnswer(d.gate));
        const shown = mine.length > 0 ? mine : pending;
        const nouns = new Set(shown.map((d) => GATE_NOUN[d.gate.kind]));
        const noun = nouns.size === 1 ? [...nouns][0] : 'decision';
        const count = shown.length;
        const asked =
          noun === 'question'
            ? mine.length === 0
              ? t('intentOutcomeCallout.questionsAreWaitingForAnswers')
              : t('intentOutcomeCallout.questionsNeedYourAnswers')
            : mine.length === 0
              ? uiI18n.t('intentOutcomeCallout.valueWaitingForAnAnswer', {
                  value: uiI18n.t(`quantities.${noun}`, { count }),
                })
              : count === 1
                ? uiI18n.t('intentOutcomeCallout.text1NounNeedsYourAnswer', {
                    noun: uiI18n.t(`quantities.${noun}Label`, { count: 1 }),
                  })
                : uiI18n.t('intentOutcomeCallout.valueNounSNeedYourAnswer', {
                    value: count,
                    noun: uiI18n.t(`quantities.${noun}Label`, { count: 1 }),
                  });
        // The pill in the header carries the age; here only what is open.
        title = resumeRequired
          ? uiI18n.t('intentOutcomeCallout.askedASavedAnswerDidNotContinue', { asked })
          : asked;
        const questionAction = gateAction(shown[0], stageName, onAnswer, links, mine.length > 0);
        action =
          mine.length === 0 && resumeRequired && actions.resume && !actions.resume.disabled
            ? resumeAction
            : questionAction;
      } else if (resumeRequired) {
        kind = 'resume_required';
        title = t('intent.resumeRequired');
        action = resumeAction;
      } else if (intent.status !== 'WAITING' && derived.stalled) {
        kind = 'stalled';
        const age = ageLabel(derived.since, now, { coarse: true });
        title =
          intent.status !== 'CREATED'
            ? uiI18n.t('intentOutcomeCallout.stalledValueNoActivityForAge', {
                value: currentStageId
                  ? uiI18n.t('intentOutcomeCallout.atValue', { value: stageName(currentStageId) })
                  : '',
                age,
              })
            : intent.orchestratorStartedAt
              ? t('intentOutcomeCallout.stalledWhilePreparingTheWorkspaceNoActivity', { age })
              : t('intentOutcomeCallout.stalledBeforeBeforeItRanNeverPickedUpNo', {
                  beforeItRan,
                  age,
                });
        action = restartAction();
      } else if (intent.status === 'CREATED') {
        kind = 'created';
        const age = ageLabel(intent.createdAt ?? intent.updatedAt, now);
        title = age
          ? t('intentOutcomeCallout.startingRequestedAgeAgo', { age })
          : t('status.starting');
      } else if (intent.status === 'RUNNING') {
        kind = 'running';
        pulse = true;
        const age = ageLabel(activity, now);
        const working = currentStageId
          ? t('intentOutcomeCallout.workingOnValue', { value: stageName(currentStageId) })
          : t('intentOutcomeCallout.working');
        title = age
          ? uiI18n.t('intentOutcomeCallout.workingLastActivityAgeAgo', { working, age })
          : working;
      } else if (open[0]?.kind === 'stage') {
        kind = 'waiting';
        const parked = open[0].stage;
        title = t('intentOutcomeCallout.parkedAtValueNothingToAnswer', {
          value: parked.stageId
            ? stageName(parked.stageId)
            : uiI18n.t('intentOutcomeCallout.aStage'),
        });
        action = links.details ? (
          <LinkButton to={links.details}>{t('work.activity')}</LinkButton>
        ) : null;
      } else {
        kind = 'waiting_engine';
        title = t('intentOutcomeCallout.waitingOnTheEngineNoActionNeeded');
      }
      break;
    }

    case 'FAILED': {
      kind = 'failed';
      const failure = describeFailure(
        intent.failure?.code,
        intent.failure?.message ?? intent.failureReason,
        { native },
      );
      const failedStageId =
        restartStage?.stageId ??
        stages.find((s) => s.state === 'FAILED')?.stageId ??
        failure.stageId ??
        intent.currentStage ??
        null;
      title = failedStageId
        ? t('intentOutcomeCallout.failedAtValueSentence', {
            value: stageName(failedStageId),
            sentence: failure.sentence,
          })
        : `${failedEarly} — ${failure.sentence}`;
      action =
        restartAction() ??
        (links.logs ? (
          <LinkButton to={links.logs}>{t('intentOutcomeCallout.openLogs')}</LinkButton>
        ) : null);
      break;
    }

    case 'SUCCEEDED': {
      kind = 'succeeded';
      const start =
        toMs(intent.orchestratorStartedAt) ??
        stages
          .map((s) => toMs(s.startedAt))
          .reduce<number | null>(
            (min, ms) => (ms !== null && (min === null || ms < min) ? ms : min),
            null,
          ) ??
        toMs(intent.createdAt);
      const end =
        toMs(intent.completedAt) ??
        stages
          .map((s) => toMs(s.completedAt))
          .reduce<number | null>(
            (max, ms) => (ms !== null && (max === null || ms > max) ? ms : max),
            null,
          );
      title =
        start !== null && end !== null && end >= start
          ? t('intentOutcomeCallout.completedInValue', { value: formatElapsed(end - start) })
          : t('work.completed');
      const completion = detail.unitCompletion;
      if (completion && completion.state !== 'complete' && completion.total > 0) {
        title += t('intentOutcomeCallout.integrated', {
          count: completion.total,
          integrated: completion.integrated,
        });
      }
      const delivery = detail.delivery;
      const missingPrs =
        delivery?.repositories.filter((repo) => repo.status !== 'no_change' && !repo.pr?.prUrl) ??
        [];
      const deliverySettled =
        delivery?.status === 'succeeded' ||
        delivery?.status === 'no_change' ||
        (Boolean(delivery?.repositories.length) && missingPrs.length === 0);
      const needsDelivery =
        !deliverySettled &&
        (delivery?.status === 'partial' ||
          delivery?.status === 'failed' ||
          missingPrs.some((repo) => repo.retryable));
      const checkDelivery = actions.checkDelivery ? (
        <ActionButton action={actions.checkDelivery} variant="ghost">
          {t('intentOutcomeCallout.checkDelivery')}
        </ActionButton>
      ) : null;
      if (needsDelivery) {
        kind = 'delivery_required';
        title +=
          missingPrs.length === 1
            ? uiI18n.t('intentOutcomeCallout.valueStillNeedsAPullRequest', {
                value: repoShortName(missingPrs[0].repoId),
              })
            : missingPrs.length > 1
              ? uiI18n.t('intentOutcomeCallout.lengthRepositoriesStillNeedPullRequests', {
                  length: missingPrs.length,
                })
              : uiI18n.t('intentOutcomeCallout.pullRequestsNeedAttention');
        action = checkDelivery;
      } else {
        action = pullRequestAction ?? checkDelivery;
      }
      break;
    }

    case 'CANCELLED': {
      kind = 'cancelled';
      const when = ageLabel(intent.completedAt ?? intent.updatedAt, now);
      title = when ? t('intentOutcomeCallout.cancelledWhenAgo', { when }) : t('work.cancelled');
      const units = detail.units ?? [];
      const integrated =
        detail.unitCompletion?.integrated ?? units.filter((u) => u.state === 'MERGED').length;
      const total = detail.unitCompletion?.total ?? units.length;
      title +=
        integrated > 0
          ? uiI18n.t('intentOutcomeCallout.integratedOfTotalUnitsIntegratedBeforeThe', {
              integrated,
              total,
            })
          : pullRequest
            ? uiI18n.t('intentOutcomeCallout.aPullRequestWasOpenedBeforeThe')
            : uiI18n.t('intentOutcomeCallout.nothingWasDelivered');
      action = pullRequestAction;
      break;
    }

    default: {
      kind = 'created';
      title = t('status.unavailableStatus');
    }
  }

  const surface = SURFACE[kind];
  const Icon = surface.icon;

  return (
    <Alert
      tone={surface.tone}
      title={title}
      action={action}
      data-slot="intent-outcome"
      data-outcome={kind}
      className={cn(surface.className, className)}
      icon={
        <Icon
          data-pulse={pulse || undefined}
          className={cn(surface.iconClassName, pulse && 'motion-safe:animate-pulse')}
        />
      }
    />
  );
}

// The one action of a waiting run: the oldest open gate, opened in place
// (Work) or through its link (Overview); "View" when the reader cannot answer.
function gateAction(
  decision: Extract<OpenDecision, { kind: 'gate' }>,
  stageName: (stageId: string) => string,
  onAnswer: ((gateId: string) => void) | undefined,
  links: IntentOutcomeLinks,
  answerable: boolean,
): React.ReactNode {
  const { gate, stage } = decision;
  const stageLabel = stage?.stageId ? stageName(stage.stageId) : null;
  const question = gate.kind === 'question' ? gateTabLabel(gate) : gate.prompt;
  const label =
    question ??
    (stageLabel
      ? uiI18n.t('intentOutcomeCallout.reviewOfStageLabel', { stageLabel })
      : gateTabLabel(gate));
  const subject = gate.kind === 'question' ? label : (stageLabel ?? label);
  const verb = answerable ? GATE_VERB[gate.kind] : uiI18n.t('intentOutcomeCallout.view');
  const variant = answerable ? 'default' : 'outline';
  const name = `${verb}: ${subject}`;
  if (onAnswer) {
    return (
      <Button
        type="button"
        size="sm"
        variant={variant}
        aria-label={name}
        onClick={() => onAnswer(gate.humanTaskId)}
      >
        {verb}
      </Button>
    );
  }
  const href = links.gate?.(gate);
  if (!href) return null;
  return (
    <Button asChild size="sm" variant={variant}>
      <Link to={href} aria-label={name}>
        {verb}
      </Link>
    </Button>
  );
}
