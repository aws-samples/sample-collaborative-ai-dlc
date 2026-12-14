import { inventoryReferenceWrites, scopeActivityWrites } from './agent-auth-inventory.js';
// V2 process store — the thin DynamoDB I/O shell over the pure key scheme +
// record builders in v2-process-keys.js. The AgentCore container uses this to
// write execution/stage/event/human/metric state; a future trigger/resume
// lambda uses the same store to read execution state and answer human gates.
//
// Conventions mirror the codebase: a factory `createProcessStore({ ddb, tableName })`
// returning bound methods, conditional writes guarding state transitions, and an
// injectable clock/ids so tests stay deterministic. No business (Neptune) writes
// happen here — this is process state only.

import { randomUUID } from 'node:crypto';
import {
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { readNativePlan } from './native-progress.js';
import { LOOP_BACK_LIMIT } from './stage-loopback.js';
import {
  META,
  NATIVE_ENGINE,
  deliveryKey,
  maintenanceCursorKey,
  executionMetaKey,
  outputKey,
  workflowCheckpointKey,
  stageKey,
  humanTaskKey,
  steeringKey,
  unitPlanKey,
  unitKey,
  unitPrKey,
  feedbackBatchKey,
  unitLaneId,
  quorumEditKey,
  composeKey,
  trackerSyncKey,
  receiptKey,
  executionPk,
  projectPk,
  projectStatusIndex,
  executionTypeStateIndex,
  activeExecutionIndex,
  unitPrWaitIndex,
  trackerSyncIndex,
  TRACKER_SYNCS_INDEX_PK,
  ACTIVE_EXECUTIONS_INDEX_PK,
  PR_WAITS_INDEX_PK,
  buildExecutionMeta,
  buildStageRow,
  buildEventRow,
  buildHumanTaskRow,
  buildMetricRow,
  buildGraphReadRow,
  buildSensorRow,
  buildSteeringRow,
  buildOutputRow,
  buildUnitPlanRow,
  buildUnitRow,
  buildUnitPrRow,
  buildFeedbackBatchRow,
  buildFeedbackCommentRow,
  buildQuorumEditRow,
  buildComposeRow,
  buildTrackerSyncRow,
  buildReceiptRow,
  UNIT_STATES,
  UNIT_PR_STATES,
  FEEDBACK_STATES,
  QUORUM_EDIT_STATES,
  COMPOSE_STATES,
  TRACKER_SYNC_STATES,
  TRACKER_SYNC_TERMINAL_STATES,
  RECEIPT_KINDS,
  CONSTRUCTION_AUTONOMY_MODES,
  ACTIVE_EXECUTION_STATUSES,
  EXECUTION_STATUS,
  STAGE_STATE,
} from './v2-process-keys.js';

const bySk = (a, b) => a.sk.localeCompare(b.sk);

// Only the explicit DRAFT configuration operation can write these coordinates.
// Business content, attachments, credentials and execution ownership stay out.
const DRAFT_CONFIGURATION_FIELDS = new Set([
  'configurationPending',
  'engine',
  'primaryRepo',
  'workflowId',
  'workflowVersion',
  'aidlcRepoRef',
  'methodologyPins',
  'methodologyRelease',
  'methodologyReleaseTest',
  'scope',
  'branch',
  'baseBranch',
  'baseBranches',
  'sparseCheckout',
  'repos',
  'repoProviders',
  'gitProvider',
  'cliModels',
  'tierModels',
  'mcpServersByTier',
  'customRules',
  'conversationLanguage',
  'environment',
  'deriveEnrichment',
  'parkReleaseSeconds',
  'maxParallelUnits',
  'prStrategy',
  'laneSyncPolicy',
  'constructionGateAutonomy',
  'constructionGateAutonomyGrant',
  'stageSkipping',
  'skipStageIds',
  'composedGrid',
  'policyScope',
  'aidlcSettings',
  'planWarnings',
]);

// A DynamoDB Query returns at most 1MB per page; a long run's partition (agent
// output chunks alone can exceed that) silently truncates without this loop.
// Always drain LastEvaluatedKey so callers see the COMPLETE record set — the
// detail DTO rendering stages as PENDING because STAGE# rows sorted past the
// first page was exactly this bug.
const queryAll = async (ddb, input) => {
  const items = [];
  let ExclusiveStartKey;
  do {
    const page = await ddb.send(new QueryCommand({ ...input, ExclusiveStartKey }));
    items.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
};

// queryAll that stops at the first page boundary after `budget` bytes of items
// (JSON size). `more` is true when the range was not drained; the next page may
// still be empty.
const queryUntilBytes = async (ddb, input, budget) => {
  const items = [];
  let bytes = 0;
  let ExclusiveStartKey;
  do {
    const page = await ddb.send(new QueryCommand({ ...input, ExclusiveStartKey }));
    for (const item of page.Items ?? []) {
      items.push(item);
      bytes += Buffer.byteLength(JSON.stringify(item));
    }
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey && bytes < budget);
  return { items, more: Boolean(ExclusiveStartKey) };
};

// META writes that also index the credential binding run as a transaction,
// so a failed META condition arrives as TransactionCanceledException. Callers
// expect the single-item ConditionalCheckFailedException, so translate it
// when the META write (always the first item) was the one that failed.
const metaConditionFailure = (error, message) =>
  error?.name === 'TransactionCanceledException' &&
  error.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed'
    ? Object.assign(new Error(message), {
        name: 'ConditionalCheckFailedException',
        cause: error,
      })
    : error;

// Worker writes fence ownership in transactions that include META, which
// appendOutput, the orchestrator and sibling lanes write constantly. DynamoDB
// rejects (never applies) a write that collides with an in-flight transaction
// on the same item, and the SDK does not retry that rejection.
const TRANSACTION_CONFLICT_ATTEMPTS = 5;
const isTransactionConflict = (error) =>
  error?.name === 'TransactionConflictException' ||
  (error?.name === 'TransactionCanceledException' &&
    Boolean(error.CancellationReasons?.some((reason) => reason?.Code === 'TransactionConflict')) &&
    error.CancellationReasons.every((reason) =>
      ['None', 'TransactionConflict'].includes(reason?.Code ?? 'None'),
    ));
const conflictBackoffMs = (attempt) => 10 * 2 ** (attempt - 1) * (1 + Math.random());
const retryTransactionConflicts = (client) => ({
  send: async (command, ...rest) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await client.send(command, ...rest);
      } catch (error) {
        if (!isTransactionConflict(error) || attempt >= TRANSACTION_CONFLICT_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, conflictBackoffMs(attempt)));
      }
    }
  },
});

// A write whose execution id is missing builds the partition `EXEC#undefined`
// (or `EXEC#`, `EXEC#null`). An UpdateItem or PutItem on that key creates a real
// row, and the row is picked up by the ACTIVE_EXECUTIONS index like any other, so
// a single bad caller leaves an orphan execution that blocks deployments until it
// is deleted by hand. Every command this store sends goes through the client
// below, and the store builds those commands from its own imports, so the checks
// can use `instanceof`. Covered: Put, Update and the Put/Update items of a
// TransactWrite (the store has no BatchWrite Put). Deletes and condition checks
// stay allowed so an orphan can still be cleaned up.
const PHANTOM_EXECUTION_PK = /^EXEC#(undefined|null)?$/;
const phantomExecutionPk = (key) =>
  typeof key?.pk === 'string' && PHANTOM_EXECUTION_PK.test(key.pk.trim());
const writesPhantomExecution = (command) => {
  const input = command?.input ?? {};
  if (command instanceof PutCommand) return phantomExecutionPk(input.Item);
  if (command instanceof UpdateCommand) return phantomExecutionPk(input.Key);
  if (command instanceof TransactWriteCommand) {
    return (input.TransactItems ?? []).some(
      (item) => phantomExecutionPk(item.Put?.Item) || phantomExecutionPk(item.Update?.Key),
    );
  }
  return false;
};
const rejectPhantomExecutionWrites = (client) => ({
  send: async (command, ...rest) => {
    if (writesPhantomExecution(command)) {
      throw Object.assign(new Error('executionId is required to write execution state'), {
        name: 'InvalidExecutionIdError',
        statusCode: 400,
      });
    }
    return client.send(command, ...rest);
  },
});

const snapshotCondition = (row, fields) => {
  if (!row) return { ConditionExpression: 'attribute_not_exists(pk)' };
  const names = {};
  const values = {};
  const conditions = fields.map((field, index) => {
    names[`#s${index}`] = field;
    if (row[field] === undefined) return `attribute_not_exists(#s${index})`;
    values[`:s${index}`] = row[field];
    return `#s${index} = :s${index}`;
  });
  return {
    ConditionExpression: `attribute_exists(pk) AND ${conditions.join(' AND ')}`,
    ExpressionAttributeNames: names,
    ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
  };
};

// A non-empty DynamoDB string set of grant jtis, or null (pendingGrantRetirements).
const pendingGrantIdSet = (grantIds) => {
  const unique = [...new Set((grantIds ?? []).filter((id) => typeof id === 'string' && id))];
  return unique.length ? new Set(unique) : null;
};

const laneIdOf = (row) => unitLaneId(row.sectionIndex ?? null, row.slug);

// Key condition for one sparse GSI3 maintenance partition, optionally starting
// strictly after a GSI3SK. The range condition does not need the row at `after`
// to still exist, so a sweep resumes past a row that has since left the index.
// A sweep cursor relies on each GSI3SK being unique within its partition.
// DynamoDB caps a sort key at 1024 bytes; a longer stored cursor is invalid.
const MAX_CURSOR_KEY_BYTES = 1024;
const maintenanceIndexQuery = (partition, after) =>
  after
    ? {
        KeyConditionExpression: 'GSI3PK = :pk AND GSI3SK > :after',
        ExpressionAttributeValues: { ':pk': partition, ':after': after },
      }
    : {
        KeyConditionExpression: 'GSI3PK = :pk',
        ExpressionAttributeValues: { ':pk': partition },
      };

// Paged intents list cursor: GSI1's LastEvaluatedKey, nothing else.
const LIST_CURSOR_KEYS = ['GSI1PK', 'GSI1SK', 'pk', 'sk'];
const invalidListCursor = () =>
  Object.assign(new Error('Intent list cursor is outside its project/status scope'), {
    statusCode: 400,
  });

// A full Git object id in lower-case hex: 40 characters (SHA-1) or 64 (SHA-256).
const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// The record of a native intent's methodology install (recordNativeInstall).
// The row keeps it for the life of the intent and members are shown the
// version, so every part is bounded and the shown text holds no control
// character.
const NATIVE_INSTALL_KEYS = ['id', 'version', 'sources'];
const NATIVE_INSTALL_SOURCE_KEYS = ['provider', 'repository', 'ref', 'commit'];
// The bounds, which the engine-data gateway holds a call to as well.
const NATIVE_INSTALL_LIMITS = Object.freeze({
  id: /^[a-z0-9-]{1,64}$/,
  versionLength: 100,
  sources: 50,
  repositoryLength: 500,
  refLength: 255,
  controlCharacter: /\p{Cc}/u,
  whitespaceOrControlCharacter: /[\s\p{Cc}]/u,
});

// The record of a native intent's conversation with its coding CLI
// (recordNativeConversation). Every turn writes it to the row again, so every
// part is bounded here as well.
const NATIVE_CONVERSATION_KEYS = ['cli', 'sessionId', 'usageTotals'];
// The bounds, which the engine-data gateway holds a call to as well. The usage
// totals are per model, a number per metric: `models` and `metrics` bound how
// many of each, `nameLength` the name of either.
const NATIVE_CONVERSATION_LIMITS = Object.freeze({
  cli: /^[a-z][a-z0-9-]{0,31}$/,
  sessionId: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
  models: 50,
  metrics: 20,
  nameLength: 200,
  samples: 20,
});

// An object that is neither null nor a list.
const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// An object whose keys are all among `keys`. A record that is written once is
// not given a key nobody reads.
const hasOnlyKeys = (value, keys) =>
  isPlainObject(value) && Object.keys(value).every((key) => keys.includes(key));

// The first launch of an intent (DRAFT to CREATED) and the rollback of that
// launch: the only writes that capture a setting of the platform or the space
// onto the row.
const isFirstLaunchOrItsRollback = (status, fromStatus) =>
  (status === 'CREATED' && fromStatus === 'DRAFT') ||
  (status === 'DRAFT' && fromStatus === 'CREATED');

// The methodology a native intent is started with, as the row holds it:
// `{ id, settings }` with `settings: null` for the default of the methodology,
// or null for none. Shape only; the rules are parseCapturedNativeMethodology
// (native-methodology.js).
const NATIVE_METHODOLOGY_KEYS = ['id', 'settings'];
const isCapturedMethodologyShape = (value) =>
  value === null ||
  (hasOnlyKeys(value, NATIVE_METHODOLOGY_KEYS) &&
    typeof value.id === 'string' &&
    value.id !== '' &&
    (value.settings === null || isPlainObject(value.settings)));

// The launch of an intent that was started before, and the rollback of such a
// launch: an intent that failed, or that was never picked up, is started again.
const isRelaunchOrItsRollback = (status, fromStatus) =>
  (status === 'CREATED' && (fromStatus === 'FAILED' || fromStatus === 'CREATED')) ||
  (status === 'FAILED' && fromStatus === 'CREATED');

// ── Start over of a native intent ────────────────────────────────────────────
// Four records on the row say that the workspace of a native intent is set up
// and in use: its checkouts, its install, its conversation, and the mark that
// the work has begun. Each is written by the job or the loop that made it, and
// nothing changes it afterwards. One launch takes all four off the row: the
// one that starts an intent over, which failed or was cancelled. The runtime
// then finds a row without them and sets the workspace up anew. `nativeRecords`
// is that operation: null in the launch, and in the rollback of the launch the
// records as the launch found them.
//
// The same launch marks the row (`nativeStartOver`): the launch the row is in
// starts the intent over. The loop of the intent reads the mark, and takes it
// off the row with its claim. Until a loop has claimed, the mark stays, also
// when the intent is launched again because no loop came: a start over stays
// one until a loop has begun it.
const NATIVE_RECORDS = ['nativeWorkspace', 'nativeInstall', 'nativeConversation', 'nativeBegun'];
const START_OVER_MARK = 'nativeStartOver';
// The plan of a native intent on its row: the phases and stages its
// methodology reported. The loop of the intent writes it from the report of a
// turn, with the stage the intent is at (writeNativeStages).
const NATIVE_PLAN = 'nativePlan';
// How many stage rows go with one condition on the run: a transaction holds a
// hundred writes, and the condition is one of them.
const NATIVE_STAGE_WRITES = 99;
const STARTED_OVER_FROM = ['FAILED', 'CANCELLED'];

// The launch that starts a native intent over.
const isStartOverLaunch = ({ nativeRecords, status, fromStatus }) =>
  nativeRecords === null && status === 'CREATED' && STARTED_OVER_FROM.includes(fromStatus);

// The rollback of that launch. It is for the launch of its own request, and
// only while no loop has claimed it: a loop that began all the same has the
// workspace emptied, and records that were put back would name what is gone.
const isStartOverRollback = ({
  nativeRecords,
  status,
  fromStatus,
  ifDurableExecutionName,
  ifOrchestratorUnclaimed,
}) =>
  isPlainObject(nativeRecords) &&
  STARTED_OVER_FROM.includes(status) &&
  fromStatus === 'CREATED' &&
  Boolean(ifDurableExecutionName) &&
  ifOrchestratorUnclaimed === true;

// What a rollback may put back as one of the records: a record is an object,
// and the mark is `true`.
const isNativeRecord = (field, value) =>
  field === 'nativeBegun' ? value === true : isPlainObject(value);

// What the rollback of a start over puts back: the records that the row held,
// and whether it held the mark of a start over before this launch.
const restoreNativeRecords = (nativeRecords, { sets, values, removes, conditions }) => {
  if (!hasOnlyKeys(nativeRecords, [...NATIVE_RECORDS, START_OVER_MARK])) {
    throw new Error('Only the records of a native workspace are put back');
  }
  for (const field of NATIVE_RECORDS) {
    const value = nativeRecords[field];
    if (value === undefined || value === null) continue;
    if (!isNativeRecord(field, value)) throw new Error(`${field} is not a record of the row`);
    sets.push(`${field} = :restored${field}`);
    values[`:restored${field}`] = value;
  }
  const marked = nativeRecords[START_OVER_MARK] ?? null;
  if (marked !== null && marked !== true) {
    throw new Error(`${START_OVER_MARK} is the mark of a start over, or it is not there`);
  }
  // The launch set the mark. A row that held it before keeps it: the start
  // over of before was not begun, and still is to be.
  if (marked === null) removes.push(START_OVER_MARK);
  // Nothing was recorded since the launch: a record that a job wrote
  // meanwhile is the newer one, and stays.
  conditions.push(...NATIVE_RECORDS.map((field) => `attribute_not_exists(${field})`));
};

// The part of an execution update that takes the records of a native
// workspace off the row and marks the start over, or puts back what the row
// held. Throws for any other write, and for a record of another shape, before
// anything is sent.
const writeNativeRecords = (input, expr) => {
  const launch = isStartOverLaunch(input);
  if (!launch && !isStartOverRollback(input)) {
    throw new Error(
      'The records of a native workspace are only taken off the row by the launch that starts the intent over',
    );
  }
  expr.names['#engine'] = 'engine';
  expr.values[':nativeEngine'] = 'native';
  expr.conditions.push('#engine = :nativeEngine');
  if (!launch) {
    restoreNativeRecords(input.nativeRecords, expr);
    return;
  }
  expr.removes.push(...NATIVE_RECORDS);
  expr.sets.push(`${START_OVER_MARK} = :startsOver`);
  expr.values[':startsOver'] = true;
};

// The part of an execution update that takes the mark of a start over off the
// row: the claim of the loop that begins it, and nothing else. Throws for any
// other write and any other value, before anything is sent.
const clearStartOverMark = (
  { nativeStartOver, status, fromStatus, orchestratorRunId },
  { sets, values, removes },
) => {
  if (
    nativeStartOver !== null ||
    status !== undefined ||
    fromStatus !== 'CREATED' ||
    typeof orchestratorRunId !== 'string' ||
    orchestratorRunId === ''
  ) {
    throw new Error('The mark of a start over is taken off the row by the claim of its loop');
  }
  // The progress of the attempt before goes with the mark: its plan, and the
  // stage the intent was at. This loop empties the workspace it was read from.
  // A page shows no stage rows without a plan, and the first report of the new
  // attempt writes the plan and the rows anew.
  removes.push(START_OVER_MARK, NATIVE_PLAN);
  sets.push('currentPhase = :noStage', 'currentStage = :noStage');
  values[':noStage'] = null;
};

// The part of an execution update that writes `nativeMethodology`, added to
// the clauses of that update: SET for a value, and REMOVE for null, so that a
// row without the field is a draft that follows its space. An intent follows
// its space until its methodology is installed: the first launch captures the
// setting, and a launch that starts the intent again captures it anew while
// the row records no install (`nativeInstall`), which that write is then
// conditional on. From the install on the intent keeps what it was installed
// with. The launch that starts an intent over takes the install off the row in
// the same write, so it captures the setting whatever the row records. Throws
// for a write that is no launch or rollback of one, and for a value of another
// shape, before anything is sent.
const writeCapturedMethodology = (input, { sets, values, removes, conditions }) => {
  const { nativeMethodology, status, fromStatus } = input;
  const first = isFirstLaunchOrItsRollback(status, fromStatus);
  const startsOver = isStartOverLaunch(input);
  if (
    (!first &&
      !startsOver &&
      !isStartOverRollback(input) &&
      !isRelaunchOrItsRollback(status, fromStatus)) ||
    !isCapturedMethodologyShape(nativeMethodology)
  ) {
    throw new Error(
      'The methodology of a native intent can only be captured during a conditional launch',
    );
  }
  if (nativeMethodology === null) {
    removes.push('nativeMethodology');
  } else {
    sets.push('nativeMethodology = :nativeMethodology');
    values[':nativeMethodology'] = {
      id: nativeMethodology.id,
      settings: nativeMethodology.settings,
    };
  }
  if (!first && !startsOver) conditions.push('attribute_not_exists(nativeInstall)');
};

// The part of an execution update that marks the work of a native intent as
// begun: a turn ended with work of the intent in the records of its
// methodology. The loop of the intent writes it, under its run, and nothing
// else does; a resume reads it. Throws for any other value and for a write
// without the run, before anything is sent.
const writeNativeBegun = ({ nativeBegun, ifOrchestratorRunId }, { sets, values }) => {
  if (nativeBegun !== true || !ifOrchestratorRunId) {
    throw new Error('The work of a native intent is marked as begun by the run that owns it');
  }
  sets.push('nativeBegun = :nativeBegun');
  values[':nativeBegun'] = true;
};

// ── The update of an execution row ───────────────────────────────────────────
// updateExecution collects one update of the META row in an `expr`: the `sets`
// and `removes` of the expression, the `names` and `values` it refers to, and
// the `conditions` of the write. What follows adds to it.

// SET a field of the row.
const setField = ({ sets, values }, field, placeholder, value) => {
  sets.push(`${field} = ${placeholder}`);
  values[placeholder] = value;
};

// SET a field whose name is a reserved word of DynamoDB.
const setReservedField = (expr, field, placeholder, value) => {
  expr.names[`#${field}`] = field;
  setField(expr, `#${field}`, placeholder, value);
};

// SET a field, or REMOVE it for null.
const setOrRemoveField = (expr, field, placeholder, value) => {
  if (value === null) expr.removes.push(field);
  else setField(expr, field, placeholder, value);
};

// What the row stores of a map or of a list: null for one that holds nothing.
const filledMap = (value) => (value && Object.keys(value).length ? value : null);
const filledList = (value) => (Array.isArray(value) && value.length ? value : null);

const isMapOrNull = (value) => value === null || isPlainObject(value);

// A revision that a caller read of the row: a whole number from zero.
const isRevision = (value) => Number.isSafeInteger(value) && value >= 0;

// The writer of one field, `(input, expr)`: it runs when the caller gave the
// field.
const whenGiven = (field, write) => (input, expr) => {
  if (input[field] !== undefined) write(input, expr);
};

// A field that is stored as it was given.
const asGiven = (field, placeholder) =>
  whenGiven(field, (input, expr) => setField(expr, field, placeholder, input[field]));

// A field that takes a string or null.
const stringOrNull = (field, placeholder) =>
  whenGiven(field, (input, expr) => {
    const value = input[field];
    if (value !== null && typeof value !== 'string') {
      throw new Error(`${field} must be a string or null`);
    }
    setField(expr, field, placeholder, value);
  });

// A field that takes a list.
const listOf = (field, placeholder) =>
  whenGiven(field, (input, expr) => {
    if (!Array.isArray(input[field])) throw new Error(`${field} must be an array`);
    setField(expr, field, placeholder, input[field]);
  });

