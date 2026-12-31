import { uiI18n } from '@/lib/i18n';
// The single status registry: every status word, tone, icon and help sentence
// the UI shows comes from here, so one backend value reads the same on every
// surface (sidebar, Spaces, Space, Overview, Work, Observability, settings).
//
// Pure functions; clocks are injected (`now`) and `Date.now()` only appears
// as a default parameter. The hooks (`useIntentStatus`, `useIntentStatusReader`)
// only read the shared query cache so list surfaces derive exactly what the
// intent page does.

import {
  Ban,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleHelp,
  CircleMinus,
  CirclePause,
  CircleSlash,
  CircleX,
  Clock,
  GitMerge,
  GitPullRequestDraft,
  Hourglass,
  LoaderCircle,
  MessageCircleQuestion,
  PencilLine,
  RefreshCw,
  Settings,
  TriangleAlert,
  Undo2,
  Wifi,
  WifiOff,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useRef, useSyncExternalStore } from 'react';
import { notifyManager, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useQueryData } from '@/hooks/useQueryData';
import { qk } from '@/lib/queryKeys';
import type { ConnectionStatus } from '@/services/realtime';
import type {
  Intent,
  IntentGate,
  IntentSensorRun,
  IntentStage,
  IntentStatus,
  StageState,
  UnitState,
} from '@/services/intents';

export type StatusKind = 'intent' | 'stage' | 'gate' | 'unit' | 'connection' | 'config' | 'sensor';

export type StatusTone =
  | 'neutral'
  | 'running'
  | 'waiting'
  | 'success'
  | 'danger'
  | 'warning'
  | 'info';

export interface StatusEntry {
  /** Title-case human label. Never a raw backend value. */
  label: string;
  tone: StatusTone;
  icon: LucideIcon;
  /** One plain sentence explaining the state. */
  help: string;
  /** Work is actively progressing: the only states allowed to animate. */
  live?: boolean;
}

/** `resume_required`: answered, but the run was not woken up (resumeAvailable). */
export type GateStatusKey = IntentGate['status'] | 'resume_required';
/** `TIMED_OUT`: display-only, an agent run that stopped at its time limit. */
export type StageStatusKey = StageState | 'TIMED_OUT';
/** Unit lanes add two display-only states on top of the backend UnitState. */
export type UnitStatusKey = UnitState | 'WAITING_INPUT' | 'NEEDS_RECOVERY';
export type ConfigStatusKey = 'configured' | 'incomplete' | 'error' | 'none' | 'unknown';
export type SensorStatusKey = 'passed' | 'advisory' | 'inconclusive' | 'not_run' | 'blocking';

export interface StatusKeyMap {
  intent: IntentStatus;
  stage: StageStatusKey;
  gate: GateStatusKey;
  unit: UnitStatusKey;
  connection: ConnectionStatus;
  config: ConfigStatusKey;
  sensor: SensorStatusKey;
}

type Registry = { [K in StatusKind]: Record<StatusKeyMap[K], StatusEntry> };

