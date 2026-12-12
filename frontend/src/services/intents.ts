import { INTENT_LIST_MAX_PAGES } from '@/lib/intentListLimit';
import type { AidlcSettingValue } from '../lib/aidlcSettings';
import { api, type ApiGetOptions } from './api';
import { refreshAfterWrite } from '../lib/afterWrite';
import { qk } from '../lib/queryKeys';
import type { AgentCli, ConversationLanguage } from './projects';
import type { AgentCredentialSource } from './agents';
import type { DraftAnswer } from './questions';

// AI-DLC v2 intents — the v2 unit of work (the v1 sprint analog). An intent
// runs a compiled workflow's stages through dynamic phases. Process/runtime
// state lives in the v2 process table (DynamoDB); business artifacts live in
// Neptune. This service is the typed client over lambda/intents.

export type IntentStatus =
  | 'DRAFT'
  | 'CREATED'
  | 'RUNNING'
  | 'WAITING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED';

export type StageState =
  | 'PENDING'
  | 'RUNNING'
  | 'WAITING_FOR_HUMAN'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'SKIPPED';

// The tracker issue/artifact an intent was kicked off from. The imported text
// lives in `prompt`; this is the provenance back-link surfaced in the UI. null
// when the prompt was typed by hand.
export interface IntentSource {
  bindingId: string;
  provider: string;
  instance: string | null;
  resourceType: string;
  resourceId: string;
  resourceUrl: string | null;
}

export interface IntentEnvironmentSnapshot {
  environmentId: string;
  name: string;
  revisionId: string;
  imageDigest: string | null;
  runtimeVersion: string | null;
  runtimeArn: string | null;
  runtimeEndpoint: string | null;
  compatibilityVersion: string;
  sandboxEnforcement?: boolean;
  verification: Record<string, unknown> | null;
}

export interface IntentFailure {
  code: string;
  message: string;
}

// The AI-DLC release the intent was pinned to at creation.
// Shape mirrors releasePinFromRecord (lambda/shared/release-registry.js). Null
// on unpinned intents — those keep the legacy platform-baseline behaviour.
export interface MethodologyReleasePin {
  releaseId: string;
  sourceSha: string;
  importerRevision: number;
  closureDigest: string;
  catalogKey?: string | null;
  manifestKey?: string | null;
  // Not part of the execution pin; present only when a richer record was
  // stamped. The UI falls back to the short source sha without it.
  upstreamVersion?: string | null;
}

export interface IntentResumeRequired {
  humanTaskId: string;
  answeredAt: string | null;
}

// Requested setup context for resuming an unconfigured draft; not a runtime pin.
export interface IntentDraftSetup {
  requestedReleaseId?: string;
  testReleaseMode?: boolean;
  fromIntentId?: string;
}

export interface Intent {
  configurationPending?: boolean;
  draftSetup?: IntentDraftSetup;
  draftRevision?: number;
  // Creator identity while DRAFT; absent after Start or on older API responses.
  draftCreatorId?: string | null;
  id: string;
  executionId: string;
  projectId: string;
  // Present on a native intent only: it runs the AI-DLC methodology itself
  // instead of the platform's stage engine, so it has no workflow, scope,
  // release or stage plan. A platform intent carries neither field.
  engine?: 'native';
  // The repository that holds AI-DLC's framework files and records.
  primaryRepo?: string;
  title: string | null;
  prompt: string | null;
  status: IntentStatus;
  branch: string | null;
  baseBranch: string | null;
  // Per-repo base-branch override ({ [repoUrl]: branchName }); a repo absent
  // from this map falls back to `baseBranch`, then to its own actual default
  // branch. null when the caller didn't override anything (the common case).
  baseBranches: Record<string, string> | null;
  sparseCheckout?: Record<string, string[]> | null;
  repos: string[] | null;
  // Per-repository provider override ({ [repoUrl or repo slug]: provider }).
  // Present for mixed-provider projects; `gitProvider` remains the fallback.
  repoProviders?: Record<string, string> | null;
  // Default code host for the intent's repos, used to build branch/PR web
  // links. Supported values are GitHub, GitLab and Bitbucket wire IDs.
  gitProvider?: string | null;
  // null on a native intent, which has no workflow.
  workflowId: string | null;
  workflowVersion: number | null;
  aidlcRepoRef?: string | null;
  // Per-intent AI-DLC release pin; null/absent on unpinned (legacy) intents.
  methodologyRelease?: MethodologyReleasePin | null;
  methodologyReleaseTest?: boolean;
  scope: string | null;
  currentPhase: string | null;
  currentStage: string | null;
  pendingHumanTaskId: string | null;
  failureReason: string | null;
  failure?: IntentFailure | null;
  // Set when the run was relaunched from a mid-plan stage (steering rewind).
  rewindFromStageId?: string | null;
  // Set when a gate answer is recorded but its durable callback could not be
  // completed: the run is parked with nothing able to wake it until someone
  // resumes it. Drives the Resume run action.
  resumeRequired?: IntentResumeRequired | null;
  agentCli?: AgentCli | null;
  credentialSource?: AgentCredentialSource | null;
  credentialConnection?: {
    mode: string;
    backend: string;
    mechanism: string;
    source: AgentCredentialSource;
    connectionId: string | null;
    connectionRevision: number | null;
    policyRevision: number | null;
    configuration: { endpoint?: string; issuer?: string };
    legacy: boolean;
  } | null;
  cliModels: Record<string, string> | null;
  environment: IntentEnvironmentSnapshot | null;
  parkReleaseSeconds: number | null;
  // WP5 (docs/v2-parallel.md): lane concurrency cap snapshotted at create
  // (0/null = unbounded) and the human's autonomy-ladder decision.
  maxParallelUnits?: number | null;
  constructionAutonomyMode?: 'gated' | 'autonomous' | null;
  // The grant for the SEQUENTIAL construction stage gates. Distinct from the
  // field above, which is the unit-lane ladder's per-section decision.
  constructionGateAutonomy?: 'gated' | 'autonomous' | null;
  prStrategy?: 'intent-pr' | 'pr-per-unit' | null;
  // Effective lane sync policy snapshotted at create (shared/lane-sync-policy.js).
  laneSyncPolicy?: 'none' | 'before-stage' | null;
  // Per-intent stage skipping (shared/stage-skip.js): the effective mode
  // snapshotted at create and the CONDITIONAL stages deselected at create.
  stageSkipping?: 'enabled' | 'disabled' | null;
  skipStageIds?: string[] | null;
  // Per-intent composed EXECUTE/SKIP grid (Adaptive Workflows): when set it
  // replaces the named-scope projection and `scope` is the provenance label.
  composedGrid?: Record<string, 'EXECUTE' | 'SKIP'> | null;
  // The stock scope a composed grid was built from: the grid's `scope` is only
  // a label, so this is what carries the per-scope policy and the settings a
  // member may choose. Absent for a selection that names its scope directly.
  policyScope?: string | null;
  // The per-intent AI-DLC settings chosen for this intent: the OVERRIDES on top
  // of the pinned scope's own defaults, as plain values. Absent for an intent
  // with none, which is every intent on a release that authors no such setting.
  // Read-only once the intent starts (409 `settings_locked`).
  aidlcSettings?: Record<string, AidlcSettingValue> | null;
  // The settings the saved selection does not author, named by the save that
  // dropped them so the page can say which choice a scope change withdrew.
  aidlcSettingsDropped?: string[];
  // The invalid conversation language a save carried and did not apply (#784),
  // as the server's reason. The returned `conversationLanguage` is what stays.
  conversationLanguageDropped?: string;
  // Conversation language for agent prose (#784), snapshotted from the space
  // at create and editable while DRAFT. Absent for an intent that has none.
  conversationLanguage?: ConversationLanguage | null;
  source: IntentSource | null;
  // Non-fatal plan warnings snapshotted at create: the selected scope resolves
  // to a runnable but DEGRADED plan (required inputs whose producer stage is
  // out of scope, parallel sections downgraded to once-per-workflow). Null
  // when the plan is clean.
  planWarnings?: PlanWarning[] | null;
  attachments?: IntentAttachment[];
  attachmentRevision?: number;
  gateAttachmentsSupported?: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
  // When an orchestrator run claimed this execution; null until claimed and
  // after a relaunch resets it. Absent from older API responses.
  orchestratorStartedAt?: string | null;
}

