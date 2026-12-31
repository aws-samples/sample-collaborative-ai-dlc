import { uiI18n } from '@/lib/i18n';
import type { IntentActivityEvent } from '@/services/intents';
import { genericFailureSentence, describeFailure } from '@/lib/failureReasons';
import { displayStageName, humanizeSlug } from '@/lib/displayNames';
import { formatAbsolute } from '@/lib/timeAgo';

export type TimelineTone = 'success' | 'waiting' | 'error' | 'running' | 'workspace' | 'neutral';

export type TimelineCategory =
  | 'question'
  | 'document'
  | 'error'
  | 'stage'
  | 'delivery'
  | 'review'
  | 'run'
  | 'workspace'
  | 'note'
  | 'other';

export type TimelineFilter = 'all' | 'questions' | 'documents' | 'errors';

export interface TimelineTechnicalItem {
  label: string;
  value: string;
  copy?: boolean;
}

export interface TimelineEventDescription {
  label: string;
  excerpt: string | null;
  tone: TimelineTone;
  category: TimelineCategory;
  /** Consecutive events sharing a key in the same group fold into one entry. */
  groupKey: string | null;
  /** Force the event into the run-level bucket regardless of its stage. */
  runLevel: boolean;
  /** Stage id named by the summary when the event carries no stage instance. */
  stageId: string | null;
  technical: TimelineTechnicalItem[];
}

export interface TimelineEntry {
  key: string;
  label: string;
  excerpt: string | null;
  tone: TimelineTone;
  category: TimelineCategory;
  timestamp: string;
  events: IntentActivityEvent[];
  grouped: boolean;
  technical: TimelineTechnicalItem[];
}

export interface TimelineGroup {
  key: string;
  kind: 'stage' | 'unit' | 'run';
  /** Name plus the attempt when the stage ran more than once: "Feasibility · attempt 2". */
  title: string;
  /** The stage (or unit/run) name alone. */
  name: string;
  /** Unit lane a per-unit stage instance belongs to (slug, for Details). */
  unitSlug: string | null;
  /** The unit's readable name, shown under the title. */
  unitName: string | null;
  stageInstanceId: string | null;
  /** 1 for the first run of a stage; 2+ when it ran again (retry, rewind, loopback). */
  attempt: number;
  latestTimestamp: string;
  entries: TimelineEntry[];
  counts: {
    /** Question entries (asked and answered) — what the Questions filter lists. */
    questions: number;
    documents: number;
    errors: number;
  };
}

export interface TimelinePerson {
  userId?: string | null;
  email?: string | null;
  username?: string | null;
  displayName?: string | null;
}

export interface TimelineContext {
  stageNameOf: (key: string) => string;
  stages?: readonly {
    stageInstanceId: string | null;
    stageId: string | null;
    unitSlug?: string | null;
  }[];
  /** The signed-in user: their own actions read "you". */
  currentUser?: TimelinePerson | null;
  /** Space members, to turn a user id into a readable name. */
  members?: readonly TimelinePerson[];
  /** Readable unit name for a unit slug; defaults to the humanised slug. */
  unitNameOf?: (slug: string) => string;
  /** The events of a native intent: a failed run is described without a stage. */
  native?: boolean;
}

function unitName(ctx: TimelineContext, slug: string): string {
  return ctx.unitNameOf?.(slug) ?? humanizeSlug(slug);
}

const EXCERPT_LIMIT = 240;
const CLEAN_SUMMARY_LIMIT = 120;

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SHA_RE = /\b[0-9a-f]{7,40}\b/;
const REPO_AT_SHA_RE = /\b([\w.-]+\/)?([\w.-]+)@[0-9a-f]{7,40}\b/g;
const BRANCH_RE = /\b(?:aidlc|dlc)\/[\w./-]+/;
const PATH_RE = /(?:^|\s)\/[\w./-]{3,}/;
const STAGE_INSTANCE_RE = /\bsi-[0-9a-f]{8,}\b/;

const ENGINE_ACTORS = new Set(['agentcore', 'orchestrator', 'engine', 'system']);

const GIT_FAILURE_SENTENCES: Record<string, string> = {
  get push_failed() {
    return uiI18n.t('timelineEvents.theWorkCouldNotBePushedTo');
  },
  get merge_failed() {
    return uiI18n.t('timelineEvents.theBranchesCouldNotBeMerged');
  },
};

function failureSentence(code: string | undefined, summary: string, native = false): string {
  const failure = describeFailure(code, summary, { native });
  if (failure.sentence !== genericFailureSentence()) return failure.sentence;
  return (failure.code && GIT_FAILURE_SENTENCES[failure.code]) || failure.sentence;
}

const AGENT_NOTE_TYPES: Record<string, string> = {
  get progress() {
    return uiI18n.t('timelineEvents.agentProgressNote');
  },
  get discovery() {
    return uiI18n.t('timelineEvents.agentDiscovery');
  },
  get deviation() {
    return uiI18n.t('timelineEvents.agentChangedCourse');
  },
  get analysis() {
    return uiI18n.t('timelineEvents.agentAnalysis');
  },
  get 'stage-complete'() {
    return uiI18n.t('timelineEvents.agentReportedTheStageComplete');
  },
  get completion() {
    return uiI18n.t('timelineEvents.agentReportedTheStageComplete');
  },
  get WORKSPACE_SCANNED() {
    return uiI18n.t('timelineEvents.workspaceScanned');
  },
};

const PERSONA_LABELS: Record<string, string> = {
  get 'v2.persona.contribution'() {
    return uiI18n.t('timelineEvents.contribution');
  },
  get 'v2.persona.link_completed'() {
    return uiI18n.t('timelineEvents.pipelineLink');
  },
  get 'v2.persona.dissent'() {
    return uiI18n.t('timelineEvents.maintainedDissent');
  },
  get 'v2.persona.gap'() {
    return uiI18n.t('timelineEvents.noEvidenceRecorded');
  },
  get 'v2.persona.question_withdrawn'() {
    return uiI18n.t('timelineEvents.questionWithdrawn');
  },
};

const RELEASE_EVENT_FAMILIES = [
  'v2.summary.',
  'v2.persona.',
  'v2.change.',
  'v2.loopback.',
  'v2.review.',
  'v2.sensor.',
  'v2.gate.',
  'v2.plan.',
  'v2.learning.',
  'v2.units.',
];
const RELEASE_OUTCOME_FAILED = /(failed|blocked|halt|invalid|expired)$/;
const RELEASE_OUTCOME_ATTENTION =
  /(requested|noncompliant|waived|gap|recommended|advisory|withheld|changed|gate|dissent|warnings|override|cross_unit)$/;

const NEVER_GROUP_FAMILIES = [
  'v2.question.',
  'v2.gate.',
  'v2.pr.',
  'v2.tracker.',
  'v2.execution.',
  'v2.unit.',
  'v2.units.',
  'v2.plan.',
  'v2.summary.',
];

const sameId = (a: string | null | undefined, b: string) =>
  !!a && a.trim().toLowerCase() === b.toLowerCase();

const isPerson = (person: TimelinePerson | null | undefined, raw: string) =>
  !!person &&
  [person.userId, person.email, person.username, person.displayName].some((id) => sameId(id, raw));