export const STATUS_REGISTRY: Registry = {
  intent: {
    DRAFT: {
      get label() {
        return uiI18n.t('status.draft');
      },
      tone: 'neutral',
      icon: PencilLine,
      get help() {
        return uiI18n.t('status.draftHelp');
      },
    },
    CREATED: {
      get label() {
        return uiI18n.t('status.starting');
      },
      tone: 'info',
      icon: Hourglass,
      get help() {
        return uiI18n.t('status.startingHelp');
      },
    },
    RUNNING: {
      get label() {
        return uiI18n.t('status.running');
      },
      tone: 'running',
      icon: LoaderCircle,
      get help() {
        return uiI18n.t('status.runningHelp');
      },
      live: true,
    },
    WAITING: {
      get label() {
        return uiI18n.t('status.input');
      },
      tone: 'waiting',
      icon: MessageCircleQuestion,
      get help() {
        return uiI18n.t('status.inputHelp');
      },
    },
    SUCCEEDED: {
      get label() {
        return uiI18n.t('work.completed');
      },
      tone: 'success',
      icon: CircleCheck,
      get help() {
        return uiI18n.t('status.completedHelp');
      },
    },
    FAILED: {
      get label() {
        return uiI18n.t('work.failed');
      },
      tone: 'danger',
      icon: CircleX,
      get help() {
        return uiI18n.t('status.failedHelp');
      },
    },
    CANCELLED: {
      get label() {
        return uiI18n.t('work.cancelled');
      },
      tone: 'neutral',
      icon: Ban,
      get help() {
        return uiI18n.t('status.cancelledHelp');
      },
    },
  },
  stage: {
    PENDING: {
      get label() {
        return uiI18n.t('status.notStarted');
      },
      tone: 'neutral',
      icon: CircleDashed,
      get help() {
        return uiI18n.t('status.notStartedHelp');
      },
    },
    RUNNING: {
      get label() {
        return uiI18n.t('status.running');
      },
      tone: 'running',
      icon: LoaderCircle,
      get help() {
        return uiI18n.t('status.stageRunning');
      },
      live: true,
    },
    WAITING_FOR_HUMAN: {
      get label() {
        return uiI18n.t('status.input');
      },
      tone: 'waiting',
      icon: MessageCircleQuestion,
      get help() {
        return uiI18n.t('status.stageInput');
      },
    },
    SUCCEEDED: {
      get label() {
        return uiI18n.t('work.completed');
      },
      tone: 'success',
      icon: CircleCheck,
      get help() {
        return uiI18n.t('status.stageComplete');
      },
    },
    FAILED: {
      get label() {
        return uiI18n.t('work.failed');
      },
      tone: 'danger',
      icon: CircleX,
      get help() {
        return uiI18n.t('status.stageFailed');
      },
    },
    SKIPPED: {
      get label() {
        return uiI18n.t('status.skipped');
      },
      tone: 'neutral',
      icon: CircleSlash,
      get help() {
        return uiI18n.t('status.skippedHelp');
      },
    },
    TIMED_OUT: {
      get label() {
        return uiI18n.t('status.timedOut');
      },
      tone: 'warning',
      icon: Clock,
      get help() {
        return uiI18n.t('status.timedOutHelp');
      },
    },
  },
  gate: {
    pending: {
      get label() {
        return uiI18n.t('status.answer');
      },
      tone: 'waiting',
      icon: MessageCircleQuestion,
      get help() {
        return uiI18n.t('status.answerHelp');
      },
    },
    answered: {
      get label() {
        return uiI18n.t('status.answered');
      },
      tone: 'success',
      icon: CircleCheck,
      get help() {
        return uiI18n.t('status.answeredHelp');
      },
    },
    approved: {
      get label() {
        return uiI18n.t('status.approved');
      },
      tone: 'success',
      icon: CircleCheck,
      get help() {
        return uiI18n.t('status.approvedHelp');
      },
    },
    rejected: {
      get label() {
        return uiI18n.t('status.changes');
      },
      tone: 'warning',
      icon: Undo2,
      get help() {
        return uiI18n.t('status.changesHelp');
      },
    },
    superseded: {
      get label() {
        return uiI18n.t('status.withdrawn');
      },
      tone: 'neutral',
      icon: CircleMinus,
      get help() {
        return uiI18n.t('status.withdrawnHelp');
      },
    },
    resume_required: {
      get label() {
        return uiI18n.t('status.resume');
      },
      tone: 'warning',
      icon: CirclePause,
      get help() {
        return uiI18n.t('status.resumeHelp');
      },
    },
  },
  unit: {
    PENDING: {
      get label() {
        return uiI18n.t('status.pending');
      },
      tone: 'neutral',
      icon: CircleDashed,
      get help() {
        return uiI18n.t('status.pendingHelp');
      },
    },
    READY: {
      get label() {
        return uiI18n.t('status.ready');
      },
      tone: 'info',
      icon: Clock,
      get help() {
        return uiI18n.t('status.readyHelp');
      },
    },
    RUNNING: {
      get label() {
        return uiI18n.t('status.building');
      },
      tone: 'running',
      icon: LoaderCircle,
      get help() {
        return uiI18n.t('status.buildingHelp');
      },
      live: true,
    },
    PR_DRAFT: {
      get label() {
        return uiI18n.t('status.draftReview');
      },
      tone: 'info',
      icon: GitPullRequestDraft,
      get help() {
        return uiI18n.t('status.draftReviewHelp');
      },
    },
    RECONCILING: {
      get label() {
        return uiI18n.t('status.reconciling');
      },
      tone: 'running',
      icon: RefreshCw,
      get help() {
        return uiI18n.t('status.reconcilingHelp');
      },
      live: true,
    },
    PR_READY: {
      get label() {
        return uiI18n.t('status.mergeReady');
      },
      tone: 'info',
      icon: GitMerge,
      get help() {
        return uiI18n.t('status.mergeReadyHelp');
      },
    },
    ADDRESSING_FEEDBACK: {
      get label() {
        return uiI18n.t('status.fixing');
      },
      tone: 'running',
      icon: Wrench,
      get help() {
        return uiI18n.t('status.fixingHelp');
      },
      live: true,
    },
    MERGING: {
      get label() {
        return uiI18n.t('status.merging');
      },
      tone: 'running',
      icon: GitMerge,
      get help() {
        return uiI18n.t('status.mergingHelp');
      },
      live: true,
    },
    MERGED: {
      get label() {
        return uiI18n.t('status.integrated');
      },
      tone: 'success',
      icon: CircleCheck,
      get help() {
        return uiI18n.t('status.integratedHelp');
      },
    },
    FAILED: {
      get label() {
        return uiI18n.t('work.failed');
      },
      tone: 'danger',
      icon: CircleX,
      get help() {
        return uiI18n.t('status.unitError');
      },
    },
    BLOCKED: {
      get label() {
        return uiI18n.t('status.blocked');
      },
      tone: 'warning',
      icon: CircleMinus,
      get help() {
        return uiI18n.t('status.blockedHelp');
      },
    },
    WAITING_INPUT: {
      get label() {
        return uiI18n.t('status.input');
      },
      tone: 'waiting',
      icon: MessageCircleQuestion,
      get help() {
        return uiI18n.t('status.unitInput');
      },
    },
    NEEDS_RECOVERY: {
      get label() {
        return uiI18n.t('status.recovery');
      },
      tone: 'warning',
      icon: TriangleAlert,
      get help() {
        return uiI18n.t('status.recoveryHelp');
      },
    },
  },
  connection: {
    idle: {
      get label() {
        return uiI18n.t('status.off');
      },
      tone: 'neutral',
      icon: WifiOff,
      get help() {
        return uiI18n.t('status.offHelp');
      },
    },
    connecting: {
      get label() {
        return uiI18n.t('status.connecting');
      },
      tone: 'info',
      icon: LoaderCircle,
      get help() {
        return uiI18n.t('status.connectingHelp');
      },
    },
    connected: {
      get label() {
        return uiI18n.t('status.live');
      },
      tone: 'success',
      icon: Wifi,
      get help() {
        return uiI18n.t('status.liveHelp');
      },
    },
    disconnected: {
      get label() {
        return uiI18n.t('status.paused');
      },
      tone: 'warning',
      icon: WifiOff,
      get help() {
        return uiI18n.t('status.pausedHelp');
      },
    },
    error: {
      get label() {
        return uiI18n.t('status.unavailable');
      },
      tone: 'danger',
      icon: WifiOff,
      get help() {
        return uiI18n.t('status.unavailableHelp');
      },
    },
  },
  config: {
    configured: {
      get label() {
        return uiI18n.t('status.configured');
      },
      tone: 'success',
      icon: CircleCheck,
      get help() {
        return uiI18n.t('status.configuredHelp');
      },
    },
    incomplete: {
      get label() {
        return uiI18n.t('status.incomplete');
      },
      tone: 'warning',
      icon: Settings,
      get help() {
        return uiI18n.t('status.incompleteHelp');
      },
    },
    error: {
      get label() {
        return uiI18n.t('status.attention');
      },
      tone: 'danger',
      icon: CircleAlert,
      get help() {
        return uiI18n.t('status.attentionHelp');
      },
    },
    none: {
      get label() {
        return uiI18n.t('status.missing');
      },
      tone: 'neutral',
      icon: CircleDashed,
      get help() {
        return uiI18n.t('status.missingHelp');
      },
    },
    unknown: {
      get label() {
        return uiI18n.t('status.unavailableStatus');
      },
      tone: 'warning',
      icon: CircleHelp,
      get help() {
        return uiI18n.t('status.statusHelp');
      },
    },
  },
  sensor: {
    passed: {
      get label() {
        return uiI18n.t('status.passed');
      },
      tone: 'success',
      icon: CircleCheck,
      get help() {
        return uiI18n.t('status.passedHelp');
      },
    },
    advisory: {
      get label() {
        return uiI18n.t('status.advisory');
      },
      tone: 'neutral',
      icon: CircleAlert,
      get help() {
        return uiI18n.t('status.advisoryHelp');
      },
    },
    inconclusive: {
      get label() {
        return uiI18n.t('status.inconclusive');
      },
      tone: 'neutral',
      icon: CircleHelp,
      get help() {
        return uiI18n.t('status.inconclusiveHelp');
      },
    },
    not_run: {
      get label() {
        return uiI18n.t('status.notRun');
      },
      tone: 'neutral',
      icon: CircleMinus,
      get help() {
        return uiI18n.t('status.notRunHelp');
      },
    },
    blocking: {
      get label() {
        return uiI18n.t('status.blocking');
      },
      tone: 'danger',
      icon: CircleX,
      get help() {
        return uiI18n.t('status.blockingHelp');
      },
    },
  },
};