export type IntentSourceMatch = Pick<
  Intent,
  | 'id'
  | 'title'
  | 'status'
  | 'createdAt'
  | 'updatedAt'
  | 'completedAt'
  | 'currentStage'
  | 'pendingHumanTaskId'
  | 'resumeRequired'
>;

export interface IntentAttachment {
  attachmentId: string;
  humanTaskId?: string;
  /** Position in the owning gate's questions; omitted/null means the whole gate. */
  questionIndex?: number | null;
  filename: string;
  mimeType: string;
  size: number;
  s3Key: string;
  s3VersionId: string;
  uploadedBy: string;
  uploadedByName?: string | null;
  uploadedAt: string;
  source?: IntentSource & {
    attachmentId: string;
    attachmentUrl: string;
    commentId: string | null;
  };
}

export interface TrackerAttachmentCandidate {
  id: string;
  filename: string;
  url: string;
  skipReason?: string;
}

export type TrackerAttachmentImportResult =
  | { status: 'imported'; attachment: IntentAttachment }
  | { status: 'skipped' | 'failed'; reason: string };

export interface IntentAttachmentUpload {
  attachmentId: string;
  filename: string;
  mimeType: string;
  size: number;
  s3Key: string;
  url: string;
  fields: Record<string, string>;
  expiresIn: number;
}

export interface NativeWorkflowExport {
  exportId: string;
  filename: string;
  downloadUrl: string;
  expiresAt: string;
  warnings: string[];
  checkpoint?: {
    checkpointId: string;
    createdAt: string;
    sourceStageInstanceId: string | null;
  };
  setup: {
    workspaceLayout: 'flat' | 'spaces';
    mode: 'extract-only' | 'workspace-sync' | 'manual-workspace' | 'manual-clone';
    harnessDir: string | null;
    syncCommand?: string;
    launchCommand: string | null;
    continueCommand: string;
    showWorkspaceSetup: boolean;
    repositories: Array<{
      id: string;
      directory: string;
      url: string;
      branch: string;
    }>;
    construction?: {
      nextUnit: string | null;
      completedUnits: string[];
      readyUnits: string[];
      perUnitIteration: boolean;
    };
  };
}

export type NativeExportHarness = AgentCli | 'kiro-ide';

// Shape mirrors the plan resolver's error objects (lambda/shared/v2-execution-plan.js).
export interface PlanWarning {
  code: string;
  message: string;
  stageId?: string;
  ref?: string | string[];
}

// A composer session (COMPOSE# row): the proposal is DATA — applying it (via
// the DRAFT update / recompose endpoints) is always a separate human action.
export interface ComposeSession {
  composeId: string;
  mode: 'front' | 'report' | 'inflight';
  state: 'PENDING' | 'COMPLETED' | 'FAILED';
  /** 'match' = deterministic keyword bypass (no LLM); 'llm' = composer agent. */
  source: 'match' | 'llm' | null;
  requestedBy: string | null;
  requestedByName: string | null;
  instructions: string | null;
  reportKey: string | null;
  proposal: {
    mode: 'matched' | 'custom';
    scope: string;
    grid: Record<string, 'EXECUTE' | 'SKIP'> | null;
    rationale: string[];
    confidence: number | null;
    // The composer's settings proposal (AI-DLC 2.11). Present only when it
    // proposed one, and a PROPOSAL throughout: a member accepts it on the
    // compose page, and the accepted values are written into the shared draft
    // selection by that member's own save.
    guardPolicy?: AidlcSettingValue;
    scopeSettings?: Record<string, string>;
    // The stock scope the proposed grid runs on, validated with the proposal.
    baseScope?: string;
    creationDepth?: string;
  } | null;
  /** The plan resolver's authoritative verdict — render THESE numbers. */
  validation: {
    valid: boolean;
    errors: PlanWarning[];
    warnings: PlanWarning[];
    summary: {
      executedStages: number;
      totalStages: number;
      approvalGates: number;
      perUnitStages: number;
      skippedStages: number;
      outOfScopeStages: number;
    } | null;
  } | null;
  // The scope whose authored settings this proposal was validated against, so
  // Apply writes values that scope really authors. Absent for a proposal that
  // resolved none.
  settingsScope?: string;
  // That scope's authored defaults, the map Apply normalises the accepted values
  // against. Absent for a proposal that resolved no settings scope, and on a
  // proposal recorded before the defaults were.
  settingsAuthored?: Record<string, AidlcSettingValue>;
  failureReason: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
}

export interface IntentStage {
  stageInstanceId: string;
  stageId: string | null;
  // Unit lane (docs/v2-parallel.md WP4): set on per-unit instances of a
  // `forEach: unit-of-work` stage; null on once-per-workflow stages.
  unitSlug?: string | null;
  sectionIndex?: number | null;
  phase: string | null;
  state: StageState;
  attempt: number;
  cli: string | null;
  runtimeError: string | null;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string | null;
  // The model the orchestrator resolved for this stage (Bedrock region-prefixed
  // id like `us.anthropic.claude-sonnet-4-6`). Null when the stage ran
  // without model attribution (legacy rows, non-LLM stages).
  resolvedModel?: string | null;
  // Human-wait accounting: accumulated parked milliseconds across park/resume
  // cycles, and the open park's start (null unless WAITING_FOR_HUMAN). Active
  // duration = (completedAt ?? now) − startedAt − waitMs − open park window.
  waitMs?: number;
  parkedAt?: string | null;
  pendingHumanTaskId?: string | null;
  // A lane whose answer reached the run and is waiting for its runtime to
  // resume (judged by the server, with the rule /repair uses).
  laneResuming?: boolean;
}

// One gate-precondition finding. `overridable` is what puts
// `override-and-approve` in `options`; a blocking finding that is NOT overridable
// leaves `request-changes` as the only answer, which re-runs the stage.
export interface GateFinding {
  code: string;
  severity: 'blocking' | 'advisory';
  title: string;
  detail?: unknown;
  overridable: boolean;
  receiptKind?: string | null;
  remediation?: string | null;
  // Verbatim text the finding is ABOUT — today a maintained dissent's position.
  // Rendered as a quote, never folded into `title`: a paraphrase of an objection
  // is a different objection. Absent on every finding that quotes nothing.
  quote?: string | null;
}