/** 'grace.hopper@example.com' → 'Grace Hopper' (members carry no name field). */
function nameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? email;
  return local
    .split(/[._+-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/**
 * Readable actor for a sentence: "you" for the signed-in user, a name for a
 * person (the e-mail stays in Details), the agent's name for agents, null for
 * the engine itself.
 */
export function displayActor(
  actor: string | null | undefined,
  ctx: Pick<TimelineContext, 'currentUser' | 'members'> = {},
  fallbackName?: string | null,
): string | null {
  const raw = actor?.trim();
  if (raw && isPerson(ctx.currentUser, raw)) return uiI18n.t('timelineEvents.you');
  const member = raw ? ctx.members?.find((m) => isPerson(m, raw)) : undefined;
  const name = member?.displayName?.trim() || member?.email?.trim() || fallbackName?.trim();
  if (name && !UUID_RE.test(name) && !STAGE_INSTANCE_RE.test(name)) {
    return name.includes('@') ? nameFromEmail(name) : name;
  }
  if (!raw || ENGINE_ACTORS.has(raw) || STAGE_INSTANCE_RE.test(raw) || UUID_RE.test(raw))
    return null;
  const email = member?.email?.trim() || (raw.includes('@') ? raw : null);
  if (email) return nameFromEmail(email);
  if (member) return uiI18n.t('timelineEvents.aSpaceMember');
  return humanizeSlug(raw.replace(/^aidlc[-_]/, ''));
}

const capitalizeFirst = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** 'intent-statement' → 'Intent statement' (acronyms kept). */
export function sentenceCaseSlug(slug: string): string {
  return humanizeSlug(slug)
    .split(' ')
    .map((word, index) =>
      index === 0 || /^[A-Z0-9/-]{2,}$/.test(word) ? word : word.toLowerCase(),
    )
    .join(' ');
}

// Plan-warning codes emitted by v2.plan.warnings (lambda/shared/v2-execution-plan.js).
// The event carries codes only, so the sentences name no stage.
const PLAN_WARNING_SENTENCES: Record<string, string> = {
  get scope_absent_consume() {
    return uiI18n.t('timelineEvents.aStageNeedsAnInputThatNothing');
  },
  get scope_absent_unit_dag() {
    return uiI18n.t('timelineEvents.stagesMeantToRunOncePerUnit');
  },
  get dangling_consume() {
    return uiI18n.t('timelineEvents.aStageNeedsAnInputThatNo');
  },
  get starved_consume() {
    return uiI18n.t('timelineEvents.aStageNeedsAnInputWhoseProducer');
  },
  get no_unit_dag_producer() {
    return uiI18n.t('timelineEvents.stagesMeantToRunOncePerUnit2');
  },
  get zero_scope_placement() {
    return uiI18n.t('timelineEvents.aStageIsNotInAnyScope');
  },
};

function planWarningSentences(codes: string | undefined): string | null {
  const list = (codes ?? '')
    .split(/,\s*/)
    .map((code) => code.trim().toLowerCase())
    .filter(Boolean);
  if (!list.length || list.some((code) => !PLAN_WARNING_SENTENCES[code])) return null;
  return [...new Set(list)].map((code) => PLAN_WARNING_SENTENCES[code]).join(' ');
}

/** A summary that opens with the actor's raw id/e-mail, re-headed with their name. */
function personalized(event: IntentActivityEvent, summary: string, ctx: TimelineContext): string {
  const actor = event.actor?.trim();
  const who = displayActor(actor, ctx);
  if (!actor || !who || !summary.startsWith(actor)) return summary;
  return capitalizeFirst(`${who}${summary.slice(actor.length)}`);
}

function stageLabel(
  event: IntentActivityEvent,
  ctx: TimelineContext,
  stageId: string | null,
): string | null {
  if (event.stageInstanceId) {
    const name = ctx.stageNameOf(event.stageInstanceId);
    if (name && name !== event.stageInstanceId) return displayStageName(name);
  }
  if (stageId) return displayStageName(stageId);
  return null;
}

function stageIdFromSummary(summary: string | null): string | null {
  const match = /^Stage ([\w.-]+)\b/.exec(summary ?? '');
  return match ? match[1] : null;
}

function repoNames(summary: string): string[] {
  const names: string[] = [];
  for (const match of summary.matchAll(REPO_AT_SHA_RE)) {
    if (!names.includes(match[2])) names.push(match[2]);
  }
  return names;
}

function repoTarget(summary: string, fallback: string): string {
  const repos = repoNames(summary);
  if (repos.length === 1) return repos[0];
  if (repos.length > 1) return uiI18n.t('quantities.repository', { count: repos.length });
  const slash = /\b[\w.-]+\/([\w.-]+)(?=[\s:(,]|$)/.exec(summary.replace(BRANCH_RE, ''));
  return slash ? slash[1] : fallback;
}

export function pluralizeCounts(text: string): string {
  return text.replace(
    /(\d+) ((?:[A-Za-z-]+ ){0,2}[A-Za-z-]+)\(s\)/g,
    (_, n: string, words: string) => (n === '1' ? `1 ${words}` : `${n} ${words}s`),
  );
}

function unitsAndWaves(summary: string): string | null {
  const units = /(\d+) unit\(s\)/.exec(summary)?.[1];
  const waves = /(\d+) wave\(s\)/.exec(summary)?.[1];
  const parts = [
    units ? uiI18n.t('quantities.unit', { count: Number(units) }) : null,
    waves ? uiI18n.t('quantities.wave', { count: Number(waves) }) : null,
  ].filter(Boolean);
  return parts.length ? parts.join(uiI18n.t('timelineEvents.unitWaveSeparator')) : null;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/)[0]?.trim() ?? '';
}

export function boundedExcerpt(text: string | null | undefined, limit = EXCERPT_LIMIT): string {
  const clean = (text ?? '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^\|?[\s:|-]+\|[\s:|-]*$/gm, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
  return clean.length > limit ? `${clean.slice(0, limit).trimEnd()}…` : clean;
}

function isCleanSummary(summary: string): boolean {
  if (!summary || summary.length > CLEAN_SUMMARY_LIMIT) return false;
  if (/\n/.test(summary)) return false;
  return !(
    UUID_RE.test(summary) ||
    SHA_RE.test(summary) ||
    BRANCH_RE.test(summary) ||
    PATH_RE.test(summary) ||
    STAGE_INSTANCE_RE.test(summary)
  );
}

function sanitizedExcerpt(summary: string): string | null {
  const line = pluralizeCounts(firstLine(summary))
    .replace(REPO_AT_SHA_RE, '$1$2')
    .replace(new RegExp(BRANCH_RE.source, 'g'), uiI18n.t('timelineEvents.theIntentBranch'))
    .replace(new RegExp(UUID_RE.source, 'gi'), '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return line ? boundedExcerpt(line, 160) : null;
}

function humanizeType(type: string): string {
  const parts = type.replace(/^v2\./, '').split('.');
  if (parts.length === 1) return humanizeSlug(parts[0]);
  const familyWords = humanizeSlug(parts[0]);
  const family = familyWords.charAt(0) + familyWords.slice(1).toLowerCase();
  const outcome = humanizeSlug(parts.slice(1).join(' ')).toLowerCase();
  if (parts[0] === 'stage') return uiI18n.t('timelineEvents.stageOutcome', { outcome });
  return `${family}: ${outcome}`;
}

// The events only a native run records. The install of its methodology is the
// last part of preparing its workspace, a run that stopped for a member waits
// as a question does, and a resumed run works again as a resumed stage does.
const NATIVE_EVENT_TONES: Record<string, TimelineTone> = {
  'v2.native.installed': 'workspace',
  'v2.native.attention': 'waiting',
  'v2.native.resumed': 'running',
};

function releaseTone(type: string): TimelineTone | null {
  if (!RELEASE_EVENT_FAMILIES.some((family) => type.startsWith(family))) return null;
  if (RELEASE_OUTCOME_FAILED.test(type)) return 'error';
  if (RELEASE_OUTCOME_ATTENTION.test(type)) return 'waiting';
  return 'success';
}

export function timelineTone(event: IntentActivityEvent): TimelineTone {
  const { type } = event;
  if (type === 'v2.sensor.gate' && /\b0 flagged\b/.test(event.summary ?? '')) return 'success';
  if (type === 'v2.execution.failed' || type === 'v2.stage.failed') return 'error';
  if (type === 'v2.execution.succeeded' || type === 'v2.stage.succeeded') return 'success';
  if (type === 'v2.stage.validated' || type === 'v2.question.answered') return 'success';
  if (type.startsWith('v2.artifact.')) return 'success';
  if (type === 'v2.question.asked' || type === 'v2.stage.parked') return 'waiting';
  if (type === 'v2.sensor.flagged') return 'waiting';
  if (type === 'v2.stage.resumed' || type === 'v2.stage.running') return 'running';
  if (type === 'v2.stage.resuming' || type === 'v2.workspace.restoring') return 'running';
  if (type === 'v2.review.running' || type === 'v2.conflict.resolving') return 'running';
  if (type === 'v2.pr.opened' || type === 'v2.pr.recorded') return 'success';
  if (type === 'v2.git.pushed' || type === 'v2.git.merged' || type === 'v2.conflict.resolved') {
    return 'success';
  }
  if (type === 'v2.unit.merged' || type === 'v2.unit.reconciled') return 'success';
  if (
    type === 'v2.tracker.commented' ||
    type === 'v2.tracker.merged_commented' ||
    type === 'v2.tracker.closed'
  ) {
    return 'success';
  }
  if (type === 'v2.tracker.failed') return 'error';
  if (type === 'v2.tracker.blocked') return 'waiting';
  if (type === 'v2.pr.failed' || type === 'v2.pr.record_failed') return 'error';
  if (type === 'v2.pr.skipped') return 'waiting';
  if (type.startsWith('v2.workspace.')) return 'workspace';
  if (type === 'v2.gate.resume_failed') return 'waiting';
  if (type === 'v2.unit.conflict' || type === 'v2.unit.blocked') return 'waiting';
  if (/\.(failed|record_failed|merge_failed|push_failed)$/.test(type)) return 'error';
  if (type === 'v2.review.not_ready' || type === 'v2.review.inconclusive') return 'waiting';
  if (type === 'v2.review.ready') return 'success';
  return NATIVE_EVENT_TONES[type] ?? releaseTone(type) ?? 'neutral';
}

function technicalItems(event: IntentActivityEvent): TimelineTechnicalItem[] {
  const items: TimelineTechnicalItem[] = [
    { label: uiI18n.t('timelineEvents.eventType'), value: event.type, copy: true },
    { label: uiI18n.t('timelineEvents.eventId'), value: event.eventId, copy: true },
  ];
  if (event.summary)
    items.push({ label: uiI18n.t('graphNodePanel.summary'), value: event.summary, copy: true });
  if (event.actor) items.push({ label: uiI18n.t('timelineEvents.actor'), value: event.actor });
  if (event.stageInstanceId) {
    items.push({
      label: uiI18n.t('artifactHistoryDrawer.stageInstance'),
      value: event.stageInstanceId,
      copy: true,
    });
  }
  if (event.unitSlug) items.push({ label: uiI18n.t('graphNodePanel.unit'), value: event.unitSlug });
  if (event.humanTaskId)
    items.push({
      label: uiI18n.t('timelineEvents.questionId'),
      value: event.humanTaskId,
      copy: true,
    });
  items.push({
    label: uiI18n.t('timelineEvents.recordedAt'),
    value: formatAbsolute(event.timestamp),
  });
  items.push({ label: uiI18n.t('timelineEvents.timestamp'), value: event.timestamp, copy: true });
  return items;
}

function dissentRoundSuffix(event: IntentActivityEvent): string {
  if (event.type !== 'v2.persona.dissent') return '';
  const round = event.detail?.round;
  if (typeof round !== 'number' || !Number.isFinite(round) || round < 1) return '';
  const max = event.detail?.maxRounds;
  return typeof max === 'number' && Number.isFinite(max) && max >= round
    ? uiI18n.t('timelineEvents.roundRoundMax', { round, max })
    : uiI18n.t('timelineEvents.roundRound', { round });
}

type TimelineContent = Pick<TimelineEventDescription, 'label' | 'category'> &
  Partial<Pick<TimelineEventDescription, 'excerpt' | 'groupKey' | 'runLevel'>>;

function describeStageEvent(
  event: IntentActivityEvent,
  ctx: TimelineContext,
  stageId: string | null,
): TimelineContent | null {
  const { type } = event;
  const summary = event.summary ?? '';
  const named = stageLabel(event, ctx, stageId);
  const stage = (verb: string) =>
    named
      ? uiI18n.t('timelineEvents.stageNamedVerb', { named, verb })
      : uiI18n.t('timelineEvents.aStageVerb', { verb });
  switch (type) {
    case 'v2.stage.running':
    case 'v2.stage.started':
      return { label: stage(uiI18n.t('timelineEvents.stageStarted')), category: 'stage' };
    case 'v2.stage.succeeded':
      return { label: stage(uiI18n.t('timelineEvents.stageCompleted')), category: 'stage' };
    case 'v2.stage.validated':
      return { label: stage(uiI18n.t('timelineEvents.stageApproved')), category: 'stage' };
    case 'v2.stage.parked':
      return {
        label: stage(uiI18n.t('timelineEvents.isWaitingForYourAnswer')),
        category: 'question',
      };
    case 'v2.stage.skipped':
      return { label: stage(uiI18n.t('timelineEvents.stageSkipped')), category: 'stage' };
    case 'v2.stage.resumed':
      return {
        label: stage(uiI18n.t('timelineEvents.stageResumed')),
        category: 'stage',
        groupKey: 'resume',
      };
    case 'v2.stage.resuming':
      return {
        label: uiI18n.t('timelineEvents.resumingAgentSession'),
        category: 'stage',
        groupKey: 'resume',
      };
    case 'v2.stage.reset':
      return {
        label: stage(uiI18n.t('timelineEvents.resetForRetry')),
        category: 'run',
        groupKey: 'stage-reset',
        runLevel: true,
      };
    case 'v2.stage.failed':
      return {
        label: stage(uiI18n.t('intentActivityPanel.failed')),
        excerpt: failureSentence(undefined, summary),
        category: 'error',
      };
  }
  return null;
}

function describeRecomposedRun(event: IntentActivityEvent, ctx: TimelineContext): TimelineContent {
  const summary = event.summary ?? '';

  const match =
    /recomposed the run \((\d+) of (\d+) stages?, scope label "([^"]+)"\)(?: — relaunching at ([\w.-]+))?/.exec(
      summary,
    );
  const who = displayActor(event.actor, ctx);
  const from = match?.[4]
    ? uiI18n.t('timelineEvents.fromValue', { value: displayStageName(match[4]) })
    : '';
  return {
    label: uiI18n.t('timelineEvents.valueReshapedTheRunFrom', {
      value: who ? capitalizeFirst(who) : uiI18n.t('timelineEvents.someone'),
      from,
    }),
    excerpt: match
      ? uiI18n.t('timelineEvents.valueOfValueNextStagesValueNextNextScope', {
          value: match[1],
          valueNext: match[2],
          valueNextNext: humanizeSlug(match[3]),
        })
      : sanitizedExcerpt(personalized(event, summary, ctx)),
    category: 'run',
    runLevel: true,
  };
}

function describeRewoundRun(event: IntentActivityEvent): TimelineContent {
  const summary = event.summary ?? '';

  const from = /from ([\w.-]+)/.exec(summary)?.[1];
  const stages = /(\d+) stage instance\(s\) reset/.exec(summary)?.[1];
  const docs = /(\d+) artifact\(s\) superseded/.exec(summary)?.[1];
  const parts = [
    stages ? uiI18n.t('timelineEvents.stagesStagesReset', { stages }) : null,
    docs ? uiI18n.t('timelineEvents.docsDocumentsSuperseded', { docs }) : null,
  ].filter(Boolean);
  return {
    label: from
      ? uiI18n.t('timelineEvents.runRetriedFromValue', { value: displayStageName(from) })
      : uiI18n.t('timelineEvents.runRetried'),
    excerpt: parts.length ? parts.join(', ') : null,
    category: 'run',
    runLevel: true,
  };
}

function describeRunEvent(
  event: IntentActivityEvent,
  ctx: TimelineContext,
): TimelineContent | null {
  const { type } = event;
  const summary = event.summary ?? '';
  switch (type) {
    case 'v2.execution.failed': {
      const failure = describeFailure(undefined, summary);
      const where = failure.stageId
        ? uiI18n.t('timelineEvents.inValue', { value: displayStageName(failure.stageId) })
        : '';
      return {
        label: uiI18n.t('timelineEvents.runFailedWhere', { where }),
        excerpt: failureSentence(undefined, summary, ctx.native),
        category: 'error',
        runLevel: true,
      };
    }
    case 'v2.execution.succeeded':
      return { label: uiI18n.t('timelineEvents.runCompleted'), category: 'run', runLevel: true };
    case 'v2.execution.cancelled': {
      const who = displayActor(event.actor, ctx);
      return {
        label: who
          ? uiI18n.t('timelineEvents.runCancelledByWho', { who })
          : uiI18n.t('timelineEvents.runCancelled'),
        category: 'run',
        runLevel: true,
      };
    }
    case 'v2.execution.recomposed':
      return describeRecomposedRun(event, ctx);
    case 'v2.compose.completed': {
      const proposed = summary
        .replace(/^Deterministic keyword match/, uiI18n.t('timelineEvents.keywordMatch'))
        .replace(/scope "([^"]+)"/, (_m, scope: string) =>
          uiI18n.t('timelineEvents.theValueScope', { value: humanizeSlug(scope) }),
        )
        .replace(/a custom grid \("[^"]*"\)/, uiI18n.t('timelineEvents.aCustomPlan'));
      return {
        label: isCleanSummary(proposed)
          ? proposed
          : uiI18n.t('timelineEvents.composerProposedAPlan'),
        category: 'run',
      };
    }
    case 'v2.execution.rewound':
      return describeRewoundRun(event);
  }
  return null;
}

function describeQuestionEvent(
  event: IntentActivityEvent,
  ctx: TimelineContext,
): TimelineContent | null {
  const { type } = event;
  const summary = event.summary ?? '';
  switch (type) {
    case 'v2.question.asked': {
      const n = Number(/(\d+) question/.exec(summary)?.[1] ?? 1);
      return {
        label: uiI18n.t('timelineEvents.agentAskedValue', {
          value: uiI18n.t('quantities.question', { count: n }),
        }),
        category: 'question',
      };
    }
    case 'v2.question.answered': {
      const answeredBy = event.answeredBy ?? event.actor;
      const who = displayActor(answeredBy, ctx, event.answeredByName);
      return {
        label: who
          ? uiI18n.t('timelineEvents.answeredByActor', { actor: capitalizeFirst(who) })
          : uiI18n.t('timelineEvents.questionAnswered'),
        category: 'question',
      };
    }
  }
  return null;
}

function describeVerifiedDocument(
  event: IntentActivityEvent,
  ctx: TimelineContext,
): TimelineContent {
  const summary = event.summary ?? '';

  const candidate = /^.*? verified "(.+)" against the upstream edit$/.exec(summary)?.[1] ?? '';
  const title = isCleanSummary(candidate) && !candidate.includes('@') ? candidate : null;
  const who = displayActor(event.actor, ctx);
  return {
    label: who
      ? uiI18n.t('timelineEvents.valueVerifiedTitle', {
          value: capitalizeFirst(who),
          title: title === null ? uiI18n.t('timelineEvents.someDocument') : title,
        })
      : uiI18n.t('timelineEvents.documentVerifiedValue', {
          value: title === null ? '' : `: ${title}`,
        }),
    category: 'document',
  };
}

function describeStampedDocument(event: IntentActivityEvent): TimelineContent {
  const summary = event.summary ?? '';

  const match =
    /^Artifact (.+) written (under recorded authorization|with no recorded authorization)$/.exec(
      summary,
    );
  const candidate = match?.[1] ?? '';
  const title =
    isCleanSummary(candidate) && !candidate.includes('@') ? sentenceCaseSlug(candidate) : null;
  return {
    label: title
      ? uiI18n.t('timelineEvents.documentWrittenTitle', { title })
      : uiI18n.t('timelineEvents.documentWritten'),
    category: 'document',
  };
}

function describeDocumentEdit(
  event: IntentActivityEvent,
  ctx: TimelineContext,
): TimelineContent | null {
  const summary = event.summary ?? '';

  const match =
    /^.*? edited "(.+)"(?: — (\d+) downstream artifact\(s\) marked possibly stale)?$/.exec(summary);
  const who = displayActor(event.actor, ctx);
  if (match && who) {
    const stale = match[2] ? Number(match[2]) : 0;
    return {
      label: uiI18n.t('timelineEvents.valueEditedValueNext', {
        value: capitalizeFirst(who),
        valueNext: match[1],
      }),
      excerpt: stale
        ? uiI18n.t('timelineEvents.valueMayBeOutOfDate', {
            value: uiI18n.t('quantities.downstreamDocument', { count: stale }),
          })
        : null,
      category: 'document',
    };
  }

  return null;
}

function describeArtifactEvent(
  event: IntentActivityEvent,
  ctx: TimelineContext,
): TimelineContent | null {
  const { type } = event;
  const summary = event.summary ?? '';

  if (type === 'v2.artifact.edited') {
    const edit = describeDocumentEdit(event, ctx);
    if (edit) return edit;
  }
  switch (type) {
    case 'v2.artifact.created': {
      const title = summary.replace(/^Artifact created:\s*/i, '').trim();
      return {
        label: title
          ? uiI18n.t('timelineEvents.documentCreatedTitle', { title })
          : uiI18n.t('timelineEvents.documentCreated'),
        category: 'document',
        groupKey: 'documents-created',
      };
    }
    case 'v2.artifact.verified':
      return describeVerifiedDocument(event, ctx);
    case 'v2.artifact.stamped':
      return describeStampedDocument(event);
    case 'v2.artifact.edited':
    case 'v2.artifact.updated':
    case 'v2.artifact.repaired': {
      const title = summary.replace(/^Artifact \w+:\s*/i, '').trim();
      const verb = {
        'v2.artifact.edited': uiI18n.t('timelineEvents.editedVerb'),
        'v2.artifact.updated': uiI18n.t('timelineEvents.updatedVerb'),
        'v2.artifact.repaired': uiI18n.t('timelineEvents.repairedVerb'),
      }[type];
      return {
        label: title
          ? uiI18n.t('timelineEvents.documentVerbTitle', { verb, title })
          : uiI18n.t('timelineEvents.documentVerb', { verb }),
        category: 'document',
        groupKey: 'documents-updated',
      };
    }
    case 'v2.derive.completed':
    case 'v2.derive.partial':
    case 'v2.derive.enrichment_skipped':
      return {
        label: uiI18n.t('timelineEvents.knowledgeGraphUpdated'),
        category: 'other',
        groupKey: 'graph',
      };
    case 'v2.derive.failed':
      return { label: uiI18n.t('timelineEvents.knowledgeGraphUpdateFailed'), category: 'error' };
  }
  return null;
}

function describeSensorEvent(event: IntentActivityEvent): TimelineContent | null {
  const { type } = event;
  const summary = event.summary ?? '';
  switch (type) {
    case 'v2.sensor.flagged': {
      const match = /^Sensor ([\w.-]+) \((\w+)\)/.exec(summary);
      const name = match ? humanizeSlug(match[1]) : uiI18n.t('timelineEvents.check');
      const mode = match?.[2]?.toLowerCase();
      if (mode === 'advisory') {
        return {
          label: uiI18n.t('timelineEvents.advisoryCheckFlaggedName', { name }),
          category: 'review',
          groupKey: 'advisory-sensor',
        };
      }
      return {
        label: uiI18n.t('timelineEvents.valueCheckFlaggedName', {
          value: mode === 'blocking' ? uiI18n.t('status.blocking') : uiI18n.t('common.required'),
          name,
        }),
        category: 'review',
      };
    }
    case 'v2.sensor.gate':
      return {
        label: uiI18n.t('timelineEvents.gateSensors'),
        excerpt: boundedExcerpt(summary) || null,
        category: 'review',
      };
  }
  return null;
}

function describeReviewEvent(
  event: IntentActivityEvent,
  ctx: TimelineContext,
): TimelineContent | null {
  const { type } = event;
  const summary = event.summary ?? '';
  switch (type) {
    case 'v2.review.running': {
      const who = displayActor(event.actor, ctx);
      return {
        label: isPerson(ctx.currentUser, event.actor?.trim() ?? '')
          ? uiI18n.t('timelineEvents.youAreReviewing')
          : who
            ? uiI18n.t('timelineEvents.whoIsReviewing', { who })
            : uiI18n.t('timelineEvents.reviewInProgress'),
        category: 'review',
        groupKey: 'review-running',
      };
    }
    case 'v2.review.ready':
    case 'v2.review.not_ready':
    case 'v2.review.inconclusive':
    case 'v2.review.failed': {
      const who = displayActor(event.actor, ctx) ?? uiI18n.t('stageEditor.reviewer');
      const outcome = {
        'v2.review.ready': uiI18n.t('timelineEvents.reviewReady'),
        'v2.review.not_ready': uiI18n.t('timelineEvents.changesNeeded'),
        'v2.review.inconclusive': uiI18n.t('timelineEvents.reviewInconclusive'),
        'v2.review.failed': uiI18n.t('intentActivityPanel.failed'),
      }[type];
      return {
        label: uiI18n.t('timelineEvents.reviewOutcome', {
          actor: isPerson(ctx.currentUser, event.actor?.trim() ?? '')
            ? uiI18n.t('timelineEvents.your')
            : who,
          outcome,
        }),
        category: type === 'v2.review.failed' ? 'error' : 'review',
      };
    }
    case 'v2.review.cross_unit':
      return {
        label: uiI18n.t('stageDetail.findingsForOtherUnits'),
        excerpt: boundedExcerpt(summary) || null,
        category: 'review',
      };
    case 'v2.review.advisory':
      return {
        label: uiI18n.t('timelineEvents.advisoryReview'),
        excerpt: boundedExcerpt(summary) || null,
        category: 'review',
      };
    case 'v2.plan.warnings': {
      const [head, codes] = summary.split(/:\s*/, 2);
      return {
        label: pluralizeCounts(head || uiI18n.t('timelineEvents.planResolvedWithWarnings')),
        excerpt: planWarningSentences(codes),
        category: 'review',
      };
    }
  }
  if (type.startsWith('v2.persona.')) {
    const who = displayActor(event.actor, ctx);
    const role = `${PERSONA_LABELS[type] ?? uiI18n.t('timelineEvents.personaSession')}${dissentRoundSuffix(event)}`;
    return {
      label: who ? `${role} — ${who}` : role,
      excerpt: boundedExcerpt(summary) || null,
      category: type === 'v2.persona.question_withdrawn' ? 'question' : 'review',
    };
  }
  return null;
}

function describeConflictEvent(
  event: IntentActivityEvent,
  ctx: TimelineContext,
): TimelineContent | null {
  const { type } = event;

  switch (type) {
    case 'v2.unit.conflict':
      return {
        label: event.unitSlug
          ? uiI18n.t('timelineEvents.unitValueHasMergeConflicts', {
              value: unitName(ctx, event.unitSlug),
            })
          : uiI18n.t('timelineEvents.unitHasMergeConflicts'),
        category: 'delivery',
      };
    case 'v2.conflict.resolving':
      return {
        label: event.unitSlug
          ? uiI18n.t('timelineEvents.resolvingConflictsForUnitValue', {
              value: unitName(ctx, event.unitSlug),
            })
          : uiI18n.t('timelineEvents.resolvingConflicts'),
        category: 'delivery',
      };
    case 'v2.conflict.resolved':
      return {
        label: event.unitSlug
          ? uiI18n.t('timelineEvents.conflictsResolvedForUnitValue', {
              value: unitName(ctx, event.unitSlug),
            })
          : uiI18n.t('timelineEvents.conflictsResolved'),
        category: 'delivery',
      };
    case 'v2.conflict.unresolved':
      return {
        label: event.unitSlug
          ? uiI18n.t('timelineEvents.conflictsUnresolvedForUnitValue', {
              value: unitName(ctx, event.unitSlug),
            })
          : uiI18n.t('timelineEvents.conflictsUnresolved'),
        category: 'error',
      };
  }
  return null;
}

function describeDeliveryEvent(
  event: IntentActivityEvent,
  ctx: TimelineContext,
): TimelineContent | null {
  const { type } = event;
  const summary = event.summary ?? '';
  switch (type) {
    case 'v2.git.pushed':
      return {
        label: uiI18n.t('timelineEvents.workPushedToValue', {
          value: repoTarget(summary, uiI18n.t('nativeExportSetupDialog.theRepository')),
        }),
        category: 'delivery',
      };
    case 'v2.git.push_failed':
      return {
        label: uiI18n.t('timelineEvents.pushToValueFailed', {
          value: repoTarget(summary, uiI18n.t('nativeExportSetupDialog.theRepository')),
        }),
        excerpt: failureSentence('push_failed', summary),
        category: 'error',
      };
    case 'v2.git.merged': {
      const repos = repoNames(summary);
      const unit = event.unitSlug
        ? uiI18n.t('timelineEvents.unitValue', { value: unitName(ctx, event.unitSlug) })
        : uiI18n.t('timelineEvents.work');
      const suffix = repos.length
        ? ` (${uiI18n.t('quantities.repository', { count: repos.length })})`
        : '';
      return {
        label: uiI18n.t('timelineEvents.unitMergedIntoTheIntentBranchSuffix', { unit, suffix }),
        category: 'delivery',
      };
    }
    case 'v2.git.merge_failed': {
      const repo = /failed: ([\w.-]+\/)?([\w.-]+) conflicts/.exec(summary)?.[2];
      return {
        label: repo
          ? uiI18n.t('timelineEvents.mergeFailedConflictsInRepo', { repo })
          : uiI18n.t('timelineEvents.mergeFailed'),
        category: 'error',
      };
    }

    case 'v2.tracker.closed':
    case 'v2.tracker.commented':
    case 'v2.tracker.merged_commented':
    case 'v2.tracker.failed':
    case 'v2.tracker.blocked':
      return {
        label: isCleanSummary(summary) ? summary : humanizeType(type),
        excerpt: isCleanSummary(summary) ? null : sanitizedExcerpt(summary),
        category: type === 'v2.tracker.failed' ? 'error' : 'delivery',
      };
  }
  return null;
}

function describePullRequestEvent(event: IntentActivityEvent): TimelineContent | null {
  const { type } = event;
  const summary = event.summary ?? '';
  switch (type) {
    case 'v2.pr.opened':
    case 'v2.pr.recorded': {
      const n = /#(\d+)/.exec(summary)?.[1];
      return {
        label: n
          ? type === 'v2.pr.opened'
            ? uiI18n.t('timelineEvents.openedPr', { number: n })
            : uiI18n.t('timelineEvents.recordedPr', { number: n })
          : uiI18n.t('timelineEvents.pullRequestOpened'),
        category: 'delivery',
      };
    }
    case 'v2.pr.failed':
    case 'v2.pr.record_failed':
      return {
        label: uiI18n.t('timelineEvents.pullRequestCouldNotBeOpened'),
        excerpt: sanitizedExcerpt(summary),
        category: 'error',
      };
    case 'v2.pr.skipped': {
      const repo = skippedRepo(summary);
      return {
        label: repo
          ? uiI18n.t('timelineEvents.pullRequestSkippedForRepo', { repo })
          : uiI18n.t('timelineEvents.pullRequestSkipped'),
        excerpt: sanitizedExcerpt(capitalizeFirst(summary.replace(/^No PR for [\w./-]+:\s*/, ''))),
        category: 'delivery',
        groupKey: 'pr-skipped',
      };
    }
  }
  return null;
}

function describeUnitLifecycleEvent(
  event: IntentActivityEvent,
  ctx: TimelineContext,
): TimelineContent | null {
  const { type } = event;
  const summary = event.summary ?? '';
  switch (type) {
    case 'v2.unit.started':
      return {
        label: event.unitSlug
          ? uiI18n.t('timelineEvents.unitValueStarted', { value: unitName(ctx, event.unitSlug) })
          : uiI18n.t('timelineEvents.unitStarted'),
        category: 'stage',
      };
    case 'v2.unit.lane_ready':
      return {
        label: event.unitSlug
          ? uiI18n.t('timelineEvents.workspaceReadyForUnitValue', {
              value: unitName(ctx, event.unitSlug),
            })
          : uiI18n.t('timelineEvents.unitWorkspaceReady'),
        category: 'workspace',
      };
    case 'v2.unit.merged':
      return {
        label: event.unitSlug
          ? uiI18n.t('timelineEvents.unitValueMerged', { value: unitName(ctx, event.unitSlug) })
          : uiI18n.t('timelineEvents.unitMerged'),
        category: 'delivery',
      };
    case 'v2.unit.failed':
      return {
        label: event.unitSlug
          ? uiI18n.t('timelineEvents.unitValueFailed', { value: unitName(ctx, event.unitSlug) })
          : uiI18n.t('timelineEvents.unitFailed'),
        excerpt: sanitizedExcerpt(summary),
        category: 'error',
      };
    case 'v2.unit.blocked':
      return {
        label: event.unitSlug
          ? uiI18n.t('timelineEvents.unitValueBlocked', { value: unitName(ctx, event.unitSlug) })
          : uiI18n.t('timelineEvents.unitBlocked'),
        excerpt: sanitizedExcerpt(summary),
        category: 'delivery',
      };
  }
  return null;
}

function describeUnitPlanEvent(
  event: IntentActivityEvent,
  ctx: TimelineContext,
): TimelineContent | null {
  const { type } = event;
  const summary = event.summary ?? '';
  switch (type) {
    case 'v2.units.fanout_approved': {
      const section = /section (\d+)/.exec(summary)?.[1];
      return {
        label: section
          ? uiI18n.t('timelineEvents.fanOutApprovedForSectionSection', { section })
          : uiI18n.t('timelineEvents.fanOutApproved'),
        excerpt: sanitizedExcerpt(summary.replace(/^Fan-out approved for section \d+:\s*/, '')),
        category: 'stage',
      };
    }
    case 'v2.units.section_started': {
      const section = /^Section (\d+)/.exec(summary)?.[1];
      return {
        label: section
          ? uiI18n.t('timelineEvents.sectionSectionStarted', { section })
          : uiI18n.t('timelineEvents.sectionStarted'),
        excerpt: unitsAndWaves(summary),
        category: 'stage',
      };
    }
    case 'v2.units.plan_ready':
    case 'v2.units.promoted':
      return {
        label:
          type === 'v2.units.plan_ready'
            ? uiI18n.t('timelineEvents.unitPlanReady')
            : uiI18n.t('timelineEvents.unitPlanPromoted'),
        excerpt: unitsAndWaves(summary),
        category: 'stage',
      };
    case 'v2.units.autonomy_set': {
      const mode = /:\s*([a-z-]+)\s*$/i.exec(summary)?.[1];
      return {
        label: mode
          ? uiI18n.t('timelineEvents.constructionAutonomySetToMode', { mode })
          : uiI18n.t('timelineEvents.constructionAutonomySet'),
        category: 'run',
      };
    }
    case 'v2.units.skeleton_approved':
      return {
        label: event.unitSlug
          ? uiI18n.t('timelineEvents.walkingSkeletonValueApproved', {
              value: unitName(ctx, event.unitSlug),
            })
          : uiI18n.t('timelineEvents.walkingSkeletonApproved'),
        category: 'stage',
      };
    case 'v2.units.fan_in': {
      const section = /^Section (\d+)/.exec(summary)?.[1];
      const merged = /(\d+)\/(\d+) unit/.exec(summary);
      return {
        label: section
          ? uiI18n.t('timelineEvents.sectionSectionComplete', { section })
          : uiI18n.t('timelineEvents.sectionComplete'),
        excerpt: merged
          ? uiI18n.t('timelineEvents.valueOfValueNextUnitsMerged', {
              value: merged[1],
              valueNext: merged[2],
            })
          : null,
        category: 'stage',
      };
    }
  }
  return null;
}

function describeWorkspaceEvent(event: IntentActivityEvent): TimelineContent | null {
  const { type } = event;
  const summary = event.summary ?? '';
  switch (type) {
    case 'v2.workspace.restoring':
      return {
        label: uiI18n.t('timelineEvents.restoringWorkspace'),
        category: 'stage',
        groupKey: 'resume',
      };
    case 'v2.workspace.initializing': {
      const repos = /(\d+) repo/.exec(summary)?.[1];
      return {
        label: repos
          ? uiI18n.t('timelineEvents.preparingWorkspaceValue', {
              value: uiI18n.t('quantities.repository', { count: Number(repos) }),
            })
          : uiI18n.t('timelineEvents.preparingWorkspace'),
        category: 'workspace',
        groupKey: 'workspace',
        runLevel: !event.stageInstanceId,
      };
    }
    case 'v2.workspace.initialized':
      return {
        label: uiI18n.t('timelineEvents.workspaceReady'),
        category: 'workspace',
        groupKey: 'workspace',
        runLevel: !event.stageInstanceId,
      };
    case 'v2.workspace.restored':
      return {
        label: uiI18n.t('timelineEvents.workspaceRestored'),
        category: 'workspace',
        groupKey: 'resume',
      };
  }
  return null;
}

// What a native run records beside the events it shares with a platform run.
// The summaries are the backend's: which methodology was installed, at which
// version and commit, why the run needs a member, and who resumed it. They are
// shown as they are, so this names no methodology.
function describeNativeEvent(event: IntentActivityEvent): TimelineContent | null {
  const excerpt = boundedExcerpt(event.summary) || null;
  switch (event.type) {
    case 'v2.native.installed':
      return {
        label: uiI18n.t('timelineEvents.methodologyInstalled'),
        excerpt,
        category: 'workspace',
        runLevel: true,
      };
    case 'v2.native.attention':
      return {
        label: uiI18n.t('timelineEvents.theRunNeedsAttention'),
        excerpt,
        category: 'question',
        runLevel: true,
      };
    case 'v2.native.resumed': {
      // The summary is the whole line ("Run resumed by Ada Lovelace"), as it
      // is for a cancelled run: nothing is left to say below it.
      const summary = event.summary ?? '';
      return {
        label: isCleanSummary(summary) ? summary : uiI18n.t('timelineEvents.runResumed'),
        category: 'run',
        runLevel: true,
      };
    }
  }
  return null;
}

function describeOtherEvent(event: IntentActivityEvent, ctx: TimelineContext): TimelineContent {
  const { type } = event;
  const summary = event.summary ?? '';
  if (type in AGENT_NOTE_TYPES) {
    return {
      label: AGENT_NOTE_TYPES[type],
      excerpt: boundedExcerpt(summary) || null,
      category: 'note',
    };
  }
  const tone = timelineTone(event);
  const category: TimelineCategory =
    tone === 'error' ? 'error' : type.startsWith('v2.gate.') ? 'question' : 'other';
  const readable = personalized(event, summary, ctx);
  if (isCleanSummary(readable)) return { label: pluralizeCounts(readable), category };
  return {
    label: humanizeType(type),
    excerpt: readable ? sanitizedExcerpt(readable) : null,
    category,
  };
}

function describeCore(
  event: IntentActivityEvent,
  ctx: TimelineContext,
): Omit<TimelineEventDescription, 'technical' | 'tone'> {
  const stageId =
    stageIdFromSummary(event.summary) ??
    (event.type === 'v2.stage.failed'
      ? (describeFailure(undefined, event.summary ?? '').stageId ?? null)
      : null);
  const content =
    describeStageEvent(event, ctx, stageId) ??
    describeRunEvent(event, ctx) ??
    describeQuestionEvent(event, ctx) ??
    describeArtifactEvent(event, ctx) ??
    describeSensorEvent(event) ??
    describeReviewEvent(event, ctx) ??
    describeConflictEvent(event, ctx) ??
    describeDeliveryEvent(event, ctx) ??
    describePullRequestEvent(event) ??
    describeUnitLifecycleEvent(event, ctx) ??
    describeUnitPlanEvent(event, ctx) ??
    describeWorkspaceEvent(event) ??
    describeNativeEvent(event) ??
    describeOtherEvent(event, ctx);
  return { excerpt: null, groupKey: null, runLevel: false, stageId, ...content };
}

function skippedRepo(summary: string | null | undefined): string | null {
  return /^No PR for (?:[\w.-]+\/)?([\w.-]+):/.exec(summary ?? '')?.[1] ?? null;
}

export function describeTimelineEvent(
  event: IntentActivityEvent,
  ctx: TimelineContext,
): TimelineEventDescription {
  const core = describeCore(event, ctx);
  const tone = core.category === 'error' ? 'error' : timelineTone(event);
  const neverGroup =
    event.type !== 'v2.pr.skipped' &&
    NEVER_GROUP_FAMILIES.some((family) => event.type.startsWith(family));
  const groupKey = neverGroup || core.category === 'error' ? null : core.groupKey;
  return { ...core, tone, groupKey, technical: technicalItems(event) };
}

interface PendingEntry {
  described: TimelineEventDescription[];
  events: IntentActivityEvent[];
}

function listOf(items: string[]): string {
  const shown = items.slice(0, 3).join(', ');
  return items.length > 3
    ? uiI18n.t('timelineEvents.shownAndValueMore', { shown, value: items.length - 3 })
    : shown;
}

function groupedLabel(
  groupKey: string,
  described: TimelineEventDescription[],
  events: IntentActivityEvent[],
): { label: string; excerpt: string | null } {
  const n = events.length;
  const last = described[described.length - 1];
  switch (groupKey) {
    case 'documents-created':
      return {
        label: uiI18n.t('timelineEvents.nDocumentsCreated', { n }),
        excerpt: listOf(described.map((d) => d.label.replace(/^Document created:\s*/, ''))),
      };
    case 'documents-updated':
      return {
        label: uiI18n.t('timelineEvents.nDocumentsUpdated', { n }),
        excerpt: listOf(described.map((d) => d.label.replace(/^Document \w+:\s*/, ''))),
      };
    case 'graph':
      return {
        label: uiI18n.t('timelineEvents.knowledgeGraphUpdatedNTimes', { n }),
        excerpt: null,
      };
    case 'advisory-sensor':
      return {
        label: uiI18n.t('timelineEvents.nAdvisoryChecksFlagged', { n }),
        excerpt: listOf([
          ...new Set(described.map((d) => d.label.replace(/^Advisory check flagged:\s*/, ''))),
        ]),
      };
    case 'stage-reset':
      return {
        label: uiI18n.t('timelineEvents.nStagesResetForRetry', { n }),
        excerpt: listOf(
          described.map((d) => d.label.replace(/^Stage (.*) reset for retry$/, '$1')),
        ),
      };
    case 'review-running':
      return {
        label: uiI18n.t('timelineEvents.reviewInProgressValue', {
          value: uiI18n.t('quantities.round', { count: n }),
        }),
        excerpt: null,
      };
    case 'pr-skipped': {
      const repos = [...new Set(events.map((e) => skippedRepo(e.summary)).filter(Boolean))];
      const noChanges = events.every((e) => /no changes/i.test(e.summary ?? ''));
      const what = repos.length
        ? uiI18n.t('quantities.repository', { count: repos.length })
        : uiI18n.t('quantities.pullRequest', { count: n });
      return {
        label: noChanges
          ? uiI18n.t('timelineEvents.whatSkippedNoChanges', { what })
          : uiI18n.t('timelineEvents.skippedItem', { what }),
        excerpt: repos.length ? (repos as string[]).join(', ') : null,
      };
    }
    default:
      return { label: last.label, excerpt: last.excerpt };
  }
}

function flush(pending: PendingEntry, groupKey: string | null): TimelineEntry {
  const { described, events } = pending;
  const last = events[events.length - 1];
  const lastDescribed = described[described.length - 1];
  if (events.length === 1 || !groupKey) {
    return {
      key: last.eventId,
      label: lastDescribed.label,
      excerpt: lastDescribed.excerpt,
      tone: lastDescribed.tone,
      category: lastDescribed.category,
      timestamp: last.timestamp,
      events,
      grouped: false,
      technical: lastDescribed.technical,
    };
  }
  const { label, excerpt } = groupedLabel(groupKey, described, events);
  const technical: TimelineTechnicalItem[] = [
    { label: uiI18n.t('timelineEvents.events'), value: String(events.length) },
    {
      label: uiI18n.t('timelineEvents.eventTypes'),
      value: [...new Set(events.map((e) => e.type))].join(', '),
    },
    {
      label: uiI18n.t('timelineEvents.eventIds'),
      value: events.map((e) => e.eventId).join(', '),
      copy: true,
    },
    {
      label: uiI18n.t('timelineEvents.summaries'),
      value: events.map((e) => e.summary ?? '').join('\n'),
      copy: true,
    },
    { label: uiI18n.t('notificationsTab.from'), value: formatAbsolute(events[0].timestamp) },
    { label: uiI18n.t('timelineEvents.to'), value: formatAbsolute(last.timestamp) },
  ];
  return {
    key: `${events[0].eventId}+${events.length}`,
    label,
    excerpt,
    tone: lastDescribed.tone,
    category: lastDescribed.category,
    timestamp: last.timestamp,
    events,
    grouped: true,
    technical,
  };
}

function matchesFilter(entry: TimelineEntry, filter: TimelineFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'questions') return entry.category === 'question';
  if (filter === 'documents') return entry.category === 'document';
  return entry.category === 'error';
}