/** Tone → class names. Token utilities are defined in index.css. */
export const TONE_CLASSES: Record<StatusTone, { pill: string; text: string }> = {
  neutral: { pill: 'bg-muted text-muted-foreground', text: 'text-muted-foreground' },
  running: { pill: 'bg-agent-running/15 text-agent-running-fg', text: 'text-agent-running-fg' },
  waiting: { pill: 'bg-agent-waiting/15 text-agent-waiting-fg', text: 'text-agent-waiting-fg' },
  success: { pill: 'bg-agent-success/15 text-agent-success-fg', text: 'text-agent-success-fg' },
  danger: { pill: 'bg-agent-error/15 text-agent-error-fg', text: 'text-agent-error-fg' },
  warning: { pill: 'bg-warning/15 text-warning-fg', text: 'text-warning-fg' },
  info: { pill: 'bg-agent-idle/15 text-agent-idle-fg', text: 'text-agent-idle-fg' },
};

function humanize(raw: string): string {
  const words = raw.replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : uiI18n.t('common.unknown');
}

/** Registry lookup; an unknown value degrades to a neutral, humanized entry. */
export function getStatus<K extends StatusKind>(kind: K, key: string): StatusEntry {
  const entry = (STATUS_REGISTRY[kind] as Record<string, StatusEntry>)[key];
  if (entry) return entry;
  return {
    label: humanize(key),
    tone: 'neutral',
    icon: CircleHelp,
    get help() {
      return uiI18n.t('status.unknownHelp');
    },
  };
}

