import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  changedLines,
  compareOperations,
  durableOperations,
  gatherEvidence,
  renderEvidence,
  riskTier,
  sensitivePaths,
  untestedChanges,
} from '../review-evidence.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const script = join(root, 'scripts/review-evidence.mjs');

function repository(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'review-evidence-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '--initial-branch=main');
  git('config', 'user.name', 'Evidence test');
  git('config', 'user.email', 'evidence@example.com');
  const put = (path, source) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), source);
  };
  const commit = (message) => {
    git('add', '-A');
    git('-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  return { cwd, git, put, commit };
}

const at = (line, endLine = line) => ({
  start: { line, column: 0 },
  end: { line: endLine, column: 80 },
});

test('sensitive paths are grouped by category and leave tests out', () => {
  assert.deepEqual(
    sensitivePaths([
      '.github/workflows/lint.yml',
      'REVIEW.md',
      'scripts/compare-complexity.mjs',
      'scripts/test/compare-complexity.test.mjs',
      'lambda/shared/authz.js',
      'lambda/shared/policies/space.cedar',
      'lambda/ws-authorizer/index.js',
      'lambda/ws-authorizer/test/index.test.js',
      'lambda/v2-orchestrator/section.js',
      'lambda/v2-orchestrator/test/section.test.js',
      'lambda/shared/v2-process-keys.js',
      'terraform/modules/api/routes.tf',
      'terraform/tests/api.tftest.hcl',
      'lambda/intents/index.js',
      'docs/index.md',
    ]),
    [
      {
        category: 'CI and repository automation',
        level: 'high',
        paths: ['.github/workflows/lint.yml'],
      },
      {
        category: 'Review rules and signals',
        level: 'high',
        paths: ['REVIEW.md', 'scripts/compare-complexity.mjs'],
      },
      {
        category: 'Authorization and credentials',
        level: 'high',
        paths: [
          'lambda/shared/authz.js',
          'lambda/shared/policies/space.cedar',
          'lambda/ws-authorizer/index.js',
        ],
      },
      {
        category: 'Orchestration and execution state',
        level: 'medium',
        paths: ['lambda/v2-orchestrator/section.js', 'lambda/shared/v2-process-keys.js'],
      },
      { category: 'Infrastructure', level: 'medium', paths: ['terraform/modules/api/routes.tf'] },
    ],
  );
  assert.deepEqual(sensitivePaths(['lambda/intents/index.js', 'docs/index.md']), []);
});

test('durable operations are read with their name expression, skipping comments', () => {
  const source = `
// Side effects MUST be inside ctx.step(...) or they re-execute on replay.
/**
 * laneCtx.step('documented', ...)
 */
await ctx.step('load-meta', async () => 1);
await laneCtx.step(
  \`gate-\${label}-\${id ?? 'pending'}\`,
  () => 2,
);
await ctxArg.step(stepName, () => 3, stepOptions);
const [done, id] = await ctx.createCallback("await-human");
await ctx.wait(\`release-\${id}\`, { seconds: 5 });
await ctx.runInChildContext(async (child) => 4);
other.step('not durable');
`;
  assert.deepEqual(durableOperations(source), [
    "step 'load-meta'",
    "step `gate-${label}-${id ?? 'pending'}`",
    'step stepName',
    'createCallback "await-human"',
    'wait `release-${id}`',
    'runInChildContext <unnamed>',
  ]);
});

test('operation changes separate additions and removals from a changed order', () => {
  assert.deepEqual(compareOperations(['step a', 'step b'], ['step a', 'step b']), {
    added: [],
    removed: [],
    reordered: false,
  });
  assert.deepEqual(compareOperations(['step a', 'step b'], ['step a', 'step c', 'step b']), {
    added: ['step c'],
    removed: [],
    reordered: false,
  });
  assert.deepEqual(compareOperations(['step a', 'step b', 'step c'], ['step b', 'step a']), {
    added: [],
    removed: ['step c'],
    reordered: true,
  });
  // A repeated name that is added once more does not look like a reorder.
  assert.deepEqual(compareOperations(['step a', 'step b'], ['step a', 'step b', 'step a']), {
    added: ['step a'],
    removed: [],
    reordered: false,
  });
});

test('changed lines are the new side of a zero-context diff', () => {
  const diff = `diff --git a/x.js b/x.js
--- a/x.js
+++ b/x.js
@@ -3 +3,2 @@ function x() {
-old
+new
+newer
@@ -10,2 +11,0 @@
-gone
-gone too
@@ -20,0 +20 @@
+single
`;
  assert.deepEqual([...changedLines(diff)], [3, 4, 20]);
});

test('untested changes use the innermost statement and report untaken sides', () => {
  const source = [
    'export const run = async (value) => {', // 1: declaration, executed at load
    '  // a changed comment is not code', // 2
    '  if (value) return 1;', // 3: executed, one side never taken
    '  try {', // 4
    '    return await call(', // 5: executed statement spanning 5-7
    '      value,', // 6: changed continuation line
    '    );', // 7
    '  } catch (error) {', // 8
    '    log(error);', // 9: never executed
    '    throw error;', // 10: never executed
    '  }', // 11
    '};', // 12
    '', // 13
    'export const idle = () => {', // 14
    '  return 0;', // 15: never executed, not changed
    '};', // 16
  ];
  const coverage = {
    statementMap: {
      0: at(1, 12),
      1: at(3),
      2: at(3),
      3: at(4, 11),
      4: at(5, 7),
      5: at(9),
      6: at(10),
      7: at(14, 16),
      8: at(15),
    },
    s: { 0: 1, 1: 4, 2: 0, 3: 4, 4: 4, 5: 0, 6: 0, 7: 1, 8: 0 },
    branchMap: {
      0: { type: 'if', loc: at(3), locations: [at(3), at(3)] },
      1: { type: 'if', loc: at(9), locations: [at(9), at(9)] },
      2: { type: 'binary-expr', loc: at(15), locations: [at(15), at(15)] },
    },
    b: { 0: [4, 0], 1: [0, 0], 2: [0, -1] },
  };
  assert.deepEqual(untestedChanges(coverage, new Set([2, 3, 6, 9, 10, 13]), source), {
    lines: [9, 10],
    // Line 9 never ran, so its condition is not repeated as an untaken side.
    branches: [{ line: 3, type: 'if', untaken: 1, sides: 2 }],
  });
  // Unchanged code is not reported, whatever its coverage.
  assert.deepEqual(untestedChanges(coverage, new Set([6]), source), { lines: [], branches: [] });
});

test('the risk tier is the highest level a rule reaches, with its reasons', () => {
  const evidence = (overrides = {}) => ({
    sensitivePaths: [],
    orchestratorSteps: [],
    complexity: { increases: [] },
    coverage: { status: 'complete' },
    untested: [],
    ...overrides,
  });
  const increase = {
    path: 'lambda/demo/index.js',
    function: 'run',
    before: 48,
    after: 52,
    delta: 4,
  };
  const complexity = (...rows) => ({ complexity: { increases: rows } });
  assert.deepEqual(riskTier(evidence()), { tier: 'low', reasons: [] });
  // A small increase in a function that stays at or below 50 is listed, not counted.
  for (const row of [
    { ...increase, before: 21, after: 23, delta: 2 },
    { ...increase, before: 41, after: 50, delta: 9 },
    { ...increase, before: null, after: 50, delta: null },
  ]) {
    assert.deepEqual(riskTier(evidence(complexity(row))), { tier: 'low', reasons: [] });
  }
  // Ending above 50, or rising by 10 or more, counts.
  assert.deepEqual(
    riskTier(evidence(complexity({ ...increase, before: 16, after: 26, delta: 10 }))).reasons,
    [{ level: 'medium', reason: 'run in lambda/demo/index.js went from complexity 16 to 26' }],
  );
  assert.deepEqual(
    riskTier(evidence(complexity({ ...increase, before: null, after: 51, delta: null }))).reasons,
    [
      {
        level: 'medium',
        reason: 'run in lambda/demo/index.js is new or unmatched at complexity 51',
      },
    ],
  );
  // Unexecuted lines in a function with a small increase stay at medium.
  assert.deepEqual(
    riskTier(
      evidence({
        ...complexity({ ...increase, before: 21, after: 23, delta: 2, untestedLines: 1 }),
        untested: [
          {
            path: 'lambda/demo/index.js',
            status: 'measured',
            lines: [{ start: 4, end: 4 }],
            branches: [],
          },
        ],
      }),
    ),
    { tier: 'medium', reasons: [{ level: 'medium', reason: '1 changed line never executed' }] },
  );
  // An untaken side of a changed condition is listed but does not raise the tier.
  assert.deepEqual(
    riskTier(
      evidence({
        coverage: { status: 'not-needed' },
        untested: [
          { path: 'lambda/demo/index.js', status: 'measured', lines: [], branches: [{ line: 3 }] },
        ],
      }),
    ),
    { tier: 'low', reasons: [] },
  );
  assert.deepEqual(
    riskTier(
      evidence({
        sensitivePaths: [{ category: 'Infrastructure', level: 'medium', paths: ['a.tf', 'b.tf'] }],
        complexity: { increases: [{ ...increase, untestedLines: 0 }] },
        coverage: { status: 'partial' },
      }),
    ),
    {
      tier: 'medium',
      reasons: [
        { level: 'medium', reason: 'Infrastructure: 2 changed files' },
        { level: 'medium', reason: 'run in lambda/demo/index.js went from complexity 48 to 52' },
        { level: 'medium', reason: 'the backend tests failed or produced no coverage report' },
      ],
    },
  );
  // A material complexity change with unexecuted lines is what reaches high.
  assert.deepEqual(
    riskTier(
      evidence({
        ...complexity({ ...increase, before: null, after: 60, delta: null, untestedLines: 2 }),
        untested: [
          {
            path: 'lambda/demo/index.js',
            status: 'measured',
            lines: [{ start: 4, end: 5 }],
            branches: [],
          },
        ],
      }),
    ),
    {
      tier: 'high',
      reasons: [
        {
          level: 'high',
          reason:
            'run in lambda/demo/index.js is new or unmatched at complexity 60, with 2 changed lines never executed',
        },
        { level: 'medium', reason: '2 changed lines never executed' },
      ],
    },
  );
});

test('evidence combines the static signals with supplied coverage', async (t) => {
  const repo = repository(t);
  repo.put('package.json', '{"type":"module"}');
  repo.put(
    'lambda/v2-orchestrator/index.js',
    `export const run = async (ctx) => {
  await ctx.step('load', () => 1);
  await ctx.step('finish', () => 2);
};
`,
  );
  repo.put('lambda/demo/index.js', 'export const answer = (value) => value;\n');
  repo.put('frontend/src/view.ts', 'export const view = (value: number) => value;\n');
  repo.put('docs/index.md', '# Docs\n');
  const base = repo.commit('base');
  repo.git('switch', '-qc', 'feature');
  repo.put(
    'lambda/v2-orchestrator/index.js',
    `export const run = async (ctx) => {
  await ctx.step('load', () => 1);
  await ctx.step('notify', () => 3);
  await ctx.step('finish', () => 2);
};
`,
  );
  repo.put(
    'lambda/demo/index.js',
    `export const answer = (value) => {
  if (value > 1) {
    return value * 2;
  }
  return value;
};
`,
  );
  repo.put('lambda/demo/unloaded.js', 'export const unused = () => 1;\n');
  repo.put('lambda/demo/test/index.test.js', 'not valid JavaScript {{{');
  repo.put('frontend/src/view.ts', 'export const view = (value: number) => value + 1;\n');
  repo.put('docs/index.md', '# Documentation\n');
  const head = repo.commit('feature');
  const files = {
    [join(repo.cwd, 'lambda/demo/index.js')]: {
      statementMap: { 0: at(1, 6), 1: at(2, 4), 2: at(3), 3: at(5) },
      s: { 0: 1, 1: 2, 2: 0, 3: 2 },
      branchMap: { 0: { type: 'if', loc: at(2, 4), locations: [at(2, 4), at(2, 4)] } },
      b: { 0: [0, 2] },
    },
    [join(repo.cwd, 'lambda/v2-orchestrator/index.js')]: {
      statementMap: { 0: at(1, 5), 1: at(2), 2: at(3), 3: at(4) },
      s: { 0: 1, 1: 1, 2: 1, 3: 1 },
      branchMap: {},
      b: {},
    },
    '/elsewhere/lambda/demo/unloaded.js': { statementMap: {}, s: {}, branchMap: {}, b: {} },
  };
  let requested;
  const evidence = await gatherEvidence({
    cwd: repo.cwd,
    base: 'main',
    coverage: (mergeBase) => {
      requested = mergeBase;
      return { files, passed: true, source: 'supplied' };
    },
  });
  assert.equal(requested, base);
  assert.equal(evidence.mergeBase, base);
  assert.equal(evidence.head, head);
  assert.equal(evidence.changedFiles, 6);
  assert.deepEqual(evidence.sensitivePaths, [
    {
      category: 'Orchestration and execution state',
      level: 'medium',
      paths: ['lambda/v2-orchestrator/index.js'],
    },
  ]);
  assert.deepEqual(evidence.orchestratorSteps, [
    {
      path: 'lambda/v2-orchestrator/index.js',
      added: ["step 'notify'"],
      removed: [],
      reordered: false,
    },
  ]);
  assert.deepEqual(evidence.complexity.increases, []);
  assert.equal(evidence.coverage.status, 'complete');
  assert.deepEqual(evidence.risk, {
    tier: 'high',
    reasons: [
      { level: 'high', reason: 'orchestrator steps changed in lambda/v2-orchestrator/index.js' },
      { level: 'medium', reason: 'Orchestration and execution state: 1 changed file' },
      { level: 'medium', reason: '1 changed line never executed' },
      { level: 'medium', reason: 'lambda/demo/unloaded.js is loaded by no test that ran' },
      { level: 'medium', reason: 'test protection not measured for 1 changed source file' },
    ],
  });
  assert.deepEqual(
    evidence.untested.toSorted((a, b) => a.path.localeCompare(b.path)),
    [
      {
        path: 'frontend/src/view.ts',
        status: 'not-measured',
        reason: 'this command does not collect frontend coverage',
      },
      {
        path: 'lambda/demo/index.js',
        status: 'measured',
        lines: [{ start: 3, end: 3, function: 'answer', complexity: 1 }],
        branches: [
          { line: 2, type: 'if', untaken: 1, sides: 2, function: 'answer', complexity: 1 },
        ],
      },
      {
        path: 'lambda/demo/unloaded.js',
        status: 'not-loaded',
        reason: 'no test that ran loads this file',
        changed: 1,
      },
      { path: 'lambda/v2-orchestrator/index.js', status: 'measured', lines: [], branches: [] },
    ],
  );
  const markdown = renderEvidence(evidence);
  assert.match(
    markdown,
    /\*\*Orchestration and execution state:\*\* `lambda\/v2-orchestrator\/index\.js`/,
  );
  assert.match(markdown, /`lambda\/v2-orchestrator\/index\.js`: added `step 'notify'`\./);
  assert.match(markdown, /No function above 15 became more complex or was added\./);
  assert.match(markdown, /\| `lambda\/demo\/index\.js:3` \| `answer` \(1\) \| never executed \|/);
  assert.match(
    markdown,
    /`lambda\/demo\/index\.js:2` \| `answer` \(1\) \| 1 of 2 sides of this `if` never taken/,
  );
  assert.match(
    markdown,
    /`lambda\/demo\/unloaded\.js` \| whole file \| no test that ran loads this file \(1 changed line\)/,
  );
  assert.match(
    markdown,
    /- `frontend\/src\/view\.ts`: this command does not collect frontend coverage\./,
  );

  // A file edited after the reviewed commit has line numbers that no longer match.
  repo.put('lambda/demo/index.js', 'export const answer = () => 0;\n');
  const dirty = await gatherEvidence({
    cwd: repo.cwd,
    base: 'main',
    coverage: () => ({ files, passed: false, source: 'supplied' }),
  });
  assert.equal(dirty.coverage.status, 'partial');
  assert.deepEqual(
    dirty.untested.find((file) => file.path === 'lambda/demo/index.js'),
    {
      path: 'lambda/demo/index.js',
      status: 'not-measured',
      reason: 'the working tree differs from the reviewed commit',
    },
  );
  assert.match(renderEvidence(dirty), /Tests failed or were interrupted/);
});

test('coverage is not requested without a changed backend source file', async (t) => {
  const repo = repository(t);
  repo.put('package.json', '{"type":"module"}');
  repo.put('docs/index.md', '# Docs\n');
  repo.put('lambda/demo/index.js', 'export const answer = 1;\n');
  repo.commit('base');
  repo.git('switch', '-qc', 'feature');
  repo.put('docs/index.md', '# Documentation\n');
  repo.put('.github/workflows/lint.yml', 'name: Lint\n');
  repo.commit('docs');
  const evidence = await gatherEvidence({
    cwd: repo.cwd,
    base: 'main',
    coverage: () => assert.fail('coverage must not be measured'),
  });
  assert.deepEqual(evidence.coverage, {
    status: 'not-needed',
    reason: 'no backend source file changed',
  });
  assert.deepEqual(evidence.untested, []);
  const markdown = renderEvidence(evidence);
  assert.match(markdown, /\*\*CI and repository automation:\*\* `\.github\/workflows\/lint\.yml`/);
  assert.match(
    markdown,
    /## Orchestrator steps\n\nDurable calls .*\n\nNo changed file adds, removes or reorders one\./,
  );
  assert.match(markdown, /Backend coverage was not measured: no backend source file changed\./);
  assert.deepEqual(evidence.risk, {
    tier: 'high',
    reasons: [{ level: 'high', reason: 'CI and repository automation: 1 changed file' }],
  });
  assert.match(markdown, /## Risk tier: high\n/);
});

test('the command prints the evidence and writes it outside the checkout', (t) => {
  const repo = repository(t);
  const outputDir = mkdtempSync(join(tmpdir(), 'review-evidence-output-'));
  t.after(() => rmSync(outputDir, { recursive: true, force: true }));
  repo.put('package.json', '{"type":"module"}');
  repo.put('lambda/demo/index.js', 'export const answer = 1;\n');
  repo.commit('base');
  repo.git('switch', '-qc', 'feature');
  repo.put('lambda/demo/index.js', 'export const answer = 2;\n');
  repo.put('lambda/shared/authz.js', 'export const allow = () => true;\n');
  repo.commit('feature');
  const run = (...args) =>
    spawnSync(process.execPath, [script, '--base', 'main', '--output-dir', outputDir, ...args], {
      cwd: repo.cwd,
      encoding: 'utf8',
    });

  const skipped = run('--skip-tests');
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(
    skipped.stdout,
    /\*\*Authorization and credentials:\*\* `lambda\/shared\/authz\.js`/,
  );
  assert.match(skipped.stdout, /Backend coverage was not measured: no coverage was collected\./);
  assert.match(
    skipped.stdout,
    /## Risk tier: high\n[^#]*- high: Authorization and credentials: 1 changed file\n- medium: backend coverage not collected\n/,
  );
  assert.equal(readFileSync(join(outputDir, 'evidence.md'), 'utf8'), skipped.stdout);
  assert.equal(JSON.parse(readFileSync(join(outputDir, 'evidence.json'), 'utf8')).schemaVersion, 1);
  assert.equal(repo.git('status', '--porcelain'), '');

  // A reviewer can run a trusted copy of the script from another checkout,
  // reached through a symlink, against this one.
  const tools = join(outputDir, 'tools');
  symlinkSync(join(root, 'scripts'), tools);
  const linked = spawnSync(
    process.execPath,
    [
      join(tools, 'review-evidence.mjs'),
      '--base',
      'main',
      '--output-dir',
      outputDir,
      '--skip-tests',
    ],
    { cwd: repo.cwd, encoding: 'utf8' },
  );
  assert.equal(linked.status, 0, linked.stderr);
  assert.equal(linked.stdout, skipped.stdout);

  const missing = run('--coverage', 'missing.json');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Review evidence failed: .*missing\.json: no such coverage report/);
});
