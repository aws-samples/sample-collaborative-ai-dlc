// A native execution for the tests of the loop: a row in the PRODUCTION
// process store on DynamoDB Local, the runtime and the member faked at the
// seam of the orchestrator's dependencies.
//
// The store is the real one on purpose. What the loop relies on is evaluated
// by DynamoDB: a write that is conditional on the run id, the gate that parks
// the execution in one transaction, the answer that only a pending gate
// takes. A fake that re-implemented those conditions could not show that a
// cancel fences the loop.

import { randomUUID } from 'node:crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createProcessStore } from '../../../shared/v2-process-store.js';
import { intentSessionIdFor } from '../../../shared/runtime-session-ids.js';

export const NATIVE_COMMANDS = Object.freeze(['native-prepare-start', 'native-turn-start']);

// The process table and its store. Call `destroy` in afterAll.
export const createNativeStore = async () => {
  const table = `v2-proc-native-${randomUUID()}`;
  const raw = new DynamoDBClient({
    endpoint: process.env.DYNAMODB_LOCAL_ENDPOINT,
    region: process.env.AWS_REGION || 'us-east-1',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  });
  await raw.send(
    new CreateTableCommand({
      TableName: table,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'sk', AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
    }),
  );
  return {
    store: createProcessStore({ ddb: DynamoDBDocumentClient.from(raw), tableName: table }),
    destroy: async () => {
      await raw.send(new DeleteTableCommand({ TableName: table })).catch(() => {});
      raw.destroy();
    },
  };
};

export const PREPARED = Object.freeze({
  ok: true,
  repos: [{ repo: 'owner/repo', startCommit: 'a'.repeat(40) }],
  reused: false,
  methodology: {
    id: 'aidlc',
    version: '2.11.5',
    sources: [
      {
        repository: 'awslabs/aidlc-workflows',
        ref: 'refs/tags/v2.11.5',
        commit: '30d674ed'.padEnd(40, '0'),
      },
    ],
    reused: false,
  },
});

export const waiting = (message, extra = {}) => ({
  ok: true,
  result: 'waiting',
  message,
  methodology: 'aidlc',
  wait: { kind: 'question' },
  ...extra,
});
export const carryOn = (message = 'Working on it.') => ({
  ok: true,
  result: 'continue',
  message,
  methodology: 'aidlc',
});
export const done = (message = 'All done.') => ({
  ok: true,
  result: 'done',
  message,
  methodology: 'aidlc',
});
export const needsAttention = (found, message = 'I stopped.') => ({
  ok: true,
  result: 'needs-attention',
  message,
  found,
  methodology: 'aidlc',
});
export const failedTurn = (reason, detail) => ({
  ok: false,
  result: 'failed',
  reason,
  ...(detail ? { detail } : {}),
});

export const freeText = (text) => ({ answers: [{ selectedOptions: [], freeText: text }] });
export const chooseContinue = Object.freeze({ answers: [{ selectedOptions: [0] }] });

