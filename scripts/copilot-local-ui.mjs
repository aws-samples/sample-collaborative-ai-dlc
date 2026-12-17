#!/usr/bin/env node

import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import gremlin from 'gremlin';
import { createProcessStore } from '../lambda/shared/v2-process-store.js';
import { createGraphWriter } from '../lambda/shared/mcp/graph-writer.js';
import { createRunHistory } from './local-copilot/history.mjs';
import { accessMatches, prepareLocalAccess } from './local-copilot/access.mjs';
import {
  collectTaskDiff,
  hash,
  normalizeTask,
  planFiles,
  prepareTaskWorktree,
  runTaskChecks,
  writeJson,
} from './local-copilot/workspace.mjs';
import {
  checkCopilotVersion,
  prepareLocalRun,
  runWorker,
  startLocalStores,
} from './copilot-agent-e2e.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const frontend = path.join(root, 'frontend');
const API = '/__local-copilot/';
const ACTIVE = new Set([
  'starting',
  'running',
  'waiting',
  'resuming',
  'checking',
  'review',
  'interrupted',
  'stopping',
]);

const refusal = (status, message) => Object.assign(new Error(message), { status });
const emptyRecords = () => ({ outputs: [], artifacts: [], gate: null, stageState: null });
const fence = (text, language = '') => {
  let width = 3;
  for (const match of text.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1);
  const delimiter = '`'.repeat(width);
  return `${delimiter}${language}\n${text}\n${delimiter}`;
};

export const sampleGate = (row, option = 'Proceed') => {
  if (!row) return null;
  const questions = typeof row.questions === 'string' ? JSON.parse(row.questions) : row.questions;
  if (
    !Array.isArray(questions) ||
    questions.length !== 1 ||
    typeof questions[0]?.text !== 'string' ||
    questions[0].type !== 'single' ||
    questions[0].options?.length !== 1 ||
    questions[0].options[0]?.label !== option
  ) {
    throw new Error(
      'The sample emitted an unexpected question. Stop this run and inspect its logs.',
    );
  }
  return { id: row.humanTaskId, text: questions[0].text, option };
};

