// Argument schemas for every process-store method engine-data exposes, written
// from the method signatures in lambda/shared/v2-process-store.js.
//
// Each op lists its positional arguments, which of them name the execution, and
// which stage ids address a STAGE# row the call reads or writes. Unknown object
// keys are dropped (zod's default), so a field the store would act on but the
// runtime never sends cannot be smuggled through. `updateExecution`,
// `recordNativeWorkspace`, `recordNativeInstall` and `recordNativeConversation`
// are the strict schemas: they write META, so they accept only what the runtime
// sends.
import { z } from 'zod';
import {
  EXECUTION_STATUS,
  RECEIPT_KINDS,
  STAGE_STATE,
  isNativeExecution,
} from '../shared/v2-process-keys.js';
import {
  GIT_OBJECT_ID,
  NATIVE_CONVERSATION_LIMITS,
  NATIVE_INSTALL_LIMITS,
} from '../shared/v2-process-store.js';
import { customRuleDescriptor } from './blob-schemas.js';

const id = z.string().min(1);
const optionalId = id.nullable().optional();
const text = z.string().nullable().optional();
// Optional: zod 4 requires an object key whose schema is z.unknown() unless it
// is marked optional.
const json = z.unknown().optional();
const sectionIndex = z.number().int().nonnegative().nullable().optional();
const timestampOrNow = z
  .union([z.literal(true), z.string()])
  .nullable()
  .optional();
const consistentRead = z.object({ consistentRead: z.boolean().optional() }).optional();

// The worker's attempt identity. Rebuilt from these three fields only, so the
// store's ownership fence sees exactly what the dispatch carried.
const ownership = z.object({
  orchestratorRunId: id,
  stageCallbackId: id,
  stageInstanceId: id,
});

// Item keys and index projections decide which partition and which global
// listing a row lands in. No argument may name them; the store derives them.
export const RESERVED_ATTRIBUTES = Object.freeze([
  'pk',
  'sk',
  'GSI1PK',
  'GSI1SK',
  'GSI2PK',
  'GSI2SK',
  'GSI3PK',
  'GSI3SK',
]);

// Field names are interpolated into update-expression placeholders by
// updateQuorumEdit / updateCompose, so only plain attribute identifiers pass.
const fieldName = /^[A-Za-z][A-Za-z0-9_]*$/;
const patchFields = z
  .record(z.string(), z.unknown())
  .refine((fields) =>
    Object.keys(fields).every((key) => fieldName.test(key) && !RESERVED_ATTRIBUTES.includes(key)),
  )
  .optional();

const lane = { unitSlug: text, sectionIndex };

// One usage sample of a write that records spend (recordStageUsage,
// recordNativeConversation).
const usageSample = z.object({
  metrics: z.record(z.string(), z.number().nonnegative()),
  resolvedModel: text,
  creditRate: z.number().nullable().optional(),
  measured: z.boolean().optional(),
  incomplete: z.boolean().optional(),
});

// `checkMeta(args, meta, grant)` returns a denial reason (or null) for ops whose
// arguments must also agree with the execution's META row.
const op = ({ args, executionId, stageIds = () => [], checkMeta = () => null }) => ({
  args,
  executionId,
  stageIds,
  checkMeta,
});
const first = (args) => args[0];
const inputExecution = (args) => args[0].executionId;
const stageOf = (args) => [args[0].stageInstanceId];
const ownedStage = (input) => (input.ownership ? [input.ownership.stageInstanceId] : []);

