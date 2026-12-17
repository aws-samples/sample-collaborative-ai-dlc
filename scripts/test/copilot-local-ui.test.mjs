import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createLocalApi, createLocalController, sampleGate } from '../copilot-local-ui.mjs';

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const gate = { id: 'question-1', text: 'Continue the sample?', option: 'Proceed' };
const waitForPhase = async (controller, expected) => {
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await controller.state()).phase === expected) return;
    await nextTurn();
  }
  assert.equal((await controller.state()).phase, expected);
};
const fixture = (realTask = false) => {
  const fresh = deferred();
  const resume = deferred();
  const actions = [];
  const cancellations = [];
  const failures = [];
  const approvals = [];
  const reviews = [];
  let currentGate = null;
  let nextId = 0;
  const controller = createLocalController({
    version: 'test',
    prepare: async () => ({
      id: `run-${++nextId}`,
      env: {},
      runDir: '/unused',
      ...(realTask ? { localTask: { title: 'Real task' } } : {}),
    }),
    save: async () => {},
    log: (error) => failures.push(error.message),
    reader: {
      read: async () => ({
        gate: currentGate,
        outputs: [],
        artifacts: [],
        stageState: null,
      }),
      cancel: async (run) => cancellations.push(run.id),
      approvePlan: async (run) => approvals.push(run.id),
      lock: async () => {},
      review: async () => {
        currentGate = { id: 'review-1', text: 'Keep changes?', option: 'Keep worktree' };
        return { checks: { status: 'passed' }, workspaceDir: '/unused' };
      },
      acceptReview: async (run) => {
        reviews.push(run.id);
        currentGate = null;
      },
    },
    worker: async ({ action, signal, input }) => {
      actions.push({ action, input });
      if (action === 'setup') return { executionId: 'execution-1', intentId: 'intent-1' };
      if (action === 'fresh') {
        signal.addEventListener('abort', () => fresh.reject(new Error('stopped')), { once: true });
        await fresh.promise;
        currentGate = realTask ? { ...gate, option: 'Approve plan' } : gate;
        return { workerPid: 11 };
      }
      if (action === 'answer') currentGate = null;
      if (action === 'resume') {
        await resume.promise;
        return { workerPid: 22 };
      }
      if (action === 'verify') return { artifactAnchored: true, sessionPreserved: true };
      return { ok: true };
    },
  });
  return { controller, fresh, resume, actions, cancellations, failures, approvals, reviews };
};

test('real tasks require plan approval and a separate review without another model run', async () => {
  const world = fixture(true);
  await world.controller.start();
  world.fresh.resolve();
  await waitForPhase(world.controller, 'waiting');
  assert.deepEqual(world.approvals, []);
  await world.controller.answer({ runId: 'run-1', humanTaskId: gate.id, answer: 'Approve plan' });
  world.resume.resolve();
  await waitForPhase(world.controller, 'review');
  assert.deepEqual(world.approvals, ['run-1']);
  assert.deepEqual(world.reviews, []);
  const invocations = world.actions.length;
  await world.controller.answer({
    runId: 'run-1',
    humanTaskId: 'review-1',
    answer: 'Keep worktree',
  });
  assert.equal((await world.controller.state()).phase, 'reviewed');
  assert.deepEqual(world.reviews, ['run-1']);
  assert.equal(world.actions.length, invocations);
});

test('shutdown releases database clients even when a parked checkpoint cannot be written', async () => {
  let closed = false;
  const controller = createLocalController({
    version: 'test',
    prepare: async () => {
      throw new Error('must not start');
    },
    preserveParked: true,
    initialRuns: [
      {
        id: 'saved',
        phase: 'waiting',
        results: {},
        abort: new AbortController(),
      },
    ],
    reader: {
      checkpoint: async () => {
        throw new Error('database unavailable');
      },
      close: async () => {
        closed = true;
      },
    },
  });
  await assert.rejects(controller.close(), /database unavailable/);
  assert.equal(closed, true);
});

