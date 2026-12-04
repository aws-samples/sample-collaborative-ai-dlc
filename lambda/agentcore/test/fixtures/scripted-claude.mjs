#!/usr/bin/env node
// A stand-in for Claude Code that plays a script, for tests of a native turn
// (test/helpers/scripted-claude.js). A test puts a launcher named `claude` on
// PATH that starts this file with SCRIPTED_CLAUDE_HOME set to the launcher's
// directory, and a `script.json` beside it:
//
//   [ { "say": "the last message", "report": { ...the answer held to a schema },
//       "write": { "<path from cwd>": "<text>" },
//       "usage": { "<model>": { "inputTokens": 1, "outputTokens": 2 } },
//       "exit": 0, "stderr": "", "result": { ...overrides of the result event },
//       "sleepMs": 0, "run": ["<command>", "<arg>", ...] }, ... ]
//
// Each run takes the next step. It behaves as Claude Code 2.1.296 does in
// print mode where a turn depends on it:
//
//   - The prompt is read from stdin.
//   - `--session-id <id>` starts a conversation and `--resume <id>` continues
//     one. A conversation is a file in `$CLAUDE_CONFIG_DIR`; a resume of one
//     that is not there ends with exit code 1, the line Claude Code prints, and
//     a result that carries it, before any step is taken.
//   - The stream is JSON lines: an init event, the message as an assistant
//     event, and a result whose `modelUsage` is the running total of the
//     conversation.
//   - With `--json-schema`, the result carries the step's `report` as
//     `structured_output`, and as text in `result`.
//
// What each run was given goes to `runs.jsonl` beside the script, for the test
// to read: the arguments, the directory, the prompt and the environment.
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

const here = process.env.SCRIPTED_CLAUDE_HOME;
const args = process.argv.slice(2);
const valueOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
// Every write is awaited before the next thing happens. A pipe takes what fits
// (64 KiB on Linux, less on macOS) and Node writes the rest later; a
// `process.exit` before that ends the process without it, and the reader gets
// a line that is cut off.
const written = (stream, text) => new Promise((resolve) => stream.write(text, resolve));
const emit = (event) => written(process.stdout, `${JSON.stringify(event)}\n`);

let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;

const resumed = valueOf('--resume');
const sessionId = resumed ?? valueOf('--session-id') ?? 'no-session-id';
const store = process.env.CLAUDE_CONFIG_DIR ?? join(here, 'no-config-dir');
const conversation = join(store, 'conversations', `${sessionId}.json`);

appendFileSync(
  join(here, 'runs.jsonl'),
  `${JSON.stringify({
    args,
    cwd: realpathSync(process.cwd()),
    prompt,
    resumed: Boolean(resumed),
    sessionId,
    env: { ...process.env },
  })}\n`,
);

if (resumed && !existsSync(conversation)) {
  const error = `No conversation found with session ID: ${sessionId}`;
  await written(process.stderr, `${error}\n`);
  await emit({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    num_turns: 0,
    session_id: sessionId,
    modelUsage: {},
    errors: [error],
  });
  process.exit(1);
}

const steps = JSON.parse(readFileSync(join(here, 'script.json'), 'utf8'));
const counter = join(here, 'taken');
const index = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
writeFileSync(counter, String(index + 1));
const step = steps[index] ?? { say: 'the script has no step left', exit: 3 };

const kept = existsSync(conversation)
  ? JSON.parse(readFileSync(conversation, 'utf8'))
  : { prompts: [], usage: {} };
kept.prompts.push(prompt);
for (const [model, usage] of Object.entries(step.usage ?? {})) {
  kept.usage[model] ??= {};
  for (const [name, count] of Object.entries(usage)) {
    kept.usage[model][name] = (kept.usage[model][name] ?? 0) + count;
  }
}
mkdirSync(dirname(conversation), { recursive: true });
writeFileSync(conversation, JSON.stringify(kept));

await emit({ type: 'system', subtype: 'init', session_id: sessionId, model: valueOf('--model') });
for (const [file, text] of Object.entries(step.write ?? {})) {
  mkdirSync(dirname(join(process.cwd(), file)), { recursive: true });
  writeFileSync(join(process.cwd(), file), text);
}
let ran = null;
if (step.run) {
  const [command, ...commandArgs] = step.run;
  const result = spawnSync(command, commandArgs, { encoding: 'utf8' });
  ran = { status: result.status, stdout: result.stdout, stderr: result.stderr };
  appendFileSync(join(here, 'ran.jsonl'), `${JSON.stringify(ran)}\n`);
}
if (step.sleepMs) await new Promise((resolve) => setTimeout(resolve, step.sleepMs));
if (step.stderr) await written(process.stderr, step.stderr);
if (step.say !== undefined) {
  await emit({
    type: 'assistant',
    session_id: sessionId,
    message: { role: 'assistant', content: [{ type: 'text', text: step.say }] },
  });
}
if (step.result !== null) {
  await emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 1,
    session_id: sessionId,
    stop_reason: 'end_turn',
    result: step.say ?? '',
    usage: {},
    modelUsage: kept.usage,
    ...(args.includes('--json-schema') && step.report
      ? { result: JSON.stringify(step.report), structured_output: step.report }
      : {}),
    ...step.result,
  });
}
process.exit(step.exit ?? 0);