function countEntries(entries: TimelineEntry[]): TimelineGroup['counts'] {
  return {
    questions: entries.filter((e) => matchesFilter(e, 'questions')).length,
    documents: entries.filter((e) => matchesFilter(e, 'documents')).length,
    errors: entries.filter((e) => matchesFilter(e, 'errors')).length,
  };
}

interface Bucket {
  key: string;
  kind: TimelineGroup['kind'];
  stageInstanceId: string | null;
  unitSlug: string | null;
  stageIdHint: string | null;
}

function bucketFor(
  event: IntentActivityEvent,
  described: TimelineEventDescription,
  lastInstanceByStageId: Map<string, string>,
  ctx: TimelineContext,
): Bucket {
  const nameable = (instance: string, hint: string | null) => {
    const resolved = ctx.stageNameOf(instance);
    return Boolean((resolved && resolved !== instance) || hint);
  };
  const row = event.stageInstanceId
    ? ctx.stages?.find((s) => s.stageInstanceId === event.stageInstanceId)
    : undefined;
  if (
    !described.runLevel &&
    event.stageInstanceId &&
    nameable(event.stageInstanceId, row?.stageId ?? described.stageId)
  ) {
    return {
      key: `stage:${event.stageInstanceId}`,
      kind: 'stage',
      stageInstanceId: event.stageInstanceId,
      unitSlug: row?.unitSlug ?? event.unitSlug ?? null,
      stageIdHint: row?.stageId ?? described.stageId,
    };
  }
  if (!described.runLevel && described.stageId) {
    const instance = lastInstanceByStageId.get(described.stageId);
    if (instance) {
      const instanceRow = ctx.stages?.find((s) => s.stageInstanceId === instance);
      return {
        key: `stage:${instance}`,
        kind: 'stage',
        stageInstanceId: instance,
        unitSlug: instanceRow?.unitSlug ?? null,
        stageIdHint: described.stageId,
      };
    }
  }
  if (!described.runLevel && event.unitSlug) {
    return {
      key: `unit:${event.unitSlug}`,
      kind: 'unit',
      stageInstanceId: null,
      unitSlug: event.unitSlug,
      stageIdHint: null,
    };
  }
  return { key: 'run', kind: 'run', stageInstanceId: null, unitSlug: null, stageIdHint: null };
}