// Seed a native execution as Start leaves it, and build the dependencies the
// handler is given.
//
//   world.jobs       the results of the runtime's jobs, in the order they are
//                    dispatched: an object is delivered through the job's
//                    callback, a function `(payload, world) => accept` answers
//                    the dispatch itself
//   world.answers    what the member answers, one entry per gate, in order: an
//                    answer object, or a function `(gate, world) => void`
//   world.deliver    set by the driver of the durable context: completes a
//                    callback by its id; world.failCallback fails one
//   world.delayMs    how long a job takes before it reports, and a member
//                    before they answer; long enough, and the durable
//                    execution suspends in between
export const nativeWorld = async (store, { meta = {}, jobs = [], answers = [] } = {}) => {
  const executionId = `i-${randomUUID()}`;
  await store.createExecution({
    executionId,
    intentId: executionId,
    projectId: 'p1',
    status: 'CREATED',
    engine: 'native',
    title: 'Health endpoint',
    prompt: 'Add a health endpoint',
    workflowId: null,
    workflowVersion: null,
    scope: null,
    startedAt: '2026-12-04T10:00:00.000Z',
    startedBy: 'u-owner',
    repos: ['owner/repo'],
    primaryRepo: 'owner/repo',
    branch: `aidlc/${executionId}`,
    baseBranch: 'main',
    gitProvider: 'github',
    agentCli: 'claude',
    environment: { runtimeArn: 'arn:runtime', runtimeEndpoint: 'revision_r_1' },
    ...meta,
  });

  const world = {
    executionId,
    sessionId: intentSessionIdFor(executionId),
    jobs: [...jobs],
    answers: [...answers],
    flag: 'enabled',
    invokes: [],
    broadcasts: [],
    stops: [],
    gates: [],
    released: [],
    delayMs: 0,
    // The durable name of each callback, by its id, for a driver that
    // addresses operations by name.
    callbackNames: new Map(),
    deliver: () => {
      throw new Error('no driver delivers callbacks in this test');
    },
  };

  world.row = () => store.getExecution(executionId, { consistentRead: true });
  world.events = async () => {
    const records = await store.getExecutionRecords(executionId, { includeOutputs: false });
    return records.events.map((event) => ({
      type: event.eventType ?? event.type,
      summary: event.summary,
      actor: event.actor,
    }));
  };
  world.gate = (humanTaskId) =>
    store.getHumanTask(executionId, humanTaskId, { consistentRead: true });
  world.commands = () => world.invokes.map(({ payload }) => payload.command);
  world.turns = () =>
    world.invokes
      .filter(({ payload }) => payload.command === 'native-turn-start')
      .map(({ payload }) => payload.turn);

  // What the answer route does for a member: the conditional answer, then the
  // durable callback of the gate.
  world.answer = async (humanTaskId, answer, { answeredBy = 'u-member' } = {}) => {
    const gate = await world.gate(humanTaskId);
    const answered = await store.answerHumanTask({
      executionId,
      humanTaskId,
      status: 'answered',
      answer,
      answeredBy,
      answeredByName: 'Mia Member',
      ifOrchestratorRunId: gate?.orchestratorRunId ?? null,
      ifStageCallbackId: gate?.stageCallbackId ?? null,
      stageInstanceId: gate?.stageInstanceId ?? null,
    });
    if (answered?.callbackId) {
      await world.deliver(answered.callbackId, JSON.stringify({ answer: answered.answer ?? null }));
    }
    return answered;
  };

  // What the Cancel route does: every pending gate is superseded and its
  // callback woken, the session is stopped, and the row ends as cancelled
  // without its run id.
  world.cancel = async () => {
    const before = await world.row();
    const records = await store.getExecutionRecords(executionId, {
      includeOutputs: false,
      consistentRead: true,
    });
    for (const task of records.humanTasks.filter((entry) => entry.status === 'pending')) {
      const superseded = await store.supersedeHumanTask({
        executionId,
        humanTaskId: task.humanTaskId,
        supersededBy: 'cancel',
      });
      if (superseded?.callbackId) {
        await world.deliver(
          superseded.callbackId,
          JSON.stringify({ cancelled: true, reason: 'cancelled by Mia Member' }),
        );
      }
    }
    world.stops.push(world.sessionId);
    return store.updateExecution({
      executionId,
      projectId: 'p1',
      status: 'CANCELLED',
      fromStatus: before.status,
      startedAt: before.startedAt,
      orchestratorRunId: null,
      pendingHumanTaskId: null,
      resumeRequired: null,
      completedAt: new Date().toISOString(),
    });
  };

  const later = (task) => {
    if (world.delayMs > 0) setTimeout(task, world.delayMs);
    else setImmediate(task);
  };

  let turnsDispatched = 0;
  const runtime = (payload) => {
    if (!NATIVE_COMMANDS.includes(payload.command)) {
      throw new Error(`the loop of a native intent sent ${payload.command}`);
    }
    if (payload.command === 'native-prepare-start') {
      world.callbackNames.set(payload.callbackId, 'native-prepare-cb');
    } else {
      world.callbackNames.set(payload.callbackId, `native-turn-${turnsDispatched}-cb`);
      turnsDispatched += 1;
    }
    if (world.jobs.length === 0) throw new Error(`no result is scripted for ${payload.command}`);
    const next = world.jobs.shift();
    if (typeof next === 'function') return next(payload, world);
    // The job runs in the background and reports through its callback.
    later(() => world.deliver(payload.callbackId, JSON.stringify(next)));
    return { ok: true, accepted: true, callbackId: payload.callbackId };
  };

  world.deps = {
    // A gate is answered once its callback is bound, as a member would after
    // the gate shows on the page.
    store: {
      ...store,
      setGateCallbackId: async (input) => {
        const bound = await store.setGateCallbackId(input);
        if (bound) {
          world.gates.push(input.humanTaskId);
          world.callbackNames.set(input.callbackId, `await-${input.humanTaskId}`);
          const next = world.answers.shift();
          if (typeof next === 'function') later(() => next(bound, world));
          else if (next) later(() => world.answer(input.humanTaskId, next));
        }
        return bound;
      },
    },
    loadPlan: async () => {
      throw new Error('a native execution loads no stage plan');
    },
    invokeRuntime: async (payload, sessionId, target) => {
      world.invokes.push({ payload, sessionId, target });
      return runtime(payload);
    },
    // Answers as the shared stop does (runtime-session.js): it never throws.
    stopSession: async (sessionId) => {
      world.stops.push(sessionId);
      return { stopped: true };
    },
    broadcast: async (_intentId, payload) => {
      world.broadcasts.push(payload);
    },
    releaseCallback: async (callbackId, result) => {
      world.released.push({ callbackId, result });
    },
    readNativeExecution: async () => world.flag,
  };
  return world;
};