// A human gate (HUMAN# row). `questions` is the v1-shaped structured-questions
// JSON string when kind === 'question' — parsed into the QuestionEditor shape
// by the IntentView.
export interface IntentGate {
  attachments?: IntentAttachment[];
  humanTaskId: string;
  stageInstanceId: string | null;
  // Unit lane attribution (docs/v2-parallel.md WP4); null outside lanes.
  unitSlug?: string | null;
  sectionIndex?: number | null;
  kind: 'approval' | 'question' | 'review-verdict' | 'validation';
  // `superseded` = the gate was retired unanswered by a cancel/rewind.
  status: 'pending' | 'answered' | 'approved' | 'rejected' | 'superseded';
  // True while the answered gate's bound durable callback still needs delivery.
  resumeAvailable?: boolean;
  prompt: string | null;
  options: unknown;
  // Valid "skip to stage X" targets on a validation gate (stage ids the human
  // may jump to; every intermediate is CONDITIONAL). Null when stage skipping
  // is disabled for the run or no target qualifies.
  skipTargets?: string[] | null;
  // Valid recompose-delta targets on a validation gate: LATER once-per-
  // workflow CONDITIONAL stages the approve answer may flip to SKIP via
  // `recompose: { skip: [...] }` — an arbitrary selection, unlike skipTargets'
  // contiguous jump. Null when stage skipping is disabled or nothing
  // qualifies. Advisory; the engine re-validates every entry.
  recomposeTargets?: string[] | null;
  // Gate preconditions the human must decide with. Absent on every gate without
  // a resolved release policy.
  findings?: GateFinding[] | null;
  // The learnings ritual rides this gate: when set, the review panel offers an
  // optional "anything to add for next time?" field whose text rides the approve
  // answer as `learnings`. Absent on every gate that does not run the ritual.
  learningsRitual?: boolean | null;
  // The stage a `loop-back` answer sends the run back to. Present only when the
  // gate actually offers the option: the pinned release has a construction
  // loop-back, the agent recommended one in this run of the stage, and the cap
  // is not spent. Absent on every other gate.
  loopBackTarget?: string | null;
  // Why the agent recommended the loop-back, and what the engine decided about
  // it: 'offered' | 'at-cap' | 'unavailable'. Present whenever the agent
  // recommended one, INCLUDING the outcomes that offer no option — those are the
  // ones the reviewer would otherwise be told nothing about. Absent on every gate
  // with no recommendation.
  loopBackReason?: string | null;
  loopBackStatus?: 'offered' | 'at-cap' | 'unavailable' | null;
  // That decision in one sentence, written by the engine.
  loopBackNote?: string | null;
  // The COMPUTED next stage a plain approve continues to (upstream 2.2.6):
  // string = its stageId, null = approving completes the workflow. Absent on
  // legacy gates / gates where it was never computed — fall back to generic
  // labels rather than claiming "Complete workflow". Display-only.
  nextStageId?: string | null;
  questions: string | null;
  // The shared, unsubmitted answer to a pending question. Null once answered.
  draftAnswer?: DraftAnswer | null;
  // What the agent said when it asked, as Markdown, where its questions were
  // reported apart from it. The card shows it above the questions. Absent on
  // every gate whose question text holds the whole message.
  message?: string | null;
  answer: unknown;
  answeredBy: string | null;
  answeredByName?: string | null;
  answeredAt: string | null;
  createdAt: string | null;
  // Steering: set when a later correction revised this gate's answer. The
  // original answer stays; the correction is the referenced STEER row.
  revisedAt?: string | null;
  revisionSteerId?: string | null;
  supersededAt?: string | null;
  supersededBy?: string | null;
}

// A human steering / course-correction message (docs/v2-steering.md).
// Human-initiated (the inverse of a gate); delivered to the agent only at a
// deterministic injection point (gate resume / fresh stage start).
export interface IntentSteering {
  steerId: string;
  kind: 'gate-steer' | 'revision' | 'rewind';
  status: 'pending' | 'consumed' | 'superseded';
  message: string | null;
  targetGateId: string | null;
  targetStageId: string | null;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string | null;
  consumedAt: string | null;
  consumedByStageInstanceId: string | null;
}

// Cost attributed to one metric sample, computed server-side (pricing lives on
// the backend). `priced: false` means the sample's model has no price entry
// (a newer model, or a Kiro credit-based run without a captured rate) — the UI
// shows "cost unavailable" rather than a misleading $0. `estimated: true` means
// the dollars come from Kiro credits priced at the plan's $/credit overage rate
// (an estimate, not billing truth) — the UI caveats it.
export interface MetricCost {
  model: string | null;
  currency: string;
  inputCost: number;
  outputCost: number;
  creditCost?: number;
  totalCost: number;
  priced: boolean;
  estimated?: boolean;
}

export interface IntentMetric {
  metricId: string;
  stageInstanceId: string | null;
  metrics: Record<string, number>;
  timestamp: string;
  // The model attributed to this sample (metric-row stamp, else joined from the
  // stage row) and its computed cost. Absent on legacy rows without a model.
  model?: string | null;
  cost?: MetricCost | null;
  // Measured from the CLI's own usage report (absent on older samples).
  measured?: boolean;
  // A lower bound: the CLI ended without its usage report.
  incomplete?: boolean;
}

export interface IntentOutput {
  seq: number;
  stageInstanceId: string | null;
  unitSlug?: string | null;
  sectionIndex?: number | null;
  kind: string;
  content: string;
  timestamp: string;
  display?: IntentOutputDisplay;
}

export interface IntentOutputDisplay {
  type: 'message' | 'tool' | 'edit' | 'batch_read' | 'artifact' | 'question' | 'system' | 'raw';
  level?: 'info' | 'success' | 'warning' | 'error' | string;
  title?: string;
  summary?: string;
  details?: string;
  hiddenByDefault?: boolean;
}

export interface IntentSensorRun {
  sensorRunId: string;
  stageInstanceId: string | null;
  unitSlug?: string | null;
  sectionIndex?: number | null;
  sensorId: string;
  result: string;
  severity: string;
  held: boolean;
  // The sensor's structured verdict (e.g. { artifacts: [{ artifact, reason }] },
  // { unreferenced: [...] }, { reason }, { error }). Shape varies per sensor
  // kind; rendered best-effort into a human explanation in the UI.
  detail: SensorDetail | null;
  timestamp: string;
}

// A single bounded harness failure group. The backend redacts and de-duplicates
// these entries before persistence; the UI renders only these allowlisted fields.
export interface SensorHarnessFailure {
  reason?: string;
  result?: string;
  exitCode?: number | null;
  stderr?: string | null;
  fileCount?: number;
  sampleFiles?: string[];
}

export interface SensorFileDiagnostic {
  file: string;
  result?: string;
  timedOut?: boolean;
  // `null` when the file produced no detail (a timeout, or no verdict at all).
  detail?: {
    reason?: string;
    exitCode?: number | null;
    stderr?: string | null;
    [key: string]: unknown;
  } | null;
}

// Loosely-typed sensor verdict detail — the fields any evaluator may emit. All
// optional; the UI reads whichever are present. Script sensors additionally
// expose a backend-bounded, pre-redacted diagnostic summary.
export interface SensorDetail {
  artifacts?: { artifact: string; reason?: string; id?: string | null }[];
  unreferenced?: string[];
  consumes?: string[];
  reason?: string;
  error?: string;
  notApplicable?: boolean;
  findings_count?: number;
  harnessFailures?: SensorHarnessFailure[];
  // A `script` sensor runs once per matching file, so the runner aggregates the
  // per-file verdicts here and the explanation sits on the entry, not the top.
  files?: SensorFileDiagnostic[];
  filesOmitted?: number;
  omissionReason?: string;
  // A unit-lane reviewer's findings owned by other units or a shared contract.
  // Recorded in full here (the timeline event carries only a bounded excerpt);
  // not counted towards the verdict and never sent to the author.
  crossUnitFindings?: string;
  [key: string]: unknown;
}

export interface IntentArtifact {
  editRevision?: string | null;
  id: string;
  artifactType: string | null;
  title: string | null;
  createdByExecutionId: string | null;
  createdByStageInstanceId: string | null;
  sectionIndex?: number | null;
  unitSlug?: string | null;
  stageAttempt?: number;
  generation?: number;
  collaborationEpoch?: string | null;
  // Canonical room address: authored id when unambiguous, otherwise contentKey.
  collaborationKey?: string;
  versionCount?: number;
  aliases?: string[];
  createdAt: string | null;
  // Rewind lineage: set while a rewind's supersede has not been rehabilitated
  // by the re-run (dimmed in the UI).
  supersededAt?: string | null;
  supersededBy?: string | null;
  // Drift marker: an upstream document was edited after this artifact was
  // derived/consumed from it. Cleared on the next update or an explicit
  // verify. UI badges it (possibly stale).
  staleSince?: string | null;
  staleReason?: string | null;
  // Post-hoc edit provenance (human simple edit / Quorum edit).
  editedBy?: string | null;
  editedByName?: string | null;
  editedAt?: string | null;
  editOrigin?: 'human' | 'quorum' | null;
  // Verification stamp ("reviewed against the upstream edit, still valid").
  verifiedBy?: string | null;
  verifiedByName?: string | null;
  verifiedAt?: string | null;
  // Optional derive-time LLM enrichment (Admin setting `derive-enrichment=llm`).
  // Used as a review orientation aid; absent when enrichment is off/skipped.
  summaryGist?: string | null;
  summaryClaims?: string[] | null;
  enrichmentModel?: string | null;
  // Loaded separately from the intent detail (GET .../artifacts): undefined
  // until fetched, null when the artifact has no body (or it was too large).
  content?: string | null;
  // Set when the body could not be shown: too large to page, or the fetch failed.
  contentUnavailable?: 'too_large' | 'error';
  // Stable logical address for this head, its body and artifact routes.
  // Authored ids can repeat across lanes; use this key when available.
  contentKey?: string;
}

