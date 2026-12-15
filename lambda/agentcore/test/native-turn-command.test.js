// The command of a native turn (commands/native-turn.js): what it refuses
// before a CLI starts, what it hands the turn, and its job.
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { materializeAttachments } from '../attachments.js';
import { commandDefinition } from '../command-registry.js';
import { createNativePrepareStart } from '../commands/native-prepare.js';
import { createNativeTurnStart, nativeTurn, TURN_KINDS } from '../commands/native-turn.js';
import { createBusyTracker, dispatchInvocation } from '../http-server.js';
import { mountTable } from '../sandbox/workspace-scope.js';

const ids = { projectId: 'p1', intentId: 'i1', executionId: 'i1' };

let root;
let workspace;
beforeEach(async () => {
  // As the system names it: a temporary directory can lie behind a link.
  root = await realpath(await mkdtemp(join(tmpdir(), 'native-turn-command-')));
  workspace = join(root, 'spaces', 'p1', 'intents', 'i1');
  await mkdir(join(workspace, 'acme', 'app', '.git'), { recursive: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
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
  // The fetch of the files of the intent: native-references.test.js has the
  // real one, with a stand-in for the bucket.
  materializeAttachments: vi.fn(async () => ({})),
  ...over,
});
const start = { kind: 'start' };

// A file as a row holds it: committed, with the version of its object.
const file = (attachmentId, filename, over = {}) => ({
  attachmentId,
  filename,
  mimeType: 'text/markdown',
  s3Key: `intent-attachments/committed/i1/${attachmentId}.md`,
  s3VersionId: `version-${attachmentId}`,
  ...over,
});
const GATE_ONE = 'gate-1';
const GATE_TWO = '12345678-1234-1234-1234-123456789abc';
const GATE_OPEN = 'gate-3';
// A row with an attachment of the intent, the files of two answers, each under
// the gate that was answered, and a file and an upload for a question that is
// still open: uploaded, and not sent with an answer.
const withFiles = (over = {}) =>
  nativeMeta({
    attachments: [file('a1', 'contract.md')],
    answerAttachments: [
      file('b1', 'schema.md', { humanTaskId: GATE_ONE, questionIndex: 0 }),
      file('b2', 'load test (final).md', { humanTaskId: GATE_TWO, questionIndex: null }),
    ],
    pendingGateAttachments: [file('c1', 'draft.md', { humanTaskId: GATE_OPEN, questionIndex: 0 })],
    pendingAttachmentUploads: [
      {
        attachmentId: 'd1',
        filename: 'upload.md',
        mimeType: 'text/markdown',
        s3Key: 'intent-attachments/staging/i1/d1.md',
        humanTaskId: GATE_OPEN,
        questionIndex: 0,
      },
    ],
    ...over,
  });
const reference = (name, filename, source) => ({
  path: `.aidlc/references/${name}`,
  filename,
  mimeType: 'text/markdown',
  source,
});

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
            // An attachment of the intent, and no file of an answer.
            source: 'intent',
          },
        ],
        turn: { kind: 'answer', reply: 'PostgreSQL' },
      },
      // What the invocation prepared reaches the turn; what is for tests does not.
      { store: deps.store, env: { A: '1' }, availableClis: ['claude'], run: launcher },
    );
  });

  // A turn says more than how it ended: what it waits for, whether the work
  // of the intent has begun, and how far its methodology is. The command adds
  // nothing to it and takes nothing away.
  it.each([
    [
      'the stages a turn reports',
      {
        progress: {
          scope: 'poc',
          phases: [
            {
              id: 'ideation',
              name: 'Ideation',
              stages: [
                { id: 'intent-capture', state: 'waiting' },
                { id: 'market-research', excluded: true },
              ],
            },
          ],
        },
      },
    ],
    ['that a turn has no stages to show', { progress: null }],
    ['no word of the stages for a turn that said none', {}],
  ])('answers what the turn answered, with %s', async (_name, says) => {
    const answered = {
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: 'Intent capture is ready. Approve?',
      wait: { kind: 'approval', subject: 'intent-capture' },
      begun: true,
      ...says,
    };
    const deps = depsFor(nativeMeta(), { runTurn: vi.fn(async () => structuredClone(answered)) });
    const answer = await nativeTurn({ ...ids, turn: start }, deps);
    expect(answer).toStrictEqual(answered);
    expect('progress' in answer).toBe('progress' in says);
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

  // An answer can name the gate that was answered: the files that came with
  // the answer are on the row under it. The id selects among them.
  describe('the gate an answer names', () => {
    const answer = (gate) => ({ ...ids, turn: { kind: 'answer', reply: 'PostgreSQL', gate } });

    it.each([
      // `eg-<name of the gate>-<run of the loop>` (v2-orchestrator/section.js).
      ['the id of a gate as the loop makes one', 'eg-native-gate-12-run-1765369200000-k3j9x0ab'],
      ['the id of a gate as the store makes one', GATE_TWO],
      ['one character', 'g'],
      ['256 characters', 'g'.repeat(256)],
      ['every kind of character an id may hold', 'Gate_1.b:c-9'],
    ])('is taken, and is not handed on with the turn: %s', async (_name, gate) => {
      const deps = depsFor(withFiles());
      expect(await nativeTurn(answer(gate), deps)).toEqual({
        ok: true,
        result: 'waiting',
        message: 'a question',
      });
      expect(deps.runTurn).toHaveBeenCalledOnce();
      // The kind and the reply: the adapter of the methodology gets no id.
      expect(deps.runTurn.mock.calls[0][0].turn).toStrictEqual({
        kind: 'answer',
        reply: 'PostgreSQL',
      });
    });

    it.each([
      ['a number', 7],
      ['null', null],
      ['true', true],
      ['a list', [GATE_ONE]],
      ['an object', { id: GATE_ONE }],
      ['an empty string', ''],
      ['257 characters', 'g'.repeat(257)],
      ['a slash', 'gate/1'],
      ['a space', 'gate 1'],
      ['a path', '../i2'],
      ['a line break at its end', `${GATE_ONE}\n`],
    ])('is refused when it is %s, before any file is fetched', async (_name, gate) => {
      const deps = depsFor(withFiles());
      await refused(answer(gate), deps, { reason: 'native_turn_invalid' });
      expect(deps.materializeAttachments).not.toHaveBeenCalled();
      expect(deps.enterScope).not.toHaveBeenCalled();
    });

    it.each(['start', 'continue', 'resume'])(
      'is refused on a turn that brings no answer: %s',
      async (kind) => {
        const deps = depsFor(withFiles());
        await refused({ ...ids, turn: { kind, gate: GATE_ONE } }, deps, {
          reason: 'native_turn_invalid',
        });
        expect(deps.materializeAttachments).not.toHaveBeenCalled();
        // The same turn without it runs.
        const plain = depsFor(withFiles());
        expect(await nativeTurn({ ...ids, turn: { kind } }, plain)).toMatchObject({ ok: true });
        expect(plain.runTurn.mock.calls[0][0].turn).toStrictEqual({ kind });
      },
    );
  });

  // The attachments of the intent and the files of its answers are put into
  // the workspace before the CLI starts (native-references.js): the answer a
  // turn is given may have added some.
  describe('the files of the intent', () => {
    const answerOf = (gate) => ({
      ...ids,
      turn: { kind: 'answer', reply: 'PostgreSQL', ...(gate ? { gate } : {}) },
    });
    // What a turn is told of the three files of the row, by what the files of
    // the two answers came with.
    // A file of an answer says which question of its gate it came for.
    const told = (first, second) => [
      reference('a1-contract.md', 'contract.md', 'intent'),
      { ...reference('b1-schema.md', 'schema.md', first), question: 0 },
      { ...reference('b2-load_test__final_.md', 'load test (final).md', second), question: null },
    ];

    it('are placed before the scope of the workspace is entered, and outside it', async () => {
      const order = [];
      let inScope = false;
      const meta = withFiles();
      const deps = depsFor(meta, {
        materializeAttachments: vi.fn(async () => {
          order.push(inScope ? 'files placed inside the scope' : 'files placed');
          return {};
        }),
        enterScope: vi.fn(async (_ids, operation) => {
          order.push('scope entered');
          inScope = true;
          try {
            return await operation();
          } finally {
            inScope = false;
            order.push('scope left');
          }
        }),
        runTurn: vi.fn(async () => {
          order.push('turn run');
          return { ok: true, result: 'waiting', message: 'a question' };
        }),
      });
      expect(await nativeTurn(answerOf(GATE_TWO), deps)).toMatchObject({ ok: true });
      expect(order).toEqual(['files placed', 'scope entered', 'turn run', 'scope left']);
      // The attachments of the intent, then the files of its answers, in the
      // workspace of the intent. What was uploaded and not sent is not among them.
      expect(deps.materializeAttachments).toHaveBeenCalledExactlyOnceWith({
        workspaceDir: workspace,
        attachments: [...meta.attachments, ...meta.answerAttachments],
      });
    });

    it.each(TURN_KINDS)('are placed for every kind of turn: %s', async (kind) => {
      const meta = withFiles();
      const deps = depsFor(meta);
      const turn = kind === 'answer' ? { kind, reply: 'PostgreSQL' } : { kind };
      expect(await nativeTurn({ ...ids, turn }, deps)).toMatchObject({ ok: true });
      expect(deps.materializeAttachments).toHaveBeenCalledExactlyOnceWith({
        workspaceDir: workspace,
        attachments: [...meta.attachments, ...meta.answerAttachments],
      });
      // No answer is given, or none that names its gate: no file is the reply's.
      expect(deps.runTurn.mock.calls[0][0].references).toEqual(told('answer', 'answer'));
    });

    it('are named to the turn with what each came with: the intent, the answer it is given, an earlier answer', async () => {
      const deps = depsFor(withFiles());
      await nativeTurn(answerOf(GATE_TWO), deps);
      const [given] = deps.runTurn.mock.calls[0];
      expect(given.references).toEqual(told('answer', 'reply'));
      expect(given.turn).toStrictEqual({ kind: 'answer', reply: 'PostgreSQL' });

      // The other answer of the row, and a gate that holds none of its files.
      const other = depsFor(withFiles());
      await nativeTurn(answerOf(GATE_ONE), other);
      expect(other.runTurn.mock.calls[0][0].references).toEqual(told('reply', 'answer'));
      for (const gate of [GATE_OPEN, 'gate-unknown']) {
        const none = depsFor(withFiles());
        await nativeTurn(answerOf(gate), none);
        expect(none.runTurn.mock.calls[0][0].references).toEqual(told('answer', 'answer'));
      }
    });

    it.each([
      ['a row without any file', () => nativeMeta()],
      ['a row whose lists are empty', () => nativeMeta({ attachments: [], answerAttachments: [] })],
      [
        'a row that holds only what was uploaded and not sent',
        () => withFiles({ attachments: [], answerAttachments: undefined }),
      ],
    ])('are not fetched, and none is named, for %s', async (_name, meta) => {
      const deps = depsFor(meta());
      expect(await nativeTurn(answerOf(GATE_OPEN), deps)).toMatchObject({ ok: true });
      expect(deps.materializeAttachments).not.toHaveBeenCalled();
      expect(deps.runTurn.mock.calls[0][0].references).toEqual([]);
    });

    it('end the turn as a failed one when they cannot be fetched: no scope is entered and no CLI starts', async () => {
      const deps = depsFor(withFiles(), {
        materializeAttachments: vi.fn(async () => {
          throw new Error('The specified version does not exist.');
        }),
      });
      expect(await nativeTurn(answerOf(GATE_TWO), deps)).toEqual({
        ok: false,
        result: 'failed',
        reason: 'attachment_materialization_failed',
        detail: 'The specified version does not exist.',
      });
      expect(deps.enterScope).not.toHaveBeenCalled();
      expect(deps.runTurn).not.toHaveBeenCalled();
    });

    // The runtime sees the whole storage. A link that an earlier turn left
    // must not lead its writes into another workspace.
    it.each([
      ['.aidlc', (other) => symlink(other, join(workspace, '.aidlc'))],
      [
        '.aidlc/references',
        async (other) => {
          await mkdir(join(workspace, '.aidlc'));
          await symlink(join(other, 'references'), join(workspace, '.aidlc', 'references'));
        },
      ],
    ])(
      'end the turn as a failed one when %s is a link, and nothing is fetched',
      async (_name, plant) => {
        const other = join(root, 'spaces', 'p2', 'intents', 'i9', '.aidlc');
        await mkdir(join(other, 'references'), { recursive: true });
        await writeFile(join(other, 'references', 'theirs.txt'), 'theirs');
        await plant(other);
        const deps = depsFor(withFiles());
        expect(await nativeTurn(answerOf(GATE_TWO), deps)).toEqual({
          ok: false,
          result: 'failed',
          reason: 'native_workspace_invalid',
          detail: 'The place of the attachments is not a directory',
        });
        expect(deps.materializeAttachments).not.toHaveBeenCalled();
        expect(deps.enterScope).not.toHaveBeenCalled();
        expect(deps.runTurn).not.toHaveBeenCalled();
        expect(await readdir(join(other, 'references'))).toEqual(['theirs.txt']);
      },
    );

    it('make no directory where the workspace is not there, and end the turn as a failed one', async () => {
      await rm(workspace, { recursive: true });
      const deps = depsFor(withFiles());
      expect(await nativeTurn(answerOf(GATE_TWO), deps)).toEqual({
        ok: false,
        result: 'failed',
        reason: 'native_workspace_invalid',
        detail: 'The native workspace is not a directory',
      });
      expect(deps.materializeAttachments).not.toHaveBeenCalled();
      expect(deps.enterScope).not.toHaveBeenCalled();
      expect(deps.runTurn).not.toHaveBeenCalled();
      expect(await readdir(join(root, 'spaces', 'p1', 'intents'))).toEqual([]);
    });

    // The scope enters only a workspace that is a real directory of the
    // storage, and refuses a link in its place (sandbox/workspace-scope.js).
    // The files are placed before the scope is entered, by the runtime, which
    // sees the whole storage: a link there must not lead its writes into
    // another workspace either.
    it('are not placed through a link in the place of the workspace', async () => {
      const theirs = join(root, 'spaces', 'p1', 'intents', 'i9');
      const theirFiles = join(theirs, '.aidlc', 'references');
      await mkdir(theirFiles, { recursive: true });
      await writeFile(join(theirFiles, 'theirs.txt'), 'theirs');
      await rm(workspace, { recursive: true });
      await symlink(theirs, workspace);
      // The scope itself, on a directory that counts as the storage.
      vi.spyOn(mountTable, 'read').mockReturnValue(
        `521 579 0:51 / ${root} rw - nfs4 127.0.0.1:/ rw,vers=4.1,port=20362`,
      );
      const withRealScope = (meta, fetched) => {
        const { enterScope: _, ...deps } = depsFor(meta, {
          // The fetch itself, from a stand-in for the bucket.
          materializeAttachments: (args) =>
            materializeAttachments({
              ...args,
              bucket: 'artifacts',
              env: {},
              client: {
                send: async ({ input }) => {
                  fetched.push(input.Key);
                  return { Body: { transformToByteArray: async () => Buffer.from('ours') } };
                },
              },
            }),
        });
        return deps;
      };
      const refusedByTheScope = {
        ok: false,
        result: 'failed',
        reason: 'native_workspace_invalid',
        detail: 'The native workspace is not a directory',
      };
      try {
        // A turn of a row without files is refused, and nothing is written.
        expect(await nativeTurn(answerOf(GATE_TWO), withRealScope(nativeMeta(), []))).toEqual(
          refusedByTheScope,
        );
        // And so is one of a row with files, before any of them is fetched.
        const fetched = [];
        const deps = withRealScope(withFiles(), fetched);
        expect(await nativeTurn(answerOf(GATE_TWO), deps)).toEqual(refusedByTheScope);
        expect(deps.runTurn).not.toHaveBeenCalled();
        // The other workspace is as it was, and nothing was fetched for it.
        expect(await readdir(theirFiles)).toEqual(['theirs.txt']);
        expect(fetched).toEqual([]);
      } finally {
        await chmod(theirFiles, 0o755).catch(() => {});
      }
    });

    // What a turn refuses, it refuses before it fetches anything.
    it.each([
      [
        'a row of another intent',
        () => withFiles({ intentId: 'i2' }),
        {},
        {},
        'execution_not_found',
      ],
      [
        'a row of another space',
        () => withFiles({ projectId: 'p2' }),
        {},
        {},
        'execution_not_found',
      ],
      [
        'a platform execution',
        () => withFiles({ engine: 'platform' }),
        {},
        {},
        'native_execution_required',
      ],
      [
        'a run that is no longer the one on the row',
        () => withFiles({ orchestratorRunId: 'run-8' }),
        { orchestratorRunId: 'run-7' },
        {},
        'retired',
      ],
      [
        'a payload that names no turn that can run',
        () => withFiles(),
        { turn: { kind: 'finish' } },
        {},
        'native_turn_invalid',
      ],
      [
        'a workspace that prepare has not checked out',
        () => withFiles({ nativeWorkspace: undefined }),
        {},
        {},
        'native_workspace_not_prepared',
      ],
      [
        'a workspace without the install of its methodology',
        () => withFiles({ nativeInstall: undefined }),
        {},
        {},
        'native_workspace_not_prepared',
      ],
      [
        'a row without a repository',
        () => withFiles({ repos: [] }),
        {},
        {},
        'native_repository_required',
      ],
      [
        'a primary repository that is none of its own',
        () => withFiles({ primaryRepo: 'acme/other' }),
        {},
        {},
        'native_repository_required',
      ],
      [
        'a runtime without the workspace storage',
        () => withFiles(),
        {},
        { storageAvailable: async () => false },
        'native_storage_unavailable',
      ],
    ])('are not fetched for %s', async (_name, meta, payload, over, reason) => {
      const deps = depsFor(meta(), over);
      await refused({ ...answerOf(GATE_TWO), ...payload }, deps, { reason });
      expect(deps.materializeAttachments).not.toHaveBeenCalled();
      expect(deps.enterScope).not.toHaveBeenCalled();
    });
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

  // The loop brings the stage rows of the intent to what a turn reports: the
  // tree, null for one that cannot be shown, and no word for a turn that
  // leaves them as they are. The three are not the same to it.
  it.each([
    [
      'the stages a turn reports',
      {
        progress: {
          scope: null,
          phases: [
            {
              id: 'construction',
              name: 'Construction',
              stages: [
                { id: 'code-generation', state: 'running' },
                { id: 'build-and-test', state: 'pending' },
                { id: 'ci-pipeline', excluded: true },
              ],
            },
          ],
        },
      },
    ],
    ['that a turn has no stages to show', { progress: null }],
    ['no word of the stages for a turn that said none', {}],
  ])('sends through the callback, as the turn gave it, %s', async (_name, says) => {
    const answered = {
      ok: true,
      methodology: 'aidlc',
      result: 'continue',
      message: 'Code generation is under way.',
      begun: true,
      ...says,
    };
    const { sent, start: turnStart } = startWith({
      nativeTurn: vi.fn(async () => structuredClone(answered)),
    });
    await turnStart(payload);
    await flush();
    expect(sent).toStrictEqual([{ callbackId: 'cb-turn', result: answered }]);
    expect('progress' in sent[0].result).toBe('progress' in says);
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

  // Prepare has two names (shared/agent-command-registry.js), and one job
  // under both: whichever the loop asked under, it holds the workspace against
  // a turn, and a turn holds it against prepare. Through the dispatch of the
  // server, with the one handler it has for each of the two commands.
  it.each(['native-prepare-start', 'native-prepare-anew-start'])(
    'never runs beside prepare of the same execution, in either order: %s',
    async (prepareCommand) => {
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
      const handlers = {
        nativePrepareStart: createNativePrepareStart({
          ...transport,
          nativePrepare: prepare,
          completedJobs: new Map(),
        }),
        nativeTurnStart: createNativeTurnStart({
          ...transport,
          nativeTurn: turn,
          completedJobs: new Map(),
        }),
      };
      const dispatch = async (invocation) =>
        (await dispatchInvocation({ payload: invocation, handlers })).body;
      const preparePayload = { command: prepareCommand, ...ids, callbackId: 'cb-prepare' };

      // Prepare removes and clones: a turn does not start beside it.
      expect(await dispatch(preparePayload)).toMatchObject({
        ok: true,
        accepted: true,
        jobKey: 'i1:native-workspace',
      });
      expect(await dispatch(payload)).toMatchObject({
        ok: false,
        reason: 'native_workspace_busy',
        detail: 'i1:native-workspace is held by native-prepare',
      });
      expect(turn).not.toHaveBeenCalled();
      finishPrepare({ ok: true });
      await flush();

      // And prepare does not start beside a turn.
      expect(await dispatch(payload)).toMatchObject({ ok: true, accepted: true });
      expect(await dispatch({ ...preparePayload, callbackId: 'cb-prepare-2' })).toMatchObject({
        ok: false,
        reason: 'native_workspace_busy',
        detail: 'i1:native-workspace is held by native-turn',
      });
      expect(prepare).toHaveBeenCalledOnce();
      finishTurn({ ok: true, result: 'waiting', message: '' });
      await flush();

      // Another execution is not held up by either.
      expect(
        await dispatch({ ...payload, executionId: 'i2', intentId: 'i2', callbackId: 'cb-i2' }),
      ).toMatchObject({ ok: true, accepted: true });
      finishTurn({ ok: true, result: 'waiting', message: '' });
      await flush();
    },
  );
});