const localReader = (env) => {
  const ddb = new DynamoDBClient({
    endpoint: env.DYNAMODB_LOCAL_ENDPOINT,
    region: 'us-east-1',
    credentials: { accessKeyId: 'localinert', secretAccessKey: 'localinert' },
  });
  const store = createProcessStore({
    ddb: DynamoDBDocumentClient.from(ddb),
    tableName: 'aidlc-local-e2e',
  });
  const connection = new gremlin.driver.DriverRemoteConnection(
    `ws://127.0.0.1:${env.GREMLIN_PORT}/gremlin`,
    { pingEnabled: false },
  );
  const g = gremlin.process.AnonymousTraversalSource.traversal().withRemote(connection);
  const admin = new gremlin.driver.Client(`ws://127.0.0.1:${env.GREMLIN_PORT}/gremlin`);
  const checkpoint = () =>
    admin.submit(
      "graph.io(org.apache.tinkerpop.gremlin.structure.io.IoCore.graphson()).writeGraph('/data/graph.graphson')",
    );
  return {
    checkpoint,
    async read(run) {
      if (run.archived) return run.snapshot;
      if (!run.ids) return emptyRecords();
      const records = await store.getExecutionRecords(run.ids.executionId, {
        consistentRead: true,
      });
      const artifacts = await g
        .V()
        .has('Intent', 'id', run.ids.intentId)
        .out('CONTAINS')
        .hasLabel('Artifact')
        .limit(20)
        .valueMap('id', 'title', 'content', 'artifact_type', 'created_at')
        .toList();
      const pending = records.humanTasks.find((row) => row.status === 'pending');
      return {
        stageState: records.stages[0]?.state ?? null,
        gate: sampleGate(
          pending,
          run.localTask
            ? pending?.humanTaskId === `review-${run.id}`
              ? 'Keep worktree'
              : 'Approve plan'
            : 'Proceed',
        ),
        outputs: records.outputs.map((row) => ({
          seq: row.seq,
          stageInstanceId: row.stageInstanceId,
          kind: row.kind,
          content: row.content,
          timestamp: row.timestamp,
          ...(row.display ? { display: row.display } : {}),
        })),
        artifacts: artifacts.map((row) => ({
          ...Object.fromEntries(
            ['id', 'title', 'content'].map((key) => [key, String(row.get(key)?.[0] ?? '')]),
          ),
          artifactType: row.get('artifact_type')?.[0] ?? null,
          createdAt: row.get('created_at')?.[0] ?? null,
        })),
      };
    },
    async approvePlan(run) {
      const records = await this.read(run);
      const plan = records.artifacts.find((item) => item.id === run.ids.planId);
      if (!plan) throw refusal(409, 'The agent has not saved a plan to approve.');
      const manifest = JSON.parse(await readFile(run.localTask.taskFile, 'utf8'));
      const approvedFiles = planFiles(plan.content);
      await writeJson(run.localTask.taskFile, {
        ...manifest,
        approvedFiles,
        planHash: hash(plan.content),
        writeEnabled: true,
      });
    },
    async lock(run) {
      if (!run.localTask) return;
      const manifest = JSON.parse(await readFile(run.localTask.taskFile, 'utf8'));
      await writeJson(run.localTask.taskFile, { ...manifest, writeEnabled: false });
    },
    async review(run) {
      await this.lock(run);
      const manifest = JSON.parse(await readFile(run.localTask.taskFile, 'utf8'));
      const plan = (await this.read(run)).artifacts.find((item) => item.id === run.ids.planId);
      if (!plan || hash(plan.content) !== manifest.planHash)
        throw new Error(
          'The approved plan changed during implementation; inspect the retained worktree.',
        );
      const changes = await collectTaskDiff(manifest);
      const checks = await runTaskChecks(manifest, run.abort.signal);
      const records = await store.getExecutionRecords(run.ids.executionId);
      const writer = createGraphWriter({
        g,
        scope: {
          ...run.ids,
          stageInstanceId: records.stages[0]?.stageInstanceId,
          systemWriter: true,
        },
      });
      await writer.createArtifact({
        id: `diff-${run.id}`,
        artifactType: 'code-diff',
        title: 'Working-tree diff',
        content: changes.diff ? fence(changes.diff, 'diff') : 'No source changes were produced.',
      });
      await writer.createArtifact({
        id: `checks-${run.id}`,
        artifactType: 'test-results',
        title: 'Engine-run checks',
        content: `Status: **${checks.status}**\n\n${fence(checks.output, 'text')}`,
      });
      await store.createHumanTask({
        executionId: run.ids.executionId,
        humanTaskId: `review-${run.id}`,
        kind: 'question',
        stageInstanceId: records.stages[0]?.stageInstanceId,
        questions: JSON.stringify([
          {
            text: `Review the diff and checks (${checks.status}). Keep this isolated worktree? This does not merge, commit, or push.`,
            type: 'single',
            options: [{ label: 'Keep worktree' }],
          },
        ]),
      });
      await store.updateExecution({
        executionId: run.ids.executionId,
        status: 'WAITING',
        pendingHumanTaskId: `review-${run.id}`,
      });
      return { ...changes, diffHash: hash(changes.diff), checks };
    },
    async acceptReview(run, humanTaskId) {
      const manifest = JSON.parse(await readFile(run.localTask.taskFile, 'utf8'));
      if (hash((await collectTaskDiff(manifest)).diff) !== run.review.diffHash)
        throw refusal(409, 'The worktree changed after review. Inspect it before keeping changes.');
      const answered = await store.answerHumanTask({
        executionId: run.ids.executionId,
        humanTaskId,
        status: 'approved',
        answer: 'Keep worktree',
        answeredBy: 'local-browser',
        answeredByName: 'Local browser user',
      });
      if (!answered) throw refusal(409, 'This review was already answered.');
      await store.updateExecution({
        executionId: run.ids.executionId,
        status: 'SUCCEEDED',
        pendingHumanTaskId: null,
      });
    },
    async cancel(run) {
      if (run.ids && (await store.getExecution(run.ids.executionId, { consistentRead: true }))) {
        await store.updateExecution({
          executionId: run.ids.executionId,
          status: 'CANCELLED',
          pendingHumanTaskId: null,
        });
      }
    },
    async close() {
      ddb.destroy();
      await connection.close();
      await admin.close();
    },
  };
};

