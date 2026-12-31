import { uiI18n } from '@/lib/i18n';
import type {
  AgentAuthAction,
  AgentAuthImpactReview,
  AgentAuthModeView,
  AgentCredentialSource,
} from '@/services/agents';
import { ApiError } from '@/services/api';
import { agentAuthProviderUi } from './registry';
import { summarizeConfiguration } from './summary';

// Plain-language reading of a server impact review. The server classifies each
// piece of work it found (see lambda/shared/agent-auth-changes.js); the browser
// only decides what to say and whether a person has to confirm.

const NEXT_START = 'next-start';
const CONTINUES = 'continues';

type ImpactItem = AgentAuthImpactReview['items'][number];
type Message = { key: string; text: string; action?: string };

// Inventory records that are setup, not work. Every other type, including ones
// a newer server adds, is read as work that already started.
const KIND_BY_TYPE: Record<string, 'connection' | 'environment'> = {
  AgentConnectionHead: 'connection',
  EnvironmentRevision: 'environment',
};
type Kind = 'work' | 'connection' | 'environment' | 'summary';
const kindOf = (item: ImpactItem): Kind => KIND_BY_TYPE[item.type] ?? 'work';

const counted = (kind: Kind, count: number) =>
  uiI18n.t(
    (
      {
        work: 'quantities.impactWork',
        connection: 'quantities.impactConnection',
        environment: 'quantities.impactEnvironment',
        summary: 'quantities.impactSummary',
      } as const
    )[kind],
    { count },
  );
const cannotTell = (key: string, kind: Kind, count: number): Message => ({
  key,
  text: uiI18n.t('impact.weCouldNotTellHowThisChange', { value: counted(kind, count) }),
  action: uiI18n.t('impact.continueOnlyIfYouAreSureThis'),
});

// One plain sentence, and what to do, per kind of record and server outcome.
const warningFor = (kind: Kind, outcome: string, count: number): Message => {
  const key = `${kind}:${outcome}`;
  const it = uiI18n.t('quantities.pronoun', { count });
  const finishes = uiI18n.t('quantities.finishes', { count });
  if (kind === 'connection')
    return outcome === 'repair'
      ? {
          key,
          text: uiI18n.t('quantities.reconnect', { count, items: counted(kind, count) }),
          action: uiI18n.t('impact.agentsThatUseItCannotStartUntil', { it }),
        }
      : cannotTell(key, kind, count);
  if (kind === 'environment')
    return outcome === 'unknown'
      ? {
          key,
          text: uiI18n.t('quantities.support', { count, items: counted(kind, count) }),
          action: uiI18n.t('impact.anAdministratorShouldPublishAndVerifyA'),
        }
      : cannotTell(key, kind, count);
  switch (outcome) {
    case 'loses-access':
      return {
        key,
        text: uiI18n.t('quantities.access', { count, items: counted(kind, count) }),
        action: uiI18n.t('impact.toAvoidThisKeepTheCurrentKey', { finishes }),
      };
    case 'repair':
      return {
        key,
        text: uiI18n.t('quantities.repair', { count, items: counted(kind, count) }),
        action: uiI18n.t('impact.aPlatformAdministratorNeedsToReconnectIt'),
      };
    case 'unknown':
      return {
        key,
        text: uiI18n.t('impact.weCouldNotCheckWhetherValueWill', { value: counted(kind, count) }),
        action: uiI18n.t('impact.ifItMightStillBeRunningWait', { it, finishes }),
      };
    default:
      return cannotTell(key, kind, count);
  }
};

/**
 * The one reading of a review that decides both what the confirmation says and
 * whether a key save needs one. Setup records (shared connections, runtime
 * environments) that keep working are not started work; every other outcome
 * except next-start, recognised or not, is.
 */
export const summarizeImpact = (review: AgentAuthImpactReview) => {
  const groups = new Map<string, { kind: Kind; outcome: string; count: number }>();
  const add = (kind: Kind, outcome: string, count: number) => {
    const key = `${kind}:${outcome}`;
    const group = groups.get(key) ?? { kind, outcome, count: 0 };
    group.count += count;
    groups.set(key, group);
  };
  for (const item of review.items)
    if (item.outcome !== NEXT_START) add(kindOf(item), item.outcome, 1);
  // Counts the items do not explain stay conservative.
  for (const [outcome, count] of Object.entries(review.counts)) {
    const listed = review.items.filter((item) => item.outcome === outcome).length;
    if (outcome !== NEXT_START && count > listed) add('summary', outcome, count - listed);
  }
  const warnings: Message[] = [];
  const notes: Message[] = [];
  const warned = new Set<Kind>();
  for (const { kind, outcome, count } of groups.values()) {
    if (outcome !== CONTINUES) {
      warnings.push(warningFor(kind, outcome, count));
      warned.add(kind);
    } else if (kind === 'work' || kind === 'summary')
      notes.push({
        key: `${kind}:${outcome}`,
        text: uiI18n.t('quantities.continue', { count, items: counted(kind, count) }),
      });
  }
  // Name only what the warnings are about: started work, records of unknown kind,
  // or shared setup (connections, published environments) alone.
  const heading = warned.has('work')
    ? uiI18n.t('impact.someWorkThatAlreadyStartedMayBe')
    : warned.has('summary')
      ? uiI18n.t('impact.someExistingWorkOrSetupMayBe')
      : warned.size > 0
        ? uiI18n.t('impact.someSharedSetupMayNeedAttention')
        : null;
  return {
    warnings,
    notes,
    heading,
    needsConfirmation: warnings.length > 0 || notes.length > 0,
  };
};