// A field that null REMOVEs rather than sets, so a row that never had the
// field keeps the shape it always had.
const removedByNull = (field, placeholder) =>
  whenGiven(field, (input, expr) => setOrRemoveField(expr, field, placeholder, input[field]));

// A field that takes a construction autonomy mode or null. Validated at the
// write so a malformed answer can never poison the scheduling mode.
const autonomyModeOrNull = (field, placeholder) =>
  whenGiven(field, (input, expr) => {
    const mode = input[field];
    if (mode !== null && !CONSTRUCTION_AUTONOMY_MODES.includes(mode)) {
      throw new Error(`invalid ${field}: ${mode}`);
    }
    setField(expr, field, placeholder, mode);
  });

// The explicit DRAFT configuration operation: the coordinates of a draft, on
// the revision of the draft that the caller read.
const writeDraftConfiguration = whenGiven(
  'draftConfiguration',
  ({ draftConfiguration, fromStatus, status, ifDraftRevision }, { sets, names, values }) => {
    if (
      fromStatus !== 'DRAFT' ||
      status !== undefined ||
      !isRevision(ifDraftRevision) ||
      !isPlainObject(draftConfiguration)
    ) {
      throw new Error('Draft configuration requires a DRAFT revision precondition');
    }
    for (const [field, value] of Object.entries(draftConfiguration)) {
      if (!DRAFT_CONFIGURATION_FIELDS.has(field))
        throw new Error(`Not a draft configuration field: ${field}`);
      const key = `draftConfig${field}`;
      names[`#${key}`] = field;
      values[`:${key}`] = value;
      sets.push(`#${key} = :${key}`);
    }
  },
);

const isFailureShape = (value) =>
  isPlainObject(value) &&
  typeof value.code === 'string' &&
  value.code !== '' &&
  typeof value.message === 'string' &&
  value.message !== '';

const isLanguageShape = (value) =>
  isPlainObject(value) && typeof value.tag === 'string' && value.tag !== '';

// The lists of attachments of the row. A write to one of them moves the
// revision of the attachments on from the one the caller read.
const ATTACHMENT_LISTS = ['attachments', 'answerAttachments', 'pendingGateAttachments'];
const writeAttachmentRevision = (input, expr) => {
  if (ATTACHMENT_LISTS.every((field) => input[field] === undefined)) return;
  const { ifAttachmentRevision } = input;
  if (!Number.isInteger(ifAttachmentRevision) || ifAttachmentRevision < 0) {
    throw new Error(
      'ifAttachmentRevision must be a non-negative integer when updating attachments',
    );
  }
  setField(expr, 'attachmentRevision', ':nextAttachmentRevision', ifAttachmentRevision + 1);
};

// The fields that a browser's preflight of a draft reads. A write to one of
// them moves the revision of the draft on: from the one the caller read, or by
// one for a writer that read none.
const DRAFT_REVISION_FIELDS = [
  'title',
  'prompt',
  'scope',
  'composedGrid',
  'policyScope',
  'skipStageIds',
  'aidlcSettings',
  'conversationLanguage',
  'cliModels',
];
const writeDraftRevision = (input, expr) => {
  const { ifDraftRevision = null } = input;
  if (ifDraftRevision !== null) {
    if (!isRevision(ifDraftRevision))
      throw new Error('ifDraftRevision must be a non-negative integer');
    setField(expr, 'draftRevision', ':nextDraftRevision', ifDraftRevision + 1);
  } else if (DRAFT_REVISION_FIELDS.some((field) => input[field] !== undefined)) {
    // Composer/orchestrator changes invalidate a browser's preflight too.
    expr.sets.push('draftRevision = if_not_exists(draftRevision, :draftZero) + :draftOne');
    expr.values[':draftZero'] = 0;
    expr.values[':draftOne'] = 1;
  }
};

// What a caller may write of an execution row besides its status and the
// configuration of a draft, one entry per field, in the order the clauses stand
// in the expression. An entry runs when the caller gave its field: it throws
// for a value the row does not take, before anything is sent, and adds its
// clause. The store validates shape; the callers own the lifecycle rules,
// unless an entry says otherwise. A new field is a new entry.
const EXECUTION_FIELDS = [
  asGiven('currentPhase', ':cp'),
  asGiven('currentStage', ':cs'),
  asGiven('pendingHumanTaskId', ':ph'),
  asGiven('completedAt', ':ca'),
  asGiven('completionValidation', ':completionValidation'),
  asGiven('failureReason', ':fr'),
  whenGiven('failure', ({ failure }, expr) => {
    if (failure !== null && !isFailureShape(failure)) {
      throw new Error('failure must be {code, message} or null');
    }
    const stored = failure === null ? null : { code: failure.code, message: failure.message };
    setReservedField(expr, 'failure', ':failure', stored);
  }),
  asGiven('startedBy', ':sby'),
  asGiven('starterName', ':snm'),
  asGiven('starterEmail', ':sem'),
  stringOrNull('agentCli', ':acl'),
  whenGiven('credentialBinding', ({ credentialBinding }, expr) => {
    if (!isMapOrNull(credentialBinding)) {
      throw new Error('credentialBinding must be an object or null');
    }
    setField(expr, 'credentialBinding', ':acb', credentialBinding);
  }),
  whenGiven('agentSandbox', ({ agentSandbox, status, fromStatus }, expr) => {
    if (
      !isFirstLaunchOrItsRollback(status, fromStatus) ||
      (agentSandbox !== null &&
        (typeof agentSandbox !== 'object' || typeof agentSandbox.enabled !== 'boolean'))
    ) {
      throw new Error('Sandbox settings can only be captured during the first conditional launch');
    }
    setField(expr, 'agentSandbox', ':sandbox', agentSandbox);
  }),
  // The methodology a native intent is started with, `{ id, settings }`
  // (shared/native-methodology.js, which owns the rules; the store validates
  // shape). Captured with the first launch, and anew by a launch that starts
  // the intent again while no install is recorded. null REMOVEs it.
  whenGiven('nativeMethodology', writeCapturedMethodology),
  // The mark that the work of a native intent has begun. Only `true`, and
  // only under the run that owns the row.
  whenGiven('nativeBegun', writeNativeBegun),
  // The records of a native workspace, taken off the row by the launch that
  // starts the intent over, and put back by the rollback of that launch.
  whenGiven('nativeRecords', writeNativeRecords),
  // The mark of a start over, taken off the row by the claim of its loop.
  whenGiven('nativeStartOver', clearStartOverMark),
  whenGiven('mcpServersByTier', ({ mcpServersByTier, status, fromStatus }, expr) => {
    if (status !== 'CREATED' || !fromStatus) {
      throw new Error('MCP settings can only be replaced during a conditional launch');
    }
    setField(expr, 'mcpServersByTier', ':mcp', mcpServersByTier);
    expr.removes.push('customMcpServers');
  }),
  asGiven('orchestratorRunId', ':orid'),
  asGiven('gateAttachmentsRunId', ':garid'),
  asGiven('durableExecutionName', ':den'),
  asGiven('durableExecutionArn', ':dea'),
  asGiven('orchestratorStartedAt', ':osa'),
  asGiven('orchestratorExpiresAt', ':oea'),
  asGiven('rewindFromStageId', ':rwf'),
  // A lane repair's recorded relaunch ({ repairId, retiredRunId, sectionIndex,
  // fromStageId, laneSlugs }): written with the repair's retired-run write,
  // before any destructive cleanup, so a refused relaunch can be resumed.
  removedByNull('repairRelaunch', ':rrl'),
  removedByNull('resumeRequired', ':rsr'),
  // The autonomy-ladder decision (docs/v2-parallel.md A2 rule 9), stamped by
  // the orchestrator when the human answers the ladder prompt.
  autonomyModeOrNull('constructionAutonomyMode', ':cam'),
  // The sequential construction-gate grant. Validated against the same two-value
  // vocabulary, but kept as its own attribute: the field above is the unit-lane
  // ladder's decision and must not be overwritten by this grant (or vice versa).
  autonomyModeOrNull('constructionGateAutonomy', ':cga'),
  // Written in the same update as the grant it describes, so the row can never
  // carry a grant with no recorded author.
  asGiven('constructionGateAutonomyGrant', ':cgag'),
  whenGiven('projectType', ({ projectType }, expr) => {
    if (projectType !== 'greenfield' && projectType !== 'brownfield') {
      throw new Error(`invalid projectType: ${projectType}`);
    }
    setField(expr, 'projectType', ':pt', projectType);
  }),
  // Per-intent skip overlay (stage-skip.js). Only the rewind endpoint writes
  // this: rewinding TO a skipped stage UN-skips it (list shrinks, or null).
  // Validated shape only — the plan resolver owns the policy.
  whenGiven('skipStageIds', ({ skipStageIds }, expr) => {
    if (skipStageIds !== null && !Array.isArray(skipStageIds)) {
      throw new Error('skipStageIds must be an array of stage ids or null');
    }
    setField(expr, 'skipStageIds', ':ssi', filledList(skipStageIds));
  }),
  // Per-intent composed EXECUTE/SKIP grid. Written at DRAFT start (launch
  // override) and by the recompose path (which retires + relaunches the
  // run). Validated shape only — the plan resolver owns grid policy.
  whenGiven('composedGrid', ({ composedGrid }, expr) => {
    if (!isMapOrNull(composedGrid)) {
      throw new Error('composedGrid must be a {stageId: EXECUTE|SKIP} object or null');
    }
    setField(expr, 'composedGrid', ':cgr', filledMap(composedGrid));
  }),
  // The stock scope a composed grid runs on (see buildExecutionMeta). DRAFT
  // only, routed by the intents API, which verifies it against the pinned
  // workflow's scope vocabulary; the store validates shape, like every field
  // here. None REMOVEs it.
  whenGiven('policyScope', ({ policyScope }, expr) => {
    if (policyScope !== null && typeof policyScope !== 'string') {
      throw new Error('policyScope must be a scope name or null');
    }
    setOrRemoveField(expr, 'policyScope', ':pscope', policyScope || null);
  }),
  // Per-intent AI-DLC settings (shared/intent-aidlc-settings.js). DRAFT-only,
  // routed by the intents API, which owns the lifecycle rule and the value
  // normalisation; the store validates shape, like every field here. None
  // REMOVEs them.
  whenGiven('aidlcSettings', ({ aidlcSettings }, expr) => {
    if (!isMapOrNull(aidlcSettings)) {
      throw new Error('aidlcSettings must be a {setting: value} object or null');
    }
    setOrRemoveField(expr, 'aidlcSettings', ':ads', filledMap(aidlcSettings));
  }),
  // Conversation language (#784): the resolved { tag, englishName,
  // nativeName }. DRAFT-only, routed by the intents API, which normalises
  // the value; the store validates shape. null REMOVEs it.
  whenGiven('conversationLanguage', ({ conversationLanguage }, expr) => {
    if (conversationLanguage !== null && !isLanguageShape(conversationLanguage)) {
      throw new Error('conversationLanguage must be a { tag, ... } object or null');
    }
    setOrRemoveField(expr, 'conversationLanguage', ':clang', conversationLanguage);
  }),
  // The per-CLI model snapshot (shared/cli-models.js). DRAFT-only, routed by
  // the intents API for a native draft, which validates the values; the store
  // validates shape. An empty map is stored as null, as create stores it.
  whenGiven('cliModels', ({ cliModels }, expr) => {
    if (!isMapOrNull(cliModels)) {
      throw new Error('cliModels must be a {cli: model} object or null');
    }
    setField(expr, 'cliModels', ':clm', filledMap(cliModels));
  }),
  // DRAFT-phase editable header fields (the collaborative draft page's
  // auto-save writes these). The intents API only routes them while the
  // intent is DRAFT; the store validates shape, not lifecycle.
  stringOrNull('title', ':ttl'),
  stringOrNull('prompt', ':prm'),
  whenGiven('source', ({ source, fromStatus, ifDraftRevision }, expr) => {
    if (fromStatus !== 'DRAFT' || !isRevision(ifDraftRevision)) {
      throw new Error('Draft source changes require a DRAFT revision precondition');
    }
    if (!isPlainObject(source)) throw new Error('source must be an object');
    setReservedField(expr, 'source', ':source', source);
  }),
  whenGiven('scope', ({ scope }, expr) => {
    if (typeof scope !== 'string' || !scope) {
      throw new Error('scope must be a non-empty string');
    }
    setReservedField(expr, 'scope', ':scp', scope);
  }),
  whenGiven('planWarnings', ({ planWarnings }, expr) =>
    setField(expr, 'planWarnings', ':pwn', filledList(planWarnings)),
  ),
  listOf('attachments', ':att'),
  listOf('answerAttachments', ':answerAttachments'),
  listOf('pendingGateAttachments', ':pendingGateAttachments'),
  writeAttachmentRevision,
  listOf('pendingAttachmentUploads', ':pau'),
  listOf('pendingAttachmentDeletions', ':pad'),
  writeDraftRevision,
];

// The conditions on what the caller read of the row before this write.
const addReadConditions = (
  {
    ifUpdatedAt,
    ifResumeRequiredFor = null,
    ifPendingHumanTaskId,
    ifAttachmentRevision = null,
    ifDraftRevision = null,
    ifNoPendingGrantRetirements = false,
  },
  { conditions, values },
) => {
  if (ifUpdatedAt !== undefined) {
    conditions.push('updatedAt = :ifUpdatedAt');
    values[':ifUpdatedAt'] = ifUpdatedAt;
  }
  // Apply the write only while META's resume marker names this gate, so
  // clearing a resolved marker never drops a newer one for another gate.
  if (ifResumeRequiredFor !== null) {
    conditions.push('resumeRequired.humanTaskId = :ifRrh');
    values[':ifRrh'] = ifResumeRequiredFor;
  }
  if (ifPendingHumanTaskId !== undefined) {
    conditions.push('pendingHumanTaskId = :ifPendingHumanTaskId');
    values[':ifPendingHumanTaskId'] = ifPendingHumanTaskId;
  }
  if (ifAttachmentRevision !== null) {
    conditions.push(
      'attribute_exists(pk)',
      '(attribute_not_exists(attachmentRevision) OR attachmentRevision = :ifAttachmentRevision)',
    );
    values[':ifAttachmentRevision'] = ifAttachmentRevision;
  }
  if (ifDraftRevision !== null) {
    conditions.push(
      ifDraftRevision === 0
        ? '(attribute_not_exists(draftRevision) OR draftRevision = :ifDraftRevision)'
        : 'draftRevision = :ifDraftRevision',
    );
    values[':ifDraftRevision'] = ifDraftRevision;
  }
  // A relaunch requires META to owe no Gateway grant retirement: the jti set
  // is removed once emptied (DynamoDB drops an empty set), so absence means
  // every recorded jti was retired.
  if (ifNoPendingGrantRetirements) {
    conditions.push('attribute_not_exists(pendingGrantRetirements)');
  }
};

// The launch a record of a native workspace is written in: the name of a
// durable execution, or nothing for a caller that names none. Throws for
// anything else, before a write is sent.
const assertLaunchOrAbsent = (ifDurableExecutionName) => {
  if (
    ifDurableExecutionName !== undefined &&
    (typeof ifDurableExecutionName !== 'string' || !ifDurableExecutionName)
  ) {
    throw new Error('ifDurableExecutionName must be a non-empty string or absent');
  }
};

