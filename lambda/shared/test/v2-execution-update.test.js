import { beforeEach, describe, expect, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { createProcessStore } from '../v2-process-store.js';

// updateExecution builds one update of the META row from the fields a caller
// gives. These tests hold what the row is sent for them: every clause, in the
// order the expression has always had, and every value the row does not take.
describe('the update of an execution row', () => {
  const ddb = mockClient(DynamoDBDocumentClient);
  let store;
  beforeEach(() => {
    ddb.reset();
    ddb.on(UpdateCommand).resolves({ Attributes: {} });
    store = createProcessStore({ ddb, tableName: 'v2-proc', clock: () => 'T' });
  });
  const sent = () => ddb.commandCalls(UpdateCommand).at(-1).args[0].input;
  const clauses = (list) => list.join(', ');

  // A first launch that gives every field the row takes in a plain update, and
  // every condition.
  const LAUNCH = {
    executionId: 'e1',
    projectId: 'p1',
    startedAt: 'S',
    status: 'CREATED',
    fromStatus: 'DRAFT',
    currentPhase: 'inception',
    currentStage: 'requirements',
    pendingHumanTaskId: 'h1',
    completedAt: null,
    completionValidation: null,
    failureReason: null,
    failure: { code: 'a_code', message: 'A message.', detail: 'not stored' },
    startedBy: 'u1',
    starterName: 'A Member',
    starterEmail: 'member@example.com',
    agentCli: 'claude',
    agentSandbox: { enabled: true },
    nativeMethodology: { id: 'aidlc', settings: null },
    mcpServersByTier: { global: {}, project: {} },
    orchestratorRunId: 'run-2',
    gateAttachmentsRunId: 'run-2',
    durableExecutionName: 'name-2',
    durableExecutionArn: 'arn-2',
    orchestratorStartedAt: null,
    orchestratorExpiresAt: 'T+1',
    rewindFromStageId: 'requirements',
    repairRelaunch: { repairId: 'r1' },
    resumeRequired: { humanTaskId: 'h1' },
    constructionAutonomyMode: 'gated',
    constructionGateAutonomy: 'autonomous',
    constructionGateAutonomyGrant: { by: 'u1' },
    projectType: 'brownfield',
    skipStageIds: ['s9'],
    composedGrid: { s1: 'EXECUTE' },
    policyScope: 'full',
    aidlcSettings: { depth: 'deep' },
    conversationLanguage: { tag: 'de', englishName: 'German', nativeName: 'Deutsch' },
    cliModels: { claude: 'model-a' },
    title: 'A title',
    prompt: 'A prompt',
    source: { kind: 'manual' },
    scope: 'full',
    planWarnings: ['a warning'],
    attachments: [{ id: 'a1' }],
    answerAttachments: [{ id: 'a2' }],
    pendingGateAttachments: [{ id: 'a3' }],
    pendingAttachmentUploads: [{ id: 'u1' }],
    pendingAttachmentDeletions: ['a0'],
    ifAttachmentRevision: 5,
    ifDraftRevision: 3,
    ifOrchestratorRunId: 'run-1',
    ifActiveOrchestratorRunId: 'run-1',
    ifUpdatedAt: 'T-1',
    ifResumeRequiredFor: 'h0',
    ifPendingHumanTaskId: 'h0',
    ifNoPendingGrantRetirements: true,
  };

  it('writes every field of a launch as one update, with the clauses in their order', async () => {
    await store.updateExecution(LAUNCH);

    expect(sent()).toEqual({
      TableName: 'v2-proc',
      Key: { pk: 'EXEC#e1', sk: 'META' },
      ReturnValues: 'ALL_NEW',
      UpdateExpression: `SET ${clauses([
        'updatedAt = :ts',
        '#status = :status',
        'GSI1PK = :g1pk',
        'GSI1SK = :g1sk',
        'GSI2SK = :g2sk',
        'GSI3PK = :g3pk',
        'GSI3SK = :g3sk',
        'currentPhase = :cp',
        'currentStage = :cs',
        'pendingHumanTaskId = :ph',
        'completedAt = :ca',
        'completionValidation = :completionValidation',
        'failureReason = :fr',
        '#failure = :failure',
        'startedBy = :sby',
        'starterName = :snm',
        'starterEmail = :sem',
        'agentCli = :acl',
        'agentSandbox = :sandbox',
        'nativeMethodology = :nativeMethodology',
        'mcpServersByTier = :mcp',
        'orchestratorRunId = :orid',
        'gateAttachmentsRunId = :garid',
        'durableExecutionName = :den',
        'durableExecutionArn = :dea',
        'orchestratorStartedAt = :osa',
        'orchestratorExpiresAt = :oea',
        'rewindFromStageId = :rwf',
        'repairRelaunch = :rrl',
        'resumeRequired = :rsr',
        'constructionAutonomyMode = :cam',
        'constructionGateAutonomy = :cga',
        'constructionGateAutonomyGrant = :cgag',
        'projectType = :pt',
        'skipStageIds = :ssi',
        'composedGrid = :cgr',
        'policyScope = :pscope',
        'aidlcSettings = :ads',
        'conversationLanguage = :clang',
        'cliModels = :clm',
        'title = :ttl',
        'prompt = :prm',
        '#source = :source',
        '#scope = :scp',
        'planWarnings = :pwn',
        'attachments = :att',
        'answerAttachments = :answerAttachments',
        'pendingGateAttachments = :pendingGateAttachments',
        'attachmentRevision = :nextAttachmentRevision',
        'pendingAttachmentUploads = :pau',
        'pendingAttachmentDeletions = :pad',
        'draftRevision = :nextDraftRevision',
      ])} REMOVE customMcpServers`,
      ConditionExpression: [
        '(attribute_not_exists(deliveryLeaseUntil) OR deliveryLeaseUntil <= :deliveryNow)',
        '(attribute_not_exists(branchCleanupLeaseUntil) OR branchCleanupLeaseUntil <= :deliveryNow)',
        '#status = :fromStatus',
        'orchestratorRunId = :ifOrid',
        'orchestratorRunId = :ownedRun AND #ownedStatus IN (:ownedRunning, :ownedWaiting)',
        'updatedAt = :ifUpdatedAt',
        'resumeRequired.humanTaskId = :ifRrh',
        'pendingHumanTaskId = :ifPendingHumanTaskId',
        'attribute_exists(pk)',
        '(attribute_not_exists(attachmentRevision) OR attachmentRevision = :ifAttachmentRevision)',
        'draftRevision = :ifDraftRevision',
        'attribute_not_exists(pendingGrantRetirements)',
      ].join(' AND '),
      ExpressionAttributeNames: {
        '#status': 'status',
        '#failure': 'failure',
        '#source': 'source',
        '#scope': 'scope',
        '#ownedStatus': 'status',
      },
      ExpressionAttributeValues: {
        ':ts': 'T',
        ':status': 'CREATED',
        ':g1pk': 'PROJECT#p1',
        ':g1sk': 'STATUS#CREATED#STARTED#S#EXEC#e1',
        ':g2sk': 'TYPE#EXECUTION#STATE#CREATED#META',
        ':g3pk': 'ACTIVE_EXECUTIONS',
        ':g3sk': 'EXEC#e1',
        ':cp': 'inception',
        ':cs': 'requirements',
        ':ph': 'h1',
        ':ca': null,
        ':completionValidation': null,
        ':fr': null,
        // Only the code and the message of a failure are stored.
        ':failure': { code: 'a_code', message: 'A message.' },
        ':sby': 'u1',
        ':snm': 'A Member',
        ':sem': 'member@example.com',
        ':acl': 'claude',
        ':sandbox': { enabled: true },
        ':nativeMethodology': { id: 'aidlc', settings: null },
        ':mcp': { global: {}, project: {} },
        ':orid': 'run-2',
        ':garid': 'run-2',
        ':den': 'name-2',
        ':dea': 'arn-2',
        ':osa': null,
        ':oea': 'T+1',
        ':rwf': 'requirements',
        ':rrl': { repairId: 'r1' },
        ':rsr': { humanTaskId: 'h1' },
        ':cam': 'gated',
        ':cga': 'autonomous',
        ':cgag': { by: 'u1' },
        ':pt': 'brownfield',
        ':ssi': ['s9'],
        ':cgr': { s1: 'EXECUTE' },
        ':pscope': 'full',
        ':ads': { depth: 'deep' },
        ':clang': { tag: 'de', englishName: 'German', nativeName: 'Deutsch' },
        ':clm': { claude: 'model-a' },
        ':ttl': 'A title',
        ':prm': 'A prompt',
        ':source': { kind: 'manual' },
        ':scp': 'full',
        ':pwn': ['a warning'],
        ':att': [{ id: 'a1' }],
        ':answerAttachments': [{ id: 'a2' }],
        ':pendingGateAttachments': [{ id: 'a3' }],
        // Both revisions move on from the ones the caller read.
        ':nextAttachmentRevision': 6,
        ':pau': [{ id: 'u1' }],
        ':pad': ['a0'],
        ':nextDraftRevision': 4,
        ':deliveryNow': 'T',
        ':fromStatus': 'DRAFT',
        ':ifOrid': 'run-1',
        ':ownedRun': 'run-1',
        ':ownedRunning': 'RUNNING',
        ':ownedWaiting': 'WAITING',
        ':ifUpdatedAt': 'T-1',
        ':ifRrh': 'h0',
        ':ifPendingHumanTaskId': 'h0',
        ':ifAttachmentRevision': 5,
        ':ifDraftRevision': 3,
      },
    });
  });

  it('removes what a rollback clears, and stores null for a map or a list that holds nothing', async () => {
    await store.updateExecution({
      executionId: 'e1',
      projectId: 'p1',
      startedAt: 'S',
      status: 'DRAFT',
      fromStatus: 'CREATED',
      failure: null,
      agentSandbox: null,
      nativeMethodology: null,
      repairRelaunch: null,
      resumeRequired: null,
      skipStageIds: [],
      composedGrid: {},
      policyScope: '',
      aidlcSettings: {},
      conversationLanguage: null,
      cliModels: {},
      planWarnings: [],
    });

    expect(sent()).toEqual({
      TableName: 'v2-proc',
      Key: { pk: 'EXEC#e1', sk: 'META' },
      ReturnValues: 'ALL_NEW',
      UpdateExpression: `SET ${clauses([
        'updatedAt = :ts',
        '#status = :status',
        'GSI1PK = :g1pk',
        'GSI1SK = :g1sk',
        'GSI2SK = :g2sk',
        '#failure = :failure',
        'agentSandbox = :sandbox',
        'skipStageIds = :ssi',
        'composedGrid = :cgr',
        'cliModels = :clm',
        'planWarnings = :pwn',
        // A writer that read no revision of the draft moves it on by one.
        'draftRevision = if_not_exists(draftRevision, :draftZero) + :draftOne',
      ])} REMOVE ${clauses([
        // A draft is not in the index of the active executions.
        'GSI3PK',
        'GSI3SK',
        'nativeMethodology',
        'repairRelaunch',
        'resumeRequired',
        'policyScope',
        'aidlcSettings',
        'conversationLanguage',
      ])}`,
      ConditionExpression: [
        '(attribute_not_exists(deliveryLeaseUntil) OR deliveryLeaseUntil <= :deliveryNow)',
        '(attribute_not_exists(branchCleanupLeaseUntil) OR branchCleanupLeaseUntil <= :deliveryNow)',
        '#status = :fromStatus',
      ].join(' AND '),
      ExpressionAttributeNames: { '#status': 'status', '#failure': 'failure' },
      ExpressionAttributeValues: {
        ':ts': 'T',
        ':status': 'DRAFT',
        ':g1pk': 'PROJECT#p1',
        ':g1sk': 'STATUS#DRAFT#STARTED#S#EXEC#e1',
        ':g2sk': 'TYPE#EXECUTION#STATE#DRAFT#META',
        ':failure': null,
        ':sandbox': null,
        ':ssi': null,
        ':cgr': null,
        ':clm': null,
        ':pwn': null,
        ':draftZero': 0,
        ':draftOne': 1,
        ':deliveryNow': 'T',
        ':fromStatus': 'CREATED',
      },
    });
  });

  // The launch that starts a native intent over, and the rollback of that
  // launch: the one operation that takes the records of the workspace off the
  // row and marks it for a start over, and the one that puts the records back
  // and takes the mark off again.
  it('takes the records of a native workspace off the row and marks it in the launch that starts the intent over, and in its rollback puts back the ones it is given and takes the mark off', async () => {
    await store.updateExecution({
      executionId: 'e1',
      projectId: 'p1',
      startedAt: 'S',
      status: 'CREATED',
      fromStatus: 'CANCELLED',
      nativeMethodology: { id: 'aidlc', settings: null },
      nativeRecords: null,
      answerAttachments: [],
      ifAttachmentRevision: 5,
    });

    expect(sent()).toEqual({
      TableName: 'v2-proc',
      Key: { pk: 'EXEC#e1', sk: 'META' },
      ReturnValues: 'ALL_NEW',
      UpdateExpression: `SET ${clauses([
        'updatedAt = :ts',
        '#status = :status',
        'GSI1PK = :g1pk',
        'GSI1SK = :g1sk',
        'GSI2SK = :g2sk',
        'GSI3PK = :g3pk',
        'GSI3SK = :g3sk',
        'nativeMethodology = :nativeMethodology',
        // The mark of a start over, which the loop reads.
        'nativeStartOver = :startsOver',
        'answerAttachments = :answerAttachments',
        'attachmentRevision = :nextAttachmentRevision',
      ])} REMOVE ${clauses([
        'nativeWorkspace',
        'nativeInstall',
        'nativeConversation',
        'nativeBegun',
      ])}`,
      // The install goes with this write, so the methodology asks for none.
      ConditionExpression: [
        '#engine = :nativeEngine',
        '(attribute_not_exists(deliveryLeaseUntil) OR deliveryLeaseUntil <= :deliveryNow)',
        '(attribute_not_exists(branchCleanupLeaseUntil) OR branchCleanupLeaseUntil <= :deliveryNow)',
        '#status = :fromStatus',
        'attribute_exists(pk)',
        '(attribute_not_exists(attachmentRevision) OR attachmentRevision = :ifAttachmentRevision)',
      ].join(' AND '),
      ExpressionAttributeNames: { '#status': 'status', '#engine': 'engine' },
      ExpressionAttributeValues: {
        ':ts': 'T',
        ':status': 'CREATED',
        ':g1pk': 'PROJECT#p1',
        ':g1sk': 'STATUS#CREATED#STARTED#S#EXEC#e1',
        ':g2sk': 'TYPE#EXECUTION#STATE#CREATED#META',
        ':g3pk': 'ACTIVE_EXECUTIONS',
        ':g3sk': 'EXEC#e1',
        ':nativeMethodology': { id: 'aidlc', settings: null },
        ':nativeEngine': 'native',
        ':startsOver': true,
        ':answerAttachments': [],
        ':nextAttachmentRevision': 6,
        ':deliveryNow': 'T',
        ':fromStatus': 'CANCELLED',
        ':ifAttachmentRevision': 5,
      },
    });

    const rollback = {
      executionId: 'e1',
      projectId: 'p1',
      startedAt: 'S',
      status: 'CANCELLED',
      fromStatus: 'CREATED',
      ifDurableExecutionName: 'name-2',
      ifOrchestratorUnclaimed: true,
      nativeMethodology: { id: 'aidlc', settings: null },
    };
    // An entry that is null or missing is one the row did not hold.
    const given = { nativeWorkspace: { repos: [] }, nativeInstall: null, nativeBegun: true };
    await store.updateExecution({ ...rollback, nativeRecords: given });

    const putBack = {
      TableName: 'v2-proc',
      Key: { pk: 'EXEC#e1', sk: 'META' },
      ReturnValues: 'ALL_NEW',
      UpdateExpression: `SET ${clauses([
        'updatedAt = :ts',
        '#status = :status',
        'GSI1PK = :g1pk',
        'GSI1SK = :g1sk',
        'GSI2SK = :g2sk',
        'nativeMethodology = :nativeMethodology',
        'nativeWorkspace = :restorednativeWorkspace',
        'nativeBegun = :restorednativeBegun',
        // The row held no mark before the launch: it goes with the launch.
      ])} REMOVE GSI3PK, GSI3SK, nativeStartOver`,
      ConditionExpression: [
        // Of the methodology, and then of the records: none is on the row.
        'attribute_not_exists(nativeInstall)',
        '#engine = :nativeEngine',
        'attribute_not_exists(nativeWorkspace)',
        'attribute_not_exists(nativeInstall)',
        'attribute_not_exists(nativeConversation)',
        'attribute_not_exists(nativeBegun)',
        '(attribute_not_exists(deliveryLeaseUntil) OR deliveryLeaseUntil <= :deliveryNow)',
        '(attribute_not_exists(branchCleanupLeaseUntil) OR branchCleanupLeaseUntil <= :deliveryNow)',
        '#status = :fromStatus',
        'durableExecutionName = :ifDen',
        '(attribute_not_exists(orchestratorStartedAt) OR attribute_type(orchestratorStartedAt, :unclaimedType))',
      ].join(' AND '),
      ExpressionAttributeNames: { '#status': 'status', '#engine': 'engine' },
      ExpressionAttributeValues: {
        ':ts': 'T',
        ':status': 'CANCELLED',
        ':g1pk': 'PROJECT#p1',
        ':g1sk': 'STATUS#CANCELLED#STARTED#S#EXEC#e1',
        ':g2sk': 'TYPE#EXECUTION#STATE#CANCELLED#META',
        ':nativeMethodology': { id: 'aidlc', settings: null },
        ':nativeEngine': 'native',
        ':restorednativeWorkspace': { repos: [] },
        ':restorednativeBegun': true,
        ':deliveryNow': 'T',
        ':fromStatus': 'CREATED',
        ':ifDen': 'name-2',
        ':unclaimedType': 'NULL',
      },
    };
    expect(sent()).toEqual(putBack);

    // The same write for null in the place of the mark.
    await store.updateExecution({
      ...rollback,
      nativeRecords: { ...given, nativeStartOver: null },
    });
    expect(sent()).toEqual(putBack);

    // A row that held the mark before the launch keeps it: the write is the
    // same but for the mark, which it neither removes nor sets.
    await store.updateExecution({
      ...rollback,
      nativeRecords: { ...given, nativeStartOver: true },
    });
    expect(sent()).toEqual({
      ...putBack,
      UpdateExpression: putBack.UpdateExpression.replace(', nativeStartOver', ''),
    });
    expect(sent().UpdateExpression).not.toContain('nativeStartOver');
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(4);
  });

  // The claim of the loop that begins a start over: the one write beside the
  // rollback that takes the mark off the row. What the row says of the
  // progress of the attempt before goes with the mark: its plan, and the
  // stage the intent was at.
  it('takes the mark of a start over off the row in the claim of its loop, with the plan and the place of the attempt before, under the conditions of that claim', async () => {
    const claim = {
      executionId: 'e1',
      orchestratorRunId: 'run-3',
      orchestratorStartedAt: 'T',
      orchestratorExpiresAt: 'T+1',
      fromStatus: 'CREATED',
      ifDurableExecutionName: 'name-3',
    };
    await store.updateExecution({ ...claim, nativeStartOver: null });

    const run = [
      'updatedAt = :ts',
      'orchestratorRunId = :orid',
      'orchestratorStartedAt = :osa',
      'orchestratorExpiresAt = :oea',
    ];
    // The place is set to null, as every row holds it, and the plan goes.
    const place = ['currentPhase = :noStage', 'currentStage = :noStage'];
    const claimed = {
      TableName: 'v2-proc',
      Key: { pk: 'EXEC#e1', sk: 'META' },
      ReturnValues: 'ALL_NEW',
      UpdateExpression: `SET ${clauses([run[0], ...place, ...run.slice(1)])} REMOVE ${clauses([
        'nativeStartOver',
        'nativePlan',
      ])}`,
      ConditionExpression: [
        '(attribute_not_exists(deliveryLeaseUntil) OR deliveryLeaseUntil <= :deliveryNow)',
        '(attribute_not_exists(branchCleanupLeaseUntil) OR branchCleanupLeaseUntil <= :deliveryNow)',
        '#status = :fromStatus',
        'durableExecutionName = :ifDen',
      ].join(' AND '),
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':ts': 'T',
        ':orid': 'run-3',
        ':osa': 'T',
        ':oea': 'T+1',
        ':deliveryNow': 'T',
        ':fromStatus': 'CREATED',
        ':ifDen': 'name-3',
        ':noStage': null,
      },
    };
    expect(sent()).toEqual(claimed);

    // The claim of a first start and of a resume says nothing of the mark, and
    // is the write it was: it takes nothing off the row, so a plan and the
    // place of the intent stay.
    await store.updateExecution(claim);
    const { ':noStage': _noStage, ...values } = claimed.ExpressionAttributeValues;
    expect(sent()).toEqual({
      ...claimed,
      UpdateExpression: `SET ${clauses(run)}`,
      ExpressionAttributeValues: values,
    });
    expect(sent().UpdateExpression).not.toContain('REMOVE');
    expect(sent().UpdateExpression).not.toContain('currentStage');
  });

  it('writes the configuration of a draft on the revision the caller read', async () => {
    await store.updateExecution({
      executionId: 'e1',
      fromStatus: 'DRAFT',
      ifDraftRevision: 0,
      draftConfiguration: { workflowId: 'w', scope: 'full' },
    });

    expect(sent()).toEqual({
      TableName: 'v2-proc',
      Key: { pk: 'EXEC#e1', sk: 'META' },
      ReturnValues: 'ALL_NEW',
      UpdateExpression: `SET ${clauses([
        'updatedAt = :ts',
        '#draftConfigworkflowId = :draftConfigworkflowId',
        '#draftConfigscope = :draftConfigscope',
        'draftRevision = :nextDraftRevision',
      ])}`,
      // A draft that was never saved has no revision yet.
      ConditionExpression:
        '#status = :fromStatus AND (attribute_not_exists(draftRevision) OR draftRevision = :ifDraftRevision)',
      ExpressionAttributeNames: {
        '#draftConfigworkflowId': 'workflowId',
        '#draftConfigscope': 'scope',
        '#status': 'status',
      },
      ExpressionAttributeValues: {
        ':ts': 'T',
        ':draftConfigworkflowId': 'w',
        ':draftConfigscope': 'full',
        ':nextDraftRevision': 1,
        ':fromStatus': 'DRAFT',
        ':ifDraftRevision': 0,
      },
    });
  });

  it('writes the time alone, without names or a condition, for a caller that gives no field', async () => {
    await store.updateExecution({ executionId: 'e1', notAFieldOfTheRow: 1 });

    expect(sent()).toEqual({
      TableName: 'v2-proc',
      Key: { pk: 'EXEC#e1', sk: 'META' },
      ReturnValues: 'ALL_NEW',
      UpdateExpression: 'SET updatedAt = :ts',
      ExpressionAttributeValues: { ':ts': 'T' },
    });
  });

  const draft = { fromStatus: 'DRAFT', ifDraftRevision: 2 };
  const firstLaunch = { projectId: 'p1', startedAt: 'S', status: 'CREATED', fromStatus: 'DRAFT' };
  // The rollback of a launch that started a native intent over, without what
  // it puts back.
  const startOverRollback = {
    projectId: 'p1',
    startedAt: 'S',
    status: 'FAILED',
    fromStatus: 'CREATED',
    ifDurableExecutionName: 'name-2',
    ifOrchestratorUnclaimed: true,
  };

  it.each([
    [
      'the configuration of an intent that is no draft',
      { fromStatus: 'CREATED', ifDraftRevision: 2, draftConfiguration: { workflowId: 'w' } },
      'Draft configuration requires a DRAFT revision precondition',
    ],
    [
      'the configuration of a draft together with a status',
      { ...draft, ...firstLaunch, draftConfiguration: { workflowId: 'w' } },
      'Draft configuration requires a DRAFT revision precondition',
    ],
    [
      'the configuration of a draft without the revision the caller read',
      { fromStatus: 'DRAFT', draftConfiguration: { workflowId: 'w' } },
      'Draft configuration requires a DRAFT revision precondition',
    ],
    [
      'a configuration of a draft that is a list',
      { ...draft, draftConfiguration: ['workflowId'] },
      'Draft configuration requires a DRAFT revision precondition',
    ],
    [
      'a field that is no coordinate of a draft in its configuration',
      { ...draft, draftConfiguration: { workflowId: 'w', orchestratorRunId: 'run-9' } },
      'Not a draft configuration field: orchestratorRunId',
    ],
    [
      'a failure without a message',
      { failure: { code: 'a_code' } },
      'failure must be {code, message} or null',
    ],
    ['a CLI that is no string', { agentCli: 7 }, 'agentCli must be a string or null'],
    [
      'a credential binding that is a list',
      { credentialBinding: ['a-binding'] },
      'credentialBinding must be an object or null',
    ],
    [
      'the sandbox policy outside of the first launch',
      { agentSandbox: { enabled: true } },
      'Sandbox settings can only be captured during the first conditional launch',
    ],
    [
      'a sandbox policy that does not say whether it is on',
      { ...firstLaunch, agentSandbox: { enabled: 'yes' } },
      'Sandbox settings can only be captured during the first conditional launch',
    ],
    [
      'the methodology of a native intent outside of a launch',
      { nativeMethodology: { id: 'aidlc', settings: null } },
      'The methodology of a native intent can only be captured during a conditional launch',
    ],
    [
      'the records of a native workspace taken off outside of the launch that starts the intent over',
      { ...firstLaunch, nativeRecords: null },
      'The records of a native workspace are only taken off the row by the launch that starts the intent over',
    ],
    [
      'the records of a native workspace put back outside of the rollback of that launch',
      {
        ...startOverRollback,
        ifOrchestratorUnclaimed: false,
        nativeRecords: { nativeBegun: true },
      },
      'The records of a native workspace are only taken off the row by the launch that starts the intent over',
    ],
    [
      'a key that is no record of a native workspace among those put back',
      { ...startOverRollback, nativeRecords: { nativeBegun: true, agentCli: 'claude' } },
      'Only the records of a native workspace are put back',
    ],
    [
      'a record of a native workspace that is no object',
      { ...startOverRollback, nativeRecords: { nativeInstall: 'aidlc' } },
      'nativeInstall is not a record of the row',
    ],
    [
      'the mark that the work has begun put back as anything but true',
      { ...startOverRollback, nativeRecords: { nativeBegun: 1 } },
      'nativeBegun is not a record of the row',
    ],
    [
      'MCP settings outside of a launch',
      { mcpServersByTier: { global: {}, project: {} } },
      'MCP settings can only be replaced during a conditional launch',
    ],
    [
      'an autonomy mode of the unit lanes that there is not',
      { constructionAutonomyMode: 'yolo' },
      'invalid constructionAutonomyMode: yolo',
    ],
    [
      'an autonomy mode of the construction gates that there is not',
      { constructionGateAutonomy: 'yolo' },
      'invalid constructionGateAutonomy: yolo',
    ],
    ['a project type that there is not', { projectType: null }, 'invalid projectType: null'],
    [
      'skipped stages that are no list',
      { skipStageIds: 's1' },
      'skipStageIds must be an array of stage ids or null',
    ],
    [
      'a composed grid that is a list',
      { composedGrid: ['s1'] },
      'composedGrid must be a {stageId: EXECUTE|SKIP} object or null',
    ],
    [
      'a scope of the policy that is no string',
      { policyScope: 7 },
      'policyScope must be a scope name or null',
    ],
    [
      'AI-DLC settings that are a list',
      { aidlcSettings: ['deep'] },
      'aidlcSettings must be a {setting: value} object or null',
    ],
    [
      'a conversation language without a tag',
      { conversationLanguage: { englishName: 'German' } },
      'conversationLanguage must be a { tag, ... } object or null',
    ],
    [
      'models of the CLIs that are a list',
      { cliModels: ['model-a'] },
      'cliModels must be a {cli: model} object or null',
    ],
    ['a title that is no string', { title: 7 }, 'title must be a string or null'],
    ['a prompt that is no string', { prompt: ['a prompt'] }, 'prompt must be a string or null'],
    [
      'the source of an intent that is no draft',
      { fromStatus: 'CREATED', ifDraftRevision: 2, source: { kind: 'manual' } },
      'Draft source changes require a DRAFT revision precondition',
    ],
    [
      'the source of a draft without the revision the caller read',
      { fromStatus: 'DRAFT', source: { kind: 'manual' } },
      'Draft source changes require a DRAFT revision precondition',
    ],
    ['a source that is no object', { ...draft, source: 'manual' }, 'source must be an object'],
    ['an empty scope', { scope: '' }, 'scope must be a non-empty string'],
    [
      'attachments that are no list',
      { attachments: { id: 'a1' }, ifAttachmentRevision: 0 },
      'attachments must be an array',
    ],
    [
      'attachments of an answer that are no list',
      { answerAttachments: 'a2', ifAttachmentRevision: 0 },
      'answerAttachments must be an array',
    ],
    [
      'attachments of a pending gate that are no list',
      { pendingGateAttachments: null, ifAttachmentRevision: 0 },
      'pendingGateAttachments must be an array',
    ],
    [
      'attachments without the revision the caller read',
      { attachments: [] },
      'ifAttachmentRevision must be a non-negative integer when updating attachments',
    ],
    [
      'attachments on a revision below zero',
      { answerAttachments: [], ifAttachmentRevision: -1 },
      'ifAttachmentRevision must be a non-negative integer when updating attachments',
    ],
    [
      'pending uploads that are no list',
      { pendingAttachmentUploads: 'u1' },
      'pendingAttachmentUploads must be an array',
    ],
    [
      'pending deletions that are no list',
      { pendingAttachmentDeletions: { id: 'a0' } },
      'pendingAttachmentDeletions must be an array',
    ],
    [
      'a revision of the draft that is no whole number',
      { title: 'A title', ifDraftRevision: 1.5 },
      'ifDraftRevision must be a non-negative integer',
    ],
  ])('refuses %s and sends nothing', async (_what, input, message) => {
    await expect(store.updateExecution({ executionId: 'e1', ...input })).rejects.toThrow(
      new Error(message),
    );

    expect(ddb.calls()).toHaveLength(0);
  });

  it('names the first field the row does not take when a caller gives several', async () => {
    await expect(
      store.updateExecution({ executionId: 'e1', scope: '', title: 7, agentCli: 7 }),
    ).rejects.toThrow(new Error('agentCli must be a string or null'));
  });
});