// ── Time ─────────────────────────────────────────────────────────────────────

/** A RUNNING/CREATED run with no recorded activity for this long is stalled. */
const STALL_AFTER_MS = 30 * 60 * 1000;
const UNCLAIMED_STALL_AFTER_MS = 2 * 60_000;
// Workspace initialization has a two-hour callback window, plus recovery slack.
const CLAIMED_INIT_STALL_AFTER_MS = 2 * 60 * 60_000 + 10 * 60_000;

type Clock = number | Date;

const toMs = (clock: Clock) => (typeof clock === 'number' ? clock : clock.getTime());

function parseMs(value: string | number | null | undefined): number | null {
  if (value == null) return null;
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** The newest (or oldest) parseable timestamp, as given. */
function pickTimestamp(
  timestamps: readonly (string | null | undefined)[],
  oldest = false,
): string | undefined {
  let best: { ms: number; value: string } | undefined;
  for (const value of timestamps) {
    const ms = parseMs(value);
    if (ms === null || !value) continue;
    if (!best || (oldest ? ms < best.ms : ms > best.ms)) best = { ms, value };
  }
  return best?.value;
}

export const latestActivityAt = (timestamps: readonly (string | null | undefined)[]) =>
  pickTimestamp(timestamps);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const plural = (count: number, unit: 'year' | 'month' | 'day') =>
  uiI18n.t(`counts.${unit}`, { count });

/**
 * Elapsed time as a short phrase: "2 min", "3 h", "108 days". `coarse` rolls
 * 60+ days into months and 365+ days into years ("4 months"). `compact` uses
 * unit abbreviations for dense lists ("108 d", "4 mo", "1 y"). Empty string
 * for a missing or unparseable timestamp.
 */
export function ageLabel(
  since: string | number | null | undefined,
  now: Clock = Date.now(),
  { coarse = false, compact = false }: { coarse?: boolean; compact?: boolean } = {},
): string {
  const start = parseMs(since);
  if (start === null) return '';
  const diff = toMs(now) - start;
  if (diff < MINUTE)
    return compact ? uiI18n.t('status.compactMinute') : uiI18n.t('status.underMinute');
  if (diff < HOUR) return uiI18n.t('status.minutes', { value: Math.floor(diff / MINUTE) });
  if (diff < DAY) return uiI18n.t('status.hours', { value: Math.floor(diff / HOUR) });
  const days = Math.floor(diff / DAY);
  if (coarse && days >= 365) {
    const years = Math.floor(days / 365);
    return compact ? uiI18n.t('status.years', { years }) : plural(years, 'year');
  }
  if (coarse && days >= 60) {
    const months = Math.floor(days / 30);
    return compact ? uiI18n.t('status.months', { months }) : plural(months, 'month');
  }
  return compact ? uiI18n.t('status.days', { days }) : plural(days, 'day');
}

// ── Derivations ──────────────────────────────────────────────────────────────

export interface DerivedIntentStatus {
  key: IntentStatus;
  /** No progress within the running or initialization timeout. Never animate. */
  stalled: boolean;
  /** Stalled: last activity. WAITING: when the oldest open gate opened. */
  since?: string;
}

type GateLike = Pick<IntentGate, 'humanTaskId' | 'status' | 'createdAt'> & {
  updatedAt?: string | null;
};

type StageLike = Pick<IntentStage, 'state'> &
  Partial<Pick<IntentStage, 'parkedAt' | 'startedAt' | 'completedAt' | 'updatedAt'>>;

type IntentLike = Pick<Intent, 'status' | 'updatedAt' | 'createdAt'> & {
  pendingHumanTaskId?: string | null;
  orchestratorStartedAt?: string | null;
};

/**
 * When the wait began: the OLDEST open decision (pending gate or stage parked
 * for a human), whichever one is "current". Every surface that knows the
 * gates shows the same age. Without them the age is unknown — the intent's
 * updatedAt is the newest gate, not the oldest, so a list row would read a
 * different number from the header until the detail arrives.
 * Known-but-empty gates fall back to updatedAt.
 */
function waitingSince(
  intent: IntentLike,
  gates: readonly GateLike[] | undefined,
  stages: readonly StageLike[] | undefined,
): string | undefined {
  if (!gates && !stages) return undefined;
  const starts = [
    ...(gates ?? []).filter((g) => g.status === 'pending').map((g) => g.createdAt ?? g.updatedAt),
    ...(stages ?? [])
      .filter((s) => s.state === 'WAITING_FOR_HUMAN')
      .map((s) => s.parkedAt ?? s.updatedAt),
  ];
  return pickTimestamp(starts, true) ?? intent.updatedAt ?? undefined;
}

/**
 * The status to display for an intent. `lastActivityAt` is the newest event,
 * stage or output timestamp the caller knows (see `latestActivityAt`); without
 * it the intent's own updatedAt/createdAt is used. Pass `gates`/`stages` when
 * known so a WAITING intent reports its oldest open decision.
 */
export function deriveIntentStatus(
  intent: IntentLike,
  {
    now = Date.now(),
    lastActivityAt,
    gates,
    stages,
  }: {
    now?: Clock;
    lastActivityAt?: string | null;
    gates?: readonly GateLike[];
    stages?: readonly StageLike[];
  } = {},
): DerivedIntentStatus {
  const key = intent.status;
  if (key === 'CREATED') {
    const last = intent.updatedAt ?? intent.createdAt;
    const threshold = intent.orchestratorStartedAt
      ? CLAIMED_INIT_STALL_AFTER_MS
      : UNCLAIMED_STALL_AFTER_MS;
    return last && toMs(now) - Date.parse(last) > threshold
      ? { key, stalled: true, since: last }
      : { key, stalled: false };
  }
  if (key === 'RUNNING') {
    const last = latestActivityAt([lastActivityAt, intent.updatedAt, intent.createdAt]);
    if (last && toMs(now) - Date.parse(last) > STALL_AFTER_MS) {
      return { key, stalled: true, since: last };
    }
    return { key, stalled: false };
  }
  if (key === 'WAITING') {
    const since = waitingSince(intent, gates, stages);
    return since ? { key, stalled: false, since } : { key, stalled: false };
  }
  return { key, stalled: false };
}

export interface DetailLike {
  intent: IntentLike;
  gates?: readonly GateLike[] | null;
  stages?: readonly StageLike[] | null;
  events?: readonly { timestamp?: string | null }[] | null;
}

/**
 * The status derived from a full intent detail — what the intent page header
 * shows. Activity is the newest of the intent, its events and its stages.
 */
export function statusFromDetail(
  detail: DetailLike,
  { now = Date.now(), lastActivityAt }: { now?: Clock; lastActivityAt?: string | null } = {},
): DerivedIntentStatus {
  const stamps = [lastActivityAt, detail.intent.updatedAt];
  for (const event of detail.events ?? []) stamps.push(event.timestamp);
  for (const stage of detail.stages ?? []) {
    stamps.push(stage.startedAt, stage.completedAt, stage.updatedAt);
  }
  return deriveIntentStatus(detail.intent, {
    now,
    lastActivityAt: latestActivityAt(stamps),
    gates: detail.gates ?? undefined,
    stages: detail.stages ?? undefined,
  });
}

const TERMINAL_INTENT_STATUSES: ReadonlySet<string> = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED']);

/** Statuses that ended: their age is a point in time ("ago"), never a duration. */
const TERMINAL_STATUSES: Partial<Record<StatusKind, ReadonlySet<string>>> = {
  intent: TERMINAL_INTENT_STATUSES,
  stage: new Set<StageState>(['SUCCEEDED', 'FAILED', 'SKIPPED']),
  gate: new Set<GateStatusKey>(['answered', 'approved', 'rejected', 'superseded']),
  unit: new Set<UnitStatusKey>(['MERGED', 'FAILED']),
};

export function isTerminalIntentStatus(status: string | null | undefined): boolean {
  return Boolean(status) && TERMINAL_INTENT_STATUSES.has(status!);
}

const FINISHED_INTENT_STATUSES: ReadonlySet<string> = new Set(['SUCCEEDED', 'CANCELLED']);

/**
 * Open work: an intent that still moves or waits, or that failed and awaits a
 * retry or rewind. Only a succeeded or cancelled intent is finished. The one
 * rule behind the lists of a space's open intents (sidebar, dashboard cards).
 */
export function isOpenIntentStatus(status: string | null | undefined): boolean {
  return !status || !FINISHED_INTENT_STATUSES.has(status);
}

/**
 * The pill text for a derived intent status. Open states carry a duration:
 * "Waiting for input · 108 days", "Stalled · no activity for 4 months";
 * compact (dense lists) "Waiting · 108 d", "Stalled · 4 mo". Ended states
 * carry a point in time: "Failed 59 days ago", compact "Failed 59 d ago".
 */
export function intentStatusLabel(
  derived: Pick<DerivedIntentStatus, 'key' | 'stalled' | 'since'>,
  { now = Date.now(), compact = false }: { now?: Clock; compact?: boolean } = {},
): string {
  return statusLabel('intent', derived.key, {
    since: derived.since,
    stalled: derived.stalled,
    now,
    compact,
  });
}

const COMPACT_WAITING = new Set([
  'intent:WAITING',
  'stage:WAITING_FOR_HUMAN',
  'unit:WAITING_INPUT',
]);

/** Pill text for any status kind; see `intentStatusLabel`. */
export function statusLabel<K extends StatusKind>(
  kind: K,
  status: string,
  {
    since,
    stalled = false,
    now = Date.now(),
    compact = false,
  }: { since?: string | null; stalled?: boolean; now?: Clock; compact?: boolean } = {},
): string {
  const age = since ? ageLabel(since, now, { coarse: stalled, compact }) : '';
  if (stalled) {
    const stalledLabel = uiI18n.t('work.stalled');
    if (!age) return stalledLabel;
    return compact
      ? `${stalledLabel} · ${age}`
      : uiI18n.t('status.inactive', { label: stalledLabel, age });
  }
  const label =
    compact && COMPACT_WAITING.has(`${kind}:${status}`)
      ? uiI18n.t('status.waiting')
      : getStatus(kind, status).label;
  if (!age) return label;
  return TERMINAL_STATUSES[kind]?.has(status)
    ? uiI18n.t('status.ago', { label, age })
    : `${label} · ${age}`;
}

/**
 * Sensor verdict → display key. Only a held (blocking) verdict is red; an
 * advisory miss stays neutral.
 */
export function deriveSensorStatus(
  run: Pick<IntentSensorRun, 'result' | 'severity' | 'held'>,
): SensorStatusKey {
  if (run.held) return 'blocking';
  switch (run.result) {
    case 'PASS':
      return 'passed';
    case 'FAIL':
      return 'advisory';
    case 'INCONCLUSIVE':
      return 'inconclusive';
    default:
      return 'not_run';
  }
}

// ── One status per intent, on every surface ──────────────────────────────────

type IntentSummaryLike = IntentLike & {
  id?: string;
  resumeRequired?: Intent['resumeRequired'] | boolean;
};

/** A detail older than the summary is ignored: the summary is the newer truth. */
function isCurrentDetail(
  intent: IntentSummaryLike,
  detail: DetailLike | null | undefined,
): detail is DetailLike {
  return (
    Boolean(detail?.intent) &&
    (parseMs(detail!.intent.updatedAt) ?? 0) >= (parseMs(intent.updatedAt) ?? 0)
  );
}

const WATCHED: ReadonlySet<IntentStatus> = new Set(['WAITING', 'RUNNING', 'CREATED']);

/**
 * The status every surface shows for an intent: exactly what the intent header
 * shows when the shared `qk.intentDetail` entry is cached (peeked: this never
 * fetches and never keeps the entry from being evicted), else the summary.
 * Only active intents are watched: a terminal status reads the same from the
 * summary.
 */
export function useIntentStatus(
  projectId: string | null | undefined,
  intent: IntentSummaryLike | null | undefined,
  {
    now,
    fallback,
  }: {
    now?: Clock;
    /** What the caller derived without the detail (e.g. with extra activity evidence). */
    fallback?: DerivedIntentStatus;
  } = {},
): DerivedIntentStatus {
  const detailKey =
    projectId && intent?.id && WATCHED.has(intent.status)
      ? qk.intentDetail(projectId, intent.id)
      : null;
  const detail = useQueryData<DetailLike>(detailKey);
  if (!intent) return fallback ?? { key: 'DRAFT', stalled: false };
  return resolveIntentStatus(intent, detail, { now, fallback }).status;
}

export interface ResolvedIntentStatus<T extends IntentSummaryLike = IntentSummaryLike> {
  status: DerivedIntentStatus;
  /** The intent the status was read from: the summary, updated by the current cached detail. */
  intent: T;
}

function resolveIntentStatus<T extends IntentSummaryLike>(
  intent: T,
  detail: DetailLike | null | undefined,
  { now, fallback }: { now?: Clock; fallback?: DerivedIntentStatus },
): ResolvedIntentStatus<T> {
  if (isCurrentDetail(intent, detail)) {
    // A current detail is the newer copy of the same intent.
    return {
      status: statusFromDetail(detail, { now }),
      intent: { ...intent, ...detail.intent } as T,
    };
  }
  return { status: fallback ?? deriveIntentStatus(intent, { now }), intent };
}

const isIntentDetailKey = (key: readonly unknown[]) => key[0] === 'intent' && key[3] === 'detail';

/**
 * `useIntentStatus` for a whole list: a reader returning what each intent's
 * pill shows (and the intent it was read from), re-rendering the caller when
 * any cached intent detail changes. For filters and counts that must agree
 * with the pills.
 */
export function useIntentStatusReader(): <T extends IntentSummaryLike>(
  projectId: string,
  intent: T,
  options?: { now?: Clock },
) => ResolvedIntentStatus<T> {
  const client = useQueryClient();
  const version = useRef(0);
  const subscribe = useCallback(
    (notify: () => void) =>
      client.getQueryCache().subscribe(
        // The cache notifies synchronously, also while another component
        // renders; batchCalls defers the update like TanStack's own hooks.
        notifyManager.batchCalls(({ query }: { query: { queryKey: QueryKey } }): void => {
          if (!isIntentDetailKey(query.queryKey)) return;
          version.current += 1;
          notify();
        }),
      ),
    [client],
  );
  const current = useSyncExternalStore(subscribe, () => version.current);
  return useCallback(
    <T extends IntentSummaryLike>(projectId: string, intent: T, { now }: { now?: Clock } = {}) => {
      void current;
      const detail =
        intent.id && WATCHED.has(intent.status)
          ? client.getQueryData<DetailLike>(qk.intentDetail(projectId, intent.id))
          : undefined;
      return resolveIntentStatus(intent, detail, { now });
    },
    [client, current],
  );
}
