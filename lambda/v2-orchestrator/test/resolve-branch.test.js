// The step that names the branch of a new execution (resolve-branch.js), on
// the PRODUCTION process store on DynamoDB Local: the write that records the
// name is conditional, and only DynamoDB can show that one name is kept. The
// classifier and the source control service are faked at the seam of the step.

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  BRANCH_RESOLUTION_VERSION,
  needsBranchResolution,
  resolveBranch,
} from '../resolve-branch.js';
import { createNativeStore } from './fixtures/native-world.js';
import { deleteUnusedIntentBranches } from '../../shared/intent-branch-cleanup.js';

const TITLE = 'Health endpoint';
const PROMPT = 'Add a health endpoint to the service';

describe('needsBranchResolution', () => {
  const meta = { branchResolutionVersion: BRANCH_RESOLUTION_VERSION, status: 'CREATED' };

  it('is met by a started execution that has the marker and no branch', () => {
    expect(needsBranchResolution(meta)).toBe(true);
    expect(needsBranchResolution({ ...meta, branch: null })).toBe(true);
  });

  it.each([
    ['a history from before the step', { status: 'CREATED' }],
    ['a marker of another version', { ...meta, branchResolutionVersion: 2 }],
    ['an execution that has a branch', { ...meta, branch: 'aidlc/old-name' }],
    ['an execution that is running', { ...meta, status: 'RUNNING' }],
    ['an execution that failed', { ...meta, status: 'FAILED' }],
    ['no start data', undefined],
  ])('is not met by %s', (_name, value) => {
    expect(needsBranchResolution(value)).toBe(false);
  });
});