/** True when nothing that already started is affected, so a key save needs no confirmation. */
export const reviewHasNoImpact = (review: AgentAuthImpactReview) =>
  !summarizeImpact(review).needsConfirmation;

export const notAffectedMessage = () => uiI18n.t('impact.agentsThatAreRunningNowAreNot');
export const appliesAtNextStart = () => uiI18n.t('impact.thisAppliesTheNextTimeAnAgent');

const KEY_NAMES: Record<string, string> = {
  get bedrock() {
    return uiI18n.t('impact.bedrockAPIKey');
  },
  get bedrockBearerToken() {
    return uiI18n.t('impact.bedrockAPIKey');
  },
  get kiro() {
    return uiI18n.t('impact.kiroAPIKey');
  },
  get kiroApiKey() {
    return uiI18n.t('impact.kiroAPIKey');
  },
};

/** What a key change does for whoever runs agents, in the future tense. */
export const credentialChangeEffect = (
  source: AgentCredentialSource,
  provider: string,
  action: 'rotate' | 'clear',
) => {
  const key = KEY_NAMES[provider] ?? `${provider} key`;
  if (source === 'user')
    return action === 'clear'
      ? uiI18n.t('impact.yourAgentRunsWillUseTheSpace', { value: key })
      : uiI18n.t('impact.yourAgentRunsInEverySpaceWill', { value: key });
  if (source === 'space')
    return action === 'clear'
      ? uiI18n.t('impact.agentRunsInThisSpaceWillUse', { value: key })
      : uiI18n.t('impact.agentRunsInThisSpaceWillUse2', { value: key });
  return action === 'clear'
    ? uiI18n.t('impact.onlyPeopleOrSpacesWithTheirOwn', { value: key })
    : uiI18n.t('impact.agentRunsWillUseThisValueUnless', { value: key });
};

/** The change itself, described for a confirmation. */
export const describeCandidate = (
  candidate: AgentAuthAction | undefined,
  modes?: readonly AgentAuthModeView[],
): { lines: string[]; details: { label: string; value: string }[] } => {
  if (!candidate) return { lines: [], details: [] };
  switch (candidate.kind) {
    case 'credential-update':
      return {
        lines: candidate.changes.map((change) =>
          credentialChangeEffect(candidate.source, change.provider, change.action),
        ),
        details: [],
      };
    case 'connection-create': {
      const { connection } = candidate;
      const ui = agentAuthProviderUi(connection.mode);
      const noun = ui?.noun ?? 'connection';
      return {
        lines: [
          connection.source === 'space'
            ? uiI18n.t('impact.agentsInThisSpaceWillUseThis', { noun })
            : uiI18n.t('impact.agentsWillUseThisNounUnlessA', { noun }),
        ],
        details: summarizeConfiguration(ui, connection.configuration),
      };
    }
    case 'space-selection':
      return {
        lines: candidate.connectionId === null ? [uiI18n.t('impact.platformAgain')] : [],
        details: [],
      };
    case 'policy-change': {
      const label = modes?.find((mode) => mode.id === candidate.mode)?.label ?? candidate.mode;
      return { lines: [uiI18n.t('impact.switchTo', { label })], details: [] };
    }
  }
};

/** Key-save error codes a person can act on without knowing the review protocol. */
export const authChangeErrorMessage = (error: unknown, fallback: string) => {
  const code = error instanceof ApiError ? error.body?.code : undefined;
  // The card hides the Bedrock key outside Keys mode, so this means the mode
  // changed after the page loaded.
  if (code === 'AGENT_AUTH_MODE_MISMATCH')
    return uiI18n.t('impact.yourAdministratorsNowManageBedrockAccessSo');
  if (code === 'AGENT_AUTH_REVIEW_STALE')
    return uiI18n.t('impact.somethingChangedWhileSavingSoNothingWas');
  if (code === 'AGENT_AUTH_CHANGE_IN_PROGRESS')
    return uiI18n.t('impact.anotherChangeIsStillBeingFinishedPlease');
  return error instanceof Error ? error.message : fallback;
};

export const isStaleReviewError = (error: unknown) =>
  error instanceof ApiError && error.body?.code === 'AGENT_AUTH_REVIEW_STALE';