export interface IntentArtifactContent {
  id: string;
  contentKey?: string;
  content: string | null;
  contentOmitted?: 'too_large';
}

export interface IntentArtifactContentPage {
  artifacts: IntentArtifactContent[];
  nextCursor: string | null;
}

export interface ArtifactVersionSummary {
  versionId: string;
  artifactId: string;
  generation: number;
  artifactType: string | null;
  title: string | null;
  stageInstanceId: string | null;
  stageAttempt: number;
  sectionIndex: number | null;
  unitSlug: string | null;
  archivedAt: string | null;
  restartId: string | null;
  restartReason: string | null;
  actor: string | null;
  createdAt: string | null;
  editedAt: string | null;
  editedByName: string | null;
  contentLength: number;
  contentType: string;
  contentHash: string | null;
  legacy: boolean;
  current: boolean;
}

export interface ArtifactVersions {
  artifactId: string;
  current: ArtifactVersionSummary | null;
  versions: ArtifactVersionSummary[];
}

export interface ArtifactVersion extends ArtifactVersionSummary {
  content: string | null;
  relationships: {
    direction: 'in' | 'out';
    edge: string;
    artifactId: string;
  }[];
  editedBy: string | null;
  editOrigin: 'human' | 'quorum' | null;
  verifiedBy: string | null;
  verifiedByName: string | null;
  verifiedAt: string | null;
}

// A fan-in pull/merge request — a run-level output surfaced as a work product.
// One per repo. `baseBranch` is empty when the repo's default branch was used.
export interface IntentPullRequest {
  id: string;
  repository: string | null;
  prUrl: string | null;
  prNumber: string | null;
  branch: string | null;
  baseBranch: string | null;
  createdAt: string | null;
}

// ── Post-hoc artifact editing ──

// GET .../artifacts/{id}/impact — the pre-edit drift warning data.
export interface ArtifactImpactStage {
  stageId: string;
  /** How the consumption is evidenced: block frontmatter and/or actual reads. */
  via: ('declared' | 'read')[];
}

export interface ArtifactImpactDownstream {
  id: string;
  title: string | null;
  artifactType: string | null;
  /** 1 = direct consumer/derivation; larger = transitive. */
  depth: number;
  /** Edge labels that reach it (CONSUMES / DERIVED_FROM / CITES). */
  via: string[];
  /** Already carrying a drift marker from an earlier edit. */
  stale: boolean;
}

export interface ArtifactImpact {
  artifactId: string;
  artifactType: string | null;
  consumingStages: ArtifactImpactStage[];
  downstream: ArtifactImpactDownstream[];
  executionActive: boolean;
  editBlocked: boolean;
  blockReason: 'execution_active' | 'quorum_edit_active' | null;
  activeQuorumEditId: string | null;
}

// Quorum-supported edit session (QEDIT row).
export type QuorumEditState =
  | 'PLANNING'
  | 'AWAITING_APPROVAL'
  | 'APPLYING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'REJECTED'
  | 'CANCELLED';

export interface QuorumEditPlanItem {
  artifactId: string;
  title: string | null;
  artifactType: string | null;
  depth: number;
  action: 'update' | 'verify-unaffected';
  rationale: string;
  proposedChange: string;
  /** The closure member was not explicitly assessed by Quorum. */
  unassessed?: boolean;
}

export interface QuorumEditPlan {
  summary: string;
  items: QuorumEditPlanItem[];
}

export interface QuorumEdit {
  editId: string;
  artifactId: string;
  artifactType: string | null;
  artifactTitle: string | null;
  changeDescription: string | null;
  state: QuorumEditState;
  plan: QuorumEditPlan | null;
  requestedBy: string | null;
  requestedByName: string | null;
  decidedBy: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  approvedArtifactIds: string[] | null;
  updatedArtifactIds: string[] | null;
  verifiedArtifactIds: string[] | null;
  failedArtifactIds: string[] | null;
  failureReason: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
}

// A lifecycle event in the intent's activity feed (workspace init, failure,
// completion). Emitted by the orchestrator; init-ws progress is otherwise
// invisible because it creates no stage row.
export interface IntentActivityEvent {
  eventId: string;
  type: string;
  stageInstanceId: string | null;
  // Unit lane attribution (docs/v2-parallel.md WP4); null outside lanes.
  unitSlug?: string | null;
  sectionIndex?: number | null;
  actor: string | null;
  summary: string | null;
  timestamp: string;
  humanTaskId?: string;
  questions?: string | null;
  attachments?: IntentAttachment[];
  answer?: unknown;
  answeredBy?: string | null;
  answeredByName?: string | null;
  artifacts?: { id: string; title: string; contentKey?: string }[];
  // A bounded slice of the durable event's `detail`, forwarded only for the
  // fields the timeline renders. Kept to a whitelist rather than the whole
  // object: `detail` carries agent text and ids the feed has no business
  // shipping to the browser.
  detail?: {
    round?: number | null;
    maxRounds?: number | null;
    artifactId?: string;
  } | null;
}

// Unit lanes (docs/v2-parallel.md WP4): the promoted UNITPLAN scheduling
// snapshot and the live per-lane rows. Both empty pre-promotion.
export type UnitState =
  | 'PENDING'
  | 'READY'
  | 'RUNNING'
  | 'PR_DRAFT'
  | 'RECONCILING'
  | 'PR_READY'
  | 'ADDRESSING_FEEDBACK'
  | 'MERGING'
  | 'MERGED'
  | 'FAILED'
  | 'BLOCKED';

export interface IntentUnitPlan {
  units: { slug: string; dependsOn: string[] }[];
  batches: string[][];
  unitCount: number;
  skipMatrix: Record<string, string[]>;
  walkingSkeleton: string | null;
  autonomyMode: 'gated' | 'autonomous' | null;
  promotedAt: string | null;
}

export interface IntentUnit {
  sectionIndex?: number | null;
  slug: string;
  dependsOn: string[];
  state: UnitState;
  batchIndex: number;
  branch: string | null;
  startedAt: string | null;
  mergedAt: string | null;
  failureReason: string | null;
  blockedOn: string | null;
  integrationOwner?: boolean;
  blockedReason?: string | null;
  updatedAt: string | null;
}

export type UnitPrState =
  | 'UNCHANGED'
  | 'DRAFT'
  | 'RECONCILING'
  | 'READY'
  | 'CONFLICTED'
  | 'ADDRESSING_FEEDBACK'
  | 'MERGED'
  | 'PARTIALLY_MERGED'
  | 'CLOSED'
  | 'FAILED';

export interface IntentUnitPr {
  sectionIndex: number;
  unitSlug: string;
  repository: string;
  provider: string;
  providerId: string | number | null;
  number: string | number | null;
  url: string | null;
  sourceBranch: string;
  targetBranch: string;
  headSha: string | null;
  readyHeadSha: string | null;
  targetSha: string | null;
  state: UnitPrState;
  mergeable: boolean | null;
  commentCount: number;
  repositoryOutcome: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  mergedAt: string | null;
  closedAt: string | null;
}

export interface UnitReviewComment {
  id: string | number;
  repository: string;
  prNumber: string | number;
  type: 'review' | 'issue';
  body: string;
  user: { login: string | null; avatarUrl?: string | null };
  path: string | null;
  line: number | null;
  createdAt: string;
  updatedAt: string;
  version: string;
  bot: boolean;
  system: boolean;
  previouslySelected?: boolean;
}

