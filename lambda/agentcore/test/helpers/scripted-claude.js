// Puts a scripted stand-in for Claude Code on PATH for a test, so that a
// native turn starts a real process without a model behind it
// (fixtures/scripted-claude.mjs says what a script holds).
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixture = fileURLToPath(new URL('../fixtures/scripted-claude.mjs', import.meta.url));
const quoted = (text) => `'${String(text).replaceAll("'", `'\\''`)}'`;

const jsonLines = async (file) =>
  (await readFile(file, 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

// `steps`: one entry per run of the CLI, taken in order. Call `remove` when the
// test is over: it takes the stand-in off PATH again.
export const scriptedClaude = async (steps) => {
  const home = await mkdtemp(join(tmpdir(), 'scripted-claude-'));
  await writeFile(join(home, 'script.json'), JSON.stringify(steps));
  await writeFile(
    join(home, 'claude'),
    `#!/bin/sh\nSCRIPTED_CLAUDE_HOME=${quoted(home)} exec ${quoted(process.execPath)} ${quoted(fixture)} "$@"\n`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${home}:${path}`;
  return {
    // What each run was given: `args`, `cwd`, `prompt`, `resumed`, `sessionId`, `env`.
    runs: () => jsonLines(join(home, 'runs.jsonl')),
    // What the command of a step's `run` answered.
    ran: () => jsonLines(join(home, 'ran.jsonl')),
    remove: async () => {
      process.env.PATH = path;
      await rm(home, { recursive: true, force: true });
    },
  };
};