export const createLocalController = ({
  version,
  prepare,
  worker = runWorker,
  reader,
  initialRuns = [],
  preserveParked = false,
  save = (run, state) =>
    writeFile(path.join(run.runDir, 'ui-state.json'), `${JSON.stringify(state, null, 2)}\n`, {
      mode: 0o600,
    }),
  log = (error) => console.error('Local Copilot run failed:', error),
}) => {
  const runs = new Map(initialRuns.map((run) => [run.id, run]));
  let current =
    initialRuns.find((run) => !run.archived && ACTIVE.has(run.phase)) ?? initialRuns[0] ?? null;
  let starting = false;
  let closed = false;
  const state = async (run = current) => {
    const records = run ? await reader.read(run) : emptyRecords();
    return {
      ...records,
      version,
      phase: run?.phase ?? 'idle',
      runId: run?.id ?? null,
      startedAt: run?.startedAt ?? null,
      error: run?.error ?? null,
      answer: run?.answer ?? null,
      verification: run?.results.verify ?? null,
      localTask: run?.localTask
        ? {
            title: run.localTask.title,
            prompt: run.localTask.prompt,
            repository: run.localTask.repository,
            workspaceDir: run.localTask.workspaceDir,
            baseSha: run.localTask.baseSha,
            checks: run.localTask.checks,
            useCommittedHead: run.localTask.useCommittedHead ?? false,
          }
        : null,
      review: run?.review
        ? { checks: run.review.checks, workspaceDir: run.review.workspaceDir }
        : null,
      archived: run?.archived ?? false,
      history: [...runs.values()]
        .toSorted((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
        .map((item) => ({
          id: item.id,
          title: item.localTask?.title ?? 'Local sample',
          phase: item.phase,
          startedAt: item.startedAt,
          archived: item.archived ?? false,
        })),
    };
  };
  const persist = async (run) => {
    await reader.checkpoint?.();
    await save(run, await state(run));
  };
  const execute = (run, operation) => {
    run.task = (async () => {
      try {
        await operation();
        if (!run.abort.signal.aborted) await persist(run);
      } catch (error) {
        if (run.abort.signal.aborted) return;
        run.phase = 'failed';
        run.error = error.message;
        log(error);
        try {
          await save(run, await state(run));
        } catch (saveError) {
          log(saveError);
        }
      } finally {
        try {
          await reader.lock?.(run);
        } catch (error) {
          run.phase = 'failed';
          run.error = error.message;
          log(error);
        }
      }
    })();
  };
  const action = async (run, name, input) => {
    if (run.abort.signal.aborted) throw new Error('Run stopped');
    const result = await worker({
      action: name,
      env: run.env,
      runDir: run.runDir,
      signal: run.abort.signal,
      input,
    });
    run.results[name] = result;
    return result;
  };
  const requireRun = (id) => {
    if (!current || current.id !== id)
      throw refusal(409, 'This is not the current run. Refresh the page.');
    return current;
  };
  return {
    state,
    async start(input = {}) {
      if (closed) throw refusal(503, 'The local server is shutting down.');
      if (starting || [...runs.values()].some((run) => !run.archived && ACTIVE.has(run.phase)))
        throw refusal(409, 'A sample is already active. Answer or stop it first.');
      starting = true;
      try {
        const prepared = await prepare(input);
        if (closed) throw refusal(503, 'The local server is shutting down.');
        const run = {
          ...prepared,
          abort: new AbortController(),
          results: {},
          startedAt: new Date().toISOString(),
          phase: 'starting',
          error: null,
          cliVersion: version,
        };
        current = run;
        runs.set(run.id, run);
        await save(run, await state(run));
        execute(run, async () => {
          await action(run, 'bootstrap');
          run.ids = await action(run, 'setup');
          run.phase = 'running';
          await save(run, await state(run));
          await action(run, 'fresh');
          if (!run.abort.signal.aborted) {
            if (!(await reader.read(run)).gate)
              throw new Error('The agent finished without a pending sample question.');
            run.phase = 'waiting';
          }
        });
        return { runId: run.id };
      } finally {
        starting = false;
      }
    },
    async answer({ runId, humanTaskId, answer }) {
      const run = requireRun(runId);
      if (closed || run.archived || !['waiting', 'review'].includes(run.phase))
        throw refusal(409, 'This run is not waiting for an answer.');
      if (run.cliVersion && run.cliVersion !== version)
        throw refusal(
          409,
          'This run was started with another CLI version; it cannot be silently retargeted.',
        );
      const reviewing = run.phase === 'review';
      // Reserve before reading the store so two tabs cannot resume the same gate.
      run.phase = 'resuming';
      let gate;
      try {
        gate = (await reader.read(run)).gate;
        if (!gate || gate.id !== humanTaskId)
          throw refusal(409, 'The question changed or was already answered. Refresh the page.');
        if (answer !== gate.option) throw refusal(400, 'Choose the current question option.');
      } catch (error) {
        if (!run.abort.signal.aborted) run.phase = reviewing ? 'review' : 'waiting';
        throw error;
      }
      if (run.abort.signal.aborted) throw refusal(409, 'The run was stopped.');
      if (reviewing) {
        try {
          await reader.acceptReview(run, humanTaskId);
          run.phase = 'reviewed';
          run.answer = { text: gate.text, answer };
          await persist(run);
          return { runId };
        } catch (error) {
          run.phase = 'review';
          throw error;
        }
      }
      execute(run, async () => {
        if (run.localTask) await reader.approvePlan(run);
        await persist(run);
        await action(run, 'answer', { humanTaskId, answer });
        run.answer = { text: gate.text, answer };
        await action(run, 'resume');
        await action(run, 'verify');
        await action(run, 'report');
        if (run.results.fresh.workerPid === run.results.resume.workerPid)
          throw new Error('Cold resume did not use a fresh worker process.');
        if (run.localTask) {
          run.phase = 'checking';
          await save(run, await state(run));
          run.review = await reader.review(run);
          if (!run.abort.signal.aborted) run.phase = 'review';
        } else if (!run.abort.signal.aborted) run.phase = 'succeeded';
      });
      return { runId };
    },
    async stop({ runId }) {
      const run = requireRun(runId);
      if (!ACTIVE.has(run.phase) || run.phase === 'stopping')
        throw refusal(409, 'This run is not available to stop.');
      run.phase = 'stopping';
      run.abort.abort();
      await run.task;
      try {
        await reader.cancel(run);
        await reader.lock?.(run);
        run.phase = 'stopped';
        await persist(run);
      } catch (error) {
        run.phase = 'failed';
        run.error = `The agent stopped, but its local state could not be saved: ${error.message}`;
        throw error;
      }
      return { runId };
    },
    async select({ runId }) {
      const run = runs.get(runId);
      if (!run) throw refusal(404, 'Local run not found.');
      if (current && current.id !== runId && !current.archived && ACTIVE.has(current.phase))
        throw refusal(409, 'Finish or stop the active run before switching history.');
      current = run;
      return { runId };
    },
    async close() {
      closed = true;
      try {
        if (
          current &&
          !current.archived &&
          ACTIVE.has(current.phase) &&
          current.phase !== 'stopping'
        ) {
          if (preserveParked && ['waiting', 'review', 'interrupted'].includes(current.phase))
            await persist(current);
          else {
            await this.stop({ runId: current.id });
            if (preserveParked) {
              current.phase = 'interrupted';
              current.error =
                'The server stopped during active work. Nothing resumes automatically.';
              await persist(current);
            }
          }
        }
        await current?.task;
      } finally {
        await reader.close?.();
      }
    },
  };
};

const readBody = async (request) => {
  if (request.headers['content-type'] !== 'application/json')
    throw refusal(415, 'Use application/json.');
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > 32768) throw refusal(413, 'Request is too large.');
  }
  let value;
  try {
    value = JSON.parse(body);
  } catch {
    throw refusal(400, 'Invalid JSON.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw refusal(400, 'Expected a JSON object.');
  return value;
};

const send = (response, status, body) => {
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(body));
};

export const createLocalApi = ({
  controller,
  origin,
  accessKey,
  token = randomBytes(32).toString('hex'),
}) => {
  const host = new URL(origin).host;
  return async (request, response) => {
    try {
      if (request.headers.host !== host) throw refusal(403, 'Untrusted host.');
      if (accessKey && !accessMatches(request.headers['x-local-copilot-access'], accessKey))
        throw refusal(
          401,
          'Open the private launcher printed by node scripts/copilot-local-ui.mjs --open.',
        );
      const route = request.url?.split('?')[0];
      if (request.method === 'GET' && route === `${API}state`) {
        if (request.headers.origin && request.headers.origin !== origin)
          throw refusal(403, 'Use the local control panel origin.');
        send(response, 200, { ...(await controller.state()), token });
        return;
      }
      if (request.method !== 'POST') throw refusal(405, 'Method not allowed.');
      const supplied = request.headers['x-local-copilot-token'];
      const suppliedBytes = Buffer.from(typeof supplied === 'string' ? supplied : '');
      const tokenBytes = Buffer.from(token);
      if (
        request.headers.origin !== origin ||
        typeof supplied !== 'string' ||
        suppliedBytes.length !== tokenBytes.length ||
        !timingSafeEqual(suppliedBytes, tokenBytes)
      ) {
        throw refusal(403, 'Open the local control panel before changing a run.');
      }
      const body = await readBody(request);
      let result;
      if (route === `${API}start`) {
        if (Object.keys(body).length) {
          try {
            normalizeTask(body);
          } catch (error) {
            throw refusal(400, error.message);
          }
        }
        result = await controller.start(body);
      } else if (route === `${API}answer`) {
        result = await controller.answer(body);
      } else if (route === `${API}stop`) {
        result = await controller.stop(body);
      } else if (route === `${API}select`) {
        result = await controller.select(body);
      } else {
        throw refusal(404, 'Unknown local action.');
      }
      send(response, 202, result);
    } catch (error) {
      if (!error.status) console.error('Local API failure:', error);
      send(response, error.status ?? 503, { error: error.message });
    }
  };
};

const main = async () => {
  if (process.argv.slice(2).some((arg) => arg !== '--open'))
    throw new Error('Usage: node scripts/copilot-local-ui.mjs [--open]');
  const origin = 'http://127.0.0.1:5197';
  const access = await prepareLocalAccess(path.join(root, 'test/e2e/artifacts/copilot-ui'), origin);
  if (process.argv.includes('--open')) {
    console.log(`Open this private local file in your browser:\n${access.launcherUrl}`);
    return;
  }
  const version = await checkCopilotVersion();
  let vite;
  let stores;
  let controller;
  let api;
  const server = http.createServer((request, response) => {
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Referrer-Policy', 'no-referrer');
    if (request.headers.host !== new URL(origin).host) {
      response.writeHead(403).end('Untrusted host');
    } else if (!api || !vite) {
      response.writeHead(503).end('Local services are starting');
    } else if (request.url?.startsWith(API)) {
      void api(request, response);
    } else if (request.url === '/') {
      response.writeHead(302, { Location: '/copilot-local.html' }).end();
    } else {
      vite.middlewares(request, response, () => response.writeHead(404).end('Not found'));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(5197, '127.0.0.1', resolve);
  });
  let cleaning;
  const cleanup = () =>
    (cleaning ??= (async () => {
      const errors = [];
      for (const dispose of [
        () => controller?.close(),
        () => vite?.close(),
        () => {
          server.closeAllConnections();
          return new Promise((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          );
        },
        () => stores?.stop(),
      ]) {
        try {
          await dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, 'Local UI cleanup failed');
    })());
  let closing = false;
  let ready = false;
  const stop = () => {
    if (closing) return;
    closing = true;
    if (!ready) return;
    cleanup().then(
      () => {
        process.exitCode = 0;
      },
      (error) => {
        console.error('Local UI cleanup failed:', error);
        process.exitCode = 1;
      },
    );
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
  try {
    stores = await startLocalStores({ persistent: true });
    const history = createRunHistory(path.join(root, 'test/e2e/artifacts'));
    const initialRuns = await history.load(stores.env);
    controller = createLocalController({
      version,
      prepare: async (input) => {
        const run = await prepareLocalRun(stores.env, { manualGate: true });
        if (Object.keys(input).length) {
          run.localTask = await prepareTaskWorktree(input, run);
          run.env.V2_COPILOT_TASK_FILE = run.localTask.taskFile;
        }
        return run;
      },
      reader: localReader(stores.env),
      save: history.save,
      initialRuns,
      preserveParked: true,
    });
    api = createLocalApi({ controller, origin, accessKey: access.key });
    const require = createRequire(path.join(frontend, 'package.json'));
    const { createServer } = await import(pathToFileURL(require.resolve('vite')).href);
    vite = await createServer({
      root: frontend,
      configFile: path.join(frontend, 'vite.config.ts'),
      appType: 'mpa',
      server: {
        middlewareMode: true,
        cors: false,
        hmr: { server },
        fs: {
          strict: true,
          allow: [frontend, path.join(root, 'node_modules'), path.join(root, 'package.json')],
          deny: ['**/.env*', '**/.git/**', '**/test/e2e/artifacts/**'],
        },
      },
    });
    ready = true;
    if (closing) {
      await cleanup();
      return;
    }
    console.log(`Local Copilot UI ready: ${origin}/copilot-local.html`);
    console.log(`Private launcher: ${access.launcherUrl}`);
    console.log(
      'No inference starts until Start sample. Ctrl+C stops this server and its local stores.',
    );
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      console.error(cleanupError);
    }
    throw error;
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