test('the live controller parks without answering and accepts exactly one current gate answer', async () => {
  const world = fixture();
  await world.controller.start();
  await assert.rejects(world.controller.start(), { status: 409 });
  world.fresh.resolve();
  await waitForPhase(world.controller, 'waiting');
  assert.deepEqual(
    world.actions.map(({ action }) => action),
    ['bootstrap', 'setup', 'fresh'],
  );
  assert.equal((await world.controller.state()).gate.text, gate.text);
  await assert.rejects(
    world.controller.answer({ runId: 'old-run', humanTaskId: gate.id, answer: 'Proceed' }),
    { status: 409 },
  );
  await assert.rejects(
    world.controller.answer({ runId: 'run-1', humanTaskId: 'stale-question', answer: 'Proceed' }),
    { status: 409 },
  );
  await assert.rejects(
    world.controller.answer({ runId: 'run-1', humanTaskId: gate.id, answer: 'invented answer' }),
    { status: 400 },
  );
  const submitted = { runId: 'run-1', humanTaskId: gate.id, answer: 'Proceed' };
  const results = await Promise.allSettled([
    world.controller.answer(submitted),
    world.controller.answer(submitted),
  ]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(results.find(({ status }) => status === 'rejected').reason.status, 409);
  world.resume.resolve();
  await waitForPhase(world.controller, 'succeeded');
  assert.deepEqual(
    world.actions.map(({ action }) => action),
    ['bootstrap', 'setup', 'fresh', 'answer', 'resume', 'verify', 'report'],
  );
  assert.deepEqual(world.actions.find(({ action }) => action === 'answer').input, {
    humanTaskId: gate.id,
    answer: 'Proceed',
  });
  assert.deepEqual((await world.controller.state()).answer, { text: gate.text, answer: 'Proceed' });
});

test('stopping an active worker cancels it and never starts the answer or resume leg', async () => {
  const world = fixture();
  await world.controller.start();
  await waitForPhase(world.controller, 'running');
  await world.controller.stop({ runId: 'run-1' });
  assert.equal((await world.controller.state()).phase, 'stopped');
  assert.deepEqual(world.cancellations, ['run-1']);
  assert.deepEqual(world.failures, []);
  assert.equal(
    world.actions.some(({ action }) => action === 'resume'),
    false,
  );
  await assert.rejects(
    world.controller.answer({ runId: 'run-1', humanTaskId: gate.id, answer: 'Proceed' }),
    { status: 409 },
  );
});

test('closing a parked run cancels its store state; worker failures are visible without retry', async () => {
  const parked = fixture();
  await parked.controller.start();
  parked.fresh.resolve();
  await waitForPhase(parked.controller, 'waiting');
  await parked.controller.close();
  assert.deepEqual(parked.cancellations, ['run-1']);
  await assert.rejects(parked.controller.start(), { status: 503 });

  const failed = fixture();
  await failed.controller.start();
  failed.fresh.reject(new Error('Copilot sign-in required'));
  await waitForPhase(failed.controller, 'failed');
  assert.match((await failed.controller.state()).error, /sign-in required/);
  assert.equal(failed.actions.filter(({ action }) => action === 'fresh').length, 1);
});

test('question parsing rejects unsupported shapes instead of inventing an answer', () => {
  const row = {
    humanTaskId: gate.id,
    questions: JSON.stringify([
      { text: gate.text, type: 'single', options: [{ label: 'Proceed' }] },
    ]),
  };
  assert.deepEqual(sampleGate(row), gate);
  assert.throws(() => sampleGate({ ...row, questions: '[]' }), /unexpected question/);
  assert.throws(
    () =>
      sampleGate({
        ...row,
        questions: JSON.stringify([{ text: gate.text, type: 'free-text' }]),
      }),
    /unexpected question/,
  );
});

test('local API rejects foreign origins, missing tokens, stale actions and non-JSON writes', async (t) => {
  const calls = [];
  let handler;
  const server = http.createServer((request, response) => void handler(request, response));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const token = 'a'.repeat(64);
  const accessKey = 'test-local-owner-key';
  handler = createLocalApi({
    origin,
    token,
    accessKey,
    controller: {
      state: async () => ({ phase: 'idle' }),
      start: async () => {
        calls.push('start');
        return { runId: 'run-1' };
      },
      answer: async () => {
        throw Object.assign(new Error('stale gate'), { status: 409 });
      },
    },
  });
  const request = (action, headers = {}, body = '{}') =>
    fetch(`${origin}/__local-copilot/${action}`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'X-Local-Copilot-Token': token,
        'Content-Type': 'application/json',
        'X-Local-Copilot-Access': accessKey,
        ...headers,
      },
      body,
    });
  assert.equal((await fetch(`${origin}/__local-copilot/state`)).status, 401);
  const state = await fetch(`${origin}/__local-copilot/state`, {
    headers: { 'X-Local-Copilot-Access': accessKey },
  });
  assert.equal(state.status, 200);
  assert.equal((await state.json()).token, token);
  assert.equal(state.headers.get('access-control-allow-origin'), null);
  assert.equal((await request('start', { Origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await request('start', { 'X-Local-Copilot-Token': '' })).status, 403);
  const reboundStatus = await new Promise((resolve, reject) => {
    const rebound = http.request(
      `${origin}/__local-copilot/start`,
      {
        method: 'POST',
        headers: {
          Host: 'rebound.example',
          Origin: origin,
          'X-Local-Copilot-Token': token,
          'X-Local-Copilot-Access': accessKey,
          'Content-Type': 'application/json',
        },
      },
      (response) => {
        response.resume();
        response.once('end', () => resolve(response.statusCode));
      },
    );
    rebound.once('error', reject);
    rebound.end('{}');
  });
  assert.equal(reboundStatus, 403);
  assert.equal((await request('start', { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await request('start', {}, '{"prompt":"arbitrary task"}')).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await request('start')).status, 202);
  assert.deepEqual(calls, ['start']);
  const stale = await request('answer');
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error, 'stale gate');
});