// A durable context that runs every operation once and never replays, for the
// tests of the control flow. Callbacks and timers are in the hands of the
// test. It records the name of every operation, so that a test can hold that
// each one is its own durable identity. A step that names a retry strategy is
// tried again as the strategy says, without the wait in between; a step that
// names none fails at its first throw.
export const directCtx = (world) => {
  const names = [];
  const callbacks = new Map();
  const timers = new Map();
  world.deliver = async (callbackId, body) => {
    const callback = callbacks.get(callbackId);
    if (!callback) throw new Error(`no callback ${callbackId}`);
    callback.resolve(body);
  };
  world.failCallback = async (callbackId, message) => {
    const callback = callbacks.get(callbackId);
    if (!callback) throw new Error(`no callback ${callbackId}`);
    callback.reject(new Error(message));
  };
  const ctx = {
    names,
    callbacks,
    timers,
    logger: { info() {}, debug() {}, warn() {}, error() {} },
    step: async (name, fn, options) => {
      names.push(name);
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await fn();
        } catch (error) {
          if (!options?.retryStrategy?.(error, attempt).shouldRetry) throw error;
        }
      }
    },
    createCallback: async (name, options) => {
      names.push(name);
      const callbackId = `cb-${name}`;
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      promise.catch(() => {});
      callbacks.set(callbackId, { name, options, resolve, reject });
      return [promise, callbackId];
    },
    // A timer the test fires by name; one nobody fires never ends.
    wait: (name, duration) => {
      names.push(name);
      return new Promise((resolve) => {
        timers.set(name, { duration, fire: () => resolve() });
      });
    },
    promise: {
      race: async (name, promises) => {
        names.push(name);
        return Promise.race(promises);
      },
    },
  };
  return ctx;
};

// Wait until `read` returns something, for a state another task brings about.
export const eventually = async (read, { timeoutMs = 5000 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('the awaited state did not come');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