// A checkpoint's rule refs are what export later reads from S3, so each one must
// be a rule the execution META lists, at the granted project's exact key, pinned
// to an object version. Anything else would let a runtime point a checkpoint at
// another project's (or any) `custom-rules/` object.
const customRuleRef = z.looseObject({ filename: id, s3Key: id, versionId: id });
const unlistedCustomRuleRef = ([checkpoint], meta, grant) => {
  const listed = new Set(
    (Array.isArray(meta.customRules) ? meta.customRules : [])
      .map((rule) => customRuleDescriptor(grant.projectId, rule))
      .filter(Boolean)
      .map(({ filename, s3Key }) => `${filename}\n${s3Key}`),
  );
  for (const ref of checkpoint.customRuleRefs ?? []) {
    const descriptor = customRuleDescriptor(grant.projectId, ref);
    if (!descriptor || descriptor.filename !== ref.filename) return 'scope_mismatch';
    if (!listed.has(`${descriptor.filename}\n${descriptor.s3Key}`)) return 'scope_mismatch';
  }
  return null;
};

// The stage rows of a native execution are a projection that the loop of its
// intent writes from what a turn reported (shared/native-progress.js). A
// native execution runs on no stage engine, so no job of it has a stage: the
// gateway refuses every call of it that names one (store-gateway.js), and
// this refuses the two calls that make a stage row and so name none yet.
const stageRowOfNative = (_args, meta) => (isNativeExecution(meta) ? 'scope_mismatch' : null);

// The start commits of a native workspace, under the store's own rules: each
// repository once, with a full commit id or null.
const nativeWorkspaceRepos = z
  .array(z.strictObject({ repo: id, startCommit: z.string().regex(GIT_OBJECT_ID).nullable() }))
  .min(1)
  .refine((repos) => new Set(repos.map(({ repo }) => repo)).size === repos.length);
// Only a native execution has the record, and it names exactly the execution's
// repositories: a runtime can neither record a commit for a repository the
// execution does not have nor leave one out. META lists a repository as its id
// or as an object with a `url`.
const otherThanExecutionRepos = ([{ repos }], meta) => {
  if (!isNativeExecution(meta)) return 'scope_mismatch';
  const owned = new Set(
    (Array.isArray(meta.repos) ? meta.repos : []).map((repo) =>
      typeof repo === 'string' ? repo : repo?.url,
    ),
  );
  return repos.length === owned.size && repos.every(({ repo }) => owned.has(repo))
    ? null
    : 'scope_mismatch';
};

// What the prepare step of a native intent installed of its methodology, held
// to the bounds of the store that writes it (recordNativeInstall).
const nativeInstall = z.strictObject({
  id: z.string().regex(NATIVE_INSTALL_LIMITS.id),
  version: id
    .max(NATIVE_INSTALL_LIMITS.versionLength)
    .refine((version) => !NATIVE_INSTALL_LIMITS.controlCharacter.test(version)),
  sources: z
    .array(
      z.strictObject({
        provider: id.optional(),
        repository: id.max(NATIVE_INSTALL_LIMITS.repositoryLength),
        ref: id
          .max(NATIVE_INSTALL_LIMITS.refLength)
          .refine((ref) => !NATIVE_INSTALL_LIMITS.whitespaceOrControlCharacter.test(ref))
          .nullable(),
        commit: z.string().regex(GIT_OBJECT_ID),
      }),
    )
    .min(1)
    .max(NATIVE_INSTALL_LIMITS.sources),
});
// Only a native execution whose checkouts are recorded has the record, and it
// names the methodology the intent was started with. Only the id is compared,
// not the repositories with the ones the setting names: reading those needs
// shared/native-methodology.js, which pulls in the Git provider adapters and an
// AWS SDK client that this bundle does not carry.
const otherThanCapturedMethodology = ([{ install }], meta) => {
  const captured = meta.nativeMethodology;
  const plain = captured !== null && typeof captured === 'object' && !Array.isArray(captured);
  // `install.id` passed the schema, so an equal captured id is a string too.
  return isNativeExecution(meta) && meta.nativeWorkspace && plain && captured.id === install.id
    ? null
    : 'scope_mismatch';
};

