import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { Logger } from '@aws-lambda-powertools/logger';
import { GetDurableExecutionCommand, InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { createProcessStore } from '../../shared/v2-process-store.js';
import { unitKey, unitPrKey } from '../../shared/v2-process-keys.js';
import { nativeStageInstanceId } from '../../shared/native-progress.js';
import { createV2Table, deleteV2Table, makeDdb } from '../../agentcore/test/helpers/v2-table.js';

// The scheduled sweeps against DynamoDB Local: each reads its sparse index one
// page per tick and resumes from a durable cursor, so an intent or a PR wait
// past the first page is still checked.

const lambda = mockClient(LambdaClient);
const ssm = mockClient(SSMClient);
const tables = [];
let db, handler, store, durableStatus, durableDelayMs, durableCalls, durableHang;

const lambdaContext = (remainingMs = 120_000) => ({
  functionName: 'intents',
  functionVersion: '$LATEST',
  invokedFunctionArn: 'arn:aws:lambda:us-east-1:111122223333:function:intents',
  memoryLimitInMB: '512',
  awsRequestId: randomUUID(),
  getRemainingTimeInMillis: () => remainingMs,
});

const scheduledTick = (remainingMs) =>
  handler({ source: 'aws.events', 'detail-type': 'Scheduled Event' }, lambdaContext(remainingMs));
const tick = (remainingMs) => scheduledTick(remainingMs).then((out) => out.durableExecutions);

// Seeding 150 rows takes seconds on DynamoDB Local under the full suite.
const SEED_TIMEOUT_MS = 30_000;

const idOf = (i) => `exec-${String(i).padStart(3, '0')}`;
const arnOf = (id) => `arn:aws:lambda:us-east-1:111122223333:function:orchestrator:durable:${id}`;

// Seeds in parallel batches so 150 rows stay well inside the test timeout.
const inBatches = async (count, seedOne, size = 25) => {
  for (let start = 0; start < count; start += size) {
    await Promise.all(
      Array.from({ length: Math.min(size, count - start) }, (_, i) => seedOne(start + i)),
    );
  }
};

const seedRunning = (count) =>
  inBatches(count, async (i) => {
    const executionId = idOf(i);
    await store.createExecution({
      executionId,
      intentId: executionId,
      projectId: 'project-1',
      workflowId: 'flow',
      workflowVersion: 1,
      methodologyPins: { STAGE: {} },
      scope: 'feature',
      repos: ['owner/repo'],
      branch: `intent/${executionId}`,
      baseBranch: 'main',
    });
    await store.updateExecution({
      executionId,
      status: 'RUNNING',
      orchestratorRunId: `run-${executionId}`,
      durableExecutionArn: arnOf(executionId),
      orchestratorExpiresAt: '2099-01-01T00:00:00.000Z',
    });
  });

// A unit lane parked on its PR, bound to the index by the real bind path.
// A wait bound by an earlier run is stale and must be cleared.
const seedWait = async (executionId, { runId, snapshot = [] }) => {
  await db.doc.send(
    new PutCommand({
      TableName: process.env.V2_PROCESS_TABLE,
      Item: {
        ...unitKey(executionId, 1, 'views'),
        type: 'Unit',
        executionId,
        sectionIndex: 1,
        slug: 'views',
        state: 'PR_READY',
      },
    }),
  );
  return store.bindUnitPrWait({
    executionId,
    sectionIndex: 1,
    slug: 'views',
    callbackId: `callback-${executionId}`,
    runId,
    snapshot,
  });
};

// A wait on an open PR, so the reconciler asks the provider for its status.
const seedOpenPrWait = async (executionId) => {
  await db.doc.send(
    new PutCommand({
      TableName: process.env.V2_PROCESS_TABLE,
      Item: {
        ...unitPrKey(executionId, 1, 'views', 'owner/repo'),
        type: 'UnitPr',
        executionId,
        sectionIndex: 1,
        unitSlug: 'views',
        repository: 'owner/repo',
        number: 7,
        state: 'OPEN',
      },
    }),
  );
  return seedWait(executionId, {
    runId: `run-${executionId}`,
    snapshot: [
      { repository: 'owner/repo', number: 7, state: 'open', headSha: 'h', targetSha: 't' },
    ],
  });
};

// The source-control service's answer for a PR that has not moved.
const unmovedPrStatus = () => ({
  Payload: Buffer.from(
    JSON.stringify({ ok: true, result: { state: 'open', headSha: 'h', targetSha: 't' } }),
  ),
});

beforeAll(async () => {
  vi.stubEnv('AWS_PROFILE', undefined);
  vi.stubEnv('AWS_ENDPOINT_URL_DYNAMODB', process.env.DYNAMODB_LOCAL_ENDPOINT);
  vi.stubEnv('V2_ORCHESTRATOR_FUNCTION', 'orchestrator');
  db = makeDdb();
  ({ handler } = await import('../index.js'));
});

afterAll(async () => {
  await Promise.all(tables.map((name) => deleteV2Table(db.client, name)));
  db.client.destroy();
  lambda.restore();
  ssm.restore();
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  const tableName = `maintenance-sweep-${randomUUID()}`;
  tables.push(tableName);
  await createV2Table(db.client, tableName);
  vi.stubEnv('V2_PROCESS_TABLE', tableName);
  vi.stubEnv('DURABLE_WATCHDOG_LIMIT', '');
  store = createProcessStore({ ddb: db.doc, tableName });
  durableStatus = () => 'RUNNING';
  durableDelayMs = 0;
  durableCalls = [];
  durableHang = new Set();
  lambda.reset();
  ssm.reset();
  ssm.on(GetParameterCommand).rejects(new Error('no fixture'));
  lambda.on(GetDurableExecutionCommand).callsFake(async (input) => {
    const id = input.DurableExecutionArn.split(':').at(-1);
    durableCalls.push(id);
    if (durableHang.has(id)) return new Promise(() => {});
    if (durableDelayMs) await new Promise((resolve) => setTimeout(resolve, durableDelayMs));
    return { Status: durableStatus(id) };
  });
});

afterEach(() => {
  vi.stubEnv('DURABLE_WATCHDOG_LIMIT', '');
});

describe('durable watchdog sweep', () => {
  it(
    'repairs an orphaned intent that sorts after the first 100 active intents',
    async () => {
      await seedRunning(150);
      const orphan = idOf(140);
      durableStatus = (id) => (id === orphan ? 'FAILED' : 'RUNNING');

      const first = await tick();
      expect(first).toMatchObject({ checked: 100, repaired: 0, errors: [] });
      expect((await store.getExecution(orphan)).status).toBe('RUNNING');

      const second = await tick();
      expect(second).toMatchObject({ checked: 50, repaired: 1, errors: [] });
      expect(await store.getExecution(orphan)).toMatchObject({
        status: 'FAILED',
        failureReason: 'durable_execution_failed',
      });
      expect(new Set(durableCalls).size).toBe(150);

      // The lap ended, so the next tick starts over from the first intent.
      durableCalls = [];
      expect(await tick()).toMatchObject({ checked: 100, repaired: 0 });
      expect(durableCalls[0]).toBe(idOf(0));
    },
    SEED_TIMEOUT_MS,
  );

  it('moves past a cursor whose intent has left the active index', async () => {
    vi.stubEnv('DURABLE_WATCHDOG_LIMIT', '2');
    await seedRunning(5);

    expect(await tick()).toMatchObject({ checked: 2 });
    expect(durableCalls).toEqual([idOf(0), idOf(1)]);
    await store.updateExecution({
      executionId: idOf(1),
      status: 'SUCCEEDED',
      completedAt: new Date().toISOString(),
    });

    durableCalls = [];
    expect(await tick()).toMatchObject({ checked: 2 });
    expect(durableCalls).toEqual([idOf(2), idOf(3)]);
    durableCalls = [];
    expect(await tick()).toMatchObject({ checked: 1 });
    expect(durableCalls).toEqual([idOf(4)]);
  });

  it('lets overlapping ticks claim a page at most once', async () => {
    vi.stubEnv('DURABLE_WATCHDOG_LIMIT', '2');
    await seedRunning(4);
    const orphan = idOf(0);
    durableStatus = (id) => (id === orphan ? 'FAILED' : 'RUNNING');

    // Two ticks cannot finish a lap here, so a row checked twice would mean a
    // page claimed twice.
    const results = await Promise.all([tick(), tick()]);

    expect(results.reduce((sum, out) => sum + out.repaired, 0)).toBe(1);
    expect(durableCalls).toHaveLength(new Set(durableCalls).size);
    expect((await store.getExecution(orphan)).status).toBe('FAILED');
  });

  it('stops at its time budget and leaves the unchecked intents to the next tick', async () => {
    await seedRunning(8);
    durableDelayMs = 200;

    // 40% of 1.5 s: the sweep stops well before checking all eight.
    const first = await tick(1_500);
    expect(first.checked).toBeGreaterThan(0);
    expect(first.checked).toBeLessThan(8);
    const checkedFirst = [...durableCalls];

    durableDelayMs = 0;
    durableCalls = [];
    const second = await tick();
    expect(second.checked).toBe(8 - first.checked);
    // A lookup cut off at the deadline is asked again in the next tick.
    expect([...new Set([...checkedFirst, ...durableCalls])]).toEqual(
      Array.from({ length: 8 }, (_, i) => idOf(i)),
    );
  });

  it('stops waiting on a status lookup at the deadline and retries it next tick', async () => {
    await seedRunning(3);
    durableHang.add(idOf(1));

    // 40% of 3 s: a margin for DynamoDB Local before the first row.
    const startedMs = Date.now();
    const first = await tick(3_000);
    expect(Date.now() - startedMs).toBeLessThan(3_000);
    expect(first).toMatchObject({ checked: 1, deferred: 2, errors: [] });

    durableHang.clear();
    durableCalls = [];
    expect(await tick()).toMatchObject({ checked: 2, errors: [] });
    expect(durableCalls).toEqual([idOf(1), idOf(2)]);
  });

  it('moves past an intent whose status lookup never answers', async () => {
    await seedRunning(2);
    durableHang.add(idOf(0));
    const warn = vi.spyOn(Logger.prototype, 'warn');
    try {
      const first = await tick(3_000);
      expect(first).toMatchObject({ checked: 1, deferred: 1 });
      expect(first.errors).toEqual([
        { executionId: idOf(0), error: 'Sweep time budget ran out during a provider call' },
      ]);
      expect(warn).toHaveBeenCalledWith(
        'Sweep moved past a row whose provider call outlasted the budget',
        { sweep: 'durable-watchdog', executionId: idOf(0) },
      );
    } finally {
      warn.mockRestore();
    }

    durableCalls = [];
    expect(await tick(3_000)).toMatchObject({ checked: 1, errors: [] });
    expect(durableCalls).toEqual([idOf(1)]);
  });

  it('caps an operator page size override', async () => {
    vi.stubEnv('DURABLE_WATCHDOG_LIMIT', '100000');
    const send = vi.spyOn(DynamoDBDocumentClient.prototype, 'send');
    try {
      await tick();
      const limits = send.mock.calls
        .map(([command]) => command)
        .filter(
          (command) =>
            command instanceof QueryCommand &&
            command.input.ExpressionAttributeValues?.[':pk'] === 'ACTIVE_EXECUTIONS',
        )
        .map((command) => command.input.Limit);
      expect(limits.length).toBeGreaterThan(0);
      expect(limits.every((limit) => limit === 500)).toBe(true);
    } finally {
      send.mockRestore();
    }
  });

  it('reports a completed lap when the intents fill the last page exactly', async () => {
    vi.stubEnv('DURABLE_WATCHDOG_LIMIT', '2');
    await seedRunning(4);
    const info = vi.spyOn(Logger.prototype, 'info');
    const watchdogLines = () =>
      info.mock.calls
        .filter(
          ([message, extra]) =>
            message === 'Scheduled maintenance sweep' && extra?.sweep === 'durable-watchdog',
        )
        .map(([, extra]) => extra);
    try {
      await tick();
      await tick();
      expect(watchdogLines().some((line) => line.lapCompleted)).toBe(false);

      durableCalls = [];
      expect(await tick()).toMatchObject({ checked: 2 });
      expect(durableCalls).toEqual([idOf(0), idOf(1)]);
      const [, , wrapped] = watchdogLines();
      expect(wrapped).toMatchObject({ lapCompleted: true, checked: 2, contended: false });
      expect(wrapped.lapMs).toBeGreaterThanOrEqual(0);
    } finally {
      info.mockRestore();
    }
  });

  it.each([
    ['a version that is not an integer', { version: '3', after: null }],
    ['an after that is not a string', { version: 4, after: 42 }],
    ['an after longer than a sort key', { version: 4, after: `EXEC#${'x'.repeat(2_000)}` }],
    ['an after over 1024 bytes in fewer characters', { version: 4, after: 'é'.repeat(600) }],
  ])('replaces a stored cursor with %s and sweeps from the start', async (_, stored) => {
    await seedRunning(3);
    await db.doc.send(
      new PutCommand({
        TableName: process.env.V2_PROCESS_TABLE,
        Item: { pk: 'MAINTENANCE#durable-watchdog', sk: 'CURSOR', ...stored },
      }),
    );

    expect(await tick()).toMatchObject({ checked: 3 });
    expect(await store.getMaintenanceCursor('durable-watchdog')).toMatchObject({
      after: null,
      version: 1,
    });
    expect(await tick()).toMatchObject({ checked: 3 });
  });

  it('restarts the lap clock when the stored lap start is not a date', async () => {
    vi.stubEnv('DURABLE_WATCHDOG_LIMIT', '2');
    await seedRunning(4);
    const [first] = await store.listActiveExecutions({ limit: 1 });
    await db.doc.send(
      new PutCommand({
        TableName: process.env.V2_PROCESS_TABLE,
        Item: {
          pk: 'MAINTENANCE#durable-watchdog',
          sk: 'CURSOR',
          version: 3,
          after: first.GSI3SK,
          lapStartedAt: 'not-a-date',
        },
      }),
    );
    const info = vi.spyOn(Logger.prototype, 'info');
    try {
      expect(await tick()).toMatchObject({ checked: 2, errors: [] });
      const [line] = info.mock.calls
        .filter(
          ([message, extra]) =>
            message === 'Scheduled maintenance sweep' && extra?.sweep === 'durable-watchdog',
        )
        .map(([, extra]) => extra);
      expect(line.lapAgeMs).toBe(0);
      expect((await store.getMaintenanceCursor('durable-watchdog')).lapStartedAt).not.toBe(
        'not-a-date',
      );
    } finally {
      info.mockRestore();
    }
  });

  it('tells a manual repair how far the shared cursor got', async () => {
    vi.stubEnv('DURABLE_WATCHDOG_LIMIT', '2');
    await seedRunning(3);
    const info = vi.spyOn(Logger.prototype, 'info');
    // A payload cannot pass itself off as the schedule.
    const repair = () =>
      handler({ action: 'repair-durable-executions', trigger: 'schedule' }, lambdaContext());
    try {
      expect(await repair()).toMatchObject({
        checked: 2,
        deferred: 0,
        contended: false,
        lapCompleted: false,
      });
      expect(await repair()).toMatchObject({ checked: 1, lapCompleted: true });
      const lines = info.mock.calls
        .filter(([message]) => message === 'Scheduled maintenance sweep')
        .map(([, extra]) => extra);
      expect(lines).toHaveLength(2);
      expect(lines.every((line) => line.trigger === 'manual')).toBe(true);
      expect(lines[1].lapAgeMs).toBeGreaterThanOrEqual(0);
    } finally {
      info.mockRestore();
    }
  });

  it('keeps the cursor when another sweep moved it first', async () => {
    expect(await store.getMaintenanceCursor('test-sweep')).toEqual({
      after: null,
      version: 0,
      lapStartedAt: null,
    });
    expect(await store.moveMaintenanceCursor({ sweep: 'test-sweep', after: 'A', version: 0 })).toBe(
      true,
    );
    expect(await store.moveMaintenanceCursor({ sweep: 'test-sweep', after: 'B', version: 0 })).toBe(
      false,
    );
    expect(await store.getMaintenanceCursor('test-sweep')).toMatchObject({
      after: 'A',
      version: 1,
    });
  });
});

describe('PR-wait reconciler sweep', () => {
  it(
    'clears a stale PR wait that sorts after the first 100 waits',
    async () => {
      await seedRunning(150);
      const stale = idOf(140);
      await inBatches(150, async (i) => {
        const executionId = idOf(i);
        expect(
          await seedWait(executionId, {
            runId: executionId === stale ? 'run-earlier' : `run-${executionId}`,
          }),
        ).toBeTruthy();
      });

      const first = (await scheduledTick()).prWaits;
      expect(first).toMatchObject({ checked: 100, stale: 0, unchanged: 100, errors: [] });

      const second = (await scheduledTick()).prWaits;
      expect(second).toMatchObject({ checked: 50, stale: 1, unchanged: 49, errors: [] });
      const cleared = await store.getUnit(stale, 1, 'views');
      expect(cleared.prWaitCallbackId).toBeUndefined();
      expect(cleared.GSI3PK).toBeUndefined();
    },
    SEED_TIMEOUT_MS,
  );

  it('stops waiting on a PR status at the deadline and retries it next tick', async () => {
    vi.stubEnv('SOURCE_CONTROL_FUNCTION', 'source-control');
    await seedRunning(3);
    await inBatches(3, (i) => seedOpenPrWait(idOf(i)));
    // The second PR status of the first tick never answers.
    let calls = 0;
    let hanging = true;
    lambda.on(InvokeCommand).callsFake(async () => {
      calls += 1;
      return hanging && calls === 2 ? new Promise(() => {}) : unmovedPrStatus();
    });
    try {
      // 60% of 3 s: a margin for DynamoDB Local before the first row.
      const first = (await scheduledTick(3_000)).prWaits;
      expect(first).toMatchObject({ checked: 1, unchanged: 1, deferred: 2, errors: [] });

      hanging = false;
      const second = (await scheduledTick()).prWaits;
      expect(second).toMatchObject({ checked: 2, unchanged: 2, errors: [] });
    } finally {
      vi.stubEnv('SOURCE_CONTROL_FUNCTION', '');
    }
  });

  it('moves past a PR wait whose PR status never answers', async () => {
    vi.stubEnv('SOURCE_CONTROL_FUNCTION', 'source-control');
    await seedRunning(2);
    await inBatches(2, (i) => seedOpenPrWait(idOf(i)));
    // The first wait's PR status never answers.
    let calls = 0;
    lambda.on(InvokeCommand).callsFake(async () => {
      calls += 1;
      return calls === 1 ? new Promise(() => {}) : unmovedPrStatus();
    });
    try {
      const first = (await scheduledTick(3_000)).prWaits;
      expect(first).toMatchObject({ checked: 1, deferred: 1 });
      expect(first.errors).toEqual([
        {
          executionId: idOf(0),
          unitSlug: 'views',
          error: 'Sweep time budget ran out during a provider call',
        },
      ]);
      const second = (await scheduledTick(3_000)).prWaits;
      expect(second).toMatchObject({ checked: 1, unchanged: 1, errors: [] });
    } finally {
      vi.stubEnv('SOURCE_CONTROL_FUNCTION', '');
    }
  });

  it('keeps the reconciler under the schedule interval however much time is left', async () => {
    vi.stubEnv('SOURCE_CONTROL_FUNCTION', 'source-control');
    await seedRunning(8);
    await inBatches(8, (i) => seedOpenPrWait(idOf(i)));
    // Each PR status takes 5 s of wall clock; the reconciler may use 30 s.
    vi.useFakeTimers({ toFake: ['Date'] });
    lambda.on(InvokeCommand).callsFake(async () => {
      vi.setSystemTime(Date.now() + 5_000);
      return unmovedPrStatus();
    });
    try {
      const out = await scheduledTick(120_000);
      expect(out.prWaits.checked).toBe(6);
    } finally {
      vi.useRealTimers();
      vi.stubEnv('SOURCE_CONTROL_FUNCTION', '');
    }
  });
});

describe('scheduled maintenance tick', () => {
  const sweepLines = (info) =>
    info.mock.calls
      .filter(([message]) => message === 'Scheduled maintenance sweep')
      .map(([, extra]) => extra.sweep);

  // Fails the cursor read of one sweep the way a DynamoDB outage would.
  const failCursorReadOf = (sweep) => {
    const send = DynamoDBDocumentClient.prototype.send;
    return vi.spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(function (
      command,
      ...rest
    ) {
      if (command instanceof GetCommand && command.input.Key?.pk === `MAINTENANCE#${sweep}`) {
        return Promise.reject(
          Object.assign(new Error('Throughput exceeds the current capacity'), {
            name: 'ProvisionedThroughputExceededException',
          }),
        );
      }
      return send.call(this, command, ...rest);
    });
  };

  it('runs the watchdog before the reconciler', async () => {
    const info = vi.spyOn(Logger.prototype, 'info');
    try {
      await scheduledTick();
      expect(sweepLines(info)).toEqual(['durable-watchdog', 'pr-wait-reconciler']);
    } finally {
      info.mockRestore();
    }
  });

  it('still runs the reconciler and succeeds when the watchdog cannot read its cursor', async () => {
    await seedRunning(1);
    await seedWait(idOf(0), { runId: 'run-earlier' });
    const failing = failCursorReadOf('durable-watchdog');
    const error = vi.spyOn(Logger.prototype, 'error');
    try {
      const out = await scheduledTick();
      expect(out.durableExecutions).toMatchObject({ failed: true });
      expect(out.prWaits).toMatchObject({ checked: 1, stale: 1, errors: [] });
      expect(error).toHaveBeenCalledWith(
        'Scheduled maintenance sweep failed',
        expect.objectContaining({ sweep: 'durable-watchdog' }),
      );
    } finally {
      failing.mockRestore();
      error.mockRestore();
    }
  });

  it('still runs the watchdog and succeeds when the reconciler cannot read its cursor', async () => {
    await seedRunning(1);
    durableStatus = () => 'FAILED';
    const failing = failCursorReadOf('pr-wait-reconciler');
    try {
      const out = await scheduledTick();
      expect(out.prWaits).toMatchObject({ failed: true });
      expect(out.durableExecutions).toMatchObject({ checked: 1, repaired: 1 });
    } finally {
      failing.mockRestore();
    }
    expect((await store.getExecution(idOf(0))).status).toBe('FAILED');
  });

  it('keeps the watchdog under the schedule interval however much time is left', async () => {
    await seedRunning(8);
    // Each status lookup takes 5 s of wall clock; the watchdog may use 20 s.
    vi.useFakeTimers({ toFake: ['Date'] });
    lambda.on(GetDurableExecutionCommand).callsFake(async () => {
      vi.setSystemTime(Date.now() + 5_000);
      return { Status: 'RUNNING' };
    });
    try {
      const out = await scheduledTick(120_000);
      expect(out.durableExecutions.checked).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });
});

// A native intent has stage rows for its pages (shared/native-progress.js):
// one for every stage that its plan runs, written by its loop after a turn. A
// row says RUNNING for as long as a turn runs and WAITING_FOR_HUMAN for as
// long as the run waits at a gate, which can be days, and only the loop moves
// it. No background job may take such a row for one that nothing owns.
//
// The two sweeps of a tick select their rows from the sparse index GSI3:
//   - the durable watchdog reads the partition ACTIVE_EXECUTIONS, which holds
//     the row of every intent that is CREATED, RUNNING or WAITING, and judges
//     each by its durable execution alone;
//   - the PR-wait reconciler reads the partition PR_WAITS, which holds the
//     UNIT rows of lanes that wait on a pull request. A native intent has no
//     unit, so it has no row there.
// A stage row is in neither partition. These tests record what a tick asks of
// the table, so a sweep that began to read the stage rows of an intent, by
// their keys or with the other rows of the intent, fails them.
describe('the stage rows of a native intent', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const DAYS_AGO = new Date(Date.now() - 3 * DAY_MS).toISOString();
  const GATE = 'native-question';
  const PLAN = {
    scope: 'poc',
    phases: [
      {
        id: 'shaping',
        name: 'Shaping',
        stages: [{ id: 'outline' }, { id: 'survey', excluded: true }, { id: 'sketch' }],
      },
      { id: 'making', name: 'Making', stages: [{ id: 'build' }] },
    ],
  };
  const runOf = (executionId) => `run-${executionId}`;

  // A native intent as its loop left it three days ago: at the stage
  // `sketch`, which is in the state `inProgress`, and while it waits with the
  // question of its last turn open.
  const seedNative = async (executionId, { status, inProgress }) => {
    const aged = createProcessStore({
      ddb: db.doc,
      tableName: process.env.V2_PROCESS_TABLE,
      clock: () => DAYS_AGO,
    });
    await aged.createExecution({
      executionId,
      intentId: executionId,
      projectId: 'project-1',
      engine: 'native',
      repos: ['owner/repo'],
      branch: `aidlc/${executionId}`,
      baseBranch: 'main',
    });
    await aged.updateExecution({
      executionId,
      status,
      orchestratorRunId: runOf(executionId),
      orchestratorStartedAt: DAYS_AGO,
      orchestratorExpiresAt: '2099-01-01T00:00:00.000Z',
      durableExecutionArn: arnOf(executionId),
      ...(status === 'WAITING' ? { pendingHumanTaskId: GATE } : {}),
    });
    const stage = (stageId, phase, state) => ({
      stageInstanceId: nativeStageInstanceId(executionId, stageId),
      stageId,
      phase,
      state,
    });
    await aged.writeNativeStages({
      executionId,
      ifOrchestratorRunId: runOf(executionId),
      stages: [
        stage('outline', 'shaping', 'SUCCEEDED'),
        stage('sketch', 'shaping', inProgress),
        stage('build', 'making', 'PENDING'),
      ],
      nativePlan: PLAN,
      currentPhase: 'shaping',
      currentStage: 'sketch',
    });
    if (status === 'WAITING') {
      await aged.createHumanTask({
        executionId,
        humanTaskId: GATE,
        stageInstanceId: null,
        kind: 'question',
        questions: JSON.stringify([{ text: 'Which plan?', type: 'single', options: [] }]),
      });
    }
  };

  // Every row of the intent, as the table holds it.
  const rowsOf = async (executionId) => {
    const { Items } = await db.doc.send(
      new QueryCommand({
        TableName: process.env.V2_PROCESS_TABLE,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': `EXEC#${executionId}` },
        ConsistentRead: true,
      }),
    );
    return Items;
  };
  const stageRows = (rows) => rows.filter((row) => row.sk.startsWith('STAGE#'));

  // One scheduled tick, with everything it asks of the table: each command
  // with the partition it names and, for a single row, its sort key.
  const tickAndRecord = async () => {
    const send = vi.spyOn(DynamoDBDocumentClient.prototype, 'send');
    try {
      const out = await scheduledTick();
      const asked = send.mock.calls.flatMap(([command]) => {
        const { input } = command;
        const single = (key) => ({ pk: key?.pk, sk: key?.sk });
        if (command instanceof QueryCommand) {
          return [
            { query: input.IndexName ?? 'table', pk: input.ExpressionAttributeValues[':pk'] },
          ];
        }
        if (input.TransactItems) {
          return input.TransactItems.map((item) => {
            const [[kind, write]] = Object.entries(item);
            return { write: kind, ...single(write.Key ?? write.Item) };
          });
        }
        return [
          {
            [command instanceof GetCommand ? 'get' : 'write']: command.constructor.name,
            ...single(input.Key ?? input.Item),
          },
        ];
      });
      return { out, asked };
    } finally {
      send.mockRestore();
    }
  };
  const ofIntent = (asked, executionId) =>
    asked.filter((command) => command.pk === `EXEC#${executionId}`);
  // What a sweep reads to find its rows.
  const expectReadsOfTheTwoIndexesOnly = (asked) => {
    const queries = asked.filter((command) => command.query);
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.every((command) => command.query === 'GSI3')).toBe(true);
    expect([...new Set(queries.map((command) => command.pk))].toSorted()).toEqual([
      'ACTIVE_EXECUTIONS',
      'PR_WAITS',
    ]);
  };

  it.each([
    ['is running, with a stage row that has said RUNNING for days', 'RUNNING', 'RUNNING'],
    [
      'waits at a gate, with a stage row that has said WAITING_FOR_HUMAN for days',
      'WAITING',
      'WAITING_FOR_HUMAN',
    ],
  ])(
    'leaves a native intent alone that %s, while its durable execution runs',
    async (_label, status, inProgress) => {
      const id = 'native-live';
      await seedNative(id, { status, inProgress });
      const before = await rowsOf(id);
      expect(stageRows(before).map((row) => [row.stageId, row.state, row.updatedAt])).toEqual(
        expect.arrayContaining([
          ['outline', 'SUCCEEDED', DAYS_AGO],
          ['sketch', inProgress, DAYS_AGO],
          ['build', 'PENDING', DAYS_AGO],
        ]),
      );

      // Two ticks: the second one finds the same rows again.
      for (const lap of [1, 2]) {
        const { out, asked } = await tickAndRecord();

        // The watchdog found the intent in its index, asked for its durable
        // execution and left it; the reconciler found no wait of it.
        expect(out.durableExecutions).toMatchObject({
          checked: 1,
          repaired: 0,
          skipped: 1,
          errors: [],
        });
        expect(out.prWaits).toMatchObject({ checked: 0, stale: 0, woken: 0, errors: [] });
        expectReadsOfTheTwoIndexesOnly(asked);
        // Neither sweep read or wrote a row of the intent beyond the one the
        // index gave it.
        expect(ofIntent(asked, id), `tick ${lap}`).toEqual([]);
      }

      expect(durableCalls).toEqual([id, id]);
      expect(await rowsOf(id)).toEqual(before);
    },
  );

  it('fails a native intent whose durable execution has ended, by the execution alone, and leaves its stage rows as they were', async () => {
    const id = 'native-ended';
    await seedNative(id, { status: 'RUNNING', inProgress: 'RUNNING' });
    const before = await rowsOf(id);
    durableStatus = () => 'FAILED';

    const { out, asked } = await tickAndRecord();

    expect(out.durableExecutions).toMatchObject({ checked: 1, repaired: 1, errors: [] });
    expect(out.prWaits).toMatchObject({ checked: 0, errors: [] });
    expect(await store.getExecution(id)).toMatchObject({
      engine: 'native',
      status: 'FAILED',
      failureReason: 'durable_execution_failed',
      orchestratorRunId: runOf(id),
      // The plan and the place stay for the page of the failed intent.
      nativePlan: PLAN,
      currentPhase: 'shaping',
      currentStage: 'sketch',
    });
    // The repair writes the row of the intent and one event. It reads no
    // stage row to decide, and writes none: the row of the stage in progress
    // still says RUNNING, as the loop left it.
    expectReadsOfTheTwoIndexesOnly(asked);
    const touched = ofIntent(asked, id);
    expect(touched.map((command) => command.sk.split('#')[0]).toSorted()).toEqual([
      'EVENT',
      'META',
    ]);
    expect(touched.every((command) => command.write)).toBe(true);
    const after = await rowsOf(id);
    expect(stageRows(after)).toEqual(stageRows(before));
    expect(stageRows(after).map((row) => [row.stageId, row.state])).toEqual(
      expect.arrayContaining([
        ['outline', 'SUCCEEDED'],
        ['sketch', 'RUNNING'],
        ['build', 'PENDING'],
      ]),
    );

    // The intent has left the index of the watchdog: the next tick finds none.
    const next = await tickAndRecord();
    expect(next.out.durableExecutions).toMatchObject({ checked: 0, repaired: 0 });
    expect(ofIntent(next.asked, id)).toEqual([]);
    expect(await rowsOf(id)).toEqual(after);
  });

  it('lists a native intent once among the active intents, and none of its stage rows there or among the PR waits', async () => {
    await seedNative('native-indexed', { status: 'WAITING', inProgress: 'WAITING_FOR_HUMAN' });

    const active = await store.listActiveExecutions({ limit: 100 });
    expect(active.map((row) => row.sk)).toEqual(['META']);
    expect(await store.listUnitPrWaits({ limit: 100 })).toEqual([]);
    expect(stageRows(await rowsOf('native-indexed')).filter((row) => 'GSI3PK' in row)).toEqual([]);
  });
});