function groupTitle(bucket: Bucket, ctx: TimelineContext): string {
  if (bucket.kind === 'run') return uiI18n.t('stageEditor.run');
  if (bucket.kind === 'unit')
    return uiI18n.t('timelineEvents.unitValue', { value: unitName(ctx, bucket.unitSlug ?? '') });
  const id = bucket.stageInstanceId as string;
  const resolved = ctx.stageNameOf(id);
  if (resolved && resolved !== id) return displayStageName(resolved);
  return bucket.stageIdHint
    ? displayStageName(bucket.stageIdHint)
    : uiI18n.t('timelineEvents.unnamedStage');
}

const RUN_RESET_TYPES = new Set(['v2.execution.rewound', 'v2.execution.recomposed']);

interface Span {
  group: TimelineGroup;
  /** Positions of the group's first and last events in chronological order. */
  first: number;
  last: number;
}

/**
 * A stage seen again folds back into its group when only run-level work or
 * other unit lanes happened in between; when it was reset, re-run under a new
 * instance or ran again after another stage, it is a numbered attempt.
 */
function foldRepeatedStages(
  spans: Span[],
  resets: { run: number[]; byInstance: Map<string, number[]> },
): TimelineGroup[] {
  const out: Span[] = [];
  const lastByStage = new Map<string, Span>();
  for (const span of spans) {
    const { group } = span;
    if (group.kind !== 'stage') {
      out.push(span);
      continue;
    }
    const stageKey = `${group.name}|${group.unitSlug ?? ''}`;
    const prev = lastByStage.get(stageKey);
    if (!prev) {
      out.push(span);
      lastByStage.set(stageKey, span);
      continue;
    }
    const between = (at: number) => at > prev.last && at < span.first;
    const reset =
      resets.run.some(between) ||
      (resets.byInstance.get(group.stageInstanceId ?? '') ?? []).some(between);
    const otherStage = out
      .slice(out.indexOf(prev) + 1)
      .some((s) => s.group.kind === 'stage' && (s.group.unitSlug ?? '') === (group.unitSlug ?? ''));
    if (!reset && !otherStage && prev.group.stageInstanceId === group.stageInstanceId) {
      const entries = [...group.entries, ...prev.group.entries];
      const merged: Span = {
        group: {
          ...prev.group,
          entries,
          latestTimestamp: group.latestTimestamp,
          counts: countEntries(entries),
        },
        first: prev.first,
        last: span.last,
      };
      out.splice(out.indexOf(prev), 1);
      out.push(merged);
      lastByStage.set(stageKey, merged);
      continue;
    }
    const attempt = prev.group.attempt + 1;
    const numbered: Span = {
      ...span,
      group: {
        ...group,
        attempt,
        title: uiI18n.t('timelineEvents.nameAttemptAttempt', { name: group.name, attempt }),
      },
    };
    out.push(numbered);
    lastByStage.set(stageKey, numbered);
  }
  return out.map((s) => s.group);
}