describe.skipIf(!process.env.DYNAMODB_LOCAL_ENDPOINT)('resolveBranch', () => {
  let store;
  let destroy;

  beforeAll(async () => {
    ({ store, destroy } = await createNativeStore());
  }, 60_000);

  afterAll(async () => {
    await destroy?.();
  });

  // A project of its own per test: the names of other tests are not in it.
  // An execution is created without a branch; a new name is recorded with its
  // naming rule afterwards, as the step does it.
  const seed = async ({ branchNaming, ...over } = {}) => {
    const executionId = over.executionId ?? randomUUID();
    const row = {
      executionId,
      intentId: executionId,
      projectId: `p-${randomUUID()}`,
      status: 'CREATED',
      title: TITLE,
      prompt: PROMPT,
      scope: 'feature',
      startedAt: '2026-12-04T10:00:00.000Z',
      startedBy: 'u-owner',
      repos: ['owner/repo'],
      baseBranch: 'main',
      gitProvider: 'github',
      ...over,
    };
    await store.createExecution(branchNaming ? { ...row, branch: null } : row);
    if (branchNaming) {
      await store.updateExecution({
        executionId,
        branch: row.branch,
        branchNaming,
        ifNoBranch: true,
      });
      row.branchNaming = branchNaming;
    }
    return { ...row, shortId: executionId.replace(/-/g, '').slice(0, 8) };
  };
  const rowOf = (executionId) => store.getExecution(executionId, { consistentRead: true });

  const answers = (type, extra = {}) => vi.fn(async () => ({ ok: true, type, ...extra }));
  const noBranchAnywhere = () => vi.fn(async () => null);
  const logOf = () => ({ info: vi.fn(), warn: vi.fn() });
  const resolve = (meta, over = {}) => {
    const logger = over.logger ?? logOf();
    return resolveBranch({
      meta,
      store,
      classify: answers('feat'),
      sourceControlOperation: noBranchAnywhere(),
      logger,
      ...over,
    }).then((result) => ({ result, logger }));
  };
  const typeChoice = (logger) =>
    logger.info.mock.calls.filter(([message]) => message === 'branch type chosen');

  describe('the type', () => {
    it.each(['feat', 'fix', 'chore', 'hotfix'])(
      'records the name of the classified type %s with the naming rule',
      async (type) => {
        const meta = await seed();
        const { result, logger } = await resolve(meta, {
          classify: answers(type, { inputCut: false }),
        });
        expect(result).toEqual({ branch: `${type}/aidlc-health-endpoint`, branchNaming: 2 });
        expect(await rowOf(meta.executionId)).toMatchObject(result);
        expect(typeChoice(logger)).toEqual([
          [
            'branch type chosen',
            {
              executionId: meta.executionId,
              way: 'classified',
              type,
              inputCut: false,
              recorded: true,
            },
          ],
        ]);
      },
    );

    it('accepts an answer with whitespace around the type', async () => {
      const meta = await seed();
      const { result } = await resolve(meta, { classify: answers('  fix\n') });
      expect(result.branch).toBe('fix/aidlc-health-endpoint');
    });

    it('sends the classifier the intent and only the reference of each attachment', async () => {
      const attachment = {
        attachmentId: 'a1',
        filename: 'notes.md',
        mimeType: 'text/markdown',
        size: 12,
        s3Key: 'intent-attachments/committed/x/a1.md',
        s3VersionId: 'v1',
        uploadedBy: 'u-owner',
        uploadedByName: 'Olga Owner',
        uploadedAt: '2026-12-04T09:00:00.000Z',
      };
      const meta = await seed({ scope: 'bugfix', attachments: [attachment] });
      const classify = answers('fix');
      await resolve(meta, { classify });
      expect(classify).toHaveBeenCalledTimes(1);
      const [request, options] = classify.mock.calls[0];
      expect(request).toEqual({
        action: 'classify-branch-type',
        executionId: meta.executionId,
        intentId: meta.executionId,
        title: TITLE,
        description: PROMPT,
        scope: 'bugfix',
        attachments: [
          {
            s3Key: attachment.s3Key,
            s3VersionId: 'v1',
            filename: 'notes.md',
            mimeType: 'text/markdown',
            size: 12,
          },
        ],
      });
      expect(options.signal).toBeInstanceOf(AbortSignal);
    });

    it.each([
      [
        'the base scope of a composed selection',
        { scope: 'my-label', policyScope: 'bugfix' },
        'bugfix',
      ],
      ['no scope for a composed selection without a base', { scope: 'bugfix' }, null],
    ])('sends %s', async (_name, selection, scope) => {
      const meta = await seed({ ...selection, composedGrid: { stages: [] } });
      const classify = answers('feat');
      await resolve(meta, { classify });
      expect(classify.mock.calls[0][0].scope).toBe(scope);
    });

    it('classifies a native intent without a scope', async () => {
      const meta = await seed({ engine: 'native', scope: null });
      const classify = answers('chore');
      const { result } = await resolve(meta, { classify });
      expect(classify.mock.calls[0][0]).toMatchObject({ scope: null, attachments: [] });
      expect(result.branch).toBe('chore/aidlc-health-endpoint');
    });
  });

  describe('the fallback', () => {
    const failing = (reason) =>
      vi.fn(async () => {
        throw Object.assign(new Error('classifier'), reason ? { reason } : {});
      });

    it.each([
      ['no classifier is configured', undefined, 'unavailable'],
      ['the classifier cannot be invoked', failing(), 'unavailable'],
      ['the classifier says it is not configured', failing('unavailable'), 'unavailable'],
      ['the classifier function failed', failing('failed'), 'failed'],
      [
        'the model call was refused',
        vi.fn(async () => ({ ok: false, reason: 'denied', inputCut: false })),
        'denied',
      ],
      [
        'the model did not serve the call',
        vi.fn(async () => ({ ok: false, reason: 'unavailable', inputCut: false })),
        'unavailable',
      ],
      [
        'the model interface rejected the input',
        vi.fn(async () => ({ ok: false, reason: 'rejected', inputCut: true })),
        'rejected',
      ],
      [
        'the classifier gives an unknown reason',
        vi.fn(async () => ({ ok: false, reason: 'odd' })),
        'failed',
      ],
      [
        'the classifier reports a limit only the step counts',
        vi.fn(async () => ({ ok: false, reason: 'timeout' })),
        'failed',
      ],
      ['the answer is no type', answers('feature'), 'rejected'],
      ['the answer is a sentence', answers('The type is fix'), 'rejected'],
      ['the answer is empty', vi.fn(async () => null), 'failed'],
    ])('takes the type of the scope when %s (%s)', async (_name, classify, fallbackReason) => {
      const meta = await seed({ scope: 'bugfix' });
      const { result, logger } = await resolve(meta, { classify });
      expect(result).toEqual({ branch: 'fix/aidlc-health-endpoint', branchNaming: 2 });
      const [[, entry]] = typeChoice(logger);
      expect(entry).toMatchObject({
        executionId: meta.executionId,
        way: 'fallback-scope',
        type: 'fix',
        fallbackReason,
        recorded: true,
      });
    });

    it.each([
      ['security-patch', 'hotfix', 'fallback-scope'],
      ['refactor', 'chore', 'fallback-scope'],
      ['infra', 'chore', 'fallback-scope'],
      ['feature', 'feat', 'fallback-default'],
      [null, 'feat', 'fallback-default'],
    ])('maps the scope %j to %s (%s)', async (scope, type, way) => {
      const meta = await seed({ scope });
      const { result, logger } = await resolve(meta, { classify: undefined });
      expect(result.branch).toBe(`${type}/aidlc-health-endpoint`);
      expect(typeChoice(logger)[0][1]).toMatchObject({ way, type, fallbackReason: 'unavailable' });
    });

    it('falls back to feat for a native intent', async () => {
      const meta = await seed({ engine: 'native', scope: null });
      const { result, logger } = await resolve(meta, { classify: failing() });
      expect(result.branch).toBe('feat/aidlc-health-endpoint');
      expect(typeChoice(logger)[0][1]).toMatchObject({ way: 'fallback-default', type: 'feat' });
    });

    it('gives up at its limit and discards the late answer', async () => {
      const meta = await seed({ scope: 'bugfix' });
      let answer;
      const late = new Promise((done) => {
        answer = done;
      });
      const classify = vi.fn(() => late);
      const { result, logger } = await resolve(meta, { classify, limits: { classifyMs: 20 } });
      expect(classify.mock.calls[0][1].signal.aborted).toBe(true);
      answer({ ok: true, type: 'hotfix' });
      await late;
      expect(result.branch).toBe('fix/aidlc-health-endpoint');
      expect((await rowOf(meta.executionId)).branch).toBe('fix/aidlc-health-endpoint');
      expect(typeChoice(logger)[0][1]).toEqual({
        executionId: meta.executionId,
        way: 'fallback-scope',
        type: 'fix',
        fallbackReason: 'timeout',
        recorded: true,
      });
    });

    it('says whether the input was cut only when the classifier answered', async () => {
      const cut = await seed();
      const answered = await resolve(cut, { classify: answers('feat', { inputCut: true }) });
      expect(typeChoice(answered.logger)[0][1]).toMatchObject({ inputCut: true });
      const silent = await seed();
      const unanswered = await resolve(silent, { classify: undefined });
      expect(typeChoice(unanswered.logger)[0][1]).not.toHaveProperty('inputCut');
    });
  });

  describe('the log entry', () => {
    it('holds no title, description, file name or file content', async () => {
      const meta = await seed({
        title: 'Zebra crossing',
        prompt: 'Paint the quagga stripes',
        attachments: [
          {
            attachmentId: 'a1',
            filename: 'okapi.md',
            mimeType: 'text/markdown',
            size: 3,
            s3Key: 'intent-attachments/committed/x/a1.md',
            s3VersionId: 'v1',
          },
        ],
      });
      const logger = logOf();
      await resolve(meta, {
        logger,
        classify: answers('feat', { inputCut: true }),
        // The lookup fails, so the warning of the lookup is written as well.
        sourceControlOperation: vi.fn(async () => {
          throw Object.assign(new Error('Zebra crossing'), {
            code: 'SOURCE_CONTROL_OPERATION_FAILED',
          });
        }),
      });
      const written = JSON.stringify([...logger.info.mock.calls, ...logger.warn.mock.calls]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      for (const text of ['Zebra', 'zebra', 'quagga', 'okapi']) expect(written).not.toContain(text);
      expect(Object.keys(typeChoice(logger)[0][1]).toSorted()).toEqual([
        'executionId',
        'inputCut',
        'recorded',
        'type',
        'way',
      ]);
    });
  });

  describe('a name that is taken', () => {
    it('gets the short id when another execution of the space recorded it', async () => {
      const other = await seed({ branch: 'feat/aidlc-health-endpoint', branchNaming: 2 });
      const meta = await seed({ projectId: other.projectId });
      const sourceControlOperation = noBranchAnywhere();
      const { result } = await resolve(meta, { sourceControlOperation });
      expect(result).toEqual({
        branch: `feat/aidlc-health-endpoint-${meta.shortId}`,
        branchNaming: 2,
      });
      // Taken by the record: no repository is asked, and the new name is not checked again.
      expect(sourceControlOperation).not.toHaveBeenCalled();
    });

    it('gets the short id when a recorded branch would be one of its unit branches', async () => {
      const other = await seed({ branch: 'feat/aidlc-health-endpoint-s1-unit-api' });
      const meta = await seed({ projectId: other.projectId });
      const { result } = await resolve(meta);
      expect(result.branch).toBe(`feat/aidlc-health-endpoint-${meta.shortId}`);
    });

    it('gives two intents with one title different names', async () => {
      const first = await seed();
      const second = await seed({ projectId: first.projectId });
      const one = await resolve(first);
      const two = await resolve(second);
      expect(one.result.branch).toBe('feat/aidlc-health-endpoint');
      expect(two.result.branch).toBe(`feat/aidlc-health-endpoint-${second.shortId}`);
    });

    it('stays free beside the same name of another type, of another space, and of an old-rule intent', async () => {
      const other = await seed({ branch: 'fix/aidlc-health-endpoint', branchNaming: 2 });
      await seed({ projectId: other.projectId, branch: 'aidlc/health-endpoint' });
      await seed({ branch: 'feat/aidlc-health-endpoint', branchNaming: 2 });
      const meta = await seed({ projectId: other.projectId });
      const { result } = await resolve(meta);
      expect(result.branch).toBe('feat/aidlc-health-endpoint');
    });

    it('fails when the executions of the space cannot be listed, and records nothing', async () => {
      const meta = await seed();
      const listing = {
        ...store,
        listProjectExecutions: vi.fn(async () => {
          throw Object.assign(new Error('throttled'), {
            name: 'ProvisionedThroughputExceededException',
          });
        }),
      };
      const logger = logOf();
      await expect(resolve(meta, { store: listing, logger })).rejects.toThrow('throttled');
      expect(listing.listProjectExecutions).toHaveBeenCalledWith({
        projectId: meta.projectId,
        limit: 1000,
      });
      expect((await rowOf(meta.executionId)).branch).toBeNull();
      expect(typeChoice(logger)).toEqual([]);
    });

    it('asks every repository of the intent, each with its provider, under one limit', async () => {
      const meta = await seed({
        repos: ['owner/repo', 'group/project'],
        gitProvider: 'github',
        repoProviders: { 'group/project': 'gitlab' },
      });
      const sourceControlOperation = noBranchAnywhere();
      const { result } = await resolve(meta, { sourceControlOperation });
      expect(result.branch).toBe('feat/aidlc-health-endpoint');
      const calls = sourceControlOperation.mock.calls.map(([call]) => call);
      expect(calls.map(({ signal: _signal, ...call }) => call)).toEqual([
        {
          projectId: meta.projectId,
          provider: 'github',
          repo: 'owner/repo',
          operation: 'branch-head',
          args: { branch: 'feat/aidlc-health-endpoint' },
        },
        {
          projectId: meta.projectId,
          provider: 'gitlab',
          repo: 'group/project',
          operation: 'branch-head',
          args: { branch: 'feat/aidlc-health-endpoint' },
        },
      ]);
      expect(calls[0].signal).toBeInstanceOf(AbortSignal);
      expect(calls[1].signal).toBe(calls[0].signal);
    });

    it('gets the short id when the branch exists in one repository of the intent', async () => {
      const meta = await seed({ repos: ['owner/repo', 'owner/other'] });
      const sourceControlOperation = vi.fn(async ({ repo }) =>
        repo === 'owner/other' ? 'a'.repeat(40) : null,
      );
      const { result } = await resolve(meta, { sourceControlOperation });
      expect(result.branch).toBe(`feat/aidlc-health-endpoint-${meta.shortId}`);
      // The name with the short id is not looked up.
      expect(sourceControlOperation).toHaveBeenCalledTimes(2);
    });

    it('gets the short id when a lookup fails', async () => {
      const meta = await seed({ repos: ['owner/repo', 'owner/other'] });
      const sourceControlOperation = vi.fn(async ({ repo }) => {
        if (repo === 'owner/repo') return null;
        throw Object.assign(new Error('refused'), { code: 'SOURCE_CONTROL_OPERATION_FAILED' });
      });
      const { result, logger } = await resolve(meta, { sourceControlOperation });
      expect(result.branch).toBe(`feat/aidlc-health-endpoint-${meta.shortId}`);
      expect(logger.warn).toHaveBeenCalledWith(expect.any(String), {
        code: 'SOURCE_CONTROL_OPERATION_FAILED',
        timedOut: false,
      });
    });

    it('gets the short id when a lookup has no answer within the limit', async () => {
      const meta = await seed();
      const sourceControlOperation = vi.fn(() => new Promise(() => {}));
      const { result, logger } = await resolve(meta, {
        sourceControlOperation,
        limits: { lookupMs: 20 },
      });
      expect(result.branch).toBe(`feat/aidlc-health-endpoint-${meta.shortId}`);
      expect(logger.warn).toHaveBeenCalledWith(expect.any(String), {
        code: null,
        timedOut: true,
      });
    });

    it('asks no repository for an intent that has none', async () => {
      const meta = await seed({ repos: [] });
      const sourceControlOperation = noBranchAnywhere();
      const { result } = await resolve(meta, { sourceControlOperation });
      expect(result.branch).toBe('feat/aidlc-health-endpoint');
      expect(sourceControlOperation).not.toHaveBeenCalled();
    });
  });

  describe('the name', () => {
    it.each([
      ['the title', { title: 'Add login', prompt: 'Other text' }, 'add-login'],
      [
        'the description when the title gives no slug',
        { title: '!!!', prompt: 'Described here' },
        'described-here',
      ],
      [
        'a title that looks like a unit branch, repaired',
        { title: 'Add login s1 unit api' },
        'add-login-s1unit-api',
      ],
    ])('is built from %s', async (_name, text, slug) => {
      const meta = await seed({ prompt: null, ...text });
      const { result } = await resolve(meta);
      expect(result.branch).toBe(`feat/aidlc-${slug}`);
    });

    it('is the short id for an intent without a usable title or description', async () => {
      const meta = await seed({ title: '日本語', prompt: null });
      const { result } = await resolve(meta);
      expect(result.branch).toBe(`feat/aidlc-${meta.shortId}`);
    });

    it('fails the step when the name does not pass its check, and records nothing', async () => {
      const meta = await seed({ executionId: `UPPER-${randomUUID()}`, title: '', prompt: null });
      await expect(resolve(meta)).rejects.toThrow('Generated branch name failed its check');
      expect((await rowOf(meta.executionId)).branch).toBeNull();
    });
  });

  describe('the record', () => {
    it.each([
      [
        'an old name, which has no naming rule',
        { branch: 'aidlc/old-name' },
        { branch: 'aidlc/old-name' },
      ],
      [
        'a new name with its naming rule',
        { branch: 'fix/aidlc-earlier', branchNaming: 2 },
        { branch: 'fix/aidlc-earlier', branchNaming: 2 },
      ],
    ])('returns %s without choosing again', async (_name, recorded, expected) => {
      const meta = await seed(recorded);
      const classify = answers('feat');
      const sourceControlOperation = noBranchAnywhere();
      const writing = { ...store, updateExecution: vi.fn(store.updateExecution) };
      const { result, logger } = await resolve(meta, {
        store: writing,
        classify,
        sourceControlOperation,
      });
      expect(result).toEqual(expected);
      expect(classify).not.toHaveBeenCalled();
      expect(sourceControlOperation).not.toHaveBeenCalled();
      expect(writing.updateExecution).not.toHaveBeenCalled();
      expect(typeChoice(logger)).toEqual([]);
    });

    it('reads the record, not the start data of the run', async () => {
      const meta = await seed({ branch: 'chore/aidlc-on-the-record', branchNaming: 2 });
      const { result } = await resolve({ ...meta, branch: null, branchNaming: undefined });
      expect(result).toEqual({ branch: 'chore/aidlc-on-the-record', branchNaming: 2 });
    });

    it('writes the name and the naming rule once, on the condition that none is recorded', async () => {
      const meta = await seed();
      const writing = { ...store, updateExecution: vi.fn(store.updateExecution) };
      await resolve(meta, { store: writing });
      expect(writing.updateExecution.mock.calls).toEqual([
        [
          {
            executionId: meta.executionId,
            branch: 'feat/aidlc-health-endpoint',
            branchNaming: 2,
            ifNoBranch: true,
          },
        ],
      ]);
    });

    it('uses the name another run of the execution recorded first, and discards its own', async () => {
      const meta = await seed();
      // The other run records its name while this one waits for the classifier.
      const classify = vi.fn(async () => {
        await store.updateExecution({
          executionId: meta.executionId,
          branch: 'hotfix/aidlc-health-endpoint',
          branchNaming: 2,
          ifNoBranch: true,
        });
        return { ok: true, type: 'chore', inputCut: false };
      });
      const { result, logger } = await resolve(meta, { classify });
      expect(result).toEqual({ branch: 'hotfix/aidlc-health-endpoint', branchNaming: 2 });
      expect(await rowOf(meta.executionId)).toMatchObject(result);
      expect(typeChoice(logger)[0][1]).toEqual({
        executionId: meta.executionId,
        way: 'classified',
        type: 'chore',
        inputCut: false,
        recorded: false,
      });
    });

    it('keeps one name when two runs of one execution resolve at once', async () => {
      const meta = await seed();
      const [fix, chore] = await Promise.all([
        resolve(meta, { classify: answers('fix') }),
        resolve(meta, { classify: answers('chore') }),
      ]);
      const recorded = (await rowOf(meta.executionId)).branch;
      expect(['fix/aidlc-health-endpoint', 'chore/aidlc-health-endpoint']).toContain(recorded);
      expect(fix.result).toEqual({ branch: recorded, branchNaming: 2 });
      expect(chore.result).toEqual({ branch: recorded, branchNaming: 2 });
      const owners = [fix, chore].map(({ logger }) => typeChoice(logger)[0][1].recorded);
      expect(owners.toSorted()).toEqual([false, true]);
    });

    it('fails when the write fails, so that the run does not go on with an unrecorded name', async () => {
      const meta = await seed();
      const failing = {
        ...store,
        updateExecution: vi.fn(async () => {
          throw Object.assign(new Error('throttled'), {
            name: 'ProvisionedThroughputExceededException',
          });
        }),
      };
      const logger = logOf();
      await expect(resolve(meta, { store: failing, logger })).rejects.toThrow('throttled');
      expect((await rowOf(meta.executionId)).branch).toBeNull();
      expect(typeChoice(logger)).toEqual([]);
    });

    it('fails when the write is refused and still no branch is recorded', async () => {
      const meta = await seed();
      // The intent is deleted while the step classifies.
      const classify = vi.fn(async () => {
        await store.deleteExecution?.(meta.executionId);
        return { ok: true, type: 'feat' };
      });
      const refusing = {
        ...store,
        updateExecution: vi.fn(async () => {
          throw Object.assign(new Error('The conditional request failed'), {
            name: 'ConditionalCheckFailedException',
          });
        }),
      };
      await expect(resolve(meta, { store: refusing, classify })).rejects.toMatchObject({
        name: 'ConditionalCheckFailedException',
      });
    });

    it('fails for an execution that does not exist, before it asks anything', async () => {
      const classify = answers('feat');
      await expect(
        resolve({ executionId: `missing-${randomUUID()}`, projectId: 'p1' }, { classify }),
      ).rejects.toThrow('was not found');
      expect(classify).not.toHaveBeenCalled();
    });

    it('records the name of an execution that was cancelled while the step ran', async () => {
      const meta = await seed();
      const classify = vi.fn(async () => {
        await store.updateExecution({
          executionId: meta.executionId,
          projectId: meta.projectId,
          status: 'CANCELLED',
          fromStatus: 'CREATED',
          startedAt: meta.startedAt,
          completedAt: '2026-12-04T10:01:00.000Z',
        });
        return { ok: true, type: 'feat' };
      });
      const { result } = await resolve(meta, { classify });
      expect(await rowOf(meta.executionId)).toMatchObject({ status: 'CANCELLED', ...result });
    });
  });

  // The cleanup reads the naming rule from the record its claim returns, and
  // sends it to the source control service with the branch.
  describe('the cleanup of the execution', () => {
    const endAndClaim = async (meta) => {
      await store.updateExecution({
        executionId: meta.executionId,
        status: 'FAILED',
        orchestratorRunId: 'run-1',
      });
      return store.claimBranchCleanup({
        executionId: meta.executionId,
        projectId: meta.projectId,
        runId: 'run-1',
        statuses: ['FAILED', 'CANCELLED'],
        leaseMs: 600_000,
      });
    };
    const requestOf = async (claimed) => {
      const operation = vi.fn(async () => ({ deleted: [], kept: [] }));
      await deleteUnusedIntentBranches({ meta: claimed, operation });
      return operation.mock.calls.map(([request]) => request.args);
    };

    it('sends the rule the step recorded with the name', async () => {
      const meta = await seed();
      const { result } = await resolve(meta);
      const claimed = await endAndClaim(meta);
      expect(claimed).toMatchObject({ branch: result.branch, branchNaming: 2 });
      expect(await requestOf(claimed)).toEqual([
        { branch: 'feat/aidlc-health-endpoint', baseBranch: 'main', branchNaming: 2 },
      ]);
    });

    it('sends no rule for an execution whose name was recorded before the rule', async () => {
      const meta = await seed({ branch: 'aidlc/old-name' });
      const claimed = await endAndClaim(meta);
      expect(claimed.branch).toBe('aidlc/old-name');
      expect(claimed).not.toHaveProperty('branchNaming');
      expect(await requestOf(claimed)).toEqual([{ branch: 'aidlc/old-name', baseBranch: 'main' }]);
    });

    it('sends nothing for an execution that ended before its branch was named', async () => {
      const meta = await seed();
      const claimed = await endAndClaim(meta);
      expect(claimed.branch ?? null).toBeNull();
      expect(await requestOf(claimed)).toEqual([]);
    });
  });
});
