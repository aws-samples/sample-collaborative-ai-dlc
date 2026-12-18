// The command of a native turn (commands/native-turn.js): what it refuses
// before a CLI starts, what it hands the turn, and its job.
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commandDefinition } from '../command-registry.js';
import { createNativePrepareStart } from '../commands/native-prepare.js';
import { createNativeTurnStart, nativeTurn, TURN_KINDS } from '../commands/native-turn.js';
import { createBusyTracker, dispatchInvocation } from '../http-server.js';

const ids = { projectId: 'p1', intentId: 'i1', executionId: 'i1' };

let root;
let workspace;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'native-turn-command-'));
  workspace = join(root, 'spaces', 'p1', 'intents', 'i1');
  await mkdir(join(workspace, 'acme', 'app', '.git'), { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const nativeMeta = (over = {}) => ({
  ...ids,
  engine: 'native',
  status: 'RUNNING',
  agentCli: 'claude',
  repos: ['acme/app'],
  primaryRepo: 'acme/app',
  nativeWorkspace: { repos: [{ repo: 'acme/app', startCommit: null }] },
  nativeInstall: { id: 'aidlc', version: '2.11.5', sources: [] },
  ...over,
});

const depsFor = (meta, over = {}) => ({
  store: { getExecution: vi.fn(async () => meta) },
  root,
  storageAvailable: async () => true,
  enterScope: vi.fn((_ids, operation) => operation()),
  runTurn: vi.fn(async () => ({ ok: true, result: 'waiting', message: 'a question' })),
  ...over,
});
const start = { kind: 'start' };

describe('nativeTurn', () => {
  it('runs the turn in the scope of the intent, with what its row holds', async () => {
    const meta = nativeMeta({
      attachments: [
        { attachmentId: 'a1', filename: 'contract.md', mimeType: 'text/markdown', s3Key: 'k' },
      ],
    });
    const launcher = vi.fn();
    const deps = depsFor(meta, { env: { A: '1' }, availableClis: ['claude'], run: launcher });
    const answer = await nativeTurn(
      { ...ids, turn: { kind: 'answer', reply: 'PostgreSQL' } },
      deps,
    );
    expect(answer).toEqual({ ok: true, result: 'waiting', message: 'a question' });
    expect(deps.store.getExecution).toHaveBeenCalledWith('i1', { consistentRead: true });
    expect(deps.enterScope).toHaveBeenCalledExactlyOnceWith(
      { projectId: 'p1', intentId: 'i1' },
      expect.any(Function),
    );
    expect(deps.runTurn).toHaveBeenCalledExactlyOnceWith(
      {
        meta,
        ...ids,
        workspace,
        // The primary repository, and the attachments, from the workspace.
        project: 'acme/app',
        references: [
          {
            path: '.aidlc/references/a1-contract.md',
            filename: 'contract.md',
            mimeType: 'text/markdown',
          },
        ],
        turn: { kind: 'answer', reply: 'PostgreSQL' },
      },
      // What the invocation prepared reaches the turn; what is for tests does not.
      { store: deps.store, env: { A: '1' }, availableClis: ['claude'], run: launcher },
    );
  });

  it('runs in the primary repository, which is the first one where none is named', async () => {
    await mkdir(join(workspace, 'acme', 'web', '.git'), { recursive: true });
    const named = depsFor(nativeMeta({ repos: ['acme/app', 'acme/web'], primaryRepo: 'acme/web' }));
    await nativeTurn({ ...ids, turn: start }, named);
    expect(named.runTurn.mock.calls[0][0].project).toBe('acme/web');
    const first = depsFor(nativeMeta({ repos: ['acme/app', 'acme/web'], primaryRepo: undefined }));
    await nativeTurn({ ...ids, turn: start }, first);
    expect(first.runTurn.mock.calls[0][0].project).toBe('acme/app');
  });

  it('hands the turn on as it checked it, without what else the payload put into it', async () => {
    for (const [sent, checked] of [
      [{ kind: 'start', title: 'injected', extra: 1 }, { kind: 'start' }],
      [
        { kind: 'answer', reply: 'PostgreSQL', project: '../i2', references: [{ path: '/etc' }] },
        { kind: 'answer', reply: 'PostgreSQL' },
      ],
    ]) {
      const deps = depsFor(nativeMeta());
      await nativeTurn({ ...ids, turn: sent }, deps);
      // The kind, and the reply of an answer: nothing else of a payload reaches
      // the adapter of the methodology.
      expect(deps.runTurn.mock.calls[0][0].turn).toStrictEqual(checked);
    }
  });

  it('knows a first turn, an answer, a continuation and a resume', () => {
    expect(TURN_KINDS).toEqual(['start', 'answer', 'continue', 'resume']);
  });

  const refused = async (payload, deps, expected) => {
    const answer = await nativeTurn(payload, deps);
    // A turn that did not run is a failed one: nothing else reads as an end.
    expect(answer).toMatchObject({ ok: false, result: 'failed', ...expected });
    expect(deps.runTurn).not.toHaveBeenCalled();
    return answer;
  };

  it('refuses an id that is no path segment, before the store is asked', async () => {
    for (const bad of [{ projectId: '../p2' }, { intentId: 'i1/..' }, { intentId: '' }]) {
      const deps = depsFor(nativeMeta());
      await refused({ ...ids, ...bad, turn: start }, deps, { reason: 'native_identifier_invalid' });
      expect(deps.store.getExecution).not.toHaveBeenCalled();
    }
  });

  it('refuses a row it may not read', async () => {
    const deps = depsFor(nativeMeta());
    deps.store.getExecution.mockRejectedValue(
      Object.assign(new Error('denied'), { code: 'ENGINE_DATA_DENIED' }),
    );
    await refused({ ...ids, turn: start }, deps, {
      reason: 'execution_unavailable',
      detail: 'ENGINE_DATA_DENIED',
    });
  });

  it('refuses a row that is missing or belongs to another space or intent', async () => {
    for (const meta of [null, nativeMeta({ projectId: 'p2' }), nativeMeta({ intentId: 'i2' })]) {
      await refused({ ...ids, turn: start }, depsFor(meta), { reason: 'execution_not_found' });
    }
  });

  it('refuses a platform execution', async () => {
    for (const engine of [undefined, null, 'platform']) {
      await refused({ ...ids, turn: start }, depsFor(nativeMeta({ engine })), {
        reason: 'native_execution_required',
      });
    }
  });

  // Cancel takes the run id off the row before it stops the session. A turn
  // that was dispatched in that moment arrives afterwards.
  it('refuses a turn of a run that is no longer the one on the row, before it asks the storage', async () => {
    for (const orchestratorRunId of [null, undefined, 'run-8']) {
      const storageAvailable = vi.fn(async () => true);
      const deps = depsFor(nativeMeta({ orchestratorRunId }), { storageAvailable });
      const answer = await refused({ ...ids, turn: start, orchestratorRunId: 'run-7' }, deps, {
        reason: 'retired',
      });
      expect(answer).not.toHaveProperty('detail');
      expect(storageAvailable).not.toHaveBeenCalled();
      expect(deps.enterScope).not.toHaveBeenCalled();
    }
    // A run is named by its id and by nothing else.
    for (const named of [7, true, '', { id: 'run-7' }]) {
      await refused(
        { ...ids, turn: start, orchestratorRunId: named },
        depsFor(nativeMeta({ orchestratorRunId: 'run-7' })),
        { reason: 'retired' },
      );
    }
  });

  it('runs the turn of the run on the row, and a turn that names no run', async () => {
    const owned = depsFor(nativeMeta({ orchestratorRunId: 'run-7' }));
    expect(
      await nativeTurn({ ...ids, turn: start, orchestratorRunId: 'run-7' }, owned),
    ).toMatchObject({
      ok: true,
    });
    expect(owned.runTurn).toHaveBeenCalledTimes(1);
    // A loop that started before the rule names none, on any row.
    for (const named of [undefined, null]) {
      for (const orchestratorRunId of ['run-7', null]) {
        const deps = depsFor(nativeMeta({ orchestratorRunId }));
        expect(
          await nativeTurn({ ...ids, turn: start, orchestratorRunId: named }, deps),
        ).toMatchObject({ ok: true });
        expect(deps.runTurn).toHaveBeenCalledTimes(1);
      }
    }
  });

  it('refuses a payload that names no turn that can run', async () => {
    for (const turn of [
      undefined,
      null,
      'start',
      {},
      { kind: 'finish' },
      { kind: 'answer' },
      { kind: 'answer', reply: '   ' },
      { kind: 'answer', reply: 12 },
      { kind: 'answer', reply: 'x'.repeat(100_001) },
      // Only an answer brings the words of a member.
      { kind: 'continue', reply: 'Approve' },
      { kind: 'start', reply: 'Approve' },
    ]) {
      await refused({ ...ids, turn }, depsFor(nativeMeta()), { reason: 'native_turn_invalid' });
    }
  });

  it('refuses a workspace that prepare has not finished', async () => {
    for (const meta of [
      nativeMeta({ nativeWorkspace: undefined }),
      nativeMeta({ nativeInstall: undefined }),
      nativeMeta({ nativeWorkspace: undefined, nativeInstall: undefined }),
    ]) {
      await refused({ ...ids, turn: start }, depsFor(meta), {
        reason: 'native_workspace_not_prepared',
      });
    }
  });

  it('refuses a row without a repository, and a primary repository that is none of its own', async () => {
    await refused({ ...ids, turn: start }, depsFor(nativeMeta({ repos: [] })), {
      reason: 'native_repository_required',
    });
    await refused({ ...ids, turn: start }, depsFor(nativeMeta({ primaryRepo: 'acme/other' })), {
      reason: 'native_repository_required',
    });
  });

  it('refuses a runtime without the workspace storage', async () => {
    await refused(
      { ...ids, turn: start },
      depsFor(nativeMeta(), { storageAvailable: async () => false }),
      { reason: 'native_storage_unavailable' },
    );
  });

  it('refuses a workspace whose checkout is gone or is a link', async () => {
    await rm(join(workspace, 'acme', 'app'), { recursive: true });
    const gone = await refused({ ...ids, turn: start }, depsFor(nativeMeta()), {
      reason: 'native_checkout_missing',
    });
    expect(gone.detail).toBe('the workspace has no checkout of acme/app');

    const elsewhere = join(root, 'spaces', 'p1', 'intents', 'i2', 'acme', 'app');
    await mkdir(join(elsewhere, '.git'), { recursive: true });
    await symlink(elsewhere, join(workspace, 'acme', 'app'));
    await refused({ ...ids, turn: start }, depsFor(nativeMeta()), {
      reason: 'native_checkout_missing',
    });
  });

  it('reports what the workspace scope refuses, and lets any other error through', async () => {
    for (const code of [
      'native_storage_unavailable',
      'native_workspace_invalid',
      'native_scope_active',
    ]) {
      const enterScope = async () => {
        throw Object.assign(new Error('refused by the scope'), { code });
      };
      await refused({ ...ids, turn: start }, depsFor(nativeMeta(), { enterScope }), {
        reason: code,
        detail: 'refused by the scope',
      });
    }
    const enterScope = async () => {
      throw new Error('unexpected');
    };
    await expect(
      nativeTurn({ ...ids, turn: start }, depsFor(nativeMeta(), { enterScope })),
    ).rejects.toThrow('unexpected');
  });
});

describe('native-turn-start', () => {
  const payload = {
    command: 'native-turn-start',
    ...ids,
    callbackId: 'cb-turn',
    turn: { kind: 'answer', reply: 'PostgreSQL' },
  };
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const startWith = (over = {}) => {
    const sent = [];
    const deps = {
      nativeTurn: vi.fn(async () => ({ ok: true, result: 'waiting', message: 'a question' })),
      sendCallbackSuccess: vi.fn(async (callbackId, result) => {
        sent.push({ callbackId, result });
        return { delivered: true };
      }),
      sendCallbackHeartbeat: vi.fn(async () => ({ delivered: true })),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      ...over,
    };
    return { sent, deps, start: createNativeTurnStart(deps) };
  };

  it('is a command of an execution that runs an agent CLI', () => {
    expect(commandDefinition('native-turn-start')).toEqual({
      handler: 'nativeTurnStart',
      agentAuth: 'execution',
      grantScope: 'execution',
    });
  });

  it('is prepared as an agent command is, accepts at once and answers through the callback', async () => {
    const { sent, deps, start: turnStart } = startWith();
    const context = { env: { A: '1' }, availableClis: ['claude'] };
    const prepareInvocation = vi.fn(async () => context);
    const prepareSandbox = vi.fn(async () => null);
    const handler = vi.fn((p) => turnStart(p));
    const { statusCode, body } = await dispatchInvocation({
      payload: { ...payload, gatewayGrant: 'grant', agentCredentialGrant: 'credential-grant' },
      handlers: { nativeTurnStart: handler },
      busy: createBusyTracker(),
      prepareInvocation,
      prepareSandbox,
    });
    expect(statusCode).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      accepted: true,
      callbackId: 'cb-turn',
      jobKey: 'i1:native-workspace',
      command: 'native-turn-start',
    });
    // The credentials and the sandbox policy of the execution, as for a stage.
    expect(prepareInvocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ executionId: 'i1' }),
      'execution',
    );
    expect(prepareSandbox).toHaveBeenCalledOnce();
    // The handler gets the context and no grant.
    expect(handler.mock.calls[0][1]).toBe(context);
    expect(handler.mock.calls[0][0]).not.toHaveProperty('gatewayGrant');
    expect(handler.mock.calls[0][0]).not.toHaveProperty('agentCredentialGrant');
    await flush();
    // The job gets the ids and the turn, without the transport fields.
    expect(deps.nativeTurn).toHaveBeenCalledExactlyOnceWith({
      ...ids,
      turn: { kind: 'answer', reply: 'PostgreSQL' },
    });
    expect(sent).toEqual([
      { callbackId: 'cb-turn', result: { ok: true, result: 'waiting', message: 'a question' } },
    ]);
  });

  // The loop of the orchestrator reads more of an answer than how the turn
  // ended: what it waits for, and whether the work of the intent has begun.
  it('sends the answer of a turn through the callback as the turn gave it, with what it says of the work', async () => {
    const answered = {
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: 'Intent capture is ready. Approve?',
      wait: { kind: 'approval', subject: 'intent-capture' },
      begun: true,
    };
    const { sent, start: turnStart } = startWith({
      nativeTurn: vi.fn(async () => structuredClone(answered)),
    });
    await turnStart(payload);
    await flush();
    expect(sent).toEqual([{ callbackId: 'cb-turn', result: answered }]);
  });

  it('answers 400 unknown command on an image without the handler', async () => {
    const { statusCode, body } = await dispatchInvocation({ payload, handlers: {} });
    expect(statusCode).toBe(400);
    expect(body.error).toBe('unknown command "native-turn-start"');
  });

  it('starts no job without a callback', async () => {
    const { deps, start: turnStart } = startWith();
    expect(await turnStart({ ...payload, callbackId: undefined })).toEqual({
      ok: false,
      reason: 'missing_callback_id',
    });
    expect(deps.nativeTurn).not.toHaveBeenCalled();
  });

  it('answers a turn that crashed, and one without an answer, as a failed turn', async () => {
    const crashed = startWith({
      nativeTurn: vi.fn(async () => {
        throw new Error('EIO: i/o error, open');
      }),
    });
    await crashed.start(payload);
    await flush();
    expect(crashed.sent[0].result).toEqual({
      ok: false,
      result: 'failed',
      reason: 'native_turn_job_crashed',
      detail: 'EIO: i/o error, open',
    });

    const silent = startWith({ nativeTurn: vi.fn(async () => undefined) });
    await silent.start(payload);
    await flush();
    expect(silent.sent[0].result).toMatchObject({
      ok: false,
      result: 'failed',
      reason: 'native_turn_no_result',
    });
  });

  it('refuses a second turn of the execution while one runs, under its own name', async () => {
    let finish;
    const running = startWith({
      nativeTurn: vi.fn(() => new Promise((resolve) => (finish = resolve))),
    });
    await running.start(payload);
    expect(await running.start({ ...payload, callbackId: 'cb-other' })).toEqual({
      ok: false,
      reason: 'native_turn_already_running',
      detail: 'i1:native-workspace',
    });
    // The same dispatch again shares the first one's acceptance.
    expect(await running.start(payload)).toMatchObject({ ok: true, alreadyRunning: true });
    finish({ ok: true, result: 'done', message: '' });
    await flush();
    expect(running.deps.nativeTurn).toHaveBeenCalledOnce();
  });

  it('never runs beside prepare of the same execution, in either order', async () => {
    const activeJobs = new Map();
    const transport = {
      sendCallbackSuccess: vi.fn(async () => ({ delivered: true })),
      sendCallbackHeartbeat: vi.fn(async () => ({ delivered: true })),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      activeJobs,
    };
    let finishPrepare;
    let finishTurn;
    const prepare = vi.fn(() => new Promise((resolve) => (finishPrepare = resolve)));
    const turn = vi.fn(() => new Promise((resolve) => (finishTurn = resolve)));
    const prepareStart = createNativePrepareStart({
      ...transport,
      nativePrepare: prepare,
      completedJobs: new Map(),
    });
    const turnStart = createNativeTurnStart({
      ...transport,
      nativeTurn: turn,
      completedJobs: new Map(),
    });
    const preparePayload = { command: 'native-prepare-start', ...ids, callbackId: 'cb-prepare' };

    // Prepare removes and clones: a turn does not start beside it.
    expect(await prepareStart(preparePayload)).toMatchObject({ ok: true, accepted: true });
    expect(await turnStart(payload)).toEqual({
      ok: false,
      reason: 'native_workspace_busy',
      detail: 'i1:native-workspace is held by native-prepare',
    });
    expect(turn).not.toHaveBeenCalled();
    finishPrepare({ ok: true });
    await flush();

    // And prepare does not start beside a turn.
    expect(await turnStart(payload)).toMatchObject({ ok: true, accepted: true });
    expect(await prepareStart({ ...preparePayload, callbackId: 'cb-prepare-2' })).toEqual({
      ok: false,
      reason: 'native_workspace_busy',
      detail: 'i1:native-workspace is held by native-turn',
    });
    expect(prepare).toHaveBeenCalledOnce();
    finishTurn({ ok: true, result: 'waiting', message: '' });
    await flush();

    // Another execution is not held up by either.
    expect(
      await turnStart({ ...payload, executionId: 'i2', intentId: 'i2', callbackId: 'cb-i2' }),
    ).toMatchObject({ ok: true, accepted: true });
    finishTurn({ ok: true, result: 'waiting', message: '' });
    await flush();
  });
});