const isSkippedPullRequest = (entry: TimelineEntry) =>
  entry.events.every((e) => e.type === 'v2.pr.skipped');

/**
 * Delivery interleaves "skipped" with "opened" per repository; all skipped
 * repositories of one group read as a single line at the latest one's place.
 */
function foldSkippedPullRequests(entries: TimelineEntry[]): TimelineEntry[] {
  const skipped = entries.filter(isSkippedPullRequest);
  if (skipped.length < 2) return entries;
  const events = skipped.flatMap((entry) => entry.events);
  const folded = flush({ events, described: events.map(() => skippedDescription) }, 'pr-skipped');
  const lastIndex = entries.lastIndexOf(skipped[skipped.length - 1]);
  return entries.flatMap((entry, index) =>
    index === lastIndex ? [folded] : isSkippedPullRequest(entry) ? [] : [entry],
  );
}

const skippedDescription: TimelineEventDescription = {
  get label() {
    return uiI18n.t('timelineEvents.pullRequestSkipped');
  },
  excerpt: null,
  tone: 'waiting',
  category: 'delivery',
  groupKey: 'pr-skipped',
  runLevel: false,
  stageId: null,
  technical: [],
};

/**
 * A failed stage the run never recorded a row for is named by the run failure
 * that follows it ("stage_failed: reverse-engineering: …").
 */
