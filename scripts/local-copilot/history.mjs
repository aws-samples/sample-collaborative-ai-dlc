import { mkdir, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { localRunEnvironment } from '../copilot-agent-e2e.mjs';
import { writeJson } from './workspace.mjs';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const IN_FLIGHT = new Set(['starting', 'running', 'resuming', 'checking', 'stopping']);

const readJson = async (filename) => {
  try {
    return JSON.parse(await readFile(filename, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

export const createRunHistory = (directory) => ({
  async save(run, state) {
    const record = {
      version: 1,
      id: run.id,
      phase: run.phase,
      startedAt: run.startedAt,
      error: run.error,
      answer: run.answer,
      ids: run.ids,
      task: run.localTask,
      results: run.results,
      review: run.review,
      cliVersion: run.cliVersion,
    };
    await writeJson(path.join(run.runDir, 'run.json'), record);
    await writeJson(path.join(run.runDir, 'ui-state.json'), state);
  },
  async load(storeEnv) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const runs = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        !/^copilot-[A-Za-z0-9]+$/.test(entry.name) ||
        entry.name === 'copilot-home'
      )
        continue;
      const runDir = path.join(directory, entry.name);
      const saved = await readJson(path.join(runDir, 'run.json'));
      const snapshot = await readJson(path.join(runDir, 'ui-state.json'));
      if (!saved) {
        if (snapshot && UUID.test(snapshot.runId) && snapshot.phase !== 'idle') {
          runs.push({
            id: snapshot.runId,
            runDir,
            phase: snapshot.phase,
            startedAt: snapshot.startedAt,
            answer: snapshot.answer,
            archived: true,
            snapshot,
            results: { verify: snapshot.verification },
            error: snapshot.error,
          });
        }
        continue;
      }
      if (saved.version !== 1 || !UUID.test(saved.id))
        throw new Error(`Unsupported saved local run: ${entry.name}`);
      const taskFile = saved.task ? path.join(runDir, 'task.json') : null;
      if (taskFile) {
        const task = await readJson(taskFile);
        if (!task || task.runId !== saved.id || task.workspaceDir !== path.join(runDir, 'worktree'))
          throw new Error(`Invalid retained worktree manifest: ${entry.name}`);
        await writeJson(taskFile, { ...task, writeEnabled: false });
      }
      const interrupted = IN_FLIGHT.has(saved.phase);
      runs.push({
        ...saved,
        localTask: saved.task ? { ...saved.task, taskFile } : undefined,
        runDir,
        snapshot,
        phase: interrupted ? 'interrupted' : saved.phase,
        error: interrupted
          ? 'The server stopped during active work. Nothing resumed automatically; inspect the retained worktree and stop this run before starting another.'
          : saved.error,
        env: localRunEnvironment(storeEnv, runDir, saved.id, { manualGate: true, taskFile }),
        abort: new AbortController(),
      });
    }
    return runs.toSorted((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  },
});
