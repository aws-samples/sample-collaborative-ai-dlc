#!/usr/bin/env node
// Deterministic evidence for a pull request review (REVIEW.md). It shows where
// to look and what to list as a risk signal; it reports facts, not findings.
// Run it from a checkout of the PR head.
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, openSync, realpathSync } from 'node:fs';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compareRevisions } from './compare-complexity.mjs';

function git(cwd, args) {
  return execFileSync('git', ['--literal-pathspecs', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const isTest = (path) =>
  /(^|\/)(tests?|__tests__|__mocks__|fixtures)\/|\.(test|spec)\.|\.tf(test|mock)\.hcl$/.test(path);

// Paths where a mistake costs more than elsewhere, with the risk level a change
// there reaches. Tests are left out: they change no shipped behavior.
export const sensitivePathRules = [
  {
    category: 'CI and repository automation',
    level: 'high',
    pattern: /^(\.github\/(workflows\/|CODEOWNERS$)|\.husky\/)/,
  },
  {
    category: 'Review rules and signals',
    level: 'high',
    pattern:
      /^(AGENTS\.md|REVIEW\.md|\.dependency-cruiser\.cjs|eslint\.complexity\.config\.mjs|scripts\/(pr-impact\/|[^/]*(complexity|review-evidence)[^/]*$))/,
  },
  {
    category: 'Authorization and credentials',
    level: 'high',
    pattern:
      /^lambda\/((ws-authorizer|sso-token|credential-broker|credential-metadata)\/|.*(authz|authoriz|credential|secret|\.cedar))/i,
  },
  {
    category: 'Orchestration and execution state',
    level: 'medium',
    pattern: /^lambda\/(v2-orchestrator\/|shared\/v2-process-(keys|store)\.js$)/,
  },
  { category: 'Infrastructure', level: 'medium', pattern: /^terraform\// },
];

export function sensitivePaths(paths) {
  const changed = paths.filter((path) => !isTest(path));
  return sensitivePathRules
    .map(({ category, level, pattern }) => ({
      category,
      level,
      paths: changed.filter((path) => pattern.test(path)),
    }))
    .filter((entry) => entry.paths.length);
}

// The names and order of durable operations are part of replay compatibility
// for executions already in progress (AGENTS.md, "Durable execution and
// recovery"). Names are compared as source text.
const durableCall = /\b\w*[cC]tx\w*\.(step|createCallback|wait|runInChildContext)\(\s*/g;

function firstArgument(source, index) {
  const quote = source[index];
  if (quote === "'" || quote === '"' || quote === '`') {
    for (let end = index + 1; end < source.length; end++) {
      if (source[end] === '\\') end++;
      else if (source[end] === quote) return source.slice(index, end + 1);
    }
  }
  const name = /^[\w$.]+/.exec(source.slice(index))?.[0];
  return !name || name === 'async' || name === 'function' ? '<unnamed>' : name;
}

export function durableOperations(source) {
  const operations = [];
  for (const match of source.matchAll(durableCall)) {
    const lineStart = source.lastIndexOf('\n', match.index) + 1;
    if (/^\s*(\/\/|\/?\*)/.test(source.slice(lineStart, match.index))) continue;
    operations.push(`${match[1]} ${firstArgument(source, match.index + match[0].length)}`);
  }
  return operations;
}

function splitByPresence(operations, other) {
  const available = new Map();
  for (const operation of other) available.set(operation, (available.get(operation) ?? 0) + 1);
  const kept = [];
  const extra = [];
  for (const operation of operations) {
    const left = available.get(operation) ?? 0;
    if (left > 0) {
      available.set(operation, left - 1);
      kept.push(operation);
    } else extra.push(operation);
  }
  return { kept, extra };
}

export function compareOperations(before, after) {
  const base = splitByPresence(before, after);
  const head = splitByPresence(after, before);
  return {
    added: head.extra,
    removed: base.extra,
    reordered: base.kept.join('\n') !== head.kept.join('\n'),
  };
}

// New-side line numbers of a `git diff -U0`.
export function changedLines(diff) {
  const lines = new Set();
  for (const [, start, count = '1'] of diff.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)) {
    for (let line = Number(start); line < Number(start) + Number(count); line++) lines.add(line);
  }
  return lines;
}

const notCode = /^\s*($|\/\/|\/?\*)/;
const lineSpan = ([, location]) => location.end.line - location.start.line;

// A changed line is untested when the innermost statement around it never
// ran. A changed condition is reported when one of its sides was never taken.
export function untestedChanges(fileCoverage, changed, sourceLines) {
  const code = [...changed]
    .filter((line) => !notCode.test(sourceLines[line - 1] ?? ''))
    .toSorted((a, b) => a - b);
  const statements = Object.entries(fileCoverage.statementMap);
  const lines = code.filter((line) => {
    const around = statements.filter(
      ([, location]) => location.start.line <= line && line <= location.end.line,
    );
    if (!around.length) return false;
    const innermost = Math.min(...around.map(lineSpan));
    return !around.some((entry) => lineSpan(entry) === innermost && fileCoverage.s[entry[0]] > 0);
  });
  const branches = [];
  for (const [id, branch] of Object.entries(fileCoverage.branchMap)) {
    const line = branch.loc?.start?.line;
    if (!code.includes(line) || lines.includes(line)) continue;
    // V8 can infer negative counts; only positive counts are covered.
    const untaken = fileCoverage.b[id].filter((hits) => !(hits > 0)).length;
    if (untaken) {
      branches.push({ line, type: branch.type, untaken, sides: fileCoverage.b[id].length });
    }
  }
  return { lines, branches: branches.toSorted((a, b) => a.line - b.line) };
}

function ranges(lines) {
  const result = [];
  for (const line of lines) {
    const last = result.at(-1);
    if (last && line === last.end + 1) last.end = line;
    else result.push({ start: line, end: line });
  }
  return result;
}

function functionAt(functions, line) {
  const owner = functions
    .filter((fn) => fn.start.line <= line && line <= fn.end.line)
    .toSorted((a, b) => b.start.line - a.start.line || b.start.column - a.start.column)[0];
  return owner ? { function: owner.name, complexity: owner.score } : {};
}

async function untestedFile(cwd, mergeBase, head, file, coverageFiles) {
  const path = file.prPath;
  const source = await readFile(resolve(cwd, path), 'utf8').catch(() => null);
  if (source !== git(cwd, ['show', `${head}:${path}`])) {
    return {
      path,
      status: 'not-measured',
      reason: 'the working tree differs from the reviewed commit',
    };
  }
  const diffPaths =
    file.previousPath && file.previousPath !== path ? [file.previousPath, path] : [path];
  const changed = changedLines(
    git(cwd, ['diff', '-U0', '--find-renames', mergeBase, head, '--', ...diffPaths]),
  );
  const fileCoverage = coverageFiles.get(path);
  if (!fileCoverage) {
    return {
      path,
      status: 'not-loaded',
      reason: 'no test that ran loads this file',
      changed: changed.size,
    };
  }
  const { lines, branches } = untestedChanges(fileCoverage, changed, source.split('\n'));
  return {
    path,
    status: 'measured',
    lines: ranges(lines).map((range) => ({ ...range, ...functionAt(file.after, range.start) })),
    branches: branches.map((branch) => ({ ...branch, ...functionAt(file.after, branch.line) })),
  };
}

// `coverage(mergeBase)` returns null when coverage is not measured, or
// `{ files, passed, source }` where `files` is an Istanbul-format
// coverage-final.json object (null when the run produced none).
export async function gatherEvidence({ cwd, base = 'origin/main', coverage = () => null }) {
  const root = await realpath(cwd);
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const report = await compareRevisions({ cwd: root, base, pr: head });
  const { mergeBase } = report;
  const paths = git(root, ['diff', '--name-only', '-z', mergeBase, head, '--'])
    .split('\0')
    .filter(Boolean);

  const durable = [];
  for (const file of report.files) {
    if (!file.path.startsWith('lambda/')) continue;
    const read = (revision, path) => (path ? git(root, ['show', `${revision}:${path}`]) : '');
    const change = compareOperations(
      durableOperations(read(mergeBase, file.previousPath)),
      durableOperations(read(head, file.prPath)),
    );
    if (change.added.length || change.removed.length || change.reordered) {
      durable.push({ path: file.path, ...change });
    }
  }

  const present = report.files.filter((file) => file.prPath);
  const measured = present.some((file) => file.prPath.startsWith('lambda/'))
    ? await coverage(mergeBase)
    : null;
  const coverageFiles = new Map(
    Object.entries(measured?.files ?? {}).map(([path, entry]) => [
      relative(root, path).split('\\').join('/'),
      entry,
    ]),
  );
  const untested = [];
  for (const file of present) {
    if (file.prPath.startsWith('frontend/')) {
      untested.push({
        path: file.prPath,
        status: 'not-measured',
        reason: 'this command does not collect frontend coverage',
      });
    } else if (measured?.files) {
      untested.push(await untestedFile(root, mergeBase, head, file, coverageFiles));
    }
  }
  // Changed lines that never ran inside a function that became more complex.
  const untestedLinesIn = (row) => {
    const entry = untested.find((file) => file.path === row.path);
    const fn = report.files
      .find((file) => file.path === row.path)
      ?.after.find((candidate) => candidate.name === row.function && candidate.line === row.line);
    if (entry?.status !== 'measured' || !fn) return null;
    return entry.lines
      .filter((range) => fn.start.line <= range.start && range.start <= fn.end.line)
      .reduce((total, range) => total + range.end - range.start + 1, 0);
  };

  const evidence = {
    schemaVersion: 1,
    mergeBase,
    head,
    changedFiles: paths.length,
    sensitivePaths: sensitivePaths(paths),
    orchestratorSteps: durable,
    complexity: {
      threshold: report.analyzer.threshold,
      ...(report.dependencyNote ? { note: report.dependencyNote } : {}),
      increases: report.findings.map((row) => ({
        path: row.path,
        line: row.line,
        function: row.function,
        before: row.before,
        after: row.after,
        delta: row.delta,
        dependentFiles: row.dependentFiles,
        untestedLines: untestedLinesIn(row),
      })),
    },
    coverage: measured
      ? {
          status: !measured.files ? 'unavailable' : measured.passed ? 'complete' : 'partial',
          source: measured.source,
          ...(measured.summary ? { summary: measured.summary } : {}),
          ...(measured.log ? { log: measured.log } : {}),
        }
      : present.some((file) => file.prPath.startsWith('lambda/'))
        ? { status: 'not-collected', reason: 'no coverage was collected' }
        : { status: 'not-needed', reason: 'no backend source file changed' },
    untested,
  };
  return { ...evidence, risk: riskTier(evidence) };
}

const levels = ['low', 'medium', 'high'];
// A complexity change counts for the tier when the function ends above the
// first value or rose by at least the second. Smaller changes are only listed.
export const materialComplexity = { above: 50, increase: 10 };
const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

// The tier is the highest level that a rule reaches. It is informational:
// nothing gates on it, and a reviewer may raise it but not lower it.
export function riskTier(evidence) {
  const reasons = [];
  const add = (level, reason) => reasons.push({ level, reason });
  for (const { category, level, paths } of evidence.sensitivePaths) {
    add(level, `${category}: ${plural(paths.length, 'changed file')}`);
  }
  for (const { path } of evidence.orchestratorSteps) {
    add('high', `orchestrator steps changed in ${path}`);
  }
  for (const row of evidence.complexity.increases) {
    if (row.after <= materialComplexity.above && !(row.delta >= materialComplexity.increase)) {
      continue;
    }
    const change = `${row.function} in ${row.path} ${
      row.before === null
        ? `is new or unmatched at complexity ${row.after}`
        : `went from complexity ${row.before} to ${row.after}`
    }`;
    if (row.untestedLines) {
      add('high', `${change}, with ${plural(row.untestedLines, 'changed line')} never executed`);
    } else add('medium', change);
  }
  const neverExecuted = evidence.untested
    .flatMap((file) => file.lines ?? [])
    .reduce((total, range) => total + range.end - range.start + 1, 0);
  if (neverExecuted) add('medium', `${plural(neverExecuted, 'changed line')} never executed`);
  for (const file of evidence.untested) {
    if (file.status === 'not-loaded') add('medium', `${file.path} is loaded by no test that ran`);
  }
  const unmeasured = evidence.untested.filter((file) => file.status === 'not-measured').length;
  if (unmeasured) {
    add('medium', `test protection not measured for ${plural(unmeasured, 'changed source file')}`);
  }
  if (evidence.coverage.status === 'not-collected') add('medium', 'backend coverage not collected');
  if (['unavailable', 'partial'].includes(evidence.coverage.status)) {
    add('medium', 'the backend tests failed or produced no coverage report');
  }
  const rank = ({ level }) => levels.indexOf(level);
  return {
    tier: levels[Math.max(0, ...reasons.map(rank))],
    reasons: reasons.toSorted((a, b) => rank(b) - rank(a)),
  };
}

const code = (text) => `\`${text}\``;
const owner = (entry) =>
  entry.function ? `${code(entry.function)} (${entry.complexity})` : 'module level';

export function renderEvidence(evidence) {
  const out = [
    '# Review evidence',
    '',
    `Merge base ${code(evidence.mergeBase.slice(0, 9))} to head ${code(evidence.head.slice(0, 9))}, ${evidence.changedFiles} changed files. This is deterministic data that shows where to look. It is not a list of findings; REVIEW.md says how to use it.`,
    '',
    `## Risk tier: ${evidence.risk.tier}`,
    '',
    'The highest level reached by the rules below. It is informational: a reviewer may raise it with a reason, not lower it.',
    '',
    ...(evidence.risk.reasons.length
      ? evidence.risk.reasons.map(({ level, reason }) => `- ${level}: ${reason}`)
      : ['No rule matched.']),
    '',
    '## Sensitive paths',
    '',
  ];
  if (evidence.sensitivePaths.length) {
    for (const { category, paths } of evidence.sensitivePaths) {
      out.push(`- **${category}:** ${paths.map(code).join(', ')}`);
    }
  } else out.push('No changed file is on a sensitive path.');

  out.push(
    '',
    '## Orchestrator steps',
    '',
    'Durable calls (`step`, `createCallback`, `wait`, `runInChildContext`): an execution already in progress replays them by name and order.',
    '',
  );
  if (evidence.orchestratorSteps.length) {
    for (const { path, added, removed, reordered } of evidence.orchestratorSteps) {
      const parts = [];
      if (added.length) parts.push(`added ${added.map(code).join(', ')}`);
      if (removed.length) parts.push(`removed ${removed.map(code).join(', ')}`);
      if (reordered) parts.push('the order of the remaining calls changed');
      out.push(`- ${code(path)}: ${parts.join('; ')}.`);
    }
    out.push(
      '',
      'Names are compared as source text, so a renamed variable shows as a removal and an addition.',
    );
  } else out.push('No changed file adds, removes or reorders one.');

  const { threshold, increases, note } = evidence.complexity;
  out.push('', '## Complexity increases', '');
  if (increases.length) {
    out.push(
      '| Function | Complexity | Change | Depending files | Changed lines never executed |',
      '| --- | ---: | ---: | ---: | ---: |',
      ...increases.map(
        (row) =>
          `| ${code(`${row.path}:${row.line}`)} ${code(row.function)} | ${row.before ?? 'none'} → ${row.after} | ${row.delta === null ? 'new or unmatched' : `+${row.delta}`} | ${row.dependentFiles ?? 'unknown'} | ${row.untestedLines ?? 'not measured'} |`,
      ),
    );
    if (note) out.push('', note);
  } else out.push(`No function above ${threshold} became more complex or was added.`);

  out.push('', '## Untested changed code', '');
  const { coverage } = evidence;
  if (['not-collected', 'not-needed'].includes(coverage.status)) {
    out.push(`Backend coverage was not measured: ${coverage.reason}.`);
  } else {
    out.push(
      `Coverage from ${code(coverage.source)}${coverage.summary ? ` (${coverage.summary})` : ''}.${coverage.log ? ` Log: ${code(coverage.log)}.` : ''}`,
    );
    if (coverage.status === 'unavailable') {
      out.push(
        '',
        'The run produced no coverage report, so nothing is known about test protection.',
      );
    }
    if (coverage.status === 'partial') {
      out.push('', 'Tests failed or were interrupted, so the list below can be overstated.');
    }
  }
  const rows = evidence.untested.flatMap((file) =>
    [
      ...(file.lines ?? []).map((range) => ({
        line: range.start,
        text: `| ${code(`${file.path}:${range.start}${range.end > range.start ? `-${range.end}` : ''}`)} | ${owner(range)} | never executed |`,
      })),
      ...(file.branches ?? []).map((branch) => ({
        line: branch.line,
        text: `| ${code(`${file.path}:${branch.line}`)} | ${owner(branch)} | ${branch.untaken} of ${branch.sides} sides of this ${code(branch.type)} never taken |`,
      })),
      ...(file.status === 'not-loaded'
        ? [
            {
              line: 0,
              text: `| ${code(file.path)} | whole file | ${file.reason} (${plural(file.changed, 'changed line')}) |`,
            },
          ]
        : []),
    ].toSorted((a, b) => a.line - b.line),
  );
  if (rows.length) {
    out.push(
      '',
      '| Changed code | Function (complexity) | What no test exercised |',
      '| --- | --- | --- |',
    );
    out.push(...rows.map((row) => row.text));
  } else if (evidence.untested.some((file) => file.status === 'measured')) {
    out.push(
      '',
      'Every changed line that was measured ran, and every changed condition took each side.',
    );
  }
  const skipped = evidence.untested.filter((file) => file.status === 'not-measured');
  if (skipped.length) {
    out.push(
      '',
      'Not measured:',
      '',
      ...skipped.map((file) => `- ${code(file.path)}: ${file.reason}.`),
    );
  }
  return `${out.join('\n')}\n`;
}

// Runs the tests that import the changed files. For a change to shared code
// that is close to the whole backend suite.
async function runChangedTests(cwd, mergeBase, outputDir) {
  const vitest = fileURLToPath(new URL('./vitest.mjs', import.meta.resolve('vitest/package.json')));
  const reportsDirectory = join(outputDir, 'coverage');
  await rm(reportsDirectory, { recursive: true, force: true });
  const log = join(outputDir, 'vitest.log');
  const output = openSync(log, 'w');
  let result;
  try {
    result = spawnSync(
      process.execPath,
      [
        vitest,
        'run',
        '--changed',
        mergeBase,
        '--passWithNoTests',
        '--reporter=dot',
        '--coverage',
        '--coverage.reporter=json',
        '--coverage.reportOnFailure',
        `--coverage.reportsDirectory=${reportsDirectory}`,
      ],
      { cwd, env: { ...process.env, NO_COLOR: '1' }, stdio: ['ignore', output, output] },
    );
  } finally {
    closeSync(output);
  }
  if (result.error) throw result.error;
  const summary = /^\s*Test Files\s+(.+)$/m.exec(await readFile(log, 'utf8'))?.[1].trim();
  return {
    files: await loadCoverage(join(reportsDirectory, 'coverage-final.json')),
    passed: result.status === 0,
    source: `vitest run --changed ${mergeBase.slice(0, 9)}`,
    log,
    ...(summary ? { summary: `test files: ${summary}` } : {}),
  };
}

async function loadCoverage(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string', default: 'origin/main' },
      // An Istanbul-format coverage-final.json measured on this checkout,
      // used instead of running the tests.
      coverage: { type: 'string' },
      'skip-tests': { type: 'boolean', default: false },
      'output-dir': { type: 'string' },
    },
  });
  const cwd = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
  const head = git(cwd, ['rev-parse', 'HEAD']).trim();
  const outputDir = resolve(
    values['output-dir'] ?? join(tmpdir(), `review-evidence-${head.slice(0, 12)}`),
  );
  await mkdir(outputDir, { recursive: true });
  const coverage = async (mergeBase) => {
    if (values.coverage) {
      const path = resolve(values.coverage);
      const files = await loadCoverage(path);
      if (!files) throw new Error(`${path}: no such coverage report`);
      return { files, passed: true, source: values.coverage };
    }
    return values['skip-tests'] ? null : runChangedTests(cwd, mergeBase, outputDir);
  };
  const evidence = await gatherEvidence({ cwd, base: values.base, coverage });
  const markdown = renderEvidence(evidence);
  await writeFile(join(outputDir, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
  await writeFile(join(outputDir, 'evidence.md'), markdown);
  process.stdout.write(markdown);
}

// Node gives the module its real path, so a call through a symlinked
// directory must be resolved too, or the command would do nothing.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Review evidence failed: ${error.message}`);
    process.exitCode = 1;
  });
}