const createProcessStore = ({ ddb: client, tableName, clock, ids } = {}) => {
  if (!client) throw new Error('createProcessStore requires a DynamoDB DocumentClient');
  const ddb = rejectPhantomExecutionWrites(retryTransactionConflicts(client));
  const table = () => tableName ?? process.env.V2_PROCESS_TABLE;
  const now = () => (clock ? clock() : new Date().toISOString());
  const nextId = () => (ids ? ids() : randomUUID());

  // Used by recovery's retired owner as well as active section decisions.
  // The token check and row mutation must commit together.
  const updateForRun = async (executionId, runId, params, ifUnitPlan) => {
    const { ReturnValues: _returnValues, ...update } = params;
    await transact([
      {
        ConditionCheck: {
          TableName: table(),
          Key: executionMetaKey(executionId),
          ConditionExpression: 'orchestratorRunId = :run',
          ExpressionAttributeValues: { ':run': runId },
        },
      },
      ...(ifUnitPlan === undefined
        ? []
        : [
            {
              ConditionCheck: {
                TableName: table(),
                Key: unitPlanKey(executionId),
                ...snapshotCondition(ifUnitPlan, [
                  'units',
                  'sourceArtifactId',
                  'producedByStageInstanceId',
                  'promotedAt',
                ]),
              },
            },
          ]),
      { Update: update },
    ]);
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: table(),
        Key: params.Key,
        ConsistentRead: true,
      }),
    );
    return Item ?? null;
  };

  const transact = async (TransactItems) => {
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems }));
    } catch (error) {
      if (
        error?.name === 'TransactionCanceledException' &&
        error.CancellationReasons?.some((reason) => reason.Code === 'ConditionalCheckFailed')
      ) {
        throw Object.assign(new Error('Conditional transaction did not commit'), {
          name: 'ConditionalCheckFailedException',
          cause: error,
        });
      }
      throw error;
    }
  };

  // Ownership invariant for worker writes: META still names this run and
  // STAGE still names this callback attempt. Check both in the SAME transaction
  // as the mutation; a read followed by an unconditional write cannot fence a
  // rewind. Repeating the same owner's mutation is allowed.
  // The single definition of that invariant, shared by worker writes and gate
  // answers. Placeholders are namespaced so they merge into other conditions.
  const ownershipConditions = ({
    executionId,
    orchestratorRunId,
    stageInstanceId,
    stageCallbackId,
  }) => ({
    ownsRun: {
      TableName: table(),
      Key: executionMetaKey(executionId),
      ConditionExpression:
        'orchestratorRunId = :ownedRun AND #ownedStatus IN (:ownedRunning, :ownedWaiting)',
      ExpressionAttributeNames: { '#ownedStatus': 'status' },
      ExpressionAttributeValues: {
        ':ownedRun': orchestratorRunId,
        ':ownedRunning': 'RUNNING',
        ':ownedWaiting': 'WAITING',
      },
    },
    ownsStage: {
      TableName: table(),
      Key: stageKey(executionId, stageInstanceId),
      ConditionExpression: 'stageCallbackId = :ownedCallback',
      ExpressionAttributeValues: { ':ownedCallback': stageCallbackId },
    },
  });

  const writeStageAttempt = async ({ executionId, ownership, writes, claim = false }) => {
    const stage = stageKey(executionId, ownership.stageInstanceId);
    const { ownsRun, ownsStage } = ownershipConditions({ executionId, ...ownership });
    let writesStage = false;
    let writesMeta = false;
    const guarded = writes.map((item) => {
      const type = item.Put ? 'Put' : 'Update';
      const input = { ...item[type] };
      delete input.ReturnValues;
      const key = input.Key ?? input.Item;
      if (key.pk === ownsRun.Key.pk && key.sk === ownsRun.Key.sk) {
        writesMeta = true;
        input.ConditionExpression = [input.ConditionExpression, ownsRun.ConditionExpression]
          .filter(Boolean)
          .join(' AND ');
        input.ExpressionAttributeNames = {
          ...input.ExpressionAttributeNames,
          ...ownsRun.ExpressionAttributeNames,
        };
        input.ExpressionAttributeValues = {
          ...input.ExpressionAttributeValues,
          ...ownsRun.ExpressionAttributeValues,
        };
      }
      if (key.pk === stage.pk && key.sk === stage.sk) {
        writesStage = true;
        if (!claim) {
          input.ConditionExpression = [input.ConditionExpression, ownsStage.ConditionExpression]
            .filter(Boolean)
            .join(' AND ');
          input.ExpressionAttributeValues = {
            ...input.ExpressionAttributeValues,
            ...ownsStage.ExpressionAttributeValues,
          };
        }
      }
      return { [type]: input };
    });
    await transact([
      ...(!writesMeta ? [{ ConditionCheck: ownsRun }] : []),
      ...(!writesStage ? [{ ConditionCheck: ownsStage }] : []),
      ...guarded,
    ]);
  };

  const claimStageAttempt = async ({ executionId, ownership, stageId = null, phase = null }) => {
    await writeStageAttempt({
      executionId,
      ownership,
      claim: true,
      writes: [
        {
          Update: {
            TableName: table(),
            Key: stageKey(executionId, ownership.stageInstanceId),
            // A repeated dispatch can claim its own RUNNING row. A different
            // callback may claim only a parked/terminal/reset stage.
            ConditionExpression:
              'attribute_not_exists(pk) OR #state <> :running OR stageCallbackId = :callback',
            UpdateExpression:
              'SET stageCallbackId = :callback, orchestratorRunId = :run' +
              (stageId
                ? ', stageId = if_not_exists(stageId, :stageId), phase = if_not_exists(phase, :phase), GSI2PK = if_not_exists(GSI2PK, :g2pk)'
                : ''),
            ExpressionAttributeNames: { '#state': 'state' },
            ExpressionAttributeValues: {
              ':running': 'RUNNING',
              ':callback': ownership.stageCallbackId,
              ':run': ownership.orchestratorRunId,
              ...(stageId
                ? {
                    ':stageId': stageId,
                    ':phase': phase,
                    ':g2pk': executionTypeStateIndex({
                      executionId,
                      type: 'STAGE',
                      state: 'PENDING',
                      id: ownership.stageInstanceId,
                    }).GSI2PK,
                  }
                : {}),
            },
          },
        },
      ],
    });
  };

  // Create the execution META row. Conditional so a re-invoke (same session)
  // never clobbers an in-flight execution. `init-ws` calls this once and
  // treats an existing row (ConditionalCheckFailedException) as idempotent.
  const createExecution = async (input) => {
    const startedAt = input.startedAt ?? now();
    const item = buildExecutionMeta({ ...input, startedAt });
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: table(),
                Item: item,
                ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)',
              },
            },
            ...inventoryReferenceWrites(table(), item),
            ...scopeActivityWrites(table(), [item], { includePlatform: true }),
          ],
        }),
      );
    } catch (error) {
      throw metaConditionFailure(error, `Execution ${item.executionId} already exists`);
    }
    return item;
  };

  const getExecution = async (executionId, { consistentRead = false } = {}) => {
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: table(),
        Key: executionMetaKey(executionId),
        ...(consistentRead ? { ConsistentRead: true } : {}),
      }),
    );
    return Item ?? null;
  };

  // Delivery owns publication only. Its lease outlives a 900s orchestrator
  // invocation plus a 120s source-control call; a crashed attempt is recoverable.
  const getDelivery = async (executionId, runId) => {
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: table(),
        Key: deliveryKey(executionId, runId),
        ConsistentRead: true,
      }),
    );
    return Item ?? null;
  };
  const deliveryPlanCheck = (executionId, plan) =>
    plan === undefined
      ? []
      : [
          {
            ConditionCheck: {
              TableName: table(),
              Key: unitPlanKey(executionId),
              ...snapshotCondition(plan, [
                'units',
                'sourceArtifactId',
                'producedByStageInstanceId',
                'promotedAt',
              ]),
            },
          },
        ];
  const claimDelivery = async ({ meta, delivery, attemptId, ifUnitPlan }) => {
    const ts = now();
    const leaseUntil = new Date(Date.parse(ts) + 20 * 60_000).toISOString();
    const item = {
      ...delivery,
      ...deliveryKey(meta.executionId, meta.orchestratorRunId),
      type: 'FinalDelivery',
      executionId: meta.executionId,
      orchestratorRunId: meta.orchestratorRunId,
      attemptId,
      leaseUntil,
      updatedAt: ts,
      status: 'in_progress',
      revision: (delivery.revision ?? 0) + 1,
    };
    await transact([
      {
        Update: {
          TableName: table(),
          Key: executionMetaKey(meta.executionId),
          UpdateExpression: 'SET deliveryAttemptId = :attempt, deliveryLeaseUntil = :until',
          ConditionExpression:
            '#status = :succeeded AND orchestratorRunId = :run AND updatedAt = :updated AND (attribute_not_exists(deliveryLeaseUntil) OR deliveryLeaseUntil <= :now)',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':succeeded': 'SUCCEEDED',
            ':run': meta.orchestratorRunId,
            ':updated': meta.updatedAt,
            ':attempt': attemptId,
            ':until': leaseUntil,
            ':now': ts,
          },
        },
      },
      {
        Put: {
          TableName: table(),
          Item: item,
          ConditionExpression:
            delivery.revision == null ? 'attribute_not_exists(pk)' : 'revision = :revision',
          ...(delivery.revision == null
            ? {}
            : { ExpressionAttributeValues: { ':revision': delivery.revision } }),
        },
      },
      ...deliveryPlanCheck(meta.executionId, ifUnitPlan),
    ]);
    return item;
  };
  // Hold an ended run for its unused-branch cleanup (shared/intent-branch-cleanup.js):
  // the run must still own the execution in one of `statuses`. Until release,
  // every status or run-ownership write (relaunch, rewind, cancel, repair)
  // fails its condition, so no new run can re-create branches while this one
  // deletes them. Returns the claimed META, or null when the run lost it.
  const claimBranchCleanup = async ({ executionId, projectId, runId, statuses, leaseMs }) => {
    const ts = now();
    const leaseUntil = new Date(Date.parse(ts) + leaseMs).toISOString();
    const values = {
      ':run': runId,
      ':project': projectId,
      ':until': leaseUntil,
      ':now': ts,
    };
    statuses.forEach((status, i) => {
      values[`:s${i}`] = status;
    });
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: executionMetaKey(executionId),
          UpdateExpression: 'SET branchCleanupLeaseUntil = :until',
          ConditionExpression: `orchestratorRunId = :run AND projectId = :project AND #status IN (${statuses
            .map((_, i) => `:s${i}`)
            .join(
              ', ',
            )}) AND (attribute_not_exists(branchCleanupLeaseUntil) OR branchCleanupLeaseUntil <= :now) AND (attribute_not_exists(deliveryLeaseUntil) OR deliveryLeaseUntil <= :now)`,
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: values,
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes ? { ...Attributes, branchCleanupLeaseUntil: leaseUntil } : null;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return null;
      throw error;
    }
  };
  const releaseBranchCleanup = async ({ executionId, runId, leaseUntil }) => {
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: executionMetaKey(executionId),
          UpdateExpression: 'REMOVE branchCleanupLeaseUntil',
          ConditionExpression: 'orchestratorRunId = :run AND branchCleanupLeaseUntil = :until',
          ExpressionAttributeValues: { ':run': runId, ':until': leaseUntil },
        }),
      );
      return true;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  };
  const saveDelivery = async ({ delivery, finished = false, ifUnitPlan }) => {
    const ts = now();
    const item = { ...delivery, updatedAt: ts };
    await transact([
      {
        Update: {
          TableName: table(),
          Key: executionMetaKey(delivery.executionId),
          UpdateExpression: finished
            ? 'REMOVE deliveryAttemptId, deliveryLeaseUntil'
            : 'SET deliveryAttemptId = :attempt',
          ConditionExpression:
            '#status = :succeeded AND orchestratorRunId = :run AND deliveryAttemptId = :attempt AND deliveryLeaseUntil > :now',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':succeeded': 'SUCCEEDED',
            ':run': delivery.orchestratorRunId,
            ':attempt': delivery.attemptId,
            ':now': finished ? ts : new Date(Date.parse(ts) + 150_000).toISOString(),
          },
        },
      },
      {
        Put: {
          TableName: table(),
          Item: item,
          ConditionExpression: 'attemptId = :attempt AND revision = :revision',
          ExpressionAttributeValues: {
            ':attempt': delivery.attemptId,
            ':revision': delivery.revision,
          },
        },
      },
      ...deliveryPlanCheck(delivery.executionId, ifUnitPlan),
    ]);
    return item;
  };

  // Publish the latest checkpoint only while the originating orchestrator still
  // owns META. The condition and put must share one transaction because they
  // target different items in the execution partition.
  const putWorkflowCheckpoint = async (checkpoint) => {
    if (!checkpoint?.executionId || !checkpoint?.checkpointId || !checkpoint?.orchestratorRunId) {
      throw new Error(
        'putWorkflowCheckpoint requires executionId, checkpointId, and orchestratorRunId',
      );
    }
    const item = {
      ...workflowCheckpointKey(checkpoint.executionId),
      ...checkpoint,
      updatedAt: now(),
    };
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: table(),
              Key: executionMetaKey(checkpoint.executionId),
              ConditionExpression: 'orchestratorRunId = :orchestratorRunId',
              ExpressionAttributeValues: {
                ':orchestratorRunId': checkpoint.orchestratorRunId,
              },
            },
          },
          { Put: { TableName: table(), Item: item } },
        ],
      }),
    );
    return item;
  };

  // Read the latest completed checkpoint for export hydration.
  const getWorkflowCheckpoint = async (executionId) => {
    const { Item } = await ddb.send(
      new GetCommand({ TableName: table(), Key: workflowCheckpointKey(executionId) }),
    );
    return Item ?? null;
  };

  const deleteWorkflowCheckpoint = async (executionId, { ifOrchestratorRunId } = {}) => {
    if (!executionId) throw new Error('deleteWorkflowCheckpoint requires executionId');
    if (ifOrchestratorRunId) {
      await transact([
        {
          ConditionCheck: {
            TableName: table(),
            Key: executionMetaKey(executionId),
            ConditionExpression: 'orchestratorRunId = :run',
            ExpressionAttributeValues: { ':run': ifOrchestratorRunId },
          },
        },
        { Delete: { TableName: table(), Key: workflowCheckpointKey(executionId) } },
      ]);
      return null;
    }
    const { Attributes } = await ddb.send(
      new DeleteCommand({
        TableName: table(),
        Key: workflowCheckpointKey(executionId),
        ReturnValues: 'ALL_OLD',
      }),
    );
    return Attributes ?? null;
  };

  // The status of the row, with the index entries that follow it.
  const writeStatus = async ({ executionId, status, projectId, startedAt }, expr) => {
    if (status === undefined) return;
    // The GSI1 projection (a project's executions by status) must be re-stamped
    // whenever status changes. It is built from projectId + startedAt, both of
    // which are IMMUTABLE on the META row. Runtime callers (run-stage,
    // process-bridge park/un-park) only have executionId in scope and omit them —
    // so back-fill from the existing row rather than writing PROJECT#undefined /
    // STARTED#undefined, which would orphan the intent from the list query.
    let projId = projectId;
    let started = startedAt;
    if (projId === undefined || started === undefined) {
      const existing = await getExecution(executionId);
      projId = projId ?? existing?.projectId;
      started = started ?? existing?.startedAt;
    }
    setReservedField(expr, 'status', ':status', status);
    setField(expr, 'GSI1PK', ':g1pk', projectPk(projId));
    setField(
      expr,
      'GSI1SK',
      ':g1sk',
      projectStatusIndex({ projectId: projId, status, startedAt: started, executionId }).GSI1SK,
    );
    setField(
      expr,
      'GSI2SK',
      ':g2sk',
      executionTypeStateIndex({ executionId, type: 'EXECUTION', state: status, id: META }).GSI2SK,
    );
    if (ACTIVE_EXECUTION_STATUSES.includes(status)) {
      const maintenance = activeExecutionIndex({ executionId });
      setField(expr, 'GSI3PK', ':g3pk', maintenance.GSI3PK);
      setField(expr, 'GSI3SK', ':g3sk', maintenance.GSI3SK);
    } else {
      expr.removes.push('GSI3PK', 'GSI3SK');
    }
  };

  // The conditions on who may write, and from which state of the run.
  const addOwnerConditions = (
    {
      executionId,
      status,
      orchestratorRunId,
      fromStatus,
      ifOrchestratorRunId,
      ifActiveOrchestratorRunId,
      ifOrchestratorUnclaimed = false,
      ifDurableExecutionName = null,
    },
    { conditions, names, values },
  ) => {
    if (status !== undefined || orchestratorRunId !== undefined) {
      // A delivery or a branch cleanup in progress holds the run: no relaunch,
      // rewind, cancel or repair until it releases (or its lease expires).
      conditions.push(
        '(attribute_not_exists(deliveryLeaseUntil) OR deliveryLeaseUntil <= :deliveryNow)',
        '(attribute_not_exists(branchCleanupLeaseUntil) OR branchCleanupLeaseUntil <= :deliveryNow)',
      );
      values[':deliveryNow'] = values[':ts'];
    }
    if (fromStatus) {
      conditions.push('#status = :fromStatus');
      names['#status'] = 'status';
      values[':fromStatus'] = fromStatus;
    }
    if (ifOrchestratorRunId) {
      conditions.push('orchestratorRunId = :ifOrid');
      values[':ifOrid'] = ifOrchestratorRunId;
    }
    // Apply the write only while the row names this durable execution as its
    // launch. Every launch names a new one, so the loop of an earlier launch
    // that wakes up late claims nothing and fails nothing.
    if (ifDurableExecutionName) {
      conditions.push('durableExecutionName = :ifDen');
      values[':ifDen'] = ifDurableExecutionName;
    }
    // Apply the write only while no orchestrator run has claimed the launch
    // the row is in: a launch clears `orchestratorStartedAt`, and the claim of
    // a run sets it. The relaunch of a native intent that was never picked up
    // carries it, so it does not take the intent from a loop that came after
    // all.
    if (ifOrchestratorUnclaimed) {
      conditions.push(
        '(attribute_not_exists(orchestratorStartedAt) OR attribute_type(orchestratorStartedAt, :unclaimedType))',
      );
      values[':unclaimedType'] = 'NULL';
    }
    if (ifActiveOrchestratorRunId) {
      const { ownsRun } = ownershipConditions({
        executionId,
        orchestratorRunId: ifActiveOrchestratorRunId,
      });
      conditions.push(ownsRun.ConditionExpression);
      Object.assign(names, ownsRun.ExpressionAttributeNames);
      Object.assign(values, ownsRun.ExpressionAttributeValues);
    }
  };

  // The update of the META row that an `expr` stands for.
  const executionUpdateParams = (executionId, { sets, removes, names, values, conditions }) => {
    const params = {
      TableName: table(),
      Key: executionMetaKey(executionId),
      UpdateExpression: `SET ${sets.join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`,
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    };
    if (Object.keys(names).length) params.ExpressionAttributeNames = names;
    if (conditions.length) params.ConditionExpression = conditions.join(' AND ');
    return params;
  };

  // The inventory reference and the scope activity that a credential binding
  // on the row brings with it.
  const credentialBindingWrites = ({ executionId, projectId, credentialBinding }) => {
    if (credentialBinding === undefined) return [];
    const row = { ...executionMetaKey(executionId), projectId, credentialBinding };
    return [
      ...inventoryReferenceWrites(table(), row),
      ...scopeActivityWrites(table(), [row], { includePlatform: true }),
    ];
  };

  // The check that the unit plan is still the one the caller read.
  const unitPlanChecks = ({ executionId, ifUnitPlan }) =>
    ifUnitPlan === undefined
      ? []
      : [
          {
            ConditionCheck: {
              TableName: table(),
              Key: unitPlanKey(executionId),
              ...snapshotCondition(ifUnitPlan, [
                'units',
                'batches',
                'sourceArtifactId',
                'producedByStageInstanceId',
                'walkingSkeleton',
                'skipMatrix',
                'autonomyMode',
                'promotedAt',
                'updatedAt',
              ]),
            },
          },
        ];

  // Send the update of the META row and answer with the row it leaves. A write
  // of a stage attempt (`ownership`) and a write that takes other items with it
  // go as one transaction.
  const sendExecutionUpdate = async (input, params) => {
    const { executionId, credentialBinding, ownership = null, additionalWrites = [] } = input;
    const credentialWrites = credentialBindingWrites(input);
    const planWrites = unitPlanChecks(input);
    if (ownership) {
      await writeStageAttempt({
        executionId,
        ownership,
        writes: [...additionalWrites, ...planWrites, ...credentialWrites, { Update: params }],
      });
      // Transactions cannot return ALL_NEW; read the committed row instead.
      return getExecution(executionId, { consistentRead: true });
    }
    const { ReturnValues: _returnValues, ...update } = params;
    if (additionalWrites.length || planWrites.length) {
      await transact([...additionalWrites, ...planWrites, ...credentialWrites, { Update: update }]);
      return getExecution(executionId, { consistentRead: true });
    }
    if (credentialBinding !== undefined) {
      try {
        await ddb.send(
          new TransactWriteCommand({
            TransactItems: [{ Update: update }, ...credentialWrites],
          }),
        );
      } catch (error) {
        throw metaConditionFailure(error, `Execution ${executionId} changed`);
      }
      return getExecution(executionId, { consistentRead: true });
    }
    const { Attributes } = await ddb.send(new UpdateCommand(params));
    return Attributes;
  };

  // Update the execution-level status + current phase/stage + pending gate, and
  // re-stamp the GSI projections. `fromStatus` (optional) makes it a CAS.
  // `ifOrchestratorRunId` (optional) additionally requires META to still carry
  // that ownership token — a retired orchestrator run (cancel/rewind relaunch)
  // fails the condition instead of clobbering the new run's state.
  // `ifActiveOrchestratorRunId` also applies the worker ownership status check:
  // the run must still be RUNNING or WAITING.
  // `input` holds what to write (`status`, `draftConfiguration` and the fields
  // of EXECUTION_FIELDS), the conditions of the write (`fromStatus` and the
  // `if...` of addOwnerConditions and addReadConditions), and what goes into the
  // same transaction (`ownership`, `additionalWrites`, `ifUnitPlan`).
  const updateExecution = async (input) => {
    const expr = {
      sets: ['updatedAt = :ts'],
      removes: [],
      names: {},
      values: { ':ts': now() },
      conditions: [],
    };
    writeDraftConfiguration(input, expr);
    await writeStatus(input, expr);
    for (const write of EXECUTION_FIELDS) write(input, expr);
    addOwnerConditions(input, expr);
    addReadConditions(input, expr);
    return sendExecutionUpdate(input, executionUpdateParams(input.executionId, expr));
  };

  // Upsert a stage row in a given state (the container marks RUNNING at start and
  // a terminal state at end). Not a CAS — the container owns its stage lifecycle
  // within a session; idempotent re-writes are fine.
  const putStage = async ({ ownership = null, ...input }) => {
    const item = buildStageRow({ ...input, now: now() });
    if (ownership) {
      await writeStageAttempt({
        executionId: input.executionId,
        ownership,
        writes: [
          {
            Put: {
              TableName: table(),
              Item: { ...item, orchestratorRunId: ownership.orchestratorRunId },
            },
          },
        ],
      });
    } else await ddb.send(new PutCommand({ TableName: table(), Item: item }));
    return item;
  };

  const getStage = async (executionId, stageInstanceId, { consistentRead = false } = {}) => {
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: table(),
        Key: stageKey(executionId, stageInstanceId),
        ...(consistentRead ? { ConsistentRead: true } : {}),
      }),
    );
    return Item ?? null;
  };

  // Patch a stage's state + terminal fields, re-stamping GSI2. `cli`/`cliSessionId`
  // are set only when supplied (a Kiro session id is captured post-exit, so the
  // terminal/park write back-fills it; an undefined value leaves the field intact).
  // `parkedAt: true` stamps the park moment (WAITING_FOR_HUMAN) for human-wait
  // accounting — resumeStageRow folds it into waitMs and clears it.
  const updateStageState = async ({
    executionId,
    stageInstanceId,
    state,
    runtimeError = null,
    completedAt = null,
    parkedAt,
    cli,
    cliSessionId,
    resolvedModel,
    pendingHumanTaskId,
    pendingCodeCommitRefs,
    ownership = null,
    ifOrchestratorRunId = null,
  }) => {
    const ts = now();
    const sets = ['#state = :state', 'updatedAt = :ts', 'GSI2SK = :g2sk', 'runtimeError = :err'];
    const values = {
      ':state': state,
      ':ts': ts,
      ':g2sk': executionTypeStateIndex({ executionId, type: 'STAGE', state, id: stageInstanceId })
        .GSI2SK,
      ':err': runtimeError,
    };
    if (completedAt !== null) {
      sets.push('completedAt = :ca');
      values[':ca'] = completedAt === true ? ts : completedAt;
    }
    if (parkedAt !== undefined) {
      sets.push('parkedAt = :pa');
      values[':pa'] = parkedAt === true ? ts : parkedAt;
    }
    if (cli !== undefined) {
      sets.push('cli = :cli');
      values[':cli'] = cli;
    }
    if (cliSessionId !== undefined) {
      sets.push('cliSessionId = :csid');
      values[':csid'] = cliSessionId;
    }
    if (resolvedModel !== undefined) {
      sets.push('resolvedModel = :rm');
      values[':rm'] = resolvedModel;
    }
    if (pendingHumanTaskId !== undefined) {
      sets.push('pendingHumanTaskId = :ph');
      values[':ph'] = pendingHumanTaskId;
    }
    if (pendingCodeCommitRefs !== undefined) {
      sets.push('pendingCodeCommitRefs = :pccr');
      values[':pccr'] = pendingCodeCommitRefs;
    }
    const input = {
      TableName: table(),
      Key: stageKey(executionId, stageInstanceId),
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeNames: { '#state': 'state' },
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    };
    if (ownership) {
      await writeStageAttempt({ executionId, ownership, writes: [{ Update: input }] });
      return getStage(executionId, stageInstanceId, { consistentRead: true });
    }
    if (ifOrchestratorRunId) {
      const { ReturnValues: _returnValues, ...update } = input;
      await updateExecution({
        executionId,
        fromStatus: 'RUNNING',
        ifOrchestratorRunId,
        additionalWrites: [{ Update: update }],
      });
      return getStage(executionId, stageInstanceId, { consistentRead: true });
    }
    const { Attributes } = await ddb.send(new UpdateCommand(input));
    return Attributes;
  };

  // Reconcile a detached stage job that the orchestrator has declared failed.
  // The callback id is the attempt ownership token: a delayed callback timeout
  // from an older attempt must never overwrite a retry/resume that has already
  // refreshed the row. Returning null means the row was absent, terminal, or
  // owned by a different callback.
  const failRunningStageAttempt = async ({
    executionId,
    stageInstanceId,
    stageCallbackId,
    runtimeError = 'stage_failed',
  }) => {
    if (!stageCallbackId) throw new Error('failRunningStageAttempt requires stageCallbackId');
    const ts = now();
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: stageKey(executionId, stageInstanceId),
          ConditionExpression:
            'attribute_exists(pk) AND #state = :running AND stageCallbackId = :callbackId',
          UpdateExpression:
            'SET #state = :failed, updatedAt = :ts, completedAt = :ts, GSI2SK = :g2sk, runtimeError = :err',
          ExpressionAttributeNames: { '#state': 'state' },
          ExpressionAttributeValues: {
            ':running': 'RUNNING',
            ':failed': 'FAILED',
            ':callbackId': stageCallbackId,
            ':ts': ts,
            ':g2sk': executionTypeStateIndex({
              executionId,
              type: 'STAGE',
              state: 'FAILED',
              id: stageInstanceId,
            }).GSI2SK,
            ':err': runtimeError,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return null;
      throw error;
    }
  };

  // Fail a stage attempt whose Gateway grant could not be retired. Unlike
  // failRunningStageAttempt this also overrides the worker's own verdict
  // (SUCCEEDED, WAITING_FOR_HUMAN): the attempt's outcome is not accepted while
  // its grant may still be used. Fenced by the attempt's callback id (and, when
  // given, by the run that dispatched it), so a later retry or resume of the
  // stage is never touched. Null when the row is absent, already FAILED or
  // SKIPPED, or owned by another attempt.
  const failStageAttemptForGrantRetirement = async ({
    executionId,
    stageInstanceId,
    stageCallbackId,
    orchestratorRunId = null,
    runtimeError = 'gateway_grant_retirement_failed',
  }) => {
    if (!stageCallbackId) {
      throw new Error('failStageAttemptForGrantRetirement requires stageCallbackId');
    }
    const ts = now();
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: stageKey(executionId, stageInstanceId),
          ConditionExpression:
            'attribute_exists(pk) AND #state IN (:running, :succeeded, :waiting) AND ' +
            'stageCallbackId = :callbackId' +
            (orchestratorRunId
              ? ' AND (attribute_not_exists(orchestratorRunId) OR orchestratorRunId = :runId)'
              : ''),
          UpdateExpression:
            'SET #state = :failed, updatedAt = :ts, completedAt = :ts, GSI2SK = :g2sk, runtimeError = :err',
          ExpressionAttributeNames: { '#state': 'state' },
          ExpressionAttributeValues: {
            ':running': 'RUNNING',
            ':succeeded': 'SUCCEEDED',
            ':waiting': 'WAITING_FOR_HUMAN',
            ':failed': 'FAILED',
            ':callbackId': stageCallbackId,
            ':ts': ts,
            ':g2sk': executionTypeStateIndex({
              executionId,
              type: 'STAGE',
              state: 'FAILED',
              id: stageInstanceId,
            }).GSI2SK,
            ':err': runtimeError,
            ...(orchestratorRunId ? { ':runId': orchestratorRunId } : {}),
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return null;
      throw error;
    }
  };

  // Gateway grant jtis whose retirement exhausted its retries, kept on META (a
  // string set) until a later control-plane action retires them: /start,
  // rewind, recompose and lane repair retry them before they relaunch the run
  // (gateway-grant-retirement.js). ADD/DELETE on a set are idempotent, so a
  // replayed durable step or a repeated request is harmless.
  const addPendingGrantRetirements = async ({ executionId, grantIds }) => {
    const grantIdSet = pendingGrantIdSet(grantIds);
    if (!grantIdSet) return null;
    await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: executionMetaKey(executionId),
        UpdateExpression: 'ADD pendingGrantRetirements :ids SET updatedAt = :ts',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':ids': grantIdSet, ':ts': now() },
      }),
    );
    return [...grantIdSet];
  };

  const clearPendingGrantRetirements = async ({ executionId, grantIds }) => {
    const grantIdSet = pendingGrantIdSet(grantIds);
    if (!grantIdSet) return null;
    await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: executionMetaKey(executionId),
        UpdateExpression: 'DELETE pendingGrantRetirements :ids SET updatedAt = :ts',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':ids': grantIdSet, ':ts': now() },
      }),
    );
    return [...grantIdSet];
  };

  // Flip a parked stage (WAITING_FOR_HUMAN) back to RUNNING on resume WITHOUT
  // rebuilding the row: startedAt and attempt are preserved (the wall-clock
  // duration spans the whole stage including waits), the open park window
  // (now − parkedAt) is folded into the waitMs accumulator and parkedAt is
  // cleared. The conversation handle + callback id are refreshed for the new
  // container leg. Contrast putStage, which is a full-row replace for FRESH
  // runs only — using it on a resume was the "duration resets on answer" bug.
  const resumeStageRow = async ({
    executionId,
    stageInstanceId,
    cli,
    cliSessionId,
    resolvedModel,
    stageCallbackId,
    aidlcRepoRef,
    ownership = null,
  }) => {
    const existing = await getStage(executionId, stageInstanceId, { consistentRead: true });
    const ts = now();
    // Fold the open park window into the accumulator. Guarded parses: an
    // unparsable timestamp contributes 0 rather than poisoning waitMs with NaN.
    const parsedNow = Date.parse(ts);
    const parsedParked = existing?.parkedAt ? Date.parse(existing.parkedAt) : NaN;
    const parkedMs =
      Number.isFinite(parsedNow) && Number.isFinite(parsedParked)
        ? Math.max(0, parsedNow - parsedParked)
        : 0;
    const sets = [
      '#state = :state',
      'updatedAt = :ts',
      'GSI2SK = :g2sk',
      'runtimeError = :null',
      'parkedAt = :null',
      'pendingHumanTaskId = :null',
      'waitMs = :wait',
    ];
    const values = {
      ':state': 'RUNNING',
      ':ts': ts,
      ':g2sk': executionTypeStateIndex({
        executionId,
        type: 'STAGE',
        state: 'RUNNING',
        id: stageInstanceId,
      }).GSI2SK,
      ':null': null,
      ':wait': (Number.isFinite(Number(existing?.waitMs)) ? Number(existing.waitMs) : 0) + parkedMs,
    };
    if (cli !== undefined) {
      sets.push('cli = :cli');
      values[':cli'] = cli;
    }
    if (cliSessionId !== undefined) {
      sets.push('cliSessionId = :csid');
      values[':csid'] = cliSessionId;
    }
    if (resolvedModel !== undefined) {
      sets.push('resolvedModel = :rm');
      values[':rm'] = resolvedModel;
    }
    if (stageCallbackId !== undefined) {
      sets.push('stageCallbackId = :scb');
      values[':scb'] = stageCallbackId;
    }
    if (aidlcRepoRef !== undefined) {
      sets.push('aidlcRepoRef = :aidlcRepoRef');
      values[':aidlcRepoRef'] = aidlcRepoRef;
    }
    const input = {
      TableName: table(),
      Key: stageKey(executionId, stageInstanceId),
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeNames: { '#state': 'state' },
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    };
    if (ownership) {
      await writeStageAttempt({ executionId, ownership, writes: [{ Update: input }] });
      return getStage(executionId, stageInstanceId, { consistentRead: true });
    }
    const { Attributes } = await ddb.send(new UpdateCommand(input));
    return Attributes;
  };

  const appendEvent = async ({
    executionId,
    type,
    stageInstanceId,
    unitSlug,
    sectionIndex,
    actor,
    summary,
    payloadRef,
    detail,
  }) => {
    const item = buildEventRow({
      executionId,
      type,
      stageInstanceId,
      unitSlug,
      sectionIndex,
      actor,
      summary,
      payloadRef,
      detail,
      now: now(),
      eventId: nextId(),
    });
    await ddb.send(
      new PutCommand({
        TableName: table(),
        Item: item,
        ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)',
      }),
    );
    return item;
  };

  // Open a pending human gate (question/approval/review-verdict). Returns the
  // record; the caller separately parks the stage + execution as WAITING.
  const createHumanTask = async ({
    executionId,
    stageInstanceId,
    unitSlug,
    sectionIndex,
    kind,
    prompt,
    options,
    questions,
    skipTargets,
    recomposeTargets,
    nextStageId,
    findings,
    detail,
    learningsRitual,
    loopBackTarget,
    loopBackReason,
    loopBackStatus,
    loopBackNote,
    message,
    humanTaskId,
    ownership = null,
    orchestratorRunId = null,
    ifOrchestratorRunId = null,
    laneGate = false,
  }) => {
    const id = humanTaskId ?? nextId();
    const item = buildHumanTaskRow({
      executionId,
      humanTaskId: id,
      stageInstanceId,
      unitSlug,
      sectionIndex,
      kind,
      prompt,
      options,
      questions,
      skipTargets,
      recomposeTargets,
      nextStageId,
      findings,
      detail,
      learningsRitual,
      loopBackTarget,
      loopBackReason,
      loopBackStatus,
      loopBackNote,
      message,
      ...(laneGate ? { laneGate: true } : {}),
      now: now(),
    });
    if (ownership) {
      Object.assign(item, {
        orchestratorRunId: ownership.orchestratorRunId,
        stageCallbackId: ownership.stageCallbackId,
      });
      const ts = now();
      const writes = [
        {
          Put: {
            TableName: table(),
            Item: item,
            ConditionExpression: 'attribute_not_exists(pk)',
          },
        },
        {
          Update: {
            TableName: table(),
            Key: stageKey(executionId, stageInstanceId),
            UpdateExpression:
              'SET #state = :waiting, pendingHumanTaskId = :gate, parkedAt = :ts, updatedAt = :ts, GSI2SK = :g2',
            ExpressionAttributeNames: { '#state': 'state' },
            ExpressionAttributeValues: {
              ':waiting': 'WAITING_FOR_HUMAN',
              ':gate': id,
              ':ts': ts,
              ':g2': executionTypeStateIndex({
                executionId,
                type: 'STAGE',
                state: 'WAITING_FOR_HUMAN',
                id: stageInstanceId,
              }).GSI2SK,
            },
          },
        },
      ];
      if (unitSlug) await writeStageAttempt({ executionId, ownership, writes });
      else
        await updateExecution({
          executionId,
          status: 'WAITING',
          pendingHumanTaskId: id,
          ownership,
          additionalWrites: writes,
        });
      return item;
    }
    // An autonomous decision records its gate without parking META. Its token
    // check must commit with the put, just as an ordinary gate's park does.
    if (ifOrchestratorRunId) {
      item.orchestratorRunId = ifOrchestratorRunId;
      await updateExecution({
        executionId,
        fromStatus: 'RUNNING',
        ifOrchestratorRunId,
        additionalWrites: [
          {
            Put: {
              TableName: table(),
              Item: item,
              ConditionExpression: 'attribute_not_exists(pk)',
            },
          },
        ],
      });
      return item;
    }
    if (orchestratorRunId) {
      item.orchestratorRunId = orchestratorRunId;
      // A lane gate parks only its unit: sibling lanes keep running on META's
      // RUNNING status, so it checks run ownership without parking META.
      await updateExecution({
        executionId,
        ...(laneGate ? {} : { status: 'WAITING', pendingHumanTaskId: id }),
        ifOrchestratorRunId: orchestratorRunId,
        additionalWrites: [
          {
            Put: {
              TableName: table(),
              Item: item,
              ConditionExpression: 'attribute_not_exists(pk)',
            },
          },
        ],
      });
      return item;
    }
    await ddb.send(
      new PutCommand({
        TableName: table(),
        Item: item,
        ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)',
      }),
    );
    return item;
  };

  // Bind one durable callback to one pending gate owner. Concurrent lanes must
  // never overwrite each other's callback: a replay may repeat the identical
  // binding, but a different callback/owner fails the CAS and is surfaced by
  // the orchestrator as an invariant violation.
  const setGateCallbackId = async ({
    executionId,
    humanTaskId,
    callbackId,
    stageInstanceId,
    callbackOwner,
  }) => {
    const names = { '#status': 'status' };
    const values = {
      ':pending': 'pending',
      ':cb': callbackId,
      ':owner': callbackOwner ?? null,
      ':nullCallback': null,
      ':nullOwner': null,
    };
    const conditions = [
      '#status = :pending',
      '(attribute_not_exists(callbackId) OR callbackId = :nullCallback OR callbackId = :cb)',
      '(attribute_not_exists(callbackOwner) OR callbackOwner = :nullOwner OR callbackOwner = :owner)',
    ];
    if (stageInstanceId !== undefined) {
      conditions.push(
        stageInstanceId === null
          ? '(attribute_not_exists(stageInstanceId) OR stageInstanceId = :nullStage)'
          : 'stageInstanceId = :stageInstanceId',
      );
      if (stageInstanceId === null) values[':nullStage'] = null;
      else values[':stageInstanceId'] = stageInstanceId;
    }
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: humanTaskKey(executionId, humanTaskId),
          ConditionExpression: conditions.join(' AND '),
          UpdateExpression: 'SET callbackId = :cb, callbackOwner = :owner',
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return null;
      throw error;
    }
  };

  const getHumanTask = async (executionId, humanTaskId, { consistentRead = false } = {}) => {
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: table(),
        Key: humanTaskKey(executionId, humanTaskId),
        ...(consistentRead ? { ConsistentRead: true } : {}),
      }),
    );
    return Item ?? null;
  };

  const markGateCallbackConsumed = async ({ executionId, humanTaskId, callbackId }) => {
    if (!callbackId) return null;
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: humanTaskKey(executionId, humanTaskId),
          ConditionExpression: 'callbackId = :cb AND attribute_not_exists(callbackConsumedAt)',
          UpdateExpression: 'SET callbackConsumedAt = :ts',
          ExpressionAttributeValues: { ':cb': callbackId, ':ts': now() },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes ?? null;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return null;
      throw error;
    }
  };

  // Save an unsubmitted answer on a pending gate, so it survives the
  // collaboration document being evicted. CAS on pending: a draft that arrives
  // after the answer is dropped. Returns null when the gate is no longer pending.
  const saveHumanTaskDraft = async ({ executionId, humanTaskId, draft, savedBy, savedByName }) => {
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: humanTaskKey(executionId, humanTaskId),
          ConditionExpression: 'attribute_exists(pk) AND #status = :pending',
          UpdateExpression:
            'SET draftAnswer = :draft, draftSavedBy = :by, draftSavedByName = :byName, draftSavedAt = :ts',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':pending': 'pending',
            ':draft': draft,
            ':by': savedBy ?? null,
            ':byName': savedByName ?? null,
            ':ts': now(),
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes ?? null;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return null;
      throw error;
    }
  };

  const humanTaskAnswerUpdate = ({
    executionId,
    humanTaskId,
    status,
    answer,
    answeredBy,
    answeredByName,
    answeredAt,
    attachments,
  }) => ({
    TableName: table(),
    Key: humanTaskKey(executionId, humanTaskId),
    ConditionExpression: '#status = :pending',
    UpdateExpression:
      'SET #status = :status, answer = :answer, answeredBy = :by, answeredByName = :byName, answeredAt = :ts, GSI2SK = :g2sk' +
      (attachments?.length ? ', attachments = :attachments' : ''),
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: {
      ':pending': 'pending',
      ':status': status,
      ':answer': answer ?? null,
      ':by': answeredBy ?? null,
      ':byName': answeredByName ?? null,
      ':ts': answeredAt,
      ...(attachments?.length ? { ':attachments': attachments } : {}),
      ':g2sk': executionTypeStateIndex({
        executionId,
        type: 'HUMAN',
        state: status,
        id: humanTaskId,
      }).GSI2SK,
    },
  });

  const humanTaskAnswerOwnershipChecks = (
    { executionId, ifOrchestratorRunId, ifStageCallbackId, ifStageAttempt, stageInstanceId },
    { includeRun = true } = {},
  ) => {
    if (!ifOrchestratorRunId && ifStageAttempt === undefined) return [];
    const { ownsRun, ownsStage } = ownershipConditions({
      executionId,
      orchestratorRunId: ifOrchestratorRunId,
      stageInstanceId,
      stageCallbackId: ifStageCallbackId,
    });
    if (ifStageAttempt !== undefined && stageInstanceId) {
      const attemptCondition =
        ifStageAttempt === 0
          ? '(attribute_not_exists(attempt) OR attempt = :ownedAttempt)'
          : 'attempt = :ownedAttempt';
      ownsStage.ConditionExpression = ifStageCallbackId
        ? `${ownsStage.ConditionExpression} AND ${attemptCondition}`
        : `attribute_exists(pk) AND ${attemptCondition}`;
      ownsStage.ExpressionAttributeValues = {
        ...(ifStageCallbackId ? ownsStage.ExpressionAttributeValues : {}),
        ':ownedAttempt': ifStageAttempt,
      };
    }
    return [
      ...(ifOrchestratorRunId && includeRun ? [{ ConditionCheck: ownsRun }] : []),
      ...((ifStageCallbackId || ifStageAttempt !== undefined) && stageInstanceId
        ? [{ ConditionCheck: ownsStage }]
        : []),
    ];
  };

  // Resolve a pending human gate (CAS on status=pending so it can't be answered
  // twice). `answer` is the structured answer payload.
  const answerHumanTask = async (input) => {
    try {
      const update = humanTaskAnswerUpdate({ ...input, answeredAt: now() });
      if (input.attachmentUpdate) {
        // The META update checks active run ownership; retain only the
        // stage check so the transaction never targets META twice.
        await updateExecution({
          executionId: input.executionId,
          ...input.attachmentUpdate,
          ifActiveOrchestratorRunId: input.ifOrchestratorRunId,
          additionalWrites: [
            ...humanTaskAnswerOwnershipChecks(input, { includeRun: false }),
            { Update: update },
          ],
        });
        return getHumanTask(input.executionId, input.humanTaskId, { consistentRead: true });
      }
      if (input.ifOrchestratorRunId) {
        await transact([...humanTaskAnswerOwnershipChecks(input), { Update: update }]);
        // Transactions have no ALL_NEW. Read the committed callback, which may
        // have been bound while the answer was in flight.
        return getHumanTask(input.executionId, input.humanTaskId, { consistentRead: true });
      }
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          ...update,
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes;
    } catch (e) {
      if (e?.name === 'ConditionalCheckFailedException') return null;
      throw e;
    }
  };

  // An answer with attached steering becomes visible as one atomic decision.
  // This prevents the orchestrator from observing the answered gate and
  // resuming before run-stage can see the course correction.
  const answerHumanTaskWithSteering = async ({ steering, ...answerInput }) => {
    const ts = now();
    const steer = buildSteeringRow({
      ...steering,
      executionId: answerInput.executionId,
      steerId: steering.steerId ?? `st-${nextId()}`,
      now: ts,
    });
    try {
      const writes = [
        { Update: humanTaskAnswerUpdate({ ...answerInput, answeredAt: ts }) },
        {
          Put: {
            TableName: table(),
            Item: steer,
            ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)',
          },
        },
      ];
      if (answerInput.attachmentUpdate) {
        await updateExecution({
          executionId: answerInput.executionId,
          ...answerInput.attachmentUpdate,
          ifActiveOrchestratorRunId: answerInput.ifOrchestratorRunId,
          additionalWrites: [
            ...humanTaskAnswerOwnershipChecks(answerInput, { includeRun: false }),
            ...writes,
          ],
        });
      } else {
        await transact([...humanTaskAnswerOwnershipChecks(answerInput), ...writes]);
      }
      return {
        answered: await getHumanTask(answerInput.executionId, answerInput.humanTaskId, {
          consistentRead: true,
        }),
        steering: steer,
      };
    } catch (e) {
      if (e?.name === 'ConditionalCheckFailedException') return null;
      throw e;
    }
  };

  // Retire a still-pending gate whose run is being cancelled/rewound (CAS on
  // pending — an already-answered gate is left alone). The gate stays as the
  // audit record; `supersededBy` names the steering row / action that retired it.
  const supersedeHumanTask = async ({
    executionId,
    humanTaskId,
    supersededBy = null,
    ownership = null,
    ifOrchestratorRunId = null,
  }) => {
    const ts = now();
    try {
      const input = {
        TableName: table(),
        Key: humanTaskKey(executionId, humanTaskId),
        ConditionExpression: '#status = :pending',
        UpdateExpression:
          'SET #status = :status, supersededAt = :ts, supersededBy = :by, GSI2SK = :g2sk',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':pending': 'pending',
          ':status': 'superseded',
          ':ts': ts,
          ':by': supersededBy,
          ':g2sk': executionTypeStateIndex({
            executionId,
            type: 'HUMAN',
            state: 'superseded',
            id: humanTaskId,
          }).GSI2SK,
        },
        ReturnValues: 'ALL_NEW',
      };
      if (ownership) {
        input.ConditionExpression +=
          ' AND stageInstanceId = :ownedStage AND (attribute_not_exists(stageCallbackId) OR stageCallbackId = :ownedCallback)';
        input.ExpressionAttributeValues[':ownedStage'] = ownership.stageInstanceId;
        input.ExpressionAttributeValues[':ownedCallback'] = ownership.stageCallbackId;
        await writeStageAttempt({ executionId, ownership, writes: [{ Update: input }] });
        return getHumanTask(executionId, humanTaskId, { consistentRead: true });
      }
      if (ifOrchestratorRunId) return updateForRun(executionId, ifOrchestratorRunId, input);
      const { Attributes } = await ddb.send(new UpdateCommand(input));
      return Attributes;
    } catch (e) {
      if (e?.name === 'ConditionalCheckFailedException') return null;
      throw e;
    }
  };

  // Stamp a revision marker on an already-answered gate. The original answer is
  // immutable — the correction lives in the referenced STEER row; this marker
  // just lets readers render "this answer was revised". CAS on NOT pending (a
  // pending gate is answered, not revised).
  const markGateRevised = async ({ executionId, humanTaskId, steerId }) => {
    const ts = now();
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: humanTaskKey(executionId, humanTaskId),
          ConditionExpression: 'attribute_exists(pk) AND #status <> :pending',
          UpdateExpression: 'SET revisedAt = :ts, revisionSteerId = :sid',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':pending': 'pending', ':ts': ts, ':sid': steerId },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes;
    } catch (e) {
      if (e?.name === 'ConditionalCheckFailedException') return null;
      throw e;
    }
  };

  // Record a human steering / course-correction message (docs/v2-steering.md).
  // Immutable once written; delivery flips pending → consumed at a deterministic
  // injection point (gate resume / fresh stage start).
  const createSteering = async ({
    executionId,
    kind,
    message,
    targetGateId = null,
    targetStageId = null,
    createdBy = null,
    createdByName = null,
    steerId,
  }) => {
    const id = steerId ?? `st-${nextId()}`;
    const item = buildSteeringRow({
      executionId,
      steerId: id,
      kind,
      message,
      targetGateId,
      targetStageId,
      createdBy,
      createdByName,
      now: now(),
    });
    await ddb.send(
      new PutCommand({
        TableName: table(),
        Item: item,
        ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)',
      }),
    );
    return item;
  };

  // All steering rows for an execution, oldest first (SK sorts by createdAt).
  const listSteering = async (executionId) =>
    queryAll(ddb, {
      TableName: table(),
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
      ExpressionAttributeValues: { ':pk': executionPk(executionId), ':p': 'STEER#' },
    });

  // Only the not-yet-delivered steering rows, oldest first — what run-stage
  // injects at its next entry. Read the execution partition consistently so a
  // just-committed answer + steering transaction is visible before early resume.
  // Paginated: a dropped page here would silently swallow a user's correction.
  const listPendingSteering = async (executionId) => {
    const items = await queryAll(ddb, {
      TableName: table(),
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
      ExpressionAttributeValues: {
        ':pk': executionPk(executionId),
        ':p': 'STEER#',
      },
      ConsistentRead: true,
    });
    return items.filter((item) => item.status === 'pending').toSorted(bySk);
  };

  // Flip a steering row pending → consumed (CAS) as it enters an agent
  // conversation. `createdAt` locates the row (part of the SK).
  const markSteeringConsumed = async ({
    executionId,
    steerId,
    createdAt,
    stageInstanceId = null,
  }) => {
    const ts = now();
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: steeringKey(executionId, createdAt, steerId),
          ConditionExpression: '#status = :pending',
          UpdateExpression:
            'SET #status = :status, consumedAt = :ts, consumedByStageInstanceId = :sid, GSI2SK = :g2sk',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':pending': 'pending',
            ':status': 'consumed',
            ':ts': ts,
            ':sid': stageInstanceId,
            ':g2sk': executionTypeStateIndex({
              executionId,
              type: 'STEER',
              state: 'consumed',
              id: steerId,
            }).GSI2SK,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes;
    } catch (e) {
      if (e?.name === 'ConditionalCheckFailedException') return null;
      throw e;
    }
  };

  // Retire a pending steering row that a newer correction replaces (CAS on
  // pending — a consumed row is history and stays as-is).
  const supersedeSteering = async ({ executionId, steerId, createdAt, supersededBy = null }) => {
    const ts = now();
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: steeringKey(executionId, createdAt, steerId),
          ConditionExpression: '#status = :pending',
          UpdateExpression:
            'SET #status = :status, supersededAt = :ts, supersededBy = :by, GSI2SK = :g2sk',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':pending': 'pending',
            ':status': 'superseded',
            ':ts': ts,
            ':by': supersededBy,
            ':g2sk': executionTypeStateIndex({
              executionId,
              type: 'STEER',
              state: 'superseded',
              id: steerId,
            }).GSI2SK,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes;
    } catch (e) {
      if (e?.name === 'ConditionalCheckFailedException') return null;
      throw e;
    }
  };

  // Bounded-repair counters (checkpoint-ladder.md): a per-STAGE# ADD accumulator
  // per checkpoint, enforcing at most one repair turn per checkpoint per attempt.
  // Declared here (rather than beside `raiseStageCounter`, its other consumer) so
  // `resetStageRow` can zero every counter this platform names without either
  // function reaching past the other's definition. Adding a new bounded-repair
  // counter (a new checkpoint stream) means adding its field name HERE — both
  // the bump allowlist and the rewind/retry reset then cover it automatically.
  const STAGE_COUNTER_FIELDS = ['summaryRepairAttempts', 'planApprovalRepairAttempts'];

  // Reset a stage row for a rewind/retry: back to PENDING with attempt+1,
  // conversation handle + terminal fields cleared. Plain retries preserve compact
  // commit refs until successful CodeFile projection; corrective rewinds clear
  // them because the prior implementation is intentionally being replaced.
  // A stage that never ran (no row yet) needs no reset — returns null. The prior
  // attempt's history stays in EVENT#/OUTPUT#.
  //
  // Every bounded-repair counter (STAGE_COUNTER_FIELDS) is zeroed here too: the
  // repair ladder's cap is per ATTEMPT, and a stale non-zero counter surviving a
  // rewind/retry would arrive at the new attempt already "used up", silently
  // withholding the one repair turn the fresh attempt is entitled to.
  // `loopBackId` marks a reset as part of ONE loop-back decision and is what makes
  // the reset safe to replay: the read is consistent, the clean-PENDING
  // short-circuit is skipped (a loop-back must bump the attempt even from a clean
  // row), the write is conditional on the attempt it read, and the id is stamped on
  // the row so a replay recognises its own earlier write instead of bumping again.
  // `countsAgainstCap` additionally tallies the decision on META, which is the
  // per-intent cap — true for the stage the run jumps TO (one tally per decision),
  // false for the stage it jumps FROM, which needs the same guards and no second
  // tally. An optional run token additionally fences both reset transactions on
  // a still-RUNNING owner; a replay cannot report success to a retired run.
  const resetStageRow = async ({
    executionId,
    stageInstanceId,
    preservePendingCodeCommitRefs = false,
    loopBackId = null,
    countsAgainstCap = true,
    ifOrchestratorRunId = null,
  }) => {
    const existing = await getStage(executionId, stageInstanceId, {
      consistentRead: Boolean(loopBackId),
    });
    if (!existing) return null;
    // Replay of a reset this same decision already applied. Returned rather than
    // re-applied so the attempt is bumped exactly once per loop-back.
    if (loopBackId && existing.lastLoopBackId === loopBackId) {
      // Consistent, like every other read on this path: the tally this replay is
      // reporting was written by the transaction below, so an eventually
      // consistent META could hand the caller a count from before its own write.
      const meta =
        countsAgainstCap || ifOrchestratorRunId
          ? await getExecution(executionId, { consistentRead: true })
          : null;
      if (
        ifOrchestratorRunId &&
        (meta?.orchestratorRunId !== ifOrchestratorRunId || meta.status !== 'RUNNING')
      ) {
        throw Object.assign(new Error('Loop-back run no longer owns the execution'), {
          name: 'ConditionalCheckFailedException',
        });
      }
      return countsAgainstCap
        ? { ...existing, loopBackCount: Number(meta?.loopBackCount ?? 0) }
        : existing;
    }
    // A previous rewind attempt may have reset this row before its caller
    // timed out. Treat a clean PENDING row as already reset so replay does not
    // inflate the attempt counter or duplicate reset events.
    if (
      !loopBackId &&
      existing.state === 'PENDING' &&
      existing.startedAt == null &&
      existing.cliSessionId == null &&
      existing.runtimeError == null &&
      (preservePendingCodeCommitRefs || existing.pendingCodeCommitRefs == null) &&
      STAGE_COUNTER_FIELDS.every((field) => Number(existing[field] ?? 0) === 0)
    ) {
      return null;
    }
    const ts = now();
    const counterResets = STAGE_COUNTER_FIELDS.map((field) => `${field} = :zero`).join(', ');
    const values = {
      ':state': 'PENDING',
      ':attempt': Number(existing.attempt ?? 0) + 1,
      ':null': null,
      ':zero': 0,
      ':pendingCodeCommitRefs': preservePendingCodeCommitRefs
        ? (existing.pendingCodeCommitRefs ?? null)
        : null,
      ':ts': ts,
      ':g2sk': executionTypeStateIndex({
        executionId,
        type: 'STAGE',
        state: 'PENDING',
        id: stageInstanceId,
      }).GSI2SK,
    };
    if (loopBackId) {
      values[':oldAttempt'] = Number(existing.attempt ?? 0);
      values[':loopBackId'] = loopBackId;
    }
    const stageUpdate = {
      TableName: table(),
      Key: stageKey(executionId, stageInstanceId),
      UpdateExpression:
        'SET #state = :state, attempt = :attempt, cli = :null, cliSessionId = :null, ' +
        'runtimeError = :null, startedAt = :null, completedAt = :null, ' +
        'parkedAt = :null, pendingHumanTaskId = :null, waitMs = :zero, ' +
        'pendingCodeCommitRefs = :pendingCodeCommitRefs, ' +
        `${loopBackId ? 'lastLoopBackId = :loopBackId, ' : ''}` +
        `${counterResets}, updatedAt = :ts, GSI2SK = :g2sk`,
      ExpressionAttributeNames: { '#state': 'state' },
      ExpressionAttributeValues: values,
      ...(loopBackId
        ? {
            ConditionExpression: 'attribute_exists(pk) AND attempt = :oldAttempt',
            ...(countsAgainstCap ? {} : { ReturnValues: 'ALL_NEW' }),
          }
        : { ReturnValues: 'ALL_NEW' }),
    };
    if (!loopBackId) {
      if (ifOrchestratorRunId) return updateForRun(executionId, ifOrchestratorRunId, stageUpdate);
      const { Attributes } = await ddb.send(new UpdateCommand(stageUpdate));
      return Attributes;
    }
    // Guarded but not tallied: the attempt CAS, with the optional META ownership
    // check in the same transaction. A stale read cannot write an attempt another
    // writer already used. A lost attempt CAS returns null and the caller
    // fails the loop-back closed rather than leaving this stage's earlier receipts
    // reachable under the new attempt.
    if (!countsAgainstCap) {
      try {
        if (ifOrchestratorRunId) {
          const { ReturnValues: _returnValues, ...update } = stageUpdate;
          await updateExecution({
            executionId,
            fromStatus: 'RUNNING',
            ifOrchestratorRunId,
            additionalWrites: [{ Update: update }],
          });
          return getStage(executionId, stageInstanceId, { consistentRead: true });
        }
        const { Attributes } = await ddb.send(new UpdateCommand(stageUpdate));
        return Attributes;
      } catch (error) {
        if (error?.name !== 'ConditionalCheckFailedException') throw error;
        if (ifOrchestratorRunId) {
          const meta = await getExecution(executionId, { consistentRead: true });
          if (meta?.orchestratorRunId !== ifOrchestratorRunId || meta.status !== 'RUNNING') {
            throw error;
          }
        }
        const row = await getStage(executionId, stageInstanceId, { consistentRead: true });
        return row?.lastLoopBackId === loopBackId ? row : null;
      }
    }

    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            { Update: stageUpdate },
            {
              Update: {
                TableName: table(),
                Key: executionMetaKey(executionId),
                UpdateExpression:
                  'SET loopBackCount = if_not_exists(loopBackCount, :zero) + :one, ' +
                  'loopBackIds = list_append(if_not_exists(loopBackIds, :empty), :newLoopBackIds), ' +
                  'updatedAt = :ts',
                ConditionExpression:
                  'attribute_exists(pk) AND ' +
                  '(attribute_not_exists(loopBackIds) OR NOT contains(loopBackIds, :loopBackId)) AND ' +
                  '(attribute_not_exists(loopBackCount) OR loopBackCount < :limit)' +
                  (ifOrchestratorRunId
                    ? ' AND orchestratorRunId = :ownedRun AND #ownedStatus = :ownedRunning'
                    : ''),
                ...(ifOrchestratorRunId
                  ? { ExpressionAttributeNames: { '#ownedStatus': 'status' } }
                  : {}),
                ExpressionAttributeValues: {
                  ':zero': 0,
                  ':one': 1,
                  ':empty': [],
                  ':newLoopBackIds': [loopBackId],
                  ':loopBackId': loopBackId,
                  ':limit': LOOP_BACK_LIMIT,
                  ':ts': ts,
                  ...(ifOrchestratorRunId
                    ? { ':ownedRun': ifOrchestratorRunId, ':ownedRunning': 'RUNNING' }
                    : {}),
                },
              },
            },
          ],
        }),
      );
    } catch (error) {
      if (error?.name !== 'TransactionCanceledException') throw error;
      const meta = await getExecution(executionId, { consistentRead: true });
      if (
        ifOrchestratorRunId &&
        (meta?.orchestratorRunId !== ifOrchestratorRunId || meta.status !== 'RUNNING')
      ) {
        throw Object.assign(new Error('Loop-back run no longer owns the execution'), {
          name: 'ConditionalCheckFailedException',
          cause: error,
        });
      }
      if (!meta?.loopBackIds?.includes(loopBackId)) throw error;
      const row = await getStage(executionId, stageInstanceId, { consistentRead: true });
      return row ? { ...row, loopBackCount: Number(meta.loopBackCount ?? 0) } : row;
    }
    const [row, meta] = await Promise.all([
      getStage(executionId, stageInstanceId, { consistentRead: true }),
      getExecution(executionId, { consistentRead: true }),
    ]);
    return row ? { ...row, loopBackCount: Number(meta?.loopBackCount ?? 0) } : row;
  };

  // The loop-back decision whose artifact archive this stage instance completed.
  // Stamped by the target's re-run AFTER the archive succeeded, so a retry that
  // follows a partial archive re-archives (every write in
  // `archiveArtifactsForStages` is replay-safe) instead of skipping and letting the
  // new attempt overwrite a head that was never versioned.
  const markLoopBackArchived = async ({ executionId, stageInstanceId, loopBackId }) => {
    await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: stageKey(executionId, stageInstanceId),
        UpdateExpression: 'SET loopBackArchiveId = :loopBackId',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':loopBackId': loopBackId },
      }),
    );
  };

  // The build-and-test agent's loop-back recommendation, kept on its STAGE# row
  // until the validation gate reads it. `reason: null` clears it. A fresh run
  // rebuilds the row (putStage), which drops it too.
  const setLoopBackRecommendation = async ({ executionId, stageInstanceId, reason }) => {
    await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: stageKey(executionId, stageInstanceId),
        UpdateExpression: reason
          ? 'SET loopBackRecommendation = :reason'
          : 'REMOVE loopBackRecommendation',
        ConditionExpression: 'attribute_exists(pk)',
        ...(reason ? { ExpressionAttributeValues: { ':reason': reason } } : {}),
      }),
    );
  };

  // The agent's description of the stage's changes (describe_changes), read by
  // the engine for its commit messages. Each commit records the repositories it
  // used it in. With ownership, a retired attempt's delayed call cannot
  // overwrite it.
  const setCommitDescription = async ({
    executionId,
    stageInstanceId,
    description,
    ownership = null,
  }) => {
    const input = {
      TableName: table(),
      Key: stageKey(executionId, stageInstanceId),
      UpdateExpression: 'SET commitDescription = :description',
      ConditionExpression: 'attribute_exists(pk)',
      ExpressionAttributeValues: { ':description': description },
    };
    if (ownership) {
      await writeStageAttempt({ executionId, ownership, writes: [{ Update: input }] });
      return;
    }
    await ddb.send(new UpdateCommand(input));
  };

  // Records the repositories a commit used the description in, only while it
  // is still that description, so a newer one written meanwhile starts unused.
  // Returns whether it was recorded.
  const recordCommitDescriptionUse = async ({
    executionId,
    stageInstanceId,
    descriptionId,
    repos,
  }) => {
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: stageKey(executionId, stageInstanceId),
          UpdateExpression:
            'SET commitDescription.committedRepos = list_append(if_not_exists(commitDescription.committedRepos, :none), :repos)',
          ConditionExpression: 'commitDescription.descriptionId = :descriptionId',
          ExpressionAttributeValues: {
            ':descriptionId': descriptionId,
            ':repos': repos,
            ':none': [],
          },
        }),
      );
      return true;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  };

  // A stage's usage samples and its Claude session's usage totals so far
  // (`cliUsageTotals`: `{ sessionId, totals }`, per model, kept on the stage
  // row), in one transaction: a resumed run subtracts the totals, so they must
  // be those of the spend recorded (cli/claude-usage.js). With ownership it is
  // fenced to the stage attempt, as its other writes are. `requestId` and
  // `recordedAt` name the write: the samples' keys derive from them and each
  // is written only if absent, so repeating a write that already landed
  // returns its rows without counting them twice. A fence that refuses it says
  // which (`code`): `run_fence` when the execution is no longer this run's or
  // no longer live (cancelled), `stage_fence` when the stage attempt was
  // replaced. Never creates the stage row.
  const recordStageUsage = async ({
    executionId,
    stageInstanceId,
    unitSlug = null,
    sectionIndex = null,
    samples = [],
    cliUsageTotals = null,
    requestId,
    recordedAt,
    ownership = null,
  }) => {
    if (ownership && ownership.stageInstanceId !== stageInstanceId) {
      throw new Error('recordStageUsage ownership names another stage');
    }
    const rows = samples.map((sample, index) =>
      buildMetricRow({
        executionId,
        stageInstanceId,
        unitSlug,
        sectionIndex,
        metricId: `${requestId}-${index}`,
        metrics: sample.metrics,
        resolvedModel: sample.resolvedModel ?? null,
        creditRate: sample.creditRate ?? null,
        measured: sample.measured === true,
        incomplete: sample.incomplete === true,
        now: recordedAt,
      }),
    );
    const writes = [
      ...rows.map((Item) => ({
        Put: { TableName: table(), Item, ConditionExpression: 'attribute_not_exists(pk)' },
      })),
      ...(cliUsageTotals
        ? [
            {
              Update: {
                TableName: table(),
                Key: stageKey(executionId, stageInstanceId),
                UpdateExpression: 'SET cliUsageTotals = :t',
                ConditionExpression: 'attribute_exists(pk)',
                ExpressionAttributeValues: { ':t': cliUsageTotals },
              },
            },
          ]
        : []),
    ];
    if (!writes.length) return [];
    // Item positions in the transaction: writeStageAttempt puts its run check
    // first, then a stage check unless the totals update carries it.
    const fenced = Boolean(ownership);
    const firstPut = fenced ? (cliUsageTotals ? 1 : 2) : 0;
    try {
      if (fenced) await writeStageAttempt({ executionId, ownership, writes });
      else await transact(writes);
    } catch (error) {
      const reasons = error?.cause?.CancellationReasons;
      if (error?.name !== 'ConditionalCheckFailedException' || !Array.isArray(reasons)) throw error;
      const failed = (index) => reasons[index]?.Code === 'ConditionalCheckFailed';
      if (rows.length && rows.every((_, index) => failed(firstPut + index))) return rows;
      if (fenced && failed(0)) error.code = 'run_fence';
      else if (fenced) error.code = 'stage_fence';
      throw error;
    }
    return rows;
  };

  const recordMetric = async ({
    executionId,
    stageInstanceId,
    unitSlug,
    sectionIndex,
    metrics,
    resolvedModel = null,
    creditRate = null,
    measured = false,
    incomplete = false,
  }) => {
    const item = buildMetricRow({
      executionId,
      stageInstanceId,
      unitSlug,
      sectionIndex,
      metricId: nextId(),
      metrics,
      resolvedModel,
      creditRate,
      measured,
      incomplete,
      now: now(),
    });
    await ddb.send(new PutCommand({ TableName: table(), Item: item }));
    return item;
  };

  const recordGraphRead = async ({
    executionId,
    stageInstanceId,
    unitSlug,
    sectionIndex,
    tool,
    bytes = 0,
    resultCount = null,
    args = {},
  }) => {
    const item = buildGraphReadRow({
      executionId,
      stageInstanceId,
      unitSlug,
      sectionIndex,
      readId: nextId(),
      tool,
      bytes,
      resultCount,
      args,
      now: now(),
    });
    await ddb.send(new PutCommand({ TableName: table(), Item: item }));
    return item;
  };

  // Persist a deterministic sensor verdict for a stage. Append-only (each run is
  // a distinct row keyed by ts+id), so a re-run never clobbers a prior verdict.
  const recordSensorRun = async ({
    executionId,
    stageInstanceId,
    unitSlug,
    sectionIndex,
    sensorId,
    kind,
    severity,
    result,
    held = false,
    detail = null,
  }) => {
    const item = buildSensorRow({
      executionId,
      stageInstanceId,
      unitSlug,
      sectionIndex,
      sensorRunId: nextId(),
      sensorId,
      kind,
      severity,
      result,
      held,
      detail,
      now: now(),
    });
    await ddb.send(new PutCommand({ TableName: table(), Item: item }));
    return item;
  };

  const listSensorRuns = async (executionId, { stageInstanceId } = {}) => {
    const rows = await queryAll(ddb, {
      TableName: table(),
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
      ExpressionAttributeValues: { ':pk': executionPk(executionId), ':p': 'SENSOR#' },
    });
    return rows
      .filter((r) => !stageInstanceId || r.stageInstanceId === stageInstanceId)
      .toSorted(bySk);
  };

  // Write one gate-precondition receipt. IDEMPOTENT by construction: the SK is
  // deterministic and the write is conditional, so a replay (a retried gate
  // answer, a re-driven durable step) returns the EXISTING row rather than
  // failing or double-counting. Callers therefore never need to check first.
  const putReceipt = async ({
    executionId,
    kind,
    stageInstanceId,
    attempt,
    unitSlug = null,
    sectionIndex = null,
    ordinal = null,
    round = null,
    boundDigest = null,
    choice = null,
    decidedBy = null,
    decidedByName = null,
    humanTaskId = null,
    detail = null,
  }) => {
    if (!RECEIPT_KINDS.includes(kind)) {
      throw new Error(`putReceipt: unknown receipt kind "${kind}"`);
    }
    const item = buildReceiptRow({
      executionId,
      kind,
      stageInstanceId,
      attempt,
      unitSlug,
      sectionIndex,
      ordinal,
      round,
      boundDigest,
      choice,
      decidedBy,
      decidedByName,
      humanTaskId,
      detail,
      now: now(),
    });
    try {
      await ddb.send(
        new PutCommand({
          TableName: table(),
          Item: item,
          ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)',
        }),
      );
      return item;
    } catch (e) {
      if (e?.name !== 'ConditionalCheckFailedException') throw e;
      const { Item } = await ddb.send(
        new GetCommand({ TableName: table(), Key: { pk: item.pk, sk: item.sk } }),
      );
      return Item ?? item;
    }
  };

  const getReceipt = async (executionId, selector) => {
    const { Item } = await ddb.send(
      new GetCommand({ TableName: table(), Key: receiptKey(executionId, selector) }),
    );
    return Item ?? null;
  };

  // Every receipt for an execution, narrowed in memory. `attempt` is the
  // invalidation filter: passing the STAGE# row's current attempt is what makes
  // a prior attempt's receipts invisible after a rewind.
  const listReceipts = async (
    executionId,
    { kind, stageInstanceId, attempt, consistentRead = false } = {},
  ) => {
    const rows = await queryAll(ddb, {
      TableName: table(),
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
      ExpressionAttributeValues: { ':pk': executionPk(executionId), ':p': 'RECEIPT#' },
      ...(consistentRead ? { ConsistentRead: true } : {}),
    });
    return rows
      .filter((r) => kind == null || r.kind === kind)
      .filter((r) => stageInstanceId == null || r.stageInstanceId === stageInstanceId)
      .filter((r) => attempt == null || Number(r.attempt) === Number(attempt))
      .toSorted(bySk);
  };

  // Raise a bounded-repair counter on the STAGE# row to `to`, but only while it
  // is below it, and say whether this call raised it. The checkpoint ladder
  // passes the validation revision + 1, so each revision of an attempt can claim
  // exactly one repair turn: the cap must be persisted, not held in process
  // memory, because the stage runner can be re-invoked (resume, redrive), and the
  // conditional write means two concurrent claims cannot both succeed. The field
  // is allowlisted (STAGE_COUNTER_FIELDS, declared beside resetStageRow above)
  // because it is interpolated into the update expression.
  const raiseStageCounter = async ({ executionId, stageInstanceId, field, to }) => {
    if (!STAGE_COUNTER_FIELDS.includes(field)) {
      throw new Error(`raiseStageCounter: unknown counter field "${field}"`);
    }
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: stageKey(executionId, stageInstanceId),
          UpdateExpression: 'SET #f = :to, updatedAt = :ts',
          ConditionExpression: 'attribute_not_exists(#f) OR #f < :to',
          ExpressionAttributeNames: { '#f': field },
          ExpressionAttributeValues: { ':to': to, ':ts': now() },
        }),
      );
      return true;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  };

  // Append an agent output chunk for restore-on-reload. The sequence is an atomic
  // counter on the META row (ADD), so concurrent chunks never collide and SK sort
  // == emit order. The live copy is broadcast over the websocket by the caller.
  const appendOutput = async ({
    executionId,
    stageInstanceId,
    unitSlug,
    sectionIndex,
    kind = 'text',
    content,
    display = null,
  }) => {
    const { Attributes } = await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: executionMetaKey(executionId),
        UpdateExpression: 'ADD outputSeq :one',
        ExpressionAttributeValues: { ':one': 1 },
        ReturnValues: 'UPDATED_NEW',
      }),
    );
    const seq = Number(Attributes?.outputSeq ?? 1);
    const item = buildOutputRow({
      executionId,
      stageInstanceId,
      unitSlug,
      sectionIndex,
      seq,
      kind,
      content,
      display,
      now: now(),
    });
    await ddb.send(new PutCommand({ TableName: table(), Item: item }));
    return item;
  };

  // Read output chunks in emit order (for restore-on-reload / the lazy
  // per-pane transcript endpoint). Optional filters:
  //   stageInstanceId — only that stage's chunks; pass null EXPLICITLY (via
  //     `filterByStage: true`) to select the stage-less workspace/init bucket.
  //   afterSeq — only chunks with seq > afterSeq (incremental catch-up cursor).
  //     This is an SK range, not a filter: a FilterExpression is applied after
  //     the read, so a catch-up would otherwise read (and bill) the whole
  //     transcript, which for a long run is tens of MB on one partition key.
  // Paginated: output partitions routinely exceed one 1MB Query page.
  // OUTPUT_SEQ_MAX is the largest sequence the 12-digit padded SK holds.
  const OUTPUT_SEQ_MAX = 999_999_999_999;
  const outputsQuery = (
    executionId,
    { stageInstanceId, filterByStage = stageInstanceId !== undefined, afterSeq = null } = {},
  ) => {
    const values = { ':pk': executionPk(executionId) };
    let keyCondition = 'pk = :pk AND begins_with(sk, :p)';
    if (afterSeq == null) {
      values[':p'] = 'OUTPUT#';
    } else {
      // seq > afterSeq ⇔ seq >= floor(afterSeq) + 1 for integer sequences.
      const first = Math.max(0, Math.floor(Number(afterSeq)) + 1);
      if (first > OUTPUT_SEQ_MAX) return null;
      keyCondition = 'pk = :pk AND sk BETWEEN :from AND :to';
      values[':from'] = outputKey(executionId, first).sk;
      values[':to'] = outputKey(executionId, OUTPUT_SEQ_MAX).sk;
    }
    const filters = [];
    if (filterByStage) {
      if (stageInstanceId == null) {
        filters.push('attribute_not_exists(stageInstanceId) OR stageInstanceId = :null');
        values[':null'] = null;
      } else {
        filters.push('stageInstanceId = :sid');
        values[':sid'] = stageInstanceId;
      }
    }
    return {
      TableName: table(),
      KeyConditionExpression: keyCondition,
      ...(filters.length > 0
        ? { FilterExpression: filters.map((f) => `(${f})`).join(' AND ') }
        : {}),
      ExpressionAttributeValues: values,
    };
  };

  const getOutputs = async (executionId, options) => {
    const input = outputsQuery(executionId, options);
    return input ? queryAll(ddb, input) : [];
  };

  // getOutputs bounded to about `maxBytes` of matching rows (plus at most one
  // 1MB Query page), in seq order: { items, more }. A long run's transcript is
  // tens of MB, more than a Lambda response can return.
  const getOutputsPage = async (executionId, { maxBytes, ...options }) => {
    const input = outputsQuery(executionId, options);
    return input ? queryUntilBytes(ddb, input, maxBytes) : { items: [], more: false };
  };

  // A project's executions on GSI1, optionally one status. Shared by the
  // drained and the paged list so both read the same rows.
  const projectExecutionsQuery = (projectId, status) => ({
    TableName: table(),
    IndexName: 'GSI1',
    KeyConditionExpression: status ? 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)' : 'GSI1PK = :pk',
    ExpressionAttributeValues: {
      ':pk': projectPk(projectId),
      ...(status ? { ':sk': `STATUS#${status}#` } : {}),
    },
    ScanIndexForward: false, // newest first within a status
  });

  // List a project's executions (intents) newest-first via GSI1. Optionally
  // filter to a single status. Returns the META rows only — the intents list
  // view doesn't need the full per-execution record set. Paginated up to
  // `limit`: DynamoDB stops a page at min(Limit, 1MB), and META rows carry the
  // unbounded user prompt — without the drain, a project with large prompts
  // would silently list fewer intents than exist.
  const listProjectExecutions = async ({ projectId, status = null, limit = 100 } = {}) => {
    const query = projectExecutionsQuery(projectId, status);
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await ddb.send(
        new QueryCommand({ ...query, Limit: limit - items.length, ExclusiveStartKey }),
      );
      items.push(...(page.Items ?? []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey && items.length < limit);
    return items;
  };

  // GSI1 orders by status before date. The newest `limit` of each status
  // contain the newest `limit` overall, without draining the project's history.
  // This advisory read keeps successful pages when another page/status fails.
  const listRecentProjectExecutionSummaries = async ({ projectId, limit = 200 }) => {
    const fields = [
      'intentId',
      'executionId',
      'status',
      'source',
      'title',
      'startedAt',
      'updatedAt',
      'completedAt',
      'currentStage',
      'pendingHumanTaskId',
      'resumeRequired',
    ];
    const pages = await Promise.all(
      EXECUTION_STATUS.map(async (status) => {
        const items = [];
        let cursor;
        try {
          do {
            const page = await ddb.send(
              new QueryCommand({
                ...projectExecutionsQuery(projectId, status),
                Limit: limit - items.length,
                ExclusiveStartKey: cursor,
                ProjectionExpression: fields.map((field) => `#${field}`).join(', '),
                ExpressionAttributeNames: Object.fromEntries(
                  fields.map((field) => [`#${field}`, field]),
                ),
              }),
            );
            items.push(...(page.Items ?? []));
            cursor = page.LastEvaluatedKey;
          } while (cursor && items.length < limit);
          return { items, complete: true };
        } catch {
          return { items, complete: false };
        }
      }),
    );
    // A status change can repeat a row across queries. Keep its newest observed
    // version before applying the window or matching a source.
    const unique = new Map();
    for (const item of pages.flatMap((page) => page.items)) {
      const id = item.intentId ?? item.executionId;
      const previous = unique.get(id);
      if (!previous || (item.updatedAt ?? '') >= (previous.updatedAt ?? '')) unique.set(id, item);
    }
    const items = [...unique.values()]
      .sort(
        (a, b) =>
          (b.startedAt ?? '').localeCompare(a.startedAt ?? '') ||
          (b.executionId ?? b.intentId).localeCompare(a.executionId ?? a.intentId),
      )
      .slice(0, limit);
    return { items, complete: pages.every((page) => page.complete) };
  };

  // One page of listProjectExecutions: a single Query, so a request reads at
  // most `limit` rows and 1MB however many intents the project has. `cursor`
  // is the previous page's LastEvaluatedKey. Only its four key attributes are
  // accepted, and one from another project or status filter is refused
  // instead of being handed to DynamoDB.
  const listProjectExecutionsPage = async ({ projectId, status = null, limit = 50, cursor }) => {
    let ExclusiveStartKey;
    if (cursor) {
      const keys = Object.keys(cursor).toSorted();
      if (
        keys.length !== LIST_CURSOR_KEYS.length ||
        !LIST_CURSOR_KEYS.every((key, i) => keys[i] === key) ||
        !LIST_CURSOR_KEYS.every((key) => typeof cursor[key] === 'string' && cursor[key]) ||
        cursor.GSI1PK !== projectPk(projectId) ||
        !cursor.GSI1SK.startsWith(status ? `STATUS#${status}#` : 'STATUS#')
      ) {
        throw invalidListCursor();
      }
      ExclusiveStartKey = Object.fromEntries(LIST_CURSOR_KEYS.map((key) => [key, cursor[key]]));
    }
    let page;
    try {
      page = await ddb.send(
        new QueryCommand({
          ...projectExecutionsQuery(projectId, status),
          Limit: limit,
          ExclusiveStartKey,
        }),
      );
    } catch (err) {
      // A well-formed key DynamoDB still refuses (an invalid starting key).
      if (ExclusiveStartKey && err?.name === 'ValidationException') throw invalidListCursor();
      throw err;
    }
    return { items: page.Items ?? [], cursor: page.LastEvaluatedKey ?? null };
  };

  const listCompletionAuditPage = async ({
    projectId,
    status = 'SUCCEEDED',
    from,
    to,
    limit = 50,
    cursor,
  }) => {
    if (
      !projectId ||
      !['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(status) ||
      !Number.isFinite(Date.parse(from)) ||
      !Number.isFinite(Date.parse(to)) ||
      from >= to ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100
    ) {
      throw new Error(
        'Completion audit requires project, terminal status, ISO time bounds and limit 1..100',
      );
    }
    const prefix = `STATUS#${status}#STARTED#`;
    const lower = `${prefix}${from}#`;
    const upper = `${prefix}${to}#`;
    if (
      cursor &&
      (cursor.GSI1PK !== projectPk(projectId) ||
        typeof cursor.GSI1SK !== 'string' ||
        cursor.GSI1SK < lower ||
        cursor.GSI1SK >= upper)
    ) {
      throw new Error('Completion audit cursor is outside its project/status/time scope');
    }
    const page = await ddb.send(
      new QueryCommand({
        TableName: table(),
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK BETWEEN :from AND :to',
        ExpressionAttributeValues: { ':pk': projectPk(projectId), ':from': lower, ':to': upper },
        ProjectionExpression: 'executionId, intentId, projectId, startedAt, pk, sk, GSI1PK, GSI1SK',
        Limit: limit,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
        ScanIndexForward: true,
      }),
    );
    return {
      items: (page.Items ?? []).map((item) => ({
        ...item,
        cursor: { pk: item.pk, sk: item.sk, GSI1PK: item.GSI1PK, GSI1SK: item.GSI1SK },
      })),
      cursor: page.LastEvaluatedKey ?? null,
    };
  };

  // Completion does not need outputs, model prompts, metrics or graph state.
  // Bound every read, including a single unusually large execution. A limit is
  // explicitly unverified; callers must never treat the prefix as a clean run.
  const getCompletionRecords = async (
    executionId,
    { maxRecords = 2000, includeStages = false } = {},
  ) => {
    if (!Number.isInteger(maxRecords) || maxRecords < 2 || maxRecords > 10000) {
      throw new Error('Completion record limit must be 2..10000');
    }
    const meta = await getExecution(executionId, { consistentRead: true });
    const unitPlan = await getUnitPlan(executionId, { consistentRead: true });
    const records = {
      meta,
      unitPlan,
      units: [],
      unitPrs: [],
      humanTasks: [],
      stages: [],
      truncated: false,
    };
    let remaining = maxRecords - 2;
    for (const [field, prefix] of [
      ['units', 'UNIT#'],
      ['unitPrs', 'UNITPR#'],
      ['humanTasks', 'HUMAN#'],
      ...(includeStages ? [['stages', 'STAGE#']] : []),
    ]) {
      let cursor;
      do {
        const page = await ddb.send(
          new QueryCommand({
            TableName: table(),
            KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
            ExpressionAttributeValues: { ':pk': executionPk(executionId), ':prefix': prefix },
            ConsistentRead: true,
            Limit: Math.min(remaining + 1, 100),
            ExclusiveStartKey: cursor,
          }),
        );
        const items = page.Items ?? [];
        records[field].push(...items.slice(0, remaining));
        if (items.length > remaining) return { ...records, truncated: true };
        remaining -= items.length;
        cursor = page.LastEvaluatedKey;
      } while (cursor);
    }
    return records;
  };

  const listActiveExecutions = async ({ limit = Infinity, after = null } = {}) => {
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await ddb.send(
        new QueryCommand({
          TableName: table(),
          IndexName: 'GSI3',
          ...maintenanceIndexQuery(ACTIVE_EXECUTIONS_INDEX_PK, after),
          ...(Number.isFinite(limit) ? { Limit: limit - items.length } : {}),
          ExclusiveStartKey,
        }),
      );
      items.push(...(page.Items ?? []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey && items.length < limit);
    return items;
  };

  // Where a scheduled sweep resumes: the last GSI3SK it claimed (null = start
  // of the partition), the write version, and when the current lap began.
  // version 0 means the cursor was never written. A stored cursor this code
  // could not have written (a non-integer version, an `after` that is not a
  // key) comes back as `invalid` from the start of the partition, so the
  // caller replaces it instead of failing its version check on every tick.
  const getMaintenanceCursor = async (sweep) => {
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: table(),
        Key: maintenanceCursorKey(sweep),
        ConsistentRead: true,
      }),
    );
    if (!Item) return { after: null, version: 0, lapStartedAt: null };
    const after = Item.after ?? null;
    const valid =
      Number.isInteger(Item.version) &&
      Item.version > 0 &&
      (after === null ||
        (typeof after === 'string' && Buffer.byteLength(after) <= MAX_CURSOR_KEY_BYTES));
    if (!valid) return { after: null, version: 0, lapStartedAt: null, invalid: true };
    return {
      after,
      version: Item.version,
      lapStartedAt: Number.isFinite(Date.parse(Item.lapStartedAt)) ? Item.lapStartedAt : null,
    };
  };

  // Moves the cursor only if no other sweep moved it since `version` was read.
  // Returns false when another sweep won; the caller then leaves the rows alone.
  // `replaceInvalid` overwrites a cursor read as invalid without a condition:
  // its stored version cannot be matched, and at worst two ticks both start
  // the lap over.
  const moveMaintenanceCursor = async ({
    sweep,
    after = null,
    version,
    lapStartedAt = null,
    replaceInvalid = false,
  }) => {
    const condition = replaceInvalid
      ? {}
      : version === 0
        ? { ConditionExpression: 'attribute_not_exists(pk)' }
        : {
            ConditionExpression: 'version = :version',
            ExpressionAttributeValues: { ':version': version },
          };
    try {
      await ddb.send(
        new PutCommand({
          TableName: table(),
          Item: {
            ...maintenanceCursorKey(sweep),
            after,
            version: version + 1,
            lapStartedAt,
            updatedAt: now(),
          },
          ...condition,
        }),
      );
      return true;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  };

  // Patch the intent-config fields on an existing META row (prompt/branch/etc.)
  // while it is still a DRAFT. Independent of updateExecution (which owns the
  // lifecycle/status + GSI re-stamp). Used by the intents CRUD edit path.
  const patchExecutionConfig = async ({
    executionId,
    title,
    prompt,
    branch,
    baseBranch,
    baseBranches,
    repos,
    repoProviders,
  }) => {
    const ts = now();
    const sets = ['updatedAt = :ts'];
    const values = { ':ts': ts };
    const maybe = (field, key, val) => {
      if (val !== undefined) {
        sets.push(`${field} = ${key}`);
        values[key] = val;
      }
    };
    maybe('title', ':title', title);
    maybe('prompt', ':prompt', prompt);
    maybe('branch', ':branch', branch);
    maybe('baseBranch', ':baseBranch', baseBranch);
    maybe('baseBranches', ':baseBranches', baseBranches);
    maybe('repos', ':repos', repos);
    maybe('repoProviders', ':repoProviders', repoProviders);
    const { Attributes } = await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: executionMetaKey(executionId),
        UpdateExpression: `SET ${sets.join(', ')}`,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    );
    return Attributes;
  };

  // The commit each repository of a native intent starts on, recorded when its
  // workspace has been prepared. Delivery counts the intent's local work from
  // these commits, and the record is the mark that the checkout is complete.
  // It is written once: a second preparation must not move a starting point
  // that work was already counted from. `startCommit` is null for a repository
  // without any commit.
  //
  // `ifDurableExecutionName` is the launch in which the caller read the row
  // before it set the workspace up. A launch that starts the intent again
  // names a new durable execution on the row, and one that starts it over
  // takes this record off (writeNativeRecords), so that the run that follows
  // empties the workspace and sets it up itself. So the record is refused once
  // the row names another launch, in the same write: a job of the run before
  // never records its checkouts on a row that was launched again.
  //
  // Refused with ConditionalCheckFailedException when the execution is
  // missing, is not native, already has the record, or is no longer in that
  // launch.
  const recordNativeWorkspace = async ({ executionId, repos, ifDurableExecutionName }) => {
    if (!Array.isArray(repos) || repos.length === 0) {
      throw new Error('repos must be a non-empty array of { repo, startCommit }');
    }
    assertLaunchOrAbsent(ifDurableExecutionName);
    const named = new Set();
    const recorded = repos.map((entry) => {
      const { repo, startCommit } = entry ?? {};
      if (typeof repo !== 'string' || !repo) throw new Error('repo must be a non-empty string');
      if (named.has(repo)) throw new Error(`repo ${repo} must be named once`);
      named.add(repo);
      if (
        startCommit !== null &&
        (typeof startCommit !== 'string' || !GIT_OBJECT_ID.test(startCommit))
      ) {
        throw new Error('startCommit must be a full lower-case Git object id or null');
      }
      return { repo, startCommit };
    });
    const ts = now();
    const { Attributes } = await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: executionMetaKey(executionId),
        UpdateExpression: 'SET nativeWorkspace = :workspace, updatedAt = :ts',
        ConditionExpression:
          'attribute_exists(pk) AND #engine = :native AND attribute_not_exists(nativeWorkspace)' +
          (ifDurableExecutionName === undefined ? '' : ' AND durableExecutionName = :launch'),
        ExpressionAttributeNames: { '#engine': 'engine' },
        ExpressionAttributeValues: {
          ':workspace': { repos: recorded, preparedAt: ts },
          ':native': NATIVE_ENGINE,
          ':ts': ts,
          ...(ifDurableExecutionName === undefined ? {} : { ':launch': ifDurableExecutionName }),
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return Attributes;
  };

  // What the prepare step of a native intent installed of its methodology:
  // the methodology, what it calls its version, and the commit each repository
  // was taken at, the methodology's own first. `ref` is null where the setting
  // named a commit. The record is the mark that the install is complete:
  // prepare installs when it is absent and touches nothing when it is present,
  // so it is written once. The install comes after the checkouts, so the row
  // must already hold `nativeWorkspace`.
  //
  // `ifDurableExecutionName` is the launch in which the caller read the
  // setting it installed. A launch that starts the intent again names a new
  // durable execution on the row, and captures the setting of the space anew
  // while no install is recorded (writeCapturedMethodology). So the record is
  // refused once the row names another launch, in the same write: an install
  // of the setting from before never lands beside a setting captured since.
  //
  // Refused with ConditionalCheckFailedException when the execution is
  // missing, is not native, has no `nativeWorkspace`, already has the record,
  // or is no longer in that launch.
  const recordNativeInstall = async ({ executionId, install, ifDurableExecutionName }) => {
    if (!hasOnlyKeys(install, NATIVE_INSTALL_KEYS)) {
      throw new Error('install must be { id, version, sources } and nothing else');
    }
    assertLaunchOrAbsent(ifDurableExecutionName);
    const { id, version, sources } = install;
    if (typeof id !== 'string' || !NATIVE_INSTALL_LIMITS.id.test(id)) {
      throw new Error('id must be 1 to 64 lower-case letters, digits or "-"');
    }
    if (
      typeof version !== 'string' ||
      !version ||
      version.length > NATIVE_INSTALL_LIMITS.versionLength ||
      NATIVE_INSTALL_LIMITS.controlCharacter.test(version)
    ) {
      throw new Error(
        `version must be 1 to ${NATIVE_INSTALL_LIMITS.versionLength} characters, none a control character`,
      );
    }
    if (
      !Array.isArray(sources) ||
      sources.length === 0 ||
      sources.length > NATIVE_INSTALL_LIMITS.sources
    ) {
      throw new Error(`sources must be a list of 1 to ${NATIVE_INSTALL_LIMITS.sources} entries`);
    }
    const recorded = sources.map((entry) => {
      if (!hasOnlyKeys(entry, NATIVE_INSTALL_SOURCE_KEYS)) {
        throw new Error('source must be { provider?, repository, ref, commit } and nothing else');
      }
      const { provider, repository, ref, commit } = entry;
      if (provider !== undefined && (typeof provider !== 'string' || !provider)) {
        throw new Error('provider must be a non-empty string or absent');
      }
      if (
        typeof repository !== 'string' ||
        !repository ||
        repository.length > NATIVE_INSTALL_LIMITS.repositoryLength
      ) {
        throw new Error(
          `repository must be 1 to ${NATIVE_INSTALL_LIMITS.repositoryLength} characters`,
        );
      }
      if (
        ref !== null &&
        (typeof ref !== 'string' ||
          !ref ||
          ref.length > NATIVE_INSTALL_LIMITS.refLength ||
          NATIVE_INSTALL_LIMITS.whitespaceOrControlCharacter.test(ref))
      ) {
        throw new Error(
          `ref must be null or 1 to ${NATIVE_INSTALL_LIMITS.refLength} characters, none whitespace or a control character`,
        );
      }
      if (typeof commit !== 'string' || !GIT_OBJECT_ID.test(commit)) {
        throw new Error('commit must be a full lower-case Git object id');
      }
      return { ...(provider === undefined ? {} : { provider }), repository, ref, commit };
    });
    const ts = now();
    const { Attributes } = await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: executionMetaKey(executionId),
        UpdateExpression: 'SET nativeInstall = :install, updatedAt = :ts',
        ConditionExpression:
          'attribute_exists(pk) AND #engine = :native AND attribute_exists(nativeWorkspace) AND attribute_not_exists(nativeInstall)' +
          (ifDurableExecutionName === undefined ? '' : ' AND durableExecutionName = :launch'),
        ExpressionAttributeNames: { '#engine': 'engine' },
        ExpressionAttributeValues: {
          ':install': { id, version, sources: recorded, installedAt: ts },
          ':native': NATIVE_ENGINE,
          ':ts': ts,
          ...(ifDurableExecutionName === undefined ? {} : { ':launch': ifDurableExecutionName }),
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return Attributes;
  };

  // The conversation a native intent has with its coding CLI: the CLI it
  // belongs to, the id a later turn continues, and the usage totals the CLI
  // has reported for that conversation so far (`usageTotals`: per model, a
  // number per metric). Unlike the two records above it is not written once:
  // every turn replaces it, and so does a new conversation, whose totals start
  // again. Claude Code reports usage as a running total per conversation, so a
  // later turn subtracts the saved totals (cli/claude-usage.js). The turn's
  // usage samples are therefore written in the same transaction: the totals
  // must be those of the spend recorded, or a turn is counted twice or not at
  // all. The samples belong to no stage. `requestId` and `recordedAt` name the
  // write: the samples' keys derive from them and each is written only if
  // absent, so repeating a write that already landed returns its rows without
  // counting them twice, and leaves the record as the row has it. Without
  // `recordedAt` the samples carry the time of the call, so a repeat of that
  // write is not recognised. The record itself carries the store's time.
  // Returns the metric rows. Refused with ConditionalCheckFailedException when
  // the execution is missing, is not native, or has no `nativeInstall`: a turn
  // runs in a prepared intent only.
  const recordNativeConversation = async ({
    executionId,
    conversation,
    samples = [],
    requestId,
    recordedAt,
  }) => {
    if (!hasOnlyKeys(conversation, NATIVE_CONVERSATION_KEYS)) {
      throw new Error('conversation must be { cli, sessionId, usageTotals } and nothing else');
    }
    const { cli, sessionId, usageTotals } = conversation;
    if (typeof cli !== 'string' || !NATIVE_CONVERSATION_LIMITS.cli.test(cli)) {
      throw new Error('cli must be 1 to 32 lower-case letters, digits or "-", a letter first');
    }
    if (typeof sessionId !== 'string' || !NATIVE_CONVERSATION_LIMITS.sessionId.test(sessionId)) {
      throw new Error(
        'sessionId must be 1 to 128 letters, digits, ".", "_" or "-", a letter or digit first',
      );
    }
    const named = (name) => name.length > 0 && name.length <= NATIVE_CONVERSATION_LIMITS.nameLength;
    if (
      !isPlainObject(usageTotals) ||
      Object.keys(usageTotals).length > NATIVE_CONVERSATION_LIMITS.models ||
      !Object.keys(usageTotals).every(named)
    ) {
      throw new Error(
        `usageTotals must be an object of at most ${NATIVE_CONVERSATION_LIMITS.models} models, each named in 1 to ${NATIVE_CONVERSATION_LIMITS.nameLength} characters`,
      );
    }
    for (const metrics of Object.values(usageTotals)) {
      if (
        !isPlainObject(metrics) ||
        Object.keys(metrics).length > NATIVE_CONVERSATION_LIMITS.metrics ||
        !Object.entries(metrics).every(
          ([name, value]) =>
            named(name) && typeof value === 'number' && Number.isFinite(value) && value >= 0,
        )
      ) {
        throw new Error(
          `usageTotals must hold for each model at most ${NATIVE_CONVERSATION_LIMITS.metrics} finite numbers of 0 or more, each named in 1 to ${NATIVE_CONVERSATION_LIMITS.nameLength} characters`,
        );
      }
    }
    if (!Array.isArray(samples) || samples.length > NATIVE_CONVERSATION_LIMITS.samples) {
      throw new Error(
        `samples must be a list of at most ${NATIVE_CONVERSATION_LIMITS.samples} entries`,
      );
    }
    if (samples.length && (typeof requestId !== 'string' || !requestId)) {
      throw new Error('requestId must be a non-empty string when there are samples');
    }
    const ts = now();
    const rows = samples.map((sample, index) =>
      buildMetricRow({
        executionId,
        stageInstanceId: null,
        unitSlug: null,
        sectionIndex: null,
        metricId: `${requestId}-${index}`,
        metrics: sample.metrics,
        resolvedModel: sample.resolvedModel ?? null,
        creditRate: sample.creditRate ?? null,
        measured: sample.measured === true,
        incomplete: sample.incomplete === true,
        now: recordedAt ?? ts,
      }),
    );
    try {
      await transact([
        ...rows.map((Item) => ({
          Put: { TableName: table(), Item, ConditionExpression: 'attribute_not_exists(pk)' },
        })),
        {
          Update: {
            TableName: table(),
            Key: executionMetaKey(executionId),
            UpdateExpression: 'SET nativeConversation = :conversation, updatedAt = :ts',
            ConditionExpression:
              'attribute_exists(pk) AND #engine = :native AND attribute_exists(nativeInstall)',
            ExpressionAttributeNames: { '#engine': 'engine' },
            ExpressionAttributeValues: {
              ':conversation': { cli, sessionId, usageTotals, updatedAt: ts },
              ':native': NATIVE_ENGINE,
              ':ts': ts,
            },
          },
        },
      ]);
    } catch (error) {
      const reasons = error?.cause?.CancellationReasons;
      if (error?.name !== 'ConditionalCheckFailedException' || !Array.isArray(reasons)) throw error;
      const failed = (index) => reasons[index]?.Code === 'ConditionalCheckFailed';
      if (!rows.length || !rows.every((_, index) => failed(index))) throw error;
    }
    return rows;
  };

  // ── The stage rows of a native intent ──
  // A native intent runs on no stage engine. Its stage rows, and the plan on
  // its row that a page joins them against, are a projection of what the last
  // turn reported of its methodology (shared/native-progress.js): for display
  // only, written by the loop of the intent and by nothing else, and made anew
  // from the next report.
  //
  // `stages` are the rows that are new or changed, `{ stageInstanceId,
  // stageId, phase, state }` each, and `removed` the ids of the rows of stages
  // that are no longer there. A row is put whole. It holds what the report
  // says and nothing of the run: no time of a start or an end, since a report
  // says how far a stage is and not when it began, and no run, since a row
  // that does not change is not written again.
  // `nativePlan` is the plan of the report, and null takes it off the row;
  // `currentPhase` and `currentStage` say where the intent is. Each of the
  // three stays as it is when it is not given.
  //
  // Every write is conditional on the run that owns the intent, in the
  // transaction of the rows: a loop that a cancel or a later launch has
  // retired writes none. More rows than one transaction holds go in several,
  // each under that condition. Refused with ConditionalCheckFailedException
  // when the execution is missing, is not native or names another run.
  const writeNativeStages = async ({
    executionId,
    ifOrchestratorRunId,
    stages = [],
    removed = [],
    nativePlan,
    currentPhase,
    currentStage,
  }) => {
    if (typeof ifOrchestratorRunId !== 'string' || !ifOrchestratorRunId) {
      throw new Error('The stage rows of a native intent are written by the run that owns it');
    }
    // The plan as it is read, so that the row holds nothing a report has not.
    const given = nativePlan !== undefined && nativePlan !== null;
    const plan = given ? readNativePlan(nativePlan) : nativePlan;
    if (given && !plan) throw new Error('nativePlan must be the plan of a report, or null');
    const ts = now();
    const rows = stages.map(({ stageInstanceId, stageId, phase = null, state }) => {
      if (![stageInstanceId, stageId].every((id) => typeof id === 'string' && id)) {
        throw new Error('A stage row needs the id of its stage and an id of its own');
      }
      if (!STAGE_STATE.includes(state)) throw new Error(`${state} is no state of a stage row`);
      return {
        ...buildStageRow({ executionId, stageInstanceId, stageId, phase, state, now: ts }),
        startedAt: null,
      };
    });
    const sets = ['updatedAt = :ts'];
    const values = { ':ts': ts, ':run': ifOrchestratorRunId, ':native': NATIVE_ENGINE };
    const fields = { [NATIVE_PLAN]: plan, currentPhase, currentStage };
    for (const [field, value] of Object.entries(fields)) {
      if (value === undefined || (field === NATIVE_PLAN && value === null)) continue;
      sets.push(`${field} = :${field}`);
      values[`:${field}`] = value;
    }
    const ownsRun = {
      TableName: table(),
      Key: executionMetaKey(executionId),
      ConditionExpression: 'orchestratorRunId = :run AND #engine = :native',
      ExpressionAttributeNames: { '#engine': 'engine' },
    };
    const writes = [
      ...removed.map((id) => ({ Delete: { TableName: table(), Key: stageKey(executionId, id) } })),
      ...rows.map((Item) => ({ Put: { TableName: table(), Item } })),
    ];
    // The row of the intent goes with the first rows, and the rest follow.
    await transact([
      {
        Update: {
          ...ownsRun,
          UpdateExpression: `SET ${sets.join(', ')}${plan === null ? ` REMOVE ${NATIVE_PLAN}` : ''}`,
          ExpressionAttributeValues: values,
        },
      },
      ...writes.slice(0, NATIVE_STAGE_WRITES),
    ]);
    for (let from = NATIVE_STAGE_WRITES; from < writes.length; from += NATIVE_STAGE_WRITES) {
      await transact([
        {
          ConditionCheck: {
            ...ownsRun,
            ExpressionAttributeValues: { ':run': ifOrchestratorRunId, ':native': NATIVE_ENGINE },
          },
        },
        ...writes.slice(from, from + NATIVE_STAGE_WRITES),
      ]);
    }
    return rows;
  };

  // ── Unit-of-work promotion (docs/v2-parallel.md WP3) ──
  // UNITPLAN is the frozen scheduling snapshot. A plain put: promotion after a
  // rewind of units-generation legitimately replaces the snapshot (UNIT rows
  // are protected separately by syncUnitRows).
  const putUnitPlan = async (input) => {
    const item = buildUnitPlanRow({ ...input, now: now() });
    await ddb.send(new PutCommand({ TableName: table(), Item: item }));
    return item;
  };

  const getUnitPlan = async (executionId, { consistentRead = false } = {}) => {
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: table(),
        Key: unitPlanKey(executionId),
        ...(consistentRead ? { ConsistentRead: true } : {}),
      }),
    );
    return Item ?? null;
  };

  const getUnit = async (executionId, sectionIndexOrSlug, maybeSlug) => {
    // Legacy two-argument form reads the old slug-only key directly.
    if (maybeSlug === undefined) {
      const { Item } = await ddb.send(
        new GetCommand({ TableName: table(), Key: unitKey(executionId, sectionIndexOrSlug) }),
      );
      return Item ?? null;
    }
    const sectionIndex = sectionIndexOrSlug;
    const slug = maybeSlug;
    const { Item } = await ddb.send(
      new GetCommand({ TableName: table(), Key: unitKey(executionId, sectionIndex, slug) }),
    );
    if (Item) return Item;
    // Backward read: executions created before section-aware keys have a
    // single UNIT#<slug> row. Never rewrite it during a read.
    const { Item: legacy } = await ddb.send(
      new GetCommand({ TableName: table(), Key: unitKey(executionId, slug) }),
    );
    return legacy ?? null;
  };

  // The append-only audit trail (SK prefix EVENT#, time-ordered). The PR
  // fan-in reads this to decide whether repo work happened during the run
  // (v2.git.pushed / v2.git.push_failed) before trusting a "no changes"
  // comparison. Paginated — a dropped page could hide a push failure.
  const listEvents = async (executionId, { consistentRead = false } = {}) => {
    const items = await queryAll(ddb, {
      TableName: table(),
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
      ExpressionAttributeValues: { ':pk': executionPk(executionId), ':p': 'EVENT#' },
      ...(consistentRead ? { ConsistentRead: true } : {}),
    });
    return items.toSorted(bySk);
  };

  // All unit lane rows for an execution. SK prefix 'UNIT#' (exact — a bare
  // 'UNIT' would also match UNITPLAN). Paginated: the orchestrator's lane
  // scheduler reads this — a dropped page would make lanes invisible.
  const listUnits = async (executionId, { consistentRead = false } = {}) => {
    const items = await queryAll(ddb, {
      TableName: table(),
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
      ExpressionAttributeValues: { ':pk': executionPk(executionId), ':p': 'UNIT#' },
      ...(consistentRead ? { ConsistentRead: true } : {}),
    });
    return items.toSorted(bySk);
  };

  // Bring the UNIT# rows in line with a (re-)promoted DAG, without ever
  // touching a lane that already started:
  //   - missing slug            → create PENDING row
  //   - existing PENDING/READY  → refresh dependsOn/batchIndex (and reset to
  //                               PENDING — readiness is re-derived)
  //   - existing RUNNING/MERGING/MERGED/FAILED/BLOCKED → LEFT ALONE (reported
  //     in `preserved` so the caller can surface the mismatch)
  //   - row no longer in the DAG → LEFT in place but reported in `orphaned`
  //     (never deleted — it is audit history; the plan snapshot no longer
  //     references it, so the scheduler ignores it)
  const syncUnitRows = async ({ executionId, units, batches = [], sectionIndexes = [null] }) => {
    const batchIndexOf = (slug) => {
      const i = batches.findIndex((b) => b.includes(slug));
      return i < 0 ? 0 : i;
    };
    const existing = await listUnits(executionId);
    const byLane = new Map(existing.map((r) => [laneIdOf(r), r]));
    const created = [];
    const updated = [];
    const preserved = [];
    for (const sectionIndex of sectionIndexes.length ? sectionIndexes : [null]) {
      for (const u of units) {
        const slug = u.slug ?? u.name;
        const dependsOn = u.dependsOn ?? u.depends_on ?? [];
        const kind = u.kind ?? null;
        const id = unitLaneId(sectionIndex, slug);
        const row = byLane.get(id);
        const label = sectionIndex == null ? slug : `s${sectionIndex}:${slug}`;
        if (!row) {
          const item = buildUnitRow({
            executionId,
            sectionIndex,
            slug,
            dependsOn,
            kind,
            state: 'PENDING',
            batchIndex: batchIndexOf(slug),
            now: now(),
          });
          await ddb.send(new PutCommand({ TableName: table(), Item: item }));
          created.push(label);
          continue;
        }
        if (row.state === 'PENDING' || row.state === 'READY') {
          const ts = now();
          await ddb.send(
            new UpdateCommand({
              TableName: table(),
              Key: unitKey(executionId, sectionIndex, slug),
              UpdateExpression:
                'SET dependsOn = :deps, kind = :kind, batchIndex = :bi, #state = :state, updatedAt = :ts, GSI2SK = :g2sk',
              ExpressionAttributeNames: { '#state': 'state' },
              ExpressionAttributeValues: {
                ':deps': dependsOn,
                ':kind': kind,
                ':bi': batchIndexOf(slug),
                ':state': 'PENDING',
                ':ts': ts,
                ':g2sk': executionTypeStateIndex({
                  executionId,
                  type: 'UNIT',
                  state: 'PENDING',
                  id,
                }).GSI2SK,
              },
            }),
          );
          updated.push(label);
        } else {
          preserved.push(label);
        }
      }
    }
    const dagSlugs = new Set(units.map((u) => u.slug ?? u.name));
    const sections = new Set(sectionIndexes.map((v) => v ?? null));
    const orphaned = existing
      .filter((r) => sections.has(r.sectionIndex ?? null) && !dagSlugs.has(r.slug))
      .map((r) => (r.sectionIndex == null ? r.slug : `s${r.sectionIndex}:${r.slug}`));
    return { created, updated, preserved, orphaned };
  };

  // Lane state transition, CAS'd on the expected prior state(s) so concurrent
  // lanes (WP5) can never double-start or clobber a terminal verdict. Returns
  // the new row, or null when the CAS lost. Extra lifecycle fields are stamped
  // by name (branch, sessionId, startedAt, mergedAt, failureReason, blockedOn).
  const updateUnitState = async ({
    executionId,
    sectionIndex = null,
    slug,
    state,
    fromStates = null,
    fields = {},
    ifOrchestratorRunId = null,
    ifUnitPlan,
  }) => {
    if (!UNIT_STATES.includes(state)) throw new Error(`invalid unit state: ${state}`);
    const ts = now();
    const sets = ['#state = :state', 'updatedAt = :ts', 'GSI2SK = :g2sk'];
    const removes =
      state === 'PR_READY'
        ? []
        : [
            'prWaitCallbackId',
            'prWaitRunId',
            'prWaitSnapshot',
            'prWaitBoundAt',
            'prWaitWakeClaimId',
            'prWaitWakeClaimedAt',
            'prWaitWakeClaimExpiresAt',
            'GSI3PK',
            'GSI3SK',
          ];
    const names = { '#state': 'state' };
    const values = {
      ':state': state,
      ':ts': ts,
      ':g2sk': executionTypeStateIndex({
        executionId,
        type: 'UNIT',
        state,
        id: unitLaneId(sectionIndex, slug),
      }).GSI2SK,
    };
    for (const [k, v] of Object.entries(fields)) {
      names[`#f_${k}`] = k;
      values[`:f_${k}`] = v === true && (k === 'startedAt' || k === 'mergedAt') ? ts : v;
      sets.push(`#f_${k} = :f_${k}`);
    }
    const params = {
      TableName: table(),
      Key: unitKey(executionId, sectionIndex, slug),
      UpdateExpression: `SET ${sets.join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    };
    if (Array.isArray(fromStates) && fromStates.length > 0) {
      params.ConditionExpression = `#state IN (${fromStates.map((_, i) => `:from${i}`).join(', ')})`;
      fromStates.forEach((s, i) => {
        params.ExpressionAttributeValues[`:from${i}`] = s;
      });
    }
    try {
      if (ifOrchestratorRunId)
        return await updateForRun(executionId, ifOrchestratorRunId, params, ifUnitPlan);
      const { Attributes } = await ddb.send(new UpdateCommand(params));
      return Attributes;
    } catch (e) {
      if (e?.name === 'ConditionalCheckFailedException') return null;
      throw e;
    }
  };

  // One provider PR/MR per changed repository for a section-specific unit.
  // Creation is conditional and returns the existing row on replay; callers
  // recover an exact provider-side PR before retrying this write.
  const createUnitPr = async (input) => {
    if (!UNIT_PR_STATES.includes(input.state ?? 'DRAFT')) {
      throw new Error(`invalid unit PR state: ${input.state}`);
    }
    const item = buildUnitPrRow({ ...input, now: now() });
    try {
      await ddb.send(
        new PutCommand({
          TableName: table(),
          Item: item,
          ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)',
        }),
      );
      return item;
    } catch (e) {
      if (e?.name !== 'ConditionalCheckFailedException') throw e;
      const { Item } = await ddb.send(
        new GetCommand({
          TableName: table(),
          Key: unitPrKey(input.executionId, input.sectionIndex, input.slug, input.repository),
        }),
      );
      return Item ?? null;
    }
  };

  const getUnitPr = async (executionId, sectionIndex, slug, repository) => {
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: table(),
        Key: unitPrKey(executionId, sectionIndex, slug, repository),
      }),
    );
    return Item ?? null;
  };

  const listUnitPrs = async (executionId, { sectionIndex, slug } = {}) => {
    const items = await queryAll(ddb, {
      TableName: table(),
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
      ExpressionAttributeValues: { ':pk': executionPk(executionId), ':p': 'UNITPR#' },
    });
    return items
      .filter((row) => sectionIndex === undefined || row.sectionIndex === sectionIndex)
      .filter((row) => slug === undefined || row.unitSlug === slug)
      .toSorted(bySk);
  };

  const updateUnitPr = async ({
    executionId,
    sectionIndex,
    slug,
    repository,
    state,
    fromStates = null,
    ifOrchestratorRunId = null,
    fields = {},
  }) => {
    if (state !== undefined && !UNIT_PR_STATES.includes(state)) {
      throw new Error(`invalid unit PR state: ${state}`);
    }
    const ts = now();
    const sets = ['updatedAt = :ts'];
    const names = {};
    const values = { ':ts': ts };
    if (state !== undefined) {
      names['#state'] = 'state';
      values[':state'] = state;
      values[':g2sk'] = executionTypeStateIndex({
        executionId,
        type: 'UNITPR',
        state,
        id: `${unitLaneId(sectionIndex, slug)}#${encodeURIComponent(repository)}`,
      }).GSI2SK;
      sets.push('#state = :state', 'GSI2SK = :g2sk');
      if (state === 'MERGED') {
        sets.push('mergedAt = :terminalAt');
        values[':terminalAt'] = ts;
      } else if (state === 'CLOSED') {
        sets.push('closedAt = :terminalAt');
        values[':terminalAt'] = ts;
      }
    }
    for (const [key, value] of Object.entries(fields)) {
      names[`#f_${key}`] = key;
      values[`:f_${key}`] = value;
      sets.push(`#f_${key} = :f_${key}`);
    }
    const params = {
      TableName: table(),
      Key: unitPrKey(executionId, sectionIndex, slug, repository),
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
      ConditionExpression: 'attribute_exists(pk)',
    };
    if (Object.keys(names).length) params.ExpressionAttributeNames = names;
    if (Array.isArray(fromStates) && fromStates.length > 0) {
      params.ExpressionAttributeNames = { ...params.ExpressionAttributeNames, '#state': 'state' };
      params.ConditionExpression += ` AND #state IN (${fromStates
        .map((_, index) => `:from${index}`)
        .join(', ')})`;
      fromStates.forEach((value, index) => {
        params.ExpressionAttributeValues[`:from${index}`] = value;
      });
    }
    if (ifOrchestratorRunId) return updateForRun(executionId, ifOrchestratorRunId, params);
    try {
      const { Attributes } = await ddb.send(new UpdateCommand(params));
      return Attributes;
    } catch (e) {
      if (e?.name === 'ConditionalCheckFailedException') return null;
      throw e;
    }
  };

  const bindUnitPrWait = async ({
    executionId,
    sectionIndex,
    slug,
    callbackId,
    runId,
    snapshot,
  }) => {
    const ts = now();
    const projection = unitPrWaitIndex({ executionId, sectionIndex, slug });
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: unitKey(executionId, sectionIndex, slug),
          UpdateExpression:
            'SET prWaitCallbackId = :callbackId, prWaitRunId = :runId, prWaitSnapshot = :snapshot, prWaitBoundAt = :ts, updatedAt = :ts, GSI3PK = :g3pk, GSI3SK = :g3sk REMOVE prWaitWakeClaimId, prWaitWakeClaimedAt, prWaitWakeClaimExpiresAt',
          ConditionExpression:
            'attribute_exists(pk) AND #state = :ready AND (attribute_not_exists(prWaitCallbackId) OR prWaitCallbackId = :callbackId) AND (attribute_not_exists(prWaitRunId) OR prWaitRunId = :runId)',
          ExpressionAttributeNames: { '#state': 'state' },
          ExpressionAttributeValues: {
            ':callbackId': callbackId,
            ':runId': runId,
            ':snapshot': snapshot,
            ':ts': ts,
            ':ready': 'PR_READY',
            ':g3pk': projection.GSI3PK,
            ':g3sk': projection.GSI3SK,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return null;
      throw error;
    }
  };

  const listUnitPrWaits = async ({ limit = 100, after = null } = {}) => {
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await ddb.send(
        new QueryCommand({
          TableName: table(),
          IndexName: 'GSI3',
          ...maintenanceIndexQuery(PR_WAITS_INDEX_PK, after),
          Limit: limit - items.length,
          ExclusiveStartKey,
        }),
      );
      items.push(...(page.Items ?? []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey && items.length < limit);
    return items;
  };

  const claimUnitPrWait = async ({
    executionId,
    sectionIndex,
    slug,
    callbackId,
    runId,
    claimId,
    claimExpiresAt,
  }) => {
    const ts = now();
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: unitKey(executionId, sectionIndex, slug),
          UpdateExpression:
            'SET prWaitWakeClaimId = :claimId, prWaitWakeClaimedAt = :ts, prWaitWakeClaimExpiresAt = :claimExpiresAt, updatedAt = :ts',
          ConditionExpression:
            '#state = :ready AND prWaitCallbackId = :callbackId AND prWaitRunId = :runId AND (attribute_not_exists(prWaitWakeClaimId) OR prWaitWakeClaimExpiresAt < :ts)',
          ExpressionAttributeNames: { '#state': 'state' },
          ExpressionAttributeValues: {
            ':ready': 'PR_READY',
            ':callbackId': callbackId,
            ':runId': runId,
            ':claimId': claimId,
            ':claimExpiresAt': claimExpiresAt,
            ':ts': ts,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return null;
      throw error;
    }
  };

  const completeUnitPrWait = async ({
    executionId,
    sectionIndex,
    slug,
    callbackId,
    runId,
    claimId,
    reason,
  }) => {
    const ts = now();
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: unitKey(executionId, sectionIndex, slug),
          UpdateExpression:
            'SET prWaitLastWakeReason = :reason, prWaitLastWokenAt = :ts, updatedAt = :ts REMOVE prWaitCallbackId, prWaitRunId, prWaitSnapshot, prWaitBoundAt, prWaitWakeClaimId, prWaitWakeClaimedAt, prWaitWakeClaimExpiresAt, GSI3PK, GSI3SK',
          ConditionExpression:
            'prWaitCallbackId = :callbackId AND prWaitRunId = :runId AND prWaitWakeClaimId = :claimId',
          ExpressionAttributeValues: {
            ':callbackId': callbackId,
            ':runId': runId,
            ':claimId': claimId,
            ':reason': reason,
            ':ts': ts,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return null;
      throw error;
    }
  };

  const releaseUnitPrWaitClaim = async ({
    executionId,
    sectionIndex,
    slug,
    callbackId,
    runId,
    claimId,
  }) => {
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: unitKey(executionId, sectionIndex, slug),
          UpdateExpression:
            'SET updatedAt = :ts REMOVE prWaitWakeClaimId, prWaitWakeClaimedAt, prWaitWakeClaimExpiresAt',
          ConditionExpression:
            'prWaitCallbackId = :callbackId AND prWaitRunId = :runId AND prWaitWakeClaimId = :claimId',
          ExpressionAttributeValues: {
            ':callbackId': callbackId,
            ':runId': runId,
            ':claimId': claimId,
            ':ts': now(),
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return null;
      throw error;
    }
  };

  const clearUnitPrWait = async ({
    executionId,
    sectionIndex,
    slug,
    callbackId = null,
    runId = null,
  }) => {
    const values = { ':ts': now() };
    const conditions = ['attribute_exists(pk)'];
    if (callbackId) {
      conditions.push('prWaitCallbackId = :callbackId');
      values[':callbackId'] = callbackId;
    }
    if (runId) {
      conditions.push('prWaitRunId = :runId');
      values[':runId'] = runId;
    }
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: unitKey(executionId, sectionIndex, slug),
          UpdateExpression:
            'SET updatedAt = :ts REMOVE prWaitCallbackId, prWaitRunId, prWaitSnapshot, prWaitBoundAt, prWaitWakeClaimId, prWaitWakeClaimedAt, prWaitWakeClaimExpiresAt, GSI3PK, GSI3SK',
          ConditionExpression: conditions.join(' AND '),
          ExpressionAttributeValues: values,
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return null;
      throw error;
    }
  };

  // Authenticated review selections. A deterministic batch id makes retries
  // idempotent; the row stores provider comment versions used for dispatch.
  const createFeedbackBatch = async (input) => {
    const ts = now();
    const item = buildFeedbackBatchRow({ ...input, now: ts });
    const claims = (input.comments ?? []).map((comment) =>
      buildFeedbackCommentRow({ ...input, comment, now: ts }),
    );
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [item, ...claims].map((row) => ({
            Put: {
              TableName: table(),
              Item: row,
              ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)',
            },
          })),
        }),
      );
      return { item, created: true };
    } catch (e) {
      if (
        e?.name !== 'TransactionCanceledException' &&
        e?.name !== 'ConditionalCheckFailedException'
      ) {
        throw e;
      }
      const { Item } = await ddb.send(
        new GetCommand({
          TableName: table(),
          Key: feedbackBatchKey(input.executionId, input.sectionIndex, input.slug, input.batchId),
        }),
      );
      return { item: Item ?? null, created: false, conflict: !Item };
    }
  };

  const listFeedbackBatches = async (executionId, { sectionIndex, slug, state } = {}) => {
    const items = await queryAll(ddb, {
      TableName: table(),
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
      ExpressionAttributeValues: { ':pk': executionPk(executionId), ':p': 'FEEDBACK#' },
    });
    return items
      .filter((row) => sectionIndex === undefined || row.sectionIndex === sectionIndex)
      .filter((row) => slug === undefined || row.unitSlug === slug)
      .filter((row) => state === undefined || row.state === state)
      .toSorted((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  };

  const updateFeedbackBatch = async ({
    executionId,
    sectionIndex,
    slug,
    batchId,
    state,
    fromStates = null,
    fields = {},
  }) => {
    if (!FEEDBACK_STATES.includes(state)) throw new Error(`invalid feedback state: ${state}`);
    const ts = now();
    const sets = ['#state = :state', 'updatedAt = :ts', 'GSI2SK = :g2sk'];
    const names = { '#state': 'state' };
    const values = {
      ':state': state,
      ':ts': ts,
      ':g2sk': executionTypeStateIndex({
        executionId,
        type: 'FEEDBACK',
        state,
        id: `${unitLaneId(sectionIndex, slug)}#${batchId}`,
      }).GSI2SK,
    };
    if (state === 'SUCCEEDED' || state === 'FAILED') {
      sets.push('completedAt = :completedAt');
      values[':completedAt'] = ts;
    }
    for (const [key, value] of Object.entries(fields)) {
      names[`#f_${key}`] = key;
      values[`:f_${key}`] = value;
      sets.push(`#f_${key} = :f_${key}`);
    }
    const params = {
      TableName: table(),
      Key: feedbackBatchKey(executionId, sectionIndex, slug, batchId),
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ConditionExpression: 'attribute_exists(pk)',
      ReturnValues: 'ALL_NEW',
    };
    if (Array.isArray(fromStates) && fromStates.length > 0) {
      params.ConditionExpression += ` AND #state IN (${fromStates
        .map((_, index) => `:from${index}`)
        .join(', ')})`;
      fromStates.forEach((value, index) => {
        values[`:from${index}`] = value;
      });
    }
    try {
      const { Attributes } = await ddb.send(new UpdateCommand(params));
      return Attributes;
    } catch (e) {
      if (e?.name === 'ConditionalCheckFailedException') return null;
      throw e;
    }
  };

  // Patch human decisions captured at the fan-out approval (the unit-DAG stage gate) onto the UNITPLAN
  // snapshot (skip matrix / walking-skeleton pick / autonomy mode). Partial —
  // only supplied fields are written.
  const updateUnitPlanDecisions = async ({
    executionId,
    skipMatrix,
    walkingSkeleton,
    autonomyMode,
    ifOrchestratorRunId = null,
  }) => {
    const sets = ['updatedAt = :ts'];
    const values = { ':ts': now() };
    if (skipMatrix !== undefined) {
      sets.push('skipMatrix = :sm');
      values[':sm'] = skipMatrix;
    }
    if (walkingSkeleton !== undefined) {
      sets.push('walkingSkeleton = :ws');
      values[':ws'] = walkingSkeleton;
    }
    if (autonomyMode !== undefined) {
      sets.push('autonomyMode = :am');
      values[':am'] = autonomyMode;
    }
    const params = {
      TableName: table(),
      Key: unitPlanKey(executionId),
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeValues: values,
      ConditionExpression: 'attribute_exists(pk)',
      ReturnValues: 'ALL_NEW',
    };
    if (ifOrchestratorRunId) return updateForRun(executionId, ifOrchestratorRunId, params);
    const { Attributes } = await ddb.send(new UpdateCommand(params));
    return Attributes;
  };

  // ── Quorum-supported artifact edits (post-hoc document editing) ──

  // Open a new quorum edit session (state PLANNING). Conditional so an editId
  // can never be double-created.
  const createQuorumEdit = async (input) => {
    const item = buildQuorumEditRow({ ...input, now: now() });
    await ddb.send(
      new PutCommand({
        TableName: table(),
        Item: item,
        ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)',
      }),
    );
    return item;
  };

  const getQuorumEdit = async (executionId, editId) => {
    const { Item } = await ddb.send(
      new GetCommand({ TableName: table(), Key: quorumEditKey(executionId, editId) }),
    );
    return Item ?? null;
  };

  // Lifecycle transition + field patch, CAS'd on the expected prior state(s)
  // so the human decision endpoint and the durable orchestrator can never
  // double-apply a transition (mirrors updateUnitState). `state` optional —
  // a fields-only patch (e.g. the container persisting the plan) skips the
  // GSI re-stamp. Returns the new row, or null when the CAS lost.
  const updateQuorumEdit = async ({
    executionId,
    editId,
    state,
    fromStates = null,
    fields = {},
  }) => {
    const ts = now();
    const sets = ['updatedAt = :ts'];
    const names = {};
    const values = { ':ts': ts };
    if (state !== undefined) {
      if (!QUORUM_EDIT_STATES.includes(state))
        throw new Error(`invalid quorum edit state: ${state}`);
      names['#state'] = 'state';
      sets.push('#state = :state', 'GSI2SK = :g2sk');
      values[':state'] = state;
      values[':g2sk'] = executionTypeStateIndex({
        executionId,
        type: 'QEDIT',
        state,
        id: editId,
      }).GSI2SK;
    }
    for (const [k, v] of Object.entries(fields)) {
      names[`#f_${k}`] = k;
      values[`:f_${k}`] = v === true && (k === 'completedAt' || k === 'decidedAt') ? ts : v;
      sets.push(`#f_${k} = :f_${k}`);
    }
    const params = {
      TableName: table(),
      Key: quorumEditKey(executionId, editId),
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    };
    if (Object.keys(names).length) params.ExpressionAttributeNames = names;
    const conditions = ['attribute_exists(pk)'];
    if (Array.isArray(fromStates) && fromStates.length > 0) {
      params.ExpressionAttributeNames = { ...params.ExpressionAttributeNames, '#state': 'state' };
      conditions.push(`#state IN (${fromStates.map((_, i) => `:from${i}`).join(', ')})`);
      fromStates.forEach((s, i) => {
        params.ExpressionAttributeValues[`:from${i}`] = s;
      });
    }
    params.ConditionExpression = conditions.join(' AND ');
    try {
      const { Attributes } = await ddb.send(new UpdateCommand(params));
      return Attributes;
    } catch (e) {
      if (e?.name === 'ConditionalCheckFailedException') return null;
      throw e;
    }
  };

  // All quorum edit sessions for an execution, oldest first by editId sort.
  const listQuorumEdits = async (executionId) => {
    const items = await queryAll(ddb, {
      TableName: table(),
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
      ExpressionAttributeValues: { ':pk': executionPk(executionId), ':p': 'QEDIT#' },
    });
    return items.toSorted((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  };

  // ── Composer sessions (Adaptive Workflows) ──
  const createCompose = async (input) => {
    const item = buildComposeRow({ ...input, now: now() });
    await ddb.send(
      new PutCommand({
        TableName: table(),
        Item: item,
        ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)',
      }),
    );
    return item;
  };

  const getCompose = async (executionId, composeId) => {
    const { Item } = await ddb.send(
      new GetCommand({ TableName: table(), Key: composeKey(executionId, composeId) }),
    );
    return Item ?? null;
  };

  // Lifecycle transition + field patch, CAS'd on the expected prior state(s)
  // (mirrors updateQuorumEdit) so a crashed compose job retried by the
  // container can never double-complete a row. Returns the new row, or null
  // when the CAS lost.
  const updateCompose = async ({
    executionId,
    composeId,
    state,
    fromStates = null,
    fields = {},
  }) => {
    const ts = now();
    const sets = ['updatedAt = :ts'];
    const names = {};
    const values = { ':ts': ts };
    if (state !== undefined) {
      if (!COMPOSE_STATES.includes(state)) throw new Error(`invalid compose state: ${state}`);
      names['#state'] = 'state';
      sets.push('#state = :state', 'GSI2SK = :g2sk');
      values[':state'] = state;
      values[':g2sk'] = executionTypeStateIndex({
        executionId,
        type: 'COMPOSE',
        state,
        id: composeId,
      }).GSI2SK;
      if (state === 'COMPLETED' || state === 'FAILED') {
        sets.push('completedAt = :ca');
        values[':ca'] = ts;
      }
    }
    for (const [k, v] of Object.entries(fields)) {
      names[`#f_${k}`] = k;
      values[`:f_${k}`] = v;
      sets.push(`#f_${k} = :f_${k}`);
    }
    const params = {
      TableName: table(),
      Key: composeKey(executionId, composeId),
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    };
    if (Object.keys(names).length) params.ExpressionAttributeNames = names;
    const conditions = ['attribute_exists(pk)'];
    if (Array.isArray(fromStates) && fromStates.length > 0) {
      params.ExpressionAttributeNames = { ...params.ExpressionAttributeNames, '#state': 'state' };
      conditions.push(`#state IN (${fromStates.map((_, i) => `:from${i}`).join(', ')})`);
      fromStates.forEach((s, i) => {
        params.ExpressionAttributeValues[`:from${i}`] = s;
      });
    }
    params.ConditionExpression = conditions.join(' AND ');
    try {
      const { Attributes } = await ddb.send(new UpdateCommand(params));
      return Attributes;
    } catch (e) {
      if (e?.name === 'ConditionalCheckFailedException') return null;
      throw e;
    }
  };

  // All composer sessions for an execution, oldest first.
  const listComposes = async (executionId) => {
    const items = await queryAll(ddb, {
      TableName: table(),
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
      ExpressionAttributeValues: { ':pk': executionPk(executionId), ':p': 'COMPOSE#' },
    });
    return items.toSorted((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  };

  const putTrackerSync = async (input) => {
    const item = buildTrackerSyncRow({ ...input, now: input.now ?? now() });
    try {
      await ddb.send(
        new PutCommand({
          TableName: table(),
          Item: item,
          ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)',
        }),
      );
      return item;
    } catch (error) {
      if (error?.name !== 'ConditionalCheckFailedException') throw error;
      return getTrackerSync(input.executionId);
    }
  };

  const getTrackerSync = async (executionId) => {
    const { Item } = await ddb.send(
      new GetCommand({ TableName: table(), Key: trackerSyncKey(executionId) }),
    );
    return Item ?? null;
  };

  const listTrackerSyncs = async ({ limit = 25 } = {}) => {
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await ddb.send(
        new QueryCommand({
          TableName: table(),
          IndexName: 'GSI3',
          KeyConditionExpression: 'GSI3PK = :pk',
          ExpressionAttributeValues: { ':pk': TRACKER_SYNCS_INDEX_PK },
          Limit: limit - items.length,
          ExclusiveStartKey,
        }),
      );
      items.push(...(page.Items ?? []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey && items.length < limit);
    return items;
  };

  const claimTrackerSync = async ({
    executionId,
    claimId,
    claimExpiresAt,
    now: claimNow = now(),
  }) => {
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: trackerSyncKey(executionId),
          UpdateExpression:
            'SET trackerSyncClaimId = :claimId, trackerSyncClaimExpiresAt = :expires, updatedAt = :now',
          ConditionExpression:
            'attribute_exists(pk) AND attribute_exists(GSI3PK) AND (attribute_not_exists(trackerSyncClaimId) OR trackerSyncClaimExpiresAt < :now)',
          ExpressionAttributeValues: {
            ':claimId': claimId,
            ':expires': claimExpiresAt,
            ':now': claimNow,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes ?? null;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return null;
      throw error;
    }
  };

  const updateTrackerSync = async ({ executionId, claimId, state, fields = {} }) => {
    if (!TRACKER_SYNC_STATES.includes(state)) {
      throw new Error(`invalid tracker sync state: ${state}`);
    }
    const ts = now();
    const sets = ['#state = :state', 'updatedAt = :updatedAt'];
    const removes = ['trackerSyncClaimId', 'trackerSyncClaimExpiresAt'];
    const names = { '#state': 'state' };
    const values = {
      ':state': state,
      ':updatedAt': ts,
      ':claimId': claimId,
    };
    for (const [key, value] of Object.entries(fields)) {
      names[`#field_${key}`] = key;
      values[`:field_${key}`] = value;
      sets.push(`#field_${key} = :field_${key}`);
    }
    if (TRACKER_SYNC_TERMINAL_STATES.includes(state)) {
      removes.push('GSI3PK', 'GSI3SK');
    } else {
      const projection = trackerSyncIndex({ executionId, scheduledAt: ts });
      sets.push('GSI3PK = :g3pk', 'GSI3SK = :g3sk');
      values[':g3pk'] = projection.GSI3PK;
      values[':g3sk'] = projection.GSI3SK;
    }
    const { Attributes } = await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: trackerSyncKey(executionId),
        UpdateExpression: `SET ${sets.join(', ')} REMOVE ${removes.join(', ')}`,
        ConditionExpression: 'trackerSyncClaimId = :claimId',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    );
    return Attributes ?? null;
  };

  // Every stage row of an execution (consistent, all pages): the intent pull
  // request title reads the agents' change descriptions from them.
  const listStages = (executionId) =>
    queryAll(ddb, {
      TableName: table(),
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
      ExpressionAttributeValues: { ':pk': executionPk(executionId), ':p': 'STAGE#' },
      ConsistentRead: true,
    });
  // Approval guidance needs only stage lifetimes and gate decisions. Bound the
  // reads by key so dispatch cost does not grow with tool reads or event history.
  const getApprovalGuidanceRecords = async (executionId) => {
    const read = (prefix) =>
      queryAll(ddb, {
        TableName: table(),
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
        ExpressionAttributeValues: { ':pk': executionPk(executionId), ':p': prefix },
        ConsistentRead: true,
      });
    const [stages, humanTasks] = await Promise.all([read('STAGE#'), read('HUMAN#')]);
    return { stages, humanTasks };
  };

  // Read every record for an execution, grouped by type (for the resume lambda /
  // admin / restore-on-reload). Fully paginated — see queryAll.
  //
  // `includeOutputs: false` skips the OUTPUT# rows entirely (two SK range
  // queries around the OUTPUT# prefix) instead of reading megabytes of
  // transcript the caller will throw away: the detail DTO polls this every few
  // seconds and outputs are the bulk of a long run's partition. '#' is 0x23;
  // '$' (0x24) is the next code point, so sk < 'OUTPUT#' and sk >= 'OUTPUT$'
  // partition the SK space exactly around the OUTPUT# prefix.
  const getExecutionRecords = async (
    executionId,
    { includeOutputs = true, consistentRead = false } = {},
  ) => {
    const base = {
      TableName: table(),
      ...(consistentRead ? { ConsistentRead: true } : {}),
      ExpressionAttributeValues: { ':pk': executionPk(executionId) },
    };
    const Items = includeOutputs
      ? await queryAll(ddb, { ...base, KeyConditionExpression: 'pk = :pk' })
      : [
          ...(await queryAll(ddb, {
            ...base,
            KeyConditionExpression: 'pk = :pk AND sk < :lo',
            ExpressionAttributeValues: { ':pk': executionPk(executionId), ':lo': 'OUTPUT#' },
          })),
          ...(await queryAll(ddb, {
            ...base,
            KeyConditionExpression: 'pk = :pk AND sk >= :hi',
            ExpressionAttributeValues: { ':pk': executionPk(executionId), ':hi': 'OUTPUT$' },
          })),
        ];
    const records = Items.toSorted(bySk);
    return {
      meta: records.find((r) => r.sk === META) ?? null,
      stages: records.filter((r) => r.sk.startsWith('STAGE#')),
      events: records.filter((r) => r.sk.startsWith('EVENT#')),
      humanTasks: records.filter((r) => r.sk.startsWith('HUMAN#')),
      metrics: records.filter((r) => r.sk.startsWith('METRIC#')),
      graphReads: records.filter((r) => r.sk.startsWith('READ#')),
      sensorRuns: records.filter((r) => r.sk.startsWith('SENSOR#')),
      receipts: records.filter((r) => r.sk.startsWith('RECEIPT#')),
      steering: records.filter((r) => r.sk.startsWith('STEER#')),
      outputs: records.filter((r) => r.sk.startsWith('OUTPUT#')),
      unitPlan: records.find((r) => r.sk === 'UNITPLAN') ?? null,
      units: records.filter((r) => r.sk.startsWith('UNIT#')),
      unitPrs: records.filter((r) => r.sk.startsWith('UNITPR#')),
      feedbackBatches: records.filter((r) => r.sk.startsWith('FEEDBACK#')),
      quorumEdits: records.filter((r) => r.sk.startsWith('QEDIT#')),
      composes: records.filter((r) => r.sk.startsWith('COMPOSE#')),
      deliveries: records.filter((r) => r.sk.startsWith('DELIVERY#')),
      trackerSync: records.find((r) => r.sk === 'TRACKERSYNC') ?? null,
    };
  };

  // Delete EVERY record for an execution — the whole EXEC#<id> partition
  // (META, STAGE#, EVENT#, HUMAN#, METRIC#, OUTPUT#, SENSOR#, STEER#,
  // RECEIPT#, QEDIT#, UNITPLAN, UNIT#). The query is prefix-free (pk only), so
  // a new item family is covered the moment it is written — RECEIPT# included. Keys-only projection: OUTPUT# rows can be megabytes and
  // we only need pk/sk to delete them. BatchWrite in chunks of 25 (the API
  // maximum), retrying UnprocessedItems with backoff so a throttled batch
  // never silently leaves rows behind. Idempotent — deleting a missing key is
  // a no-op, so a retried delete after a partial failure just finishes the job.
  const deleteExecution = async (executionId) => {
    const execution = await getExecution(executionId, { consistentRead: true });
    const records = await queryAll(ddb, {
      TableName: table(),
      KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': executionPk(executionId) },
      ProjectionExpression: 'pk, sk',
    });
    // Keep META until all other rows are gone so a retry can still find the
    // pinned scopes. Delete its references atomically with the authoritative row.
    const keys = records.filter((key) => key.sk !== META);
    let deleted = 0;
    for (let i = 0; i < keys.length; i += 25) {
      let requests = keys
        .slice(i, i + 25)
        .map((k) => ({ DeleteRequest: { Key: { pk: k.pk, sk: k.sk } } }));
      let attempt = 0;
      while (requests.length > 0) {
        const { UnprocessedItems } = await ddb.send(
          new BatchWriteCommand({ RequestItems: { [table()]: requests } }),
        );
        const remaining = UnprocessedItems?.[table()] ?? [];
        deleted += requests.length - remaining.length;
        requests = remaining;
        if (requests.length > 0) {
          if (attempt >= 5)
            throw new Error(
              `deleteExecution: ${requests.length} rows still unprocessed after ${attempt} retries`,
            );
          await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
          attempt += 1;
        }
      }
    }
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          { Delete: { TableName: table(), Key: executionMetaKey(executionId) } },
          ...(execution
            ? inventoryReferenceWrites(table(), execution).map(({ Put }) => ({
                Delete: {
                  TableName: table(),
                  Key: { pk: Put.Item.pk, sk: Put.Item.sk },
                },
              }))
            : []),
        ],
      }),
    );
    if (execution) deleted += 1;
    return { deleted };
  };

  return {
    createExecution,
    getExecution,
    getDelivery,
    claimDelivery,
    claimBranchCleanup,
    releaseBranchCleanup,
    saveDelivery,
    putWorkflowCheckpoint,
    getWorkflowCheckpoint,
    deleteWorkflowCheckpoint,
    updateExecution,
    deleteExecution,
    putStage,
    claimStageAttempt,
    getStage,
    updateStageState,
    failRunningStageAttempt,
    failStageAttemptForGrantRetirement,
    addPendingGrantRetirements,
    clearPendingGrantRetirements,
    resumeStageRow,
    appendEvent,
    listEvents,
    createHumanTask,
    getHumanTask,
    markGateCallbackConsumed,
    setGateCallbackId,
    saveHumanTaskDraft,
    answerHumanTask,
    answerHumanTaskWithSteering,
    supersedeHumanTask,
    markGateRevised,
    createSteering,
    listSteering,
    listPendingSteering,
    markSteeringConsumed,
    supersedeSteering,
    resetStageRow,
    markLoopBackArchived,
    setLoopBackRecommendation,
    setCommitDescription,
    recordCommitDescriptionUse,
    recordStageUsage,
    recordMetric,
    recordGraphRead,
    recordSensorRun,
    listSensorRuns,
    putReceipt,
    getReceipt,
    listReceipts,
    raiseStageCounter,
    appendOutput,
    getOutputs,
    getOutputsPage,
    listProjectExecutions,
    listRecentProjectExecutionSummaries,
    listProjectExecutionsPage,
    getCompletionRecords,
    listCompletionAuditPage,
    listActiveExecutions,
    getMaintenanceCursor,
    moveMaintenanceCursor,
    patchExecutionConfig,
    recordNativeWorkspace,
    recordNativeInstall,
    recordNativeConversation,
    writeNativeStages,
    putUnitPlan,
    getUnitPlan,
    getUnit,
    listUnits,
    syncUnitRows,
    updateUnitState,
    createUnitPr,
    getUnitPr,
    listUnitPrs,
    updateUnitPr,
    bindUnitPrWait,
    listUnitPrWaits,
    claimUnitPrWait,
    completeUnitPrWait,
    releaseUnitPrWaitClaim,
    clearUnitPrWait,
    createFeedbackBatch,
    listFeedbackBatches,
    updateFeedbackBatch,
    updateUnitPlanDecisions,
    createQuorumEdit,
    getQuorumEdit,
    updateQuorumEdit,
    listQuorumEdits,
    createCompose,
    getCompose,
    updateCompose,
    listComposes,
    putTrackerSync,
    getTrackerSync,
    listTrackerSyncs,
    claimTrackerSync,
    updateTrackerSync,
    getExecutionRecords,
    getApprovalGuidanceRecords,
    listStages,
  };
};

export {
  createProcessStore,
  isTransactionConflict,
  GIT_OBJECT_ID,
  NATIVE_INSTALL_LIMITS,
  DRAFT_CONFIGURATION_FIELDS,
  NATIVE_CONVERSATION_LIMITS,
};
export default { createProcessStore };