// The conversation of a native intent with its coding CLI, held to the bounds
// of the store that writes it (recordNativeConversation): per model, a number
// per metric.
const usageName = id.max(NATIVE_CONVERSATION_LIMITS.nameLength);
const nativeConversation = z.strictObject({
  cli: z.string().regex(NATIVE_CONVERSATION_LIMITS.cli),
  sessionId: z.string().regex(NATIVE_CONVERSATION_LIMITS.sessionId),
  usageTotals: z
    .record(
      usageName,
      z
        .record(usageName, z.number().nonnegative())
        .refine((metrics) => Object.keys(metrics).length <= NATIVE_CONVERSATION_LIMITS.metrics),
    )
    .refine((totals) => Object.keys(totals).length <= NATIVE_CONVERSATION_LIMITS.models),
});
// Only a native execution whose methodology is installed has a conversation,
// and it is one of the CLI the execution pinned when it started: a runtime
// cannot record the conversation of another CLI than the one the intent runs.
const otherThanPinnedCli = ([{ conversation }], meta) =>
  // `conversation.cli` passed the schema, so an equal pinned CLI is a string too.
  isNativeExecution(meta) && meta.nativeInstall && conversation.cli === meta.agentCli
    ? null
    : 'scope_mismatch';

export const STORE_OPS = Object.freeze({
  appendEvent: op({
    args: [
      z.object({
        executionId: id,
        type: id,
        stageInstanceId: optionalId,
        ...lane,
        actor: text,
        summary: text,
        payloadRef: json,
        detail: json,
      }),
    ],
    executionId: inputExecution,
  }),
  getStage: op({ args: [id, id, consistentRead], executionId: first }),
  getExecution: op({ args: [id, consistentRead], executionId: first }),
  updateStageState: op({
    args: [
      z.object({
        executionId: id,
        stageInstanceId: id,
        state: z.enum(STAGE_STATE),
        runtimeError: json,
        completedAt: timestampOrNow,
        parkedAt: timestampOrNow,
        cli: text,
        cliSessionId: text,
        resolvedModel: text,
        pendingHumanTaskId: optionalId,
        pendingCodeCommitRefs: json,
        ownership: ownership.nullable().optional(),
      }),
    ],
    executionId: inputExecution,
    stageIds: (args) => [args[0].stageInstanceId, ...ownedStage(args[0])],
  }),
  getHumanTask: op({ args: [id, id, consistentRead], executionId: first }),
  updateExecution: op({
    args: [
      z.strictObject({
        executionId: id,
        status: z.enum(EXECUTION_STATUS).optional(),
        currentPhase: text,
        currentStage: text,
        pendingHumanTaskId: optionalId,
        projectType: z.enum(['greenfield', 'brownfield']).optional(),
        // The runtime only ever clears the resume marker; setting one is the
        // control plane's answer path.
        resumeRequired: z.null().optional(),
        ifPendingHumanTaskId: id.optional(),
        ifOrchestratorRunId: id.optional(),
        ifResumeRequiredFor: id.optional(),
        ownership: ownership.nullable().optional(),
      }),
    ],
    executionId: inputExecution,
    stageIds: (args) => ownedStage(args[0]),
  }),
  // Written once by the runtime that prepared a native intent's workspace; the
  // store refuses a second record, and one of a launch that the row no longer
  // names (`ifDurableExecutionName`).
  recordNativeWorkspace: op({
    args: [
      z.strictObject({
        executionId: id,
        repos: nativeWorkspaceRepos,
        ifDurableExecutionName: id.optional(),
      }),
    ],
    executionId: inputExecution,
    checkMeta: otherThanExecutionRepos,
  }),
  // Written once by the runtime that installed a native intent's methodology,
  // after the workspace record; the store refuses a second record, and one of
  // a launch that the row no longer names (`ifDurableExecutionName`).
  recordNativeInstall: op({
    args: [
      z.strictObject({
        executionId: id,
        install: nativeInstall,
        ifDurableExecutionName: id.optional(),
      }),
    ],
    executionId: inputExecution,
    checkMeta: otherThanCapturedMethodology,
  }),
  // Written by every turn of a native intent, with the turn's usage samples;
  // each write replaces the record of the one before.
  recordNativeConversation: op({
    args: [
      z.strictObject({
        executionId: id,
        conversation: nativeConversation,
        samples: z.array(usageSample).max(NATIVE_CONVERSATION_LIMITS.samples).optional(),
        requestId: id.max(36).optional(),
        recordedAt: z.iso.datetime().optional(),
      }),
    ],
    executionId: inputExecution,
    checkMeta: otherThanPinnedCli,
  }),
  recordMetric: op({
    args: [
      z.object({
        executionId: id,
        stageInstanceId: optionalId,
        ...lane,
        metrics: z.record(z.string(), z.unknown()).nullable().optional(),
        resolvedModel: text,
        creditRate: z.number().nullable().optional(),
        measured: z.boolean().optional(),
        incomplete: z.boolean().optional(),
      }),
    ],
    executionId: inputExecution,
  }),
  // A stage's usage samples with its Claude session's usage totals so far, in
  // one write, so a resume records only its own spend
  // (agentcore/cli/claude-usage.js). Fenced to the stage attempt.
  recordStageUsage: op({
    args: [
      z.object({
        executionId: id,
        stageInstanceId: id,
        ...lane,
        samples: z.array(usageSample).max(20),
        cliUsageTotals: z
          .object({
            sessionId: id,
            totals: z.record(z.string(), z.record(z.string(), z.number().nonnegative())),
          })
          .nullable()
          .optional(),
        requestId: id.max(36),
        recordedAt: z.iso.datetime(),
        ownership: ownership.nullable().optional(),
      }),
    ],
    executionId: inputExecution,
    stageIds: (args) => [args[0].stageInstanceId],
  }),
  recordSensorRun: op({
    args: [
      z.object({
        executionId: id,
        stageInstanceId: id,
        ...lane,
        sensorId: id,
        kind: text,
        severity: text,
        result: id,
        held: z.boolean().optional(),
        detail: json,
      }),
    ],
    executionId: inputExecution,
    stageIds: stageOf,
  }),
  // Creates (or replaces) the stage row, so there is no row to resolve yet; the
  // row it writes is keyed by the grant's execution id.
  putStage: op({
    args: [
      z.object({
        executionId: id,
        stageInstanceId: id,
        stageId: optionalId,
        phase: text,
        state: z.enum(STAGE_STATE).optional(),
        attempt: z.number().int().nonnegative().optional(),
        workerId: text,
        cli: text,
        cliSessionId: text,
        resolvedModel: text,
        stageCallbackId: optionalId,
        pendingCodeCommitRefs: json,
        pendingHumanTaskId: optionalId,
        ...lane,
        aidlcRepoRef: json,
        ownership: ownership.nullable().optional(),
      }),
    ],
    executionId: inputExecution,
    checkMeta: stageRowOfNative,
  }),
  putReceipt: op({
    args: [
      z.object({
        executionId: id,
        kind: z.enum(RECEIPT_KINDS),
        stageInstanceId: id,
        attempt: z.number().int().nonnegative(),
        ...lane,
        ordinal: z.number().int().nullable().optional(),
        round: z.number().int().nullable().optional(),
        boundDigest: text,
        choice: json,
        decidedBy: text,
        decidedByName: text,
        humanTaskId: optionalId,
        detail: json,
      }),
    ],
    executionId: inputExecution,
    stageIds: stageOf,
  }),
  listReceipts: op({
    args: [
      id,
      z
        .object({
          kind: z.enum(RECEIPT_KINDS).nullable().optional(),
          stageInstanceId: optionalId,
          attempt: z.number().int().nonnegative().nullable().optional(),
          consistentRead: z.boolean().optional(),
        })
        .optional(),
    ],
    executionId: first,
    stageIds: (args) => (args[1]?.stageInstanceId ? [args[1].stageInstanceId] : []),
  }),
  getUnitPlan: op({ args: [id, consistentRead], executionId: first }),
  updateCompose: op({
    args: [
      z.object({
        executionId: id,
        composeId: id,
        state: id.optional(),
        fromStates: z.array(id).nullable().optional(),
        fields: patchFields,
      }),
    ],
    executionId: inputExecution,
  }),
  syncUnitRows: op({
    args: [
      z.object({
        executionId: id,
        units: z.array(
          z.object({
            slug: id.optional(),
            name: id.optional(),
            dependsOn: z.array(id).nullable().optional(),
            depends_on: z.array(id).nullable().optional(),
            kind: text,
          }),
        ),
        batches: z.array(z.array(id)).optional(),
        sectionIndexes: z.array(z.number().int().nonnegative().nullable()).optional(),
      }),
    ],
    executionId: inputExecution,
  }),
  supersedeHumanTask: op({
    args: [
      z.object({
        executionId: id,
        humanTaskId: id,
        supersededBy: text,
        ownership: ownership.nullable().optional(),
      }),
    ],
    executionId: inputExecution,
    stageIds: (args) => ownedStage(args[0]),
  }),
  resumeStageRow: op({
    args: [
      z.object({
        executionId: id,
        stageInstanceId: id,
        cli: text,
        cliSessionId: text,
        resolvedModel: text,
        stageCallbackId: optionalId,
        aidlcRepoRef: json,
        ownership: ownership.nullable().optional(),
      }),
    ],
    executionId: inputExecution,
    stageIds: (args) => [args[0].stageInstanceId, ...ownedStage(args[0])],
  }),
  // The store spreads the checkpoint into the item, so its shape is closed here:
  // exactly what buildWorkflowCheckpoint produces plus the ownership token.
  putWorkflowCheckpoint: op({
    args: [
      z.object({
        type: z.literal('WorkflowCheckpoint').optional(),
        executionId: id,
        checkpointId: id,
        orchestratorRunId: id,
        createdAt: z.string().optional(),
        sourceStageInstanceId: optionalId,
        process: json,
        artifactRefs: z.array(z.unknown()).optional(),
        customRuleRefs: z.array(customRuleRef).optional(),
      }),
    ],
    executionId: inputExecution,
    checkMeta: unlistedCustomRuleRef,
  }),
  putUnitPlan: op({
    args: [
      z.object({
        executionId: id,
        units: z.array(z.unknown()),
        batches: z.array(z.array(id)),
        sourceArtifactId: optionalId,
        producedByStageInstanceId: optionalId,
        skipMatrix: z.record(z.string(), z.unknown()).nullable().optional(),
        walkingSkeleton: optionalId,
        autonomyMode: text,
        promotedBy: text,
      }),
    ],
    executionId: inputExecution,
  }),
  markSteeringConsumed: op({
    args: [
      z.object({
        executionId: id,
        steerId: id,
        createdAt: id,
        stageInstanceId: optionalId,
      }),
    ],
    executionId: inputExecution,
    stageIds: (args) => (args[0].stageInstanceId ? [args[0].stageInstanceId] : []),
  }),
  markLoopBackArchived: op({
    args: [z.object({ executionId: id, stageInstanceId: id, loopBackId: id })],
    executionId: inputExecution,
    stageIds: stageOf,
  }),
  listSensorRuns: op({
    args: [id, z.object({ stageInstanceId: optionalId }).optional()],
    executionId: first,
    stageIds: (args) => (args[1]?.stageInstanceId ? [args[1].stageInstanceId] : []),
  }),
  listPendingSteering: op({ args: [id], executionId: first }),
  listEvents: op({ args: [id, consistentRead], executionId: first }),
  getExecutionRecords: op({
    args: [id, z.object({ includeOutputs: z.boolean().optional() }).optional()],
    executionId: first,
  }),
  createHumanTask: op({
    args: [
      z.object({
        executionId: id,
        stageInstanceId: optionalId,
        ...lane,
        kind: id,
        prompt: json,
        options: json,
        questions: json,
        skipTargets: json,
        recomposeTargets: json,
        nextStageId: optionalId,
        findings: json,
        detail: json,
        learningsRitual: json,
        loopBackTarget: json,
        loopBackReason: json,
        loopBackStatus: json,
        loopBackNote: json,
        humanTaskId: id.optional(),
        ownership: ownership.nullable().optional(),
        orchestratorRunId: optionalId,
      }),
    ],
    executionId: inputExecution,
    stageIds: (args) => [
      ...(args[0].stageInstanceId ? [args[0].stageInstanceId] : []),
      ...ownedStage(args[0]),
    ],
  }),
  // Exactly the fields init-ws seeds. Identity is checked against the grant by
  // the gateway; an existing row fails inside the store's own condition.
  createExecution: op({
    args: [
      z.object({
        executionId: id,
        projectId: id,
        intentId: id,
        status: z.enum(EXECUTION_STATUS).optional(),
        workflowId: optionalId,
        workflowVersion: z.union([z.number(), z.string()]).nullable().optional(),
        scope: text,
        startedBy: text,
        startedAt: z.string().optional(),
      }),
    ],
    executionId: inputExecution,
  }),
  // Claims (and may create) the stage row, so it cannot be resolved first.
  claimStageAttempt: op({
    args: [
      z.object({
        executionId: id,
        ownership,
        stageId: optionalId,
        phase: text,
      }),
    ],
    executionId: inputExecution,
    checkMeta: stageRowOfNative,
  }),
  appendOutput: op({
    args: [
      z.object({
        executionId: id,
        stageInstanceId: optionalId,
        ...lane,
        kind: z.string().optional(),
        content: json,
        display: json,
      }),
    ],
    executionId: inputExecution,
  }),
  raiseStageCounter: op({
    args: [
      z.object({
        executionId: id,
        stageInstanceId: id,
        field: id,
        to: z.number().int(),
      }),
    ],
    executionId: inputExecution,
    stageIds: stageOf,
  }),
  recordCommitDescriptionUse: op({
    args: [
      z.object({
        executionId: id,
        stageInstanceId: id,
        descriptionId: id,
        repos: z.array(id).min(1),
      }),
    ],
    executionId: inputExecution,
    stageIds: stageOf,
  }),
  getQuorumEdit: op({ args: [id, id], executionId: first }),
  updateQuorumEdit: op({
    args: [
      z.object({
        executionId: id,
        editId: id,
        state: id.optional(),
        fromStates: z.array(id).nullable().optional(),
        fields: patchFields,
      }),
    ],
    executionId: inputExecution,
  }),
  recordGraphRead: op({
    args: [
      z.object({
        executionId: id,
        stageInstanceId: optionalId,
        ...lane,
        tool: id,
        bytes: z.number().nonnegative().optional(),
        resultCount: z.number().int().nullable().optional(),
        args: json,
      }),
    ],
    executionId: inputExecution,
  }),
  setLoopBackRecommendation: op({
    args: [z.object({ executionId: id, stageInstanceId: id, reason: text })],
    executionId: inputExecution,
    stageIds: stageOf,
  }),
  getReceipt: op({
    args: [
      id,
      z.object({
        kind: z.enum(RECEIPT_KINDS),
        stageInstanceId: id,
        attempt: z.number().int().nonnegative(),
        unitSlug: text,
        ordinal: z.number().int().nullable().optional(),
        round: z.number().int().nullable().optional(),
      }),
    ],
    executionId: first,
    stageIds: (args) => [args[1].stageInstanceId],
  }),
});