export type FeedbackBatchState = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED';

export type ChangedFileProvenance =
  | { state: 'known'; files: string[] }
  | { state: 'unknown'; reason: string; detail?: string };

export interface IntentFeedbackBatch {
  sectionIndex: number;
  unitSlug: string;
  batchId: string;
  comments: UnitReviewComment[];
  state: FeedbackBatchState;
  requestedBy: string;
  requestedByName: string | null;
  stageInstanceId: string | null;
  output: string | null;
  changedFileProvenance: ChangedFileProvenance | null;
  changedFiles: string[] | null;
  verification: string | null;
  commitSha: string | null;
  failureReason: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
}

// The assembled detail returned by GET /projects/{id}/intents/{intentId}.
export interface IntentDetail {
  intent: Intent;
  stages: IntentStage[];
  events: IntentActivityEvent[];
  gates: IntentGate[];
  steering: IntentSteering[];
  metrics: IntentMetric[];
  outputs: IntentOutput[];
  sensorRuns: IntentSensorRun[];
  artifacts: IntentArtifact[];
  pullRequests?: IntentPullRequest[];
  delivery?: IntentDelivery;
  /** Quorum-supported artifact edit sessions (post-hoc document editing). */
  quorumEdits?: QuorumEdit[];
  /** Composer sessions (scope/grid proposals + authoritative validation). */
  composes?: ComposeSession[];
  unitPlan?: IntentUnitPlan | null;
  unitCompletion?: {
    state: 'complete' | 'partial' | 'incomplete' | 'unknown' | 'aborted';
    reason?: string | null;
    total: number;
    integrated: number;
    skipped: number;
    unresolved: {
      sectionIndex: number;
      slug: string;
      state: UnitState | 'UNKNOWN' | 'MISSING';
      reason?: string;
    }[];
    legacyPartial: boolean;
  } | null;
  units?: IntentUnit[];
  unitPrs?: IntentUnitPr[];
  feedbackBatches?: IntentFeedbackBatch[];
}

export interface IntentDelivery {
  status: 'unknown' | 'pending' | 'in_progress' | 'succeeded' | 'failed' | 'partial' | 'no_change';
  message?: string | null;
  leaseUntil?: string;
  repositories: {
    repoId: string;
    provider: string;
    branch: string;
    baseBranch: string | null;
    status: string;
    reason?: string;
    retryable?: boolean;
    prState?: string;
    conflictingPrUrls?: string[];
    pr?: { prUrl: string; prNumber: string | number; branch: string; baseBranch: string | null };
  }[];
}
export interface DeliveryPreview {
  delivery: IntentDelivery;
  previewToken: string;
  historical: boolean;
  retryable: boolean;
  canRecord: boolean;
}

export interface IntentRepairResult {
  intent: Intent;
  repair: {
    repairId: string;
    sectionIndex: number;
    laneSlugs: string[];
    archivedArtifactCount: number;
    fromStageId: string;
  };
}

export interface CreateIntentInput {
  draftOnly?: boolean;
  draftSetup?: IntentDraftSetup;
  // 'native' creates a native intent, which the backend accepts only while the
  // platform's native-execution flag is enabled. It refuses the plan inputs
  // below for it: scope, skipStageIds, composedGrid, aidlcSettings, the release
  // fields, constructionGateAutonomy and sparseCheckout. Omit for a platform
  // intent.
  engine?: 'native';
  // The primary repository of a native intent, one of the space's repository
  // URLs. Required when the space has several.
  primaryRepo?: string;
  title?: string;
  prompt?: string;
  branch?: string;
  baseBranch?: string;
  // Per-repo base-branch override ({ [repoUrl]: branchName }) — lets a caller
  // pick a different base per repo on a multi-repo project. A repo omitted
  // here falls back to `baseBranch`, then to its own actual default branch.
  baseBranches?: Record<string, string>;
  sparseCheckout?: Record<string, string[]>;
  scope?: string;
  // Per-intent stage deselection (only accepted when stage skipping is
  // enabled for the project): CONDITIONAL stage ids to skip for this run.
  skipStageIds?: string[];
  // Per-intent composed EXECUTE/SKIP grid — replaces the scope projection
  // (scope becomes a label). Validated server-side by the plan resolver.
  composedGrid?: Record<string, 'EXECUTE' | 'SKIP'>;
  // Per-intent AI-DLC settings, as bare values. Only settings the pinned
  // release's chosen scope authors are kept; a value outside the capability
  // registry's own value set is refused with `aidlc_setting_invalid`.
  aidlcSettings?: Record<string, AidlcSettingValue>;
  // Pin this intent to a registered AI-DLC release. Only
  // selectable releases are accepted; 400 codes: release_not_selectable,
  // release_not_found, release_selection_disabled. Omit for legacy behaviour.
  methodologyReleaseId?: string;
  // Admin-only test of a qualified release, including hidden versions.
  methodologyReleaseTest?: boolean;
  // Freeze the construction autonomy grant at create: 'autonomous' lets the run
  // complete the construction stage gates after the first one without stopping
  // (failures, Plan Approval and blocking findings still halt). Omit — or send
  // 'gated', on any release — for a gate after every construction stage.
  // 'autonomous' is only accepted on an intent whose AI-DLC release authors the
  // protocol; 400 code: construction_autonomy_unavailable. The grant holds for
  // the rest of the intent, rewinds included, until the intent is cancelled.
  // Cancel is only accepted while the intent is parked or failed: a waived gate
  // never parks, so an autonomous run can be cancelled once it halts at a human
  // gate, a question or a failure.
  constructionGateAutonomy?: 'gated' | 'autonomous';
  // Optional tracker provenance when seeded from a GitHub issue / Jira artifact.
  source?: {
    bindingId: string;
    resourceType?: string;
    resourceId: string;
    resourceUrl?: string;
  };
}

// The structured answer the QuestionEditor produces, matching what the runtime's
// formatResumeAnswer parses. `steering` optionally rides a course correction on
// the answer — injected into the resumed conversation right after it.
export interface GateAnswer {
  attachmentIds?: string[];
  status?: 'answered' | 'approved' | 'rejected';
  answer?: unknown;
  steering?: string;
}

// One descriptive field of a derived item, projected from the extractor
// REGISTRY doc.fields (name + human description). `kind` distinguishes a single
// text value from a bulleted list. Relation-backed fields are NOT here — they
// render as clickable graph edges instead.
export interface IntentItemField {
  name: string;
  description: string;
  kind: 'text' | 'list';
  value: string | string[];
}

// The intent's Neptune knowledge subgraph (GET .../graph): what the run
// produced and drew on. Generic node bags (same shape family as the v1 sprint
// graph) — `type` is the vertex label: Intent | Artifact | Question |
// Discussion | TeamKnowledge | LearningRule, plus the derived layer (Story |
// Requirement | Persona | Component | Decision | StoryMapEntry | Contract |
// UnitOfWork, tagged graphLayer='derived'). Artifact/knowledge nodes carry a
// bounded `contentPreview` (+ `contentLength`), never the full content.
export interface IntentGraphNode {
  id: string;
  type: string;
  label: string;
  // Derived-layer fields (typed items mirrored from artifact structured
  // blocks — docs/v2-granular-graph.md). `artifactId` joins an item back to
  // its source artifact node/card.
  graphLayer?: 'derived' | 'implementation';
  slug?: string | null;
  artifactId?: string | null;
  artifactType?: string | null;
  priority?: string | null;
  status?: string | null;
  itemFields?: IntentItemField[];
  [key: string]: unknown;
}

export interface IntentGraphEdge {
  source: string;
  target: string;
  // CONTAINS | PRODUCES | CONSUMES | DERIVED_FROM | RELATES_TO | DEPENDS_ON |
  // INFLUENCES | DISCUSSES | INFORMS (synthesized: project knowledge → this run).
  label: string;
}