function namesFromRunFailures(
  ordered: readonly IntentActivityEvent[],
  ctx: TimelineContext,
): Map<string, string> {
  const names = new Map<string, string>();
  ordered.forEach((event, index) => {
    const instance = event.stageInstanceId;
    if (event.type !== 'v2.stage.failed' || !instance) return;
    const resolved = ctx.stageNameOf(instance);
    if (
      (resolved && resolved !== instance) ||
      ctx.stages?.some((r) => r.stageInstanceId === instance && r.stageId)
    )
      return;
    const runFailure = ordered
      .slice(index + 1)
      .find((later) => later.type === 'v2.execution.failed');
    const stageId = runFailure ? describeFailure(undefined, runFailure.summary).stageId : undefined;
    if (stageId) names.set(instance, stageId);
  });
  return names;
}

export function buildTimeline(
  events: readonly IntentActivityEvent[],
  baseCtx: TimelineContext,
): TimelineGroup[] {
  const ordered = [...events].toSorted((a, b) => a.timestamp.localeCompare(b.timestamp));
  const inferred = namesFromRunFailures(ordered, baseCtx);
  const ctx: TimelineContext = inferred.size
    ? { ...baseCtx, stageNameOf: (key) => inferred.get(key) ?? baseCtx.stageNameOf(key) }
    : baseCtx;
  const stageIdOf = new Map<string, string>();
  for (const row of ctx.stages ?? []) {
    if (row.stageInstanceId && row.stageId) stageIdOf.set(row.stageInstanceId, row.stageId);
  }
  const lastInstanceByStageId = new Map<string, string>();

  const spans: Span[] = [];
  const resets = { run: [] as number[], byInstance: new Map<string, number[]>() };
  let current: {
    bucket: Bucket;
    entries: TimelineEntry[];
    pending: PendingEntry | null;
    pendingKey: string | null;
    first: number;
    last: number;
  } | null = null;

  const flushPending = () => {
    if (current?.pending) {
      current.entries.push(flush(current.pending, current.pendingKey));
      current.pending = null;
      current.pendingKey = null;
    }
  };
  const closeGroup = () => {
    if (!current) return;
    flushPending();
    const entries = foldSkippedPullRequests(current.entries).toReversed();
    spans.push({
      group: {
        key: `${current.bucket.key}:${current.entries[0]?.events[0]?.eventId ?? spans.length}`,
        kind: current.bucket.kind,
        title: groupTitle(current.bucket, ctx),
        name: groupTitle(current.bucket, ctx),
        unitSlug: current.bucket.kind === 'stage' ? current.bucket.unitSlug : null,
        unitName:
          current.bucket.kind === 'stage' && current.bucket.unitSlug
            ? unitName(ctx, current.bucket.unitSlug)
            : null,
        stageInstanceId: current.bucket.stageInstanceId,
        attempt: 1,
        latestTimestamp: entries[0]?.timestamp ?? '',
        entries,
        counts: countEntries(entries),
      },
      first: current.first,
      last: current.last,
    });
    current = null;
  };

  for (const [position, event] of ordered.entries()) {
    if (RUN_RESET_TYPES.has(event.type)) resets.run.push(position);
    if (event.type === 'v2.stage.reset' && event.stageInstanceId) {
      const list = resets.byInstance.get(event.stageInstanceId) ?? [];
      list.push(position);
      resets.byInstance.set(event.stageInstanceId, list);
    }
    if (event.stageInstanceId) {
      const stageId = stageIdOf.get(event.stageInstanceId) ?? stageIdFromSummary(event.summary);
      if (stageId) lastInstanceByStageId.set(stageId, event.stageInstanceId);
    }
    const described = describeTimelineEvent(event, ctx);
    const bucket = bucketFor(event, described, lastInstanceByStageId, ctx);
    if (!current || current.bucket.key !== bucket.key) {
      closeGroup();
      current = {
        bucket,
        entries: [],
        pending: null,
        pendingKey: null,
        first: position,
        last: position,
      };
    }
    current.last = position;
    if (described.groupKey && current.pending && current.pendingKey === described.groupKey) {
      current.pending.described.push(described);
      current.pending.events.push(event);
      continue;
    }
    flushPending();
    current.pending = { described: [described], events: [event] };
    current.pendingKey = described.groupKey;
  }
  closeGroup();
  return foldRepeatedStages(spans, resets).toReversed();
}

export function filterTimeline(groups: TimelineGroup[], filter: TimelineFilter): TimelineGroup[] {
  if (filter === 'all') return groups;
  return groups
    .flatMap((group) => {
      const entries = group.entries.filter((entry) => matchesFilter(entry, filter));
      if (!entries.length) return [];
      return [
        { ...group, entries, latestTimestamp: entries[0].timestamp, counts: countEntries(entries) },
      ];
    })
    .toSorted((a, b) => b.latestTimestamp.localeCompare(a.latestTimestamp));
}

export function countTimeline(groups: TimelineGroup[]): TimelineGroup['counts'] & { all: number } {
  const all = groups.reduce((sum, g) => sum + g.entries.length, 0);
  return groups.reduce(
    (acc, g) => ({
      all: acc.all,
      questions: acc.questions + g.counts.questions,
      documents: acc.documents + g.counts.documents,
      errors: acc.errors + g.counts.errors,
    }),
    { all, questions: 0, documents: 0, errors: 0 },
  );
}