export interface IntentKnowledgeGraph {
  nodes: IntentGraphNode[];
  edges: IntentGraphEdge[];
}

// Per-intent usage+cost summary within a project rollup.
export interface ProjectIntentMetrics {
  intentId: string;
  title: string | null;
  status: IntentStatus | null;
  metrics: Record<string, number>;
  cost: {
    totalCost: number;
    currency: string;
    priced: boolean;
    estimated?: boolean;
    hasCostedSamples: boolean;
  };
}

// GET /projects/{id}/intents/metrics — usage + cost rolled up across every
// intent. `anyUnpriced` warns that a token-spending intent ran on a model we
// couldn't price (a newer model, or a Kiro run without a captured credit rate);
// `anyEstimated` warns that Kiro credit-estimated dollars are in the total.
export interface ProjectMetrics {
  perIntent: ProjectIntentMetrics[];
  project: {
    metrics: Record<string, number>;
    cost: { totalCost: number; currency: string; anyUnpriced: boolean; anyEstimated?: boolean };
  };
}

// ── Intent audit (GET /projects/{id}/intents/{id}/audit) ──
// Aggregated process evidence for one intent: what the agents READ from the
// graph (the attention ledger), what enrichment cost, and what the sensors
// found — the data for judging whether the graph/enrichment mechanisms are
// paying off. Server shape: lambda/intents/audit.js.
export interface IntentAuditReadTool {
  tool: string;
  calls: number;
  bytes: number;
  resultCount: number;
}

export interface IntentAuditEnrichment {
  /** Enrichment mode this execution ran with (snapshotted at intent create). */
  mode: 'off' | 'llm';
  /** One-shot summary calls made by derive-artifacts. */
  calls: number;
  tokensInput: number;
  tokensOutput: number;
  credits: number;
  /** Compact-read adoption: targeted graph reads vs full-document reads. */
  reads: {
    compactCalls: number;
    compactBytes: number;
    fullCalls: number;
    fullBytes: number;
    /** compactBytes / (compactBytes+fullBytes), 0..1; null with no reads. */
    compactShare: number | null;
  };
}

export interface IntentAuditAdvisory {
  kind: string;
  severity: string;
  summary: string;
  stageInstanceId?: string | null;
}

/** Derivation health + structure-contract compliance for the intent. */
export interface IntentAuditDerivation {
  /** Successful (incl. partial) derive runs. */
  runs: number;
  failures: number;
  partial: number;
  enrichmentSkips: number;
  structuredBlocks: {
    checked: number;
    present: number;
    absent: number;
    malformed: number;
    /** present / checked, 0..1; null when nothing was checked. */
    complianceRate: number | null;
  };
}

/** Per-unit-lane read/spend rollup. */
export interface IntentAuditUnit {
  unitSlug: string;
  readCalls: number;
  readBytes: number;
  tokensInput: number;
  tokensOutput: number;
}

/** Write-side context ledger: what the runtime pushed into fresh stage prompts. */
export interface IntentAuditPromptContext {
  samples: number;
  promptBytes: number;
  compiledContextBytes: number;
  avgPromptBytes: number | null;
}

export interface IntentAudit {
  completion?: IntentDetail['unitCompletion'];
  environment: IntentEnvironmentSnapshot | null;
  summary: {
    stageCount: number;
    eventCount: number;
    humanTaskCount: number;
    metricSamples: number;
    graphReadCalls: number;
    graphReadBytes: number;
    sensorRuns: number;
    sensorFindings: number;
  };
  graphReads: { totalBytes: number; byTool: IntentAuditReadTool[] };
  enrichment: IntentAuditEnrichment;
  derivation: IntentAuditDerivation;
  promptContext: IntentAuditPromptContext;
  units: IntentAuditUnit[];
  metrics: { key: string; samples: number; total: number; max: number }[];
  sensors: {
    runs: number;
    findings: {
      sensorId?: string;
      result?: string;
      severity?: string;
      held: boolean;
      stageInstanceId: string | null;
      detail: unknown;
    }[];
  };
  advisories: IntentAuditAdvisory[];
}

export interface IntentPage {
  items: Intent[];
  nextToken: string | null;
}

/** Pages read before listAll stops (50 intents each). */
export { INTENT_LIST_MAX_PAGES };

export interface IntentListResult {
  intents: Intent[];
  /** Why the list stopped before the last page: the page cap, or a failed later page. */
  truncated: 'cap' | 'error' | null;
}

const withOptions = <T>(path: string, options?: ApiGetOptions) =>
  options ? api.get<T>(path, options) : api.get<T>(path);

// Writes that add, remove or re-status an intent make every cached view of the
// space's list (qk.projectIntents and its status supplements) outdated.
// A rejected intent write changes no list, so only success refreshes it.
const listWrite = <T>(projectId: string, request: Promise<T>): Promise<T> =>
  request.then((result) => {
    refreshAfterWrite(qk.projectIntents(projectId));
    return result;
  });

export const intentsService = {
  // The API searches the space's latest 200 intents and returns only matching
  // summaries, retaining known matches if part of the advisory read fails.
  findBySource: async (
    projectId: string,
    source: Pick<IntentSource, 'bindingId' | 'resourceType' | 'resourceId'>,
    options: ApiGetOptions & { excludeIntentId?: string } = {},
  ): Promise<IntentSourceMatch[]> => {
    const query = new URLSearchParams({
      sourceBindingId: source.bindingId,
      sourceResourceType: source.resourceType,
      sourceResourceId: source.resourceId,
    });
    const result = await api.get<{ items: IntentSourceMatch[]; complete: boolean }>(
      `/projects/${projectId}/intents?${query}`,
      { signal: options.signal },
    );
    return result.items.filter((intent) => intent.id !== options.excludeIntentId);
  },
  // `options.signal` lets the query cache cancel the read;
  // omitted, the request is exactly the plain GET.
  list: (projectId: string, status?: IntentStatus, options?: ApiGetOptions) =>
    withOptions<Intent[]>(
      `/projects/${projectId}/intents${status ? `?status=${status}` : ''}`,
      options,
    ),
  listPage: (projectId: string, nextToken?: string | null, options?: ApiGetOptions) =>
    withOptions<IntentPage | Intent[]>(
      `/projects/${projectId}/intents?paged=1${
        nextToken ? `&nextToken=${encodeURIComponent(nextToken)}` : ''
      }`,
      options,
    ),
  // Reads the Space's intents page by page, reporting each step through
  // onPage so the first page shows at once. A failed first page rejects; a
  // failed later page keeps what was read. An intent whose status changed
  // between pages can come back twice: the later copy wins.
  listAll: async (
    projectId: string,
    onPage?: (intents: Intent[]) => void,
    maxPages = INTENT_LIST_MAX_PAGES,
    options?: ApiGetOptions,
  ): Promise<IntentListResult> => {
    const byId = new Map<string, Intent>();
    let nextToken: string | null = null;
    for (let read = 0; read < maxPages; read++) {
      let page: IntentPage | Intent[];
      try {
        page = await intentsService.listPage(projectId, nextToken, options);
      } catch (e) {
        if (read === 0) throw e;
        console.warn('Intent list page failed; keeping the pages already read', {
          page: read + 1,
          status: (e as { status?: number } | null)?.status ?? null,
        });
        return { intents: [...byId.values()], truncated: 'error' };
      }
      // A rolled-back backend still answers with the legacy array.
      if (Array.isArray(page)) {
        for (const intent of page) byId.set(intent.id, intent);
        return { intents: [...byId.values()], truncated: null };
      }
      for (const intent of page.items) byId.set(intent.id, intent);
      nextToken = page.nextToken;
      if (!nextToken) return { intents: [...byId.values()], truncated: null };
      onPage?.([...byId.values()]);
    }
    return { intents: [...byId.values()], truncated: 'cap' };
  },
  // Artifact bodies are paged separately (artifactContents).
  get: (projectId: string, intentId: string, options?: ApiGetOptions) =>
    withOptions<IntentDetail>(
      `/projects/${projectId}/intents/${intentId}?artifactContent=separate`,
      options,
    ),
  projectMetrics: (projectId: string) =>
    api.get<ProjectMetrics>(`/projects/${projectId}/intents/metrics`),
  graph: (projectId: string, intentId: string, options?: ApiGetOptions) =>
    withOptions<IntentKnowledgeGraph>(`/projects/${projectId}/intents/${intentId}/graph`, options),
  audit: (projectId: string, intentId: string, options?: ApiGetOptions) =>
    withOptions<IntentAudit>(`/projects/${projectId}/intents/${intentId}/audit`, options),
  // Lazy agent transcript (the detail DTO carries no outputs). `stageInstanceId`
  // scopes to one pane — the literal "intent" is the stage-less workspace/init
  // bucket; `afterSeq` fetches only chunks emitted after a known sequence, and
  // the response's `cursor` is the afterSeq to send next. `more` means the
  // response is one page of a longer transcript.
  outputs: (
    projectId: string,
    intentId: string,
    params: { stageInstanceId?: string; afterSeq?: number } = {},
  ) => {
    const qs = new URLSearchParams();
    if (params.stageInstanceId !== undefined) qs.set('stageInstanceId', params.stageInstanceId);
    if (params.afterSeq !== undefined) qs.set('afterSeq', String(params.afterSeq));
    const suffix = qs.size > 0 ? `?${qs.toString()}` : '';
    return api.get<{ outputs: IntentOutput[]; cursor?: number; more?: boolean }>(
      `/projects/${projectId}/intents/${intentId}/outputs${suffix}`,
    );
  },
  // Current artifact bodies, paged (the detail DTO carries none).
  artifactContents: (projectId: string, intentId: string, cursor?: string | null) =>
    api.get<IntentArtifactContentPage>(
      `/projects/${projectId}/intents/${intentId}/artifacts${
        cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''
      }`,
    ),
  unitReviewComments: (
    projectId: string,
    intentId: string,
    sectionIndex: number,
    unitSlug: string,
  ) =>
    api.get<{ comments: UnitReviewComment[] }>(
      `/projects/${projectId}/intents/${intentId}/units/${sectionIndex}/${encodeURIComponent(unitSlug)}/feedback`,
    ),
  addressUnitFeedback: (
    projectId: string,
    intentId: string,
    sectionIndex: number,
    unitSlug: string,
    comments: { repository: string; commentId: string | number }[],
  ) =>
    api.post<IntentFeedbackBatch>(
      `/projects/${projectId}/intents/${intentId}/units/${sectionIndex}/${encodeURIComponent(unitSlug)}/feedback`,
      { comments },
    ),
  create: (projectId: string, input: CreateIntentInput) =>
    listWrite(projectId, api.post<Intent>(`/projects/${projectId}/intents`, input)),
  configure: (
    projectId: string,
    intentId: string,
    ifDraftRevision: number,
    configuration:
      | {
          kind: 'aidlc';
          initial?: boolean;
          engine?: 'native';
          primaryRepo?: string;
          methodologyReleaseId?: string;
          methodologyReleaseTest?: boolean;
          constructionGateAutonomy?: 'gated' | 'autonomous';
        }
      | {
          kind: 'git';
          baseBranches: Record<string, string>;
          sparseCheckout?: Record<string, string[]>;
        },
  ) =>
    listWrite(
      projectId,
      api.patch<Intent>(`/projects/${projectId}/intents/${intentId}`, {
        ifDraftRevision,
        configuration,
      }),
    ),
  // DRAFT-only header edit (the collaborative draft page's auto-save target):
  // title/prompt/scope/composedGrid/skipStageIds. 409 once the intent starts.
  draftEditState: (projectId: string, intentId: string) =>
    api.get<{ draftRevision: number; status: IntentStatus }>(
      `/projects/${projectId}/intents/${intentId}?editState=draft`,
    ),
  artifactEditState: (projectId: string, intentId: string, artifactId: string) =>
    api.get<{ editRevision: string | null; collaborationEpoch: string | null }>(
      `/projects/${projectId}/intents/${intentId}?editState=${encodeURIComponent(artifactId)}`,
    ),
  update: (
    projectId: string,
    intentId: string,
    patch: {
      ifDraftRevision: number;
      title?: string | null;
      prompt?: string | null;
      source?: NonNullable<CreateIntentInput['source']>;
      scope?: string;
      composedGrid?: Record<string, 'EXECUTE' | 'SKIP'> | null;
      skipStageIds?: string[] | null;
      // The stock scope the grid runs on. The server verifies it against the
      // pinned workflow's own scope vocabulary before it reaches a plan.
      policyScope?: string | null;
      // The per-intent AI-DLC settings, which the API only accepts in the same
      // body as the selection they belong to (400
      // `selection_required_with_settings` otherwise). `null` clears them.
      aidlcSettings?: Record<string, AidlcSettingValue> | null;
      // A raw BCP 47 tag; the server re-resolves the display names. `null`
      // clears the intent's language (no instruction), DRAFT only.
      conversationLanguage?: string | null;
      // Native drafts only: the model per CLI. A model id sets it, `null`
      // removes it, and a CLI left out keeps its model. A platform draft
      // ignores the field.
      cliModels?: Partial<Record<AgentCli, string | null>>;
    },
  ) => api.patch<Intent>(`/projects/${projectId}/intents/${intentId}`, patch),
  // ── Composer (Adaptive Workflows) ──
  // Start a composer session for a DRAFT: front mode from the draft text, or
  // report mode when a reportKey (from composeReportUpload) rides along.
  compose: (
    projectId: string,
    intentId: string,
    input: {
      instructions?: string;
      reportKey?: string;
      repoSignals?: Record<string, unknown>;
      mode?: 'inflight';
      agentCli?: AgentCli;
    } = {},
  ) => api.post<ComposeSession>(`/projects/${projectId}/intents/${intentId}/compose`, input),
  listComposes: (projectId: string, intentId: string, options?: ApiGetOptions) => {
    const path = `/projects/${projectId}/intents/${intentId}/composes`;
    return options
      ? api.get<{ composes: ComposeSession[] }>(path, options)
      : api.get<{ composes: ComposeSession[] }>(path);
  },
  // Presigned PUT for an external analysis report (report-mode input).
  composeReportUpload: (projectId: string, intentId: string) =>
    api.post<{ uploadUrl: string; key: string; expiresIn: number }>(
      `/projects/${projectId}/intents/${intentId}/compose-report-upload`,
      {},
    ),
  attachments: (projectId: string, intentId: string, options?: ApiGetOptions) => {
    const path = `/projects/${projectId}/intents/${intentId}/attachments`;
    type Result = { attachments: IntentAttachment[]; attachmentRevision: number };
    return options ? api.get<Result>(path, options) : api.get<Result>(path);
  },
  gateAttachments: (projectId: string, intentId: string, humanTaskId: string) =>
    api.get<{ attachments: IntentAttachment[]; attachmentRevision: number }>(
      `/projects/${projectId}/intents/${intentId}/attachments?humanTaskId=${encodeURIComponent(humanTaskId)}`,
    ),
  attachmentDownload: (
    projectId: string,
    intentId: string,
    attachmentId: string,
    preview = false,
  ) =>
    api.get<{ url: string }>(
      `/projects/${projectId}/intents/${intentId}/attachments?download=${encodeURIComponent(attachmentId)}${preview ? '&preview=true' : ''}`,
    ),
  trackerAttachments: (projectId: string, intentId: string) =>
    api.get<{ attachments?: TrackerAttachmentCandidate[]; reason?: string }>(
      `/projects/${projectId}/intents/${intentId}/attachments/import`,
    ),
  importTrackerAttachment: (projectId: string, intentId: string, attachmentId: string) =>
    api.post<TrackerAttachmentImportResult>(
      `/projects/${projectId}/intents/${intentId}/attachments/import`,
      { attachmentId },
    ),
  attachmentUploadUrls: (
    projectId: string,
    intentId: string,
    attachments: Array<{ filename: string; mimeType: string; size: number }>,
    humanTaskId?: string,
    questionIndex?: number | null,
  ) =>
    api.post<{ uploads: IntentAttachmentUpload[] }>(
      `/projects/${projectId}/intents/${intentId}/attachments/upload`,
      {
        attachments,
        ...(humanTaskId ? { humanTaskId } : {}),
        ...(questionIndex != null ? { questionIndex } : {}),
      },
    ),
  deleteAttachment: (
    projectId: string,
    intentId: string,
    attachmentId: string,
    attachmentRevision: number,
    humanTaskId?: string,
  ) =>
    api.delete(
      `/projects/${projectId}/intents/${intentId}/attachments/${encodeURIComponent(attachmentId)}?attachmentRevision=${attachmentRevision}${humanTaskId ? `&humanTaskId=${encodeURIComponent(humanTaskId)}` : ''}`,
    ),
  // In-flight reshape: replace the run's projection with a new composed grid
  // and relaunch at the first not-yet-done stage. Accepted only while the run
  // is parked (WAITING) or FAILED; the past is frozen server-side.
  recompose: (
    projectId: string,
    intentId: string,
    input: { composedGrid: Record<string, 'EXECUTE' | 'SKIP'>; scope?: string },
  ) => api.post<Intent>(`/projects/${projectId}/intents/${intentId}/recompose`, input),
  start: (
    projectId: string,
    intentId: string,
    input?: {
      agentCli?: AgentCli;
      skipStageIds?: string[];
      composedGrid?: Record<string, 'EXECUTE' | 'SKIP'> | null;
    },
  ) =>
    listWrite(
      projectId,
      api.post<Intent>(`/projects/${projectId}/intents/${intentId}/start`, input ?? {}),
    ),
  cancel: (projectId: string, intentId: string) =>
    listWrite(projectId, api.post<Intent>(`/projects/${projectId}/intents/${intentId}/cancel`, {})),
  exportWorkflow: (projectId: string, intentId: string, harness?: NativeExportHarness) =>
    api.post<NativeWorkflowExport>(
      `/projects/${projectId}/intents/${intentId}/export`,
      harness ? { harness } : {},
    ),
  // Permanent delete: removes the intent's graph data, process state and
  // realtime docs. Owner/admin only; refused (409) while RUNNING.
  delete: (projectId: string, intentId: string) =>
    listWrite(projectId, api.delete(`/projects/${projectId}/intents/${intentId}`)),
  // Steering rewind: restart the run from `fromStageId` (409 while RUNNING —
  // wait for the stage to park or finish). Guidance is optional: with it this
  // is a corrective rewind (a steering row the restarted stage consumes);
  // without it, a plain retry of the stage + everything after it.
  rewind: (
    projectId: string,
    intentId: string,
    input: { fromStageId: string; guidance?: string },
  ) =>
    api.post<{ intent: Intent; steering: IntentSteering | null }>(
      `/projects/${projectId}/intents/${intentId}/rewind`,
      input,
    ),
  previewDelivery: (projectId: string, intentId: string) =>
    api.post<DeliveryPreview>(`/projects/${projectId}/intents/${intentId}/delivery`, {
      preview: true,
    }),
  retryDelivery: (projectId: string, intentId: string, previewToken: string) =>
    api.post<{ delivery: IntentDelivery }>(`/projects/${projectId}/intents/${intentId}/delivery`, {
      previewToken,
    }),
  repair: (projectId: string, intentId: string) =>
    api.post<IntentRepairResult>(`/projects/${projectId}/intents/${intentId}/repair`, {}),
  // Re-attempt the durable callback for an already-recorded gate answer
  // (`intent.resumeRequired`). Idempotent: `resumed: false` means there was
  // nothing left to resume, which is a success, not an error.
  resume: (projectId: string, intentId: string) =>
    api.post<{ intent: Intent; resumed: boolean }>(
      `/projects/${projectId}/intents/${intentId}/resume`,
      {},
    ),
  answerGate: (projectId: string, intentId: string, humanTaskId: string, input: GateAnswer) =>
    api.post<IntentGate>(
      `/projects/${projectId}/intents/${intentId}/gates/${humanTaskId}/answer`,
      input,
    ),
  // Save the shared, unsubmitted answer to a pending question.
  saveGateDraft: (projectId: string, intentId: string, humanTaskId: string, draft: DraftAnswer) =>
    api.put<IntentGate>(
      `/projects/${projectId}/intents/${intentId}/gates/${humanTaskId}/draft`,
      draft,
    ),
  // Steering revision: correct an already-given answer. Delivered at the next
  // deterministic injection point (`delivery` says which).
  reviseGate: (projectId: string, intentId: string, humanTaskId: string, message: string) =>
    api.post<IntentSteering & { delivery: 'next-resume' | 'next-stage-start' }>(
      `/projects/${projectId}/intents/${intentId}/gates/${humanTaskId}/revise`,
      { message },
    ),
  // ── Post-hoc artifact editing ──
  // The pre-edit drift warning data: consuming stages, downstream closure,
  // and whether editing is currently blocked.
  artifactImpact: (projectId: string, intentId: string, artifactId: string) =>
    api.get<ArtifactImpact>(
      `/projects/${projectId}/intents/${intentId}/artifacts/${encodeURIComponent(artifactId)}/impact`,
    ),
  artifactVersions: (projectId: string, intentId: string, artifactId: string) =>
    api.get<ArtifactVersions>(
      `/projects/${projectId}/intents/${intentId}/artifacts/${encodeURIComponent(artifactId)}/versions`,
    ),
  artifactVersion: (projectId: string, intentId: string, artifactId: string, versionId: string) =>
    api.get<ArtifactVersion>(
      `/projects/${projectId}/intents/${intentId}/artifacts/${encodeURIComponent(artifactId)}/versions/${encodeURIComponent(versionId)}`,
    ),
  // Human "simple edit": persist the new content (409 while a stage is
  // actively running or a Quorum edit is active; a parked WAITING run is
  // editable — the backend records an artifact-edit steering row so the
  // resumed agent re-reads the document). The backend stamps provenance,
  // marks the downstream closure stale and re-derives the projection.
  updateArtifactContent: (
    projectId: string,
    intentId: string,
    artifactId: string,
    content: string,
    collaborationEpoch: string | null,
    ifEditRevision: string | null,
  ) =>
    api.put<{
      artifactId: string;
      editedAt: string;
      staleMarked: string[];
      derived: boolean;
      steering: IntentSteering | null;
    }>(
      `/projects/${projectId}/intents/${intentId}/artifacts/${encodeURIComponent(artifactId)}/content`,
      { content, collaborationEpoch, ifEditRevision },
    ),
  // Clear the drift marker: reviewed against the upstream edit, still valid.
  verifyArtifact: (projectId: string, intentId: string, artifactId: string, note?: string) =>
    api.post<{ artifactId: string; verifiedAt: string }>(
      `/projects/${projectId}/intents/${intentId}/artifacts/${encodeURIComponent(artifactId)}/verify`,
      note ? { note } : {},
    ),
  // Start a Quorum-supported edit: describe the change; Quorum plans the
  // downstream updates (human-approved), then applies them.
  startQuorumEdit: (
    projectId: string,
    intentId: string,
    artifactId: string,
    changeDescription: string,
  ) =>
    api.post<QuorumEdit>(
      `/projects/${projectId}/intents/${intentId}/artifacts/${encodeURIComponent(artifactId)}/quorum-edit`,
      { changeDescription },
    ),
  // Approve (optionally narrowing to a subset of plan artifacts) or reject
  // Quorum's update plan.
  decideQuorumEdit: (
    projectId: string,
    intentId: string,
    editId: string,
    input: { decision: 'approve' | 'reject'; approvedArtifactIds?: string[] },
  ) =>
    api.post<QuorumEdit>(
      `/projects/${projectId}/intents/${intentId}/quorum-edits/${editId}/decision`,
      input,
    ),
};
