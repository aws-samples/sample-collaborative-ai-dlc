import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  NATIVE_PROGRESS_ID_CHARACTERS,
  NATIVE_PROGRESS_NAME_CHARACTERS,
  NATIVE_PROGRESS_PHASES,
  NATIVE_PROGRESS_STAGES,
  NATIVE_STAGE_STATES,
  NATIVE_TURN,
  nativeCurrentStage,
  nativePlanOf,
  nativePlanView,
  nativeStageInstanceId,
  nativeStageRows,
  nativeStageWrites,
  readNativePlan,
  readNativeProgress,
  shownNativePlace,
  shownNativeProgress,
} from '../native-progress.js';

// What a turn reports of a methodology with three phases: a stage in each of
// the five states, and one that this run leaves out.
const REPORT = {
  scope: 'feature',
  phases: [
    {
      id: 'inception',
      name: 'Inception',
      stages: [
        { id: 'workspace-detection', state: 'done' },
        { id: 'reverse-engineering', excluded: true },
        { id: 'requirements-analysis', state: 'waiting' },
      ],
    },
    {
      id: 'construction',
      name: 'Construction',
      stages: [
        { id: 'functional-design', state: 'running' },
        { id: 'code-generation', state: 'pending' },
        { id: 'build-and-test', state: 'skipped' },
      ],
    },
    { id: 'operations', name: 'Operations', stages: [{ id: 'deployment', state: 'pending' }] },
  ],
};
// The plan of that report: the tree without its states.
const PLAN = {
  scope: 'feature',
  phases: [
    {
      id: 'inception',
      name: 'Inception',
      stages: [
        { id: 'workspace-detection' },
        { id: 'reverse-engineering', excluded: true },
        { id: 'requirements-analysis' },
      ],
    },
    {
      id: 'construction',
      name: 'Construction',
      stages: [{ id: 'functional-design' }, { id: 'code-generation' }, { id: 'build-and-test' }],
    },
    { id: 'operations', name: 'Operations', stages: [{ id: 'deployment' }] },
  ],
};
// The stages of the report that the run does not leave out, in their order,
// each with its phase.
const STAGES = [
  ['workspace-detection', 'inception'],
  ['requirements-analysis', 'inception'],
  ['functional-design', 'construction'],
  ['code-generation', 'construction'],
  ['build-and-test', 'construction'],
  ['deployment', 'operations'],
];
const EXECUTION = 'e-progress';

// A tree of one phase with one stage, and what a case changes of it.
const stage = (change = {}) => ({ id: 'intent-capture', state: 'pending', ...change });
const phase = (change = {}) => ({
  id: 'inception',
  name: 'Inception',
  stages: [stage()],
  ...change,
});
const tree = (change = {}) => ({ phases: [phase()], ...change });
// A tree of `phases` phases with `stages` stages each.
const numbered = (length, entry) => Array.from({ length }, (_unused, index) => entry(index));
const treeOf = (phases, stages) => ({
  phases: numbered(phases, (p) => ({
    id: `phase-${p}`,
    name: `Phase ${p}`,
    stages: numbered(stages, (s) => ({ id: `stage-${p}-${s}`, state: 'pending' })),
  })),
});
const stagesOf = (read) => read.phases.flatMap((entry) => entry.stages);

// A stage row as the store holds it, of which the progress reads four fields.
const stored = (stageId, state, phaseId = 'inception') => ({
  pk: `EXEC#${EXECUTION}`,
  sk: `STAGE#${nativeStageInstanceId(EXECUTION, stageId)}`,
  type: 'Stage',
  executionId: EXECUTION,
  stageInstanceId: nativeStageInstanceId(EXECUTION, stageId),
  stageId,
  phase: phaseId,
  state,
  attempt: 0,
  orchestratorRunId: 'run-1',
  startedAt: null,
  updatedAt: '2026-12-14T10:00:00.000Z',
});
// The same stage as a row that is due.
const due = (stageId, state, phaseId = 'inception') => ({
  stageInstanceId: nativeStageInstanceId(EXECUTION, stageId),
  stageId,
  phase: phaseId,
  state,
});

describe('the progress a turn reports', () => {
  it('is taken as it was reported: the scope, and every phase with its id, its name and its stages', () => {
    expect(readNativeProgress(REPORT)).toEqual(REPORT);
  });

  it('knows five states of a stage', () => {
    expect(NATIVE_STAGE_STATES).toEqual(['pending', 'running', 'waiting', 'done', 'skipped']);
  });

  it.each(['pending', 'running', 'waiting', 'done', 'skipped'])(
    'takes a stage that is %s',
    (state) => {
      const read = readNativeProgress(tree({ phases: [phase({ stages: [stage({ state })] })] }));
      expect(stagesOf(read)).toEqual([{ id: 'intent-capture', state }]);
    },
  );

  it.each([
    ['names none', {}],
    ['names null', { scope: null }],
  ])('holds null for the scope of a tree that %s', (_label, change) => {
    expect(readNativeProgress(tree(change))).toEqual({ scope: null, phases: [phase()] });
  });

  it('keeps no state of a stage that the run leaves out, also when one is given', () => {
    const read = readNativeProgress(
      tree({
        phases: [
          phase({
            stages: [
              stage(),
              { id: 'reverse-engineering', excluded: true, state: 'running' },
              { id: 'user-stories', excluded: true },
            ],
          }),
        ],
      }),
    );
    expect(stagesOf(read)).toEqual([
      { id: 'intent-capture', state: 'pending' },
      { id: 'reverse-engineering', excluded: true },
      { id: 'user-stories', excluded: true },
    ]);
  });

  it('drops what it does not know of a tree, of a phase and of a stage', () => {
    const read = readNativeProgress({
      scope: 'feature',
      generatedAt: '2026-12-14T10:00:00.000Z',
      phases: [
        {
          id: 'inception',
          name: 'Inception',
          order: 1,
          stages: [
            { id: 'intent-capture', state: 'done', startedAt: 'T', artifacts: ['intent.md'] },
            { id: 'user-stories', excluded: true, reason: 'not in this scope' },
          ],
        },
      ],
    });
    expect(read).toEqual({
      scope: 'feature',
      phases: [
        {
          id: 'inception',
          name: 'Inception',
          stages: [
            { id: 'intent-capture', state: 'done' },
            { id: 'user-stories', excluded: true },
          ],
        },
      ],
    });
  });

  // The bounds: a tree at a bound is taken whole, and one past it not at all.
  it('takes a tree with as many phases and as many stages as the bounds allow', () => {
    const stagesEach = NATIVE_PROGRESS_STAGES / NATIVE_PROGRESS_PHASES;
    const widest = treeOf(NATIVE_PROGRESS_PHASES, stagesEach);
    const read = readNativeProgress(widest);
    expect(read.phases).toHaveLength(NATIVE_PROGRESS_PHASES);
    expect(stagesOf(read)).toHaveLength(NATIVE_PROGRESS_STAGES);
    expect(read).toEqual({ scope: null, ...widest });
  });

  it('takes ids and names of exactly the length of their bounds', () => {
    const id = (name) => name.padEnd(NATIVE_PROGRESS_ID_CHARACTERS, 'x');
    const name = 'N'.repeat(NATIVE_PROGRESS_NAME_CHARACTERS);
    const widest = {
      scope: name,
      phases: [{ id: id('phase'), name, stages: [{ id: id('stage'), state: 'pending' }] }],
    };
    expect(readNativeProgress(widest)).toEqual(widest);
  });

  const LONG_ID = 'a'.repeat(NATIVE_PROGRESS_ID_CHARACTERS + 1);
  const LONG_NAME = 'N'.repeat(NATIVE_PROGRESS_NAME_CHARACTERS + 1);
  const phaseWith = (change) => tree({ phases: [phase(change)] });
  const stageWith = (change) => phaseWith({ stages: [stage(change)] });
  const stateless = ({ state: _state, ...rest }) => rest;

  it.each([
    ['a tree without phases', { scope: 'feature' }],
    ['phases that are no list', tree({ phases: { inception: phase() } })],
    ['phases that are a text', tree({ phases: 'inception' })],
    ['an empty list of phases', tree({ phases: [] })],
    ['more phases than the bound', treeOf(NATIVE_PROGRESS_PHASES + 1, 1)],
    ['a tree without any stage', tree({ phases: [phase({ stages: [] })] })],
    [
      'phases that hold no stage between them',
      tree({ phases: [phase({ stages: [] }), phase({ id: 'construction', stages: [] })] }),
    ],
    ['a phase whose stages are no list', phaseWith({ stages: stage() })],
    ['a phase without stages', phaseWith({ stages: undefined })],
    [
      'one stage more than the bound, in sum over the phases',
      (() => {
        const over = treeOf(
          NATIVE_PROGRESS_PHASES,
          NATIVE_PROGRESS_STAGES / NATIVE_PROGRESS_PHASES,
        );
        over.phases[0].stages.push({ id: 'one-more', state: 'pending' });
        return over;
      })(),
    ],
    ['a phase that is no object', tree({ phases: ['inception'] })],
    ['a phase that is a list', tree({ phases: [[phase()]] })],
    ['a stage that is no object', phaseWith({ stages: ['intent-capture'] })],

    ['a phase without an id', phaseWith({ id: undefined })],
    ['an empty phase id', phaseWith({ id: '' })],
    ['a phase id in upper case', phaseWith({ id: 'Inception' })],
    ['a phase id with a space', phaseWith({ id: 'inception phase' })],
    ['a phase id that begins with a hyphen', phaseWith({ id: '-inception' })],
    ['a phase id that is a number', phaseWith({ id: 1 })],
    ['a phase id longer than the bound', phaseWith({ id: LONG_ID })],
    ['a stage without an id', stageWith({ id: undefined })],
    ['an empty stage id', stageWith({ id: '' })],
    ['a stage id in upper case', stageWith({ id: 'Intent-Capture' })],
    ['a stage id with an underscore', stageWith({ id: 'intent_capture' })],
    ['a stage id with a dot', stageWith({ id: 'intent.capture' })],
    ['a stage id with a letter outside of a to z', stageWith({ id: 'entwürfe' })],
    ['a stage id that ends in a line break', stageWith({ id: 'intent-capture\n' })],
    ['a stage id that is a number', stageWith({ id: 7 })],
    ['a stage id longer than the bound', stageWith({ id: LONG_ID })],
    [
      'a stage id of a stage that is left out, of another form',
      stageWith({ id: 'A', excluded: true }),
    ],

    ['a phase without a name', phaseWith({ name: undefined })],
    ['an empty name', phaseWith({ name: '' })],
    ['a name of spaces alone', phaseWith({ name: '   ' })],
    ['a name that is a number', phaseWith({ name: 1 })],
    ['a name longer than the bound', phaseWith({ name: LONG_NAME })],
    ['a name over two lines', phaseWith({ name: 'Inception\nand more' })],
    ['a name with a carriage return in it', phaseWith({ name: 'Inception\rand more' })],

    ['a stage without a state', phaseWith({ stages: [stateless(stage())] })],
    ['a state of null', stageWith({ state: null })],
    ['a state in upper case', stageWith({ state: 'RUNNING' })],
    ['a state of a stage row', stageWith({ state: 'SUCCEEDED' })],
    ['a state that the host does not know', stageWith({ state: 'failed' })],
    ['a state that is a number', stageWith({ state: 1 })],

    ['a stage named twice in a phase', phaseWith({ stages: [stage(), stage({ state: 'done' })] })],
    [
      'a stage named twice across two phases',
      tree({ phases: [phase(), phase({ id: 'construction' })] }),
    ],
    [
      'a stage named once with a state and once as left out',
      phaseWith({ stages: [stage(), { id: 'intent-capture', excluded: true }] }),
    ],
    [
      'a phase id named twice',
      tree({ phases: [phase(), phase({ stages: [stage({ id: 'user-stories' })] })] }),
    ],

    ['an empty scope', tree({ scope: '' })],
    ['a scope of spaces alone', tree({ scope: '  ' })],
    ['a scope over two lines', tree({ scope: 'feature\nand more' })],
    ['a scope longer than the bound', tree({ scope: LONG_NAME })],
    ['a scope that is a number', tree({ scope: 7 })],
    ['a scope of zero', tree({ scope: 0 })],
    ['a scope of false', tree({ scope: false })],
    ['a scope that is an object', tree({ scope: { name: 'feature' } })],
    ['a scope that is a list', tree({ scope: ['feature'] })],
  ])('is not taken at all with %s', (_label, reported) => {
    expect(readNativeProgress(reported)).toBeNull();
  });

  // Every case above changes one thing of a tree that is taken as it is.
  it('takes the tree that the refused ones are made from', () => {
    expect(readNativeProgress(tree())).toEqual({ scope: null, phases: [phase()] });
    expect(
      readNativeProgress(
        tree({
          phases: [phase(), phase({ id: 'construction', stages: [stage({ id: 'user-stories' })] })],
        }),
      ),
    ).not.toBeNull();
  });

  it('leaves out nothing of a tree to make the rest fit: one stage of another form refuses all', () => {
    const report = structuredClone(REPORT);
    report.phases[2].stages[0].state = 'blocked';
    expect(readNativeProgress(report)).toBeNull();
  });

  it.each([
    ['null', null],
    ['nothing', undefined],
    ['a text', 'inception: done'],
    ['a number', 7],
    ['true', true],
    ['a list', [phase()]],
    ['a list that holds null', [null]],
    ['an empty object', {}],
    ['phases of null', { phases: null }],
    ['a phase of null', { phases: [null] }],
    ['a phase of null among phases', { phases: [phase(), null] }],
    ['an empty phase', { phases: [{}] }],
    ['a phase whose every field is null', { phases: [{ id: null, name: null, stages: null }] }],
    ['a stage of null', { phases: [phase({ stages: [null] })] }],
    ['a stage of null among stages', { phases: [phase({ stages: [stage(), null] })] }],
    ['an empty stage', { phases: [phase({ stages: [{}] })] }],
    [
      'a stage whose every field is null',
      { phases: [phase({ stages: [{ id: null, state: null }] })] },
    ],
    ['a stage that is a list', { phases: [phase({ stages: [[]] })] }],
    ['a scope and phases of null', { scope: null, phases: null }],
  ])('answers null and does not throw for %s', (_label, value) => {
    let read;
    expect(() => {
      read = readNativeProgress(value);
    }).not.toThrow();
    expect(read).toBeNull();
    expect(() => readNativePlan(value)).not.toThrow();
    expect(readNativePlan(value)).toBeNull();
  });
});

describe('the plan of a native intent', () => {
  it('is the tree of a report without the states of its stages', () => {
    expect(nativePlanOf(readNativeProgress(REPORT))).toEqual(PLAN);
  });

  it('is read back as it was written, also after it was stored as JSON', () => {
    const plan = nativePlanOf(readNativeProgress(REPORT));
    expect(readNativePlan(plan)).toEqual(plan);
    expect(readNativePlan(JSON.parse(JSON.stringify(plan)))).toEqual(plan);
  });

  it('is read back with null for the scope of a report that named none', () => {
    const plan = nativePlanOf(readNativeProgress(tree()));
    expect(plan).toEqual({
      scope: null,
      phases: [{ id: 'inception', name: 'Inception', stages: [{ id: 'intent-capture' }] }],
    });
    expect(readNativePlan(JSON.parse(JSON.stringify(plan)))).toEqual(plan);
  });

  it('holds no state: a report that is read as a plan loses them', () => {
    expect(readNativePlan(REPORT)).toEqual(PLAN);
  });

  it.each([
    ['no plan', undefined],
    ['null', null],
    ['a plan without phases', { scope: 'feature' }],
    ['a plan without any stage', { scope: 'feature', phases: [phase({ stages: [] })] }],
    [
      'a plan that names a stage twice',
      { phases: [phase({ stages: [{ id: 'intent-capture' }, { id: 'intent-capture' }] })] },
    ],
    ['a plan with an id of another form', { phases: [phase({ stages: [{ id: 'Intent' }] })] }],
    ['a plan with a scope over two lines', { scope: 'a\nb', phases: PLAN.phases }],
    ['a plan with more phases than the bound', treeOf(NATIVE_PROGRESS_PHASES + 1, 1)],
  ])('is not read from %s', (_label, plan) => {
    expect(readNativePlan(plan)).toBeNull();
  });
});

describe('the id of the row of a stage of a native intent', () => {
  it('follows from the execution and the stage, so the same stage has the same row', () => {
    expect(nativeStageInstanceId('e-1', 'code-generation')).toBe(
      nativeStageInstanceId('e-1', 'code-generation'),
    );
  });

  it('is another for another execution and for another stage', () => {
    const id = nativeStageInstanceId('e-1', 'code-generation');
    expect(nativeStageInstanceId('e-2', 'code-generation')).not.toBe(id);
    expect(nativeStageInstanceId('e-1', 'build-and-test')).not.toBe(id);
  });

  it('has the form of the id of a stage row', () => {
    expect(nativeStageInstanceId('e-1', 'code-generation')).toMatch(/^si-[0-9a-f]{16}$/);
    expect(nativeStageInstanceId('8d4a1b9e-6f0c-4c1d-9a55-0e2f4a6b7c8d', 'a')).toMatch(
      /^si-[0-9a-f]{16}$/,
    );
  });
});

describe('the stage rows that are due after a turn', () => {
  const progress = readNativeProgress(REPORT);

  it('are one for every stage that the run does not leave out, in the order of the tree, each with its phase', () => {
    const rows = nativeStageRows({ executionId: EXECUTION, progress, turn: NATIVE_TURN.GOES_ON });
    expect(rows.map((row) => [row.stageId, row.phase])).toEqual(STAGES);
    expect(rows.map((row) => row.stageInstanceId)).toEqual(
      STAGES.map(([stageId]) => nativeStageInstanceId(EXECUTION, stageId)),
    );
    expect(rows.map((row) => row.stageId)).not.toContain('reverse-engineering');
  });

  it('are made from the report and not from the rows there are', () => {
    const rows = nativeStageRows({
      executionId: EXECUTION,
      progress,
      rows: [stored('a-stage-of-before', 'RUNNING'), stored('workspace-detection', 'FAILED')],
      turn: NATIVE_TURN.GOES_ON,
    });
    expect(rows.map((row) => row.stageId)).toEqual(STAGES.map(([stageId]) => stageId));
    expect(rows[0]).toEqual(due('workspace-detection', 'SUCCEEDED'));
  });

  it('hold the id of the row, the stage, its phase and its state, and nothing else', () => {
    const rows = nativeStageRows({ executionId: EXECUTION, progress, turn: NATIVE_TURN.WAITS });
    expect(rows).toEqual([
      due('workspace-detection', 'SUCCEEDED'),
      due('requirements-analysis', 'WAITING_FOR_HUMAN'),
      due('functional-design', 'WAITING_FOR_HUMAN', 'construction'),
      due('code-generation', 'PENDING', 'construction'),
      due('build-and-test', 'SKIPPED', 'construction'),
      due('deployment', 'PENDING', 'operations'),
    ]);
  });
});

// ── The state of a row, by what a turn reports and by the point of the turn ──
// The two tables below are the whole mapping. A decision on the stage that is
// in progress (`running`) is open: to change the mapping, change the tables
// and nothing else of this block.
describe('the state of a stage row at a point of a turn', () => {
  const { BEGINS, GOES_ON, WAITS, FAILED, DONE } = NATIVE_TURN;

  // With a report: the state a stage was reported in, and the state of its row
  // when the turn ended in each way.
  const AFTER = [GOES_ON, WAITS, FAILED, DONE];
  const REPORTED = [
    // reported    goes on              waits                failed               done
    ['pending', 'PENDING', 'PENDING', 'PENDING', 'PENDING'],
    ['running', 'RUNNING', 'WAITING_FOR_HUMAN', 'FAILED', 'RUNNING'],
    ['waiting', 'WAITING_FOR_HUMAN', 'WAITING_FOR_HUMAN', 'WAITING_FOR_HUMAN', 'WAITING_FOR_HUMAN'],
    ['done', 'SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED'],
    ['skipped', 'SKIPPED', 'SKIPPED', 'SKIPPED', 'SKIPPED'],
  ];

  // Without a report: the state a row is in, and the state it is to have when
  // a turn begins and when one ended in each way.
  const POINTS = [BEGINS, GOES_ON, WAITS, FAILED, DONE];
  const HELD = [
    // the row is  begins     goes on    waits                failed     done
    ['PENDING', 'PENDING', 'PENDING', 'PENDING', 'PENDING', 'PENDING'],
    ['RUNNING', 'RUNNING', 'RUNNING', 'WAITING_FOR_HUMAN', 'FAILED', 'RUNNING'],
    [
      'WAITING_FOR_HUMAN',
      'RUNNING',
      'WAITING_FOR_HUMAN',
      'WAITING_FOR_HUMAN',
      'WAITING_FOR_HUMAN',
      'WAITING_FOR_HUMAN',
    ],
    // A run that waits with a stage that failed is a resume that met an
    // execution that is switched off: no turn of it began, and it waits.
    ['FAILED', 'RUNNING', 'FAILED', 'WAITING_FOR_HUMAN', 'FAILED', 'FAILED'],
    ['SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED'],
    ['SKIPPED', 'SKIPPED', 'SKIPPED', 'SKIPPED', 'SKIPPED', 'SKIPPED'],
  ];

  const cases = (table, points) =>
    table.flatMap(([from, ...states]) => points.map((turn, index) => [from, turn, states[index]]));

  it('names the five points of a turn the host knows', () => {
    expect(new Set(Object.values(NATIVE_TURN))).toEqual(new Set(POINTS));
    expect(REPORTED.map(([reported]) => reported)).toEqual(NATIVE_STAGE_STATES);
  });

  it.each(cases(REPORTED, AFTER))(
    'a stage reported as %s has a row, after a turn that %s, that is %s',
    (reported, turn, state) => {
      const progress = readNativeProgress(
        tree({ phases: [phase({ stages: [stage({ state: reported })] })] }),
      );
      expect(nativeStageRows({ executionId: EXECUTION, progress, turn })).toEqual([
        due('intent-capture', state),
      ]);
    },
  );

  it.each(cases(HELD, POINTS))(
    'without a report a row that is %s is, at the point where a turn %s, %s',
    (held, turn, state) => {
      expect(
        nativeStageRows({ executionId: EXECUTION, rows: [stored('intent-capture', held)], turn }),
      ).toEqual([due('intent-capture', state)]);
    },
  );

  it('without a report keeps the rows there are, in their order, with their ids and phases', () => {
    const rows = [
      stored('workspace-detection', 'SUCCEEDED'),
      stored('requirements-analysis', 'WAITING_FOR_HUMAN'),
      stored('functional-design', 'PENDING', 'construction'),
    ];
    expect(nativeStageRows({ executionId: EXECUTION, rows, turn: GOES_ON })).toEqual([
      due('workspace-detection', 'SUCCEEDED'),
      due('requirements-analysis', 'WAITING_FOR_HUMAN'),
      due('functional-design', 'PENDING', 'construction'),
    ]);
  });

  it('without a report holds null for the phase of a row that has none', () => {
    const { phase: _phase, ...row } = stored('intent-capture', 'PENDING');
    expect(nativeStageRows({ executionId: EXECUTION, rows: [row], turn: BEGINS })).toEqual([
      due('intent-capture', 'PENDING', null),
    ]);
  });

  it.each(POINTS)('is due for no stage before the first report, when a turn %s', (turn) => {
    expect(nativeStageRows({ executionId: EXECUTION, turn })).toEqual([]);
    expect(nativeStageRows({ executionId: EXECUTION, progress: null, rows: [], turn })).toEqual([]);
  });
});

// No stage row of a native intent is deleted: what is written are rows, and a
// row of a stage that is no longer due stays as it is.
describe('what is written so that the stage rows say what is due', () => {
  const HELD = [
    stored('workspace-detection', 'SUCCEEDED'),
    stored('requirements-analysis', 'WAITING_FOR_HUMAN'),
    stored('functional-design', 'PENDING', 'construction'),
    stored('a-stage-without-a-phase', 'PENDING', null),
  ];
  const DUE = [
    due('workspace-detection', 'SUCCEEDED'),
    due('requirements-analysis', 'WAITING_FOR_HUMAN'),
    due('functional-design', 'PENDING', 'construction'),
    due('a-stage-without-a-phase', 'PENDING', null),
  ];
  // The ids of the rows that an answer names, in whatever place it names them.
  const named = (answer, rows) =>
    rows.map((row) => row.stageInstanceId).filter((id) => JSON.stringify(answer).includes(id));

  it('is nothing for rows that are as they are due, so a report that is written twice writes once', () => {
    expect(nativeStageWrites(HELD, DUE)).toEqual([]);
  });

  it('is nothing for the rows of a report against the rows that the same report left', () => {
    const progress = readNativeProgress(REPORT);
    const first = nativeStageRows({ executionId: EXECUTION, progress, turn: NATIVE_TURN.WAITS });
    const left = first.map((row) => ({ ...stored(row.stageId, row.state, row.phase) }));
    const again = nativeStageRows({
      executionId: EXECUTION,
      progress,
      rows: left,
      turn: NATIVE_TURN.WAITS,
    });
    expect(nativeStageWrites(left, again)).toEqual([]);
  });

  it.each([
    ['whose state changed', due('functional-design', 'RUNNING', 'construction')],
    ['whose phase changed and nothing else', due('functional-design', 'PENDING', 'inception')],
    ['that gained a phase', due('a-stage-without-a-phase', 'PENDING', 'inception')],
    ['that lost its phase', due('functional-design', 'PENDING', null)],
  ])('is the row %s, and no other', (_label, changed) => {
    const dueNow = DUE.map((row) => (row.stageId === changed.stageId ? changed : row));
    expect(nativeStageWrites(HELD, dueNow)).toEqual([changed]);
  });

  it('is the row of a stage that is new', () => {
    const added = due('code-generation', 'PENDING', 'construction');
    expect(nativeStageWrites(HELD, [...DUE, added])).toEqual([added]);
  });

  it('is nothing for the row of a stage that is no longer due: it is in no list, and nothing says to remove it', () => {
    const answer = nativeStageWrites(HELD, DUE.slice(0, 3));
    // A list of rows to write and nothing beside it, and this row is not one.
    expect(answer).toEqual([]);
    expect(named(answer, HELD)).toEqual([]);
  });

  it('is the row that a report brings, and nothing for the rows of the stages it names no longer', () => {
    const replaced = due('code-generation', 'RUNNING', 'construction');
    const answer = nativeStageWrites(HELD, [DUE[0], replaced]);
    expect(answer).toEqual([replaced]);
    expect(named(answer, HELD)).toEqual([]);
  });

  it('is nothing for a stage that a later report leaves out, and the rows that changed beside it', () => {
    const first = readNativeProgress(REPORT);
    const left = nativeStageRows({
      executionId: EXECUTION,
      progress: first,
      turn: NATIVE_TURN.GOES_ON,
    }).map((row) => stored(row.stageId, row.state, row.phase));
    // The run leaves the code generation out from here on, and the design is done.
    const later = structuredClone(REPORT);
    later.phases[1].stages[0] = { id: 'functional-design', state: 'done' };
    later.phases[1].stages[1] = { id: 'code-generation', excluded: true };
    const dueNow = nativeStageRows({
      executionId: EXECUTION,
      progress: readNativeProgress(later),
      rows: left,
      turn: NATIVE_TURN.GOES_ON,
    });

    const answer = nativeStageWrites(left, dueNow);
    expect(answer).toEqual([due('functional-design', 'SUCCEEDED', 'construction')]);
    expect(named(answer, left)).toEqual([nativeStageInstanceId(EXECUTION, 'functional-design')]);
  });

  it('is every row that is due when there are none, so rows that were deleted come back', () => {
    expect(nativeStageWrites([], DUE)).toEqual(DUE);
  });

  it('is nothing when no row is due, whatever rows there are', () => {
    const answer = nativeStageWrites(HELD, []);
    expect(answer).toEqual([]);
    expect(named(answer, HELD)).toEqual([]);
  });

  it('is nothing when there are no rows and none is due', () => {
    expect(nativeStageWrites([], [])).toEqual([]);
  });
});

describe('the stage a native intent is at', () => {
  const at = (stageId, phaseId) => ({ currentPhase: phaseId, currentStage: stageId });

  it.each([
    [
      'the first stage that waits for a member, before one that runs',
      [
        due('workspace-detection', 'SUCCEEDED'),
        due('requirements-analysis', 'RUNNING'),
        due('functional-design', 'WAITING_FOR_HUMAN', 'construction'),
        due('code-generation', 'WAITING_FOR_HUMAN', 'construction'),
        due('build-and-test', 'FAILED', 'construction'),
      ],
      at('functional-design', 'construction'),
    ],
    [
      'the first stage that runs when none waits, before one that failed',
      [
        due('workspace-detection', 'FAILED'),
        due('requirements-analysis', 'PENDING'),
        due('functional-design', 'RUNNING', 'construction'),
        due('code-generation', 'RUNNING', 'construction'),
      ],
      at('functional-design', 'construction'),
    ],
    [
      'the first stage that failed when none waits or runs',
      [
        due('workspace-detection', 'SUCCEEDED'),
        due('requirements-analysis', 'FAILED'),
        due('functional-design', 'FAILED', 'construction'),
        due('code-generation', 'PENDING', 'construction'),
      ],
      at('requirements-analysis', 'inception'),
    ],
    [
      'a stage without a phase, with null for the phase',
      [due('requirements-analysis', 'RUNNING', null)],
      at('requirements-analysis', null),
    ],
  ])('is %s', (_label, rows, expected) => {
    expect(nativeCurrentStage(rows)).toEqual(expected);
  });

  it.each([
    ['there is no row', []],
    [
      'every stage is to come, is done or was skipped',
      [
        due('workspace-detection', 'SUCCEEDED'),
        due('requirements-analysis', 'SKIPPED'),
        due('functional-design', 'PENDING', 'construction'),
      ],
    ],
  ])('is none, with null for the phase and for the stage, when %s', (_label, rows) => {
    expect(nativeCurrentStage(rows)).toEqual({ currentPhase: null, currentStage: null });
  });
});

describe('the plan of a native intent as a page joins stage rows against it', () => {
  it('lists the phases in their order, each with a path of two digits', () => {
    expect(nativePlanView(PLAN).phases).toEqual([
      {
        phaseId: 'inception',
        name: 'Inception',
        kind: 'phase',
        path: '01',
        parentPath: null,
        order: 1,
      },
      {
        phaseId: 'construction',
        name: 'Construction',
        kind: 'phase',
        path: '02',
        parentPath: null,
        order: 2,
      },
      {
        phaseId: 'operations',
        name: 'Operations',
        kind: 'phase',
        path: '03',
        parentPath: null,
        order: 3,
      },
    ]);
  });

  it('lists every stage of a plan with a scope in the order of the tree, with the path of its phase and an order that rises across the phases', () => {
    expect(nativePlanView(PLAN).graph).toEqual({
      nodes: [
        { stageId: 'workspace-detection', phasePath: '01', order: 1 },
        { stageId: 'reverse-engineering', phasePath: '01', order: 2 },
        { stageId: 'requirements-analysis', phasePath: '01', order: 3 },
        { stageId: 'functional-design', phasePath: '02', order: 4 },
        { stageId: 'code-generation', phasePath: '02', order: 5 },
        { stageId: 'build-and-test', phasePath: '02', order: 6 },
        { stageId: 'deployment', phasePath: '03', order: 7 },
      ],
      edges: [],
    });
  });

  it('says under the scope of the plan which stages the run executes and which it leaves out', () => {
    expect(nativePlanView(PLAN).scopeGrid).toEqual({
      feature: {
        'workspace-detection': 'EXECUTE',
        'reverse-engineering': 'SKIP',
        'requirements-analysis': 'EXECUTE',
        'functional-design': 'EXECUTE',
        'code-generation': 'EXECUTE',
        'build-and-test': 'EXECUTE',
        deployment: 'EXECUTE',
      },
    });
  });

  it('holds phases, the grid and the graph, and nothing else', () => {
    expect(Object.keys(nativePlanView(PLAN)).toSorted()).toEqual(['graph', 'phases', 'scopeGrid']);
  });

  it('has no grid for a plan without a scope, and lists the stages the run executes alone', () => {
    const view = nativePlanView({ ...PLAN, scope: null });
    expect(view.scopeGrid).toEqual({});
    expect(view.graph).toEqual({
      nodes: [
        { stageId: 'workspace-detection', phasePath: '01', order: 1 },
        { stageId: 'requirements-analysis', phasePath: '01', order: 2 },
        { stageId: 'functional-design', phasePath: '02', order: 3 },
        { stageId: 'code-generation', phasePath: '02', order: 4 },
        { stageId: 'build-and-test', phasePath: '02', order: 5 },
        { stageId: 'deployment', phasePath: '03', order: 6 },
      ],
      edges: [],
    });
    expect(view.phases).toEqual(nativePlanView(PLAN).phases);
  });

  it('keeps two digits for the path from the tenth phase on, and gives it to the stages of that phase', () => {
    const view = nativePlanView(readNativePlan(treeOf(NATIVE_PROGRESS_PHASES, 1)));
    expect(view.phases.map((entry) => entry.path)).toEqual(
      Array.from({ length: NATIVE_PROGRESS_PHASES }, (_, index) =>
        String(index + 1).padStart(2, '0'),
      ),
    );
    expect(view.phases.slice(8, 11).map((entry) => [entry.path, entry.order])).toEqual([
      ['09', 9],
      ['10', 10],
      ['11', 11],
    ]);
    expect(view.graph.nodes[9]).toEqual({ stageId: 'stage-9-0', phasePath: '10', order: 10 });
    expect(view.graph.nodes.at(-1)).toEqual({
      stageId: `stage-${NATIVE_PROGRESS_PHASES - 1}-0`,
      phasePath: String(NATIVE_PROGRESS_PHASES),
      order: NATIVE_PROGRESS_PHASES,
    });
  });
});

describe('what a page is given of the progress of a native intent', () => {
  const ROWS = [
    stored('workspace-detection', 'SUCCEEDED'),
    stored('requirements-analysis', 'WAITING_FOR_HUMAN'),
  ];
  // Where the row says the intent is.
  const AT = { currentPhase: 'inception', currentStage: 'requirements-analysis' };

  it('is the plan of its row in the shape of a page, and the stage rows as they are', () => {
    const shown = shownNativeProgress({ executionId: EXECUTION, nativePlan: PLAN }, ROWS);
    expect(shown.plan).toEqual(nativePlanView(PLAN));
    expect(shown.plan.phases.map((entry) => entry.phaseId)).toEqual([
      'inception',
      'construction',
      'operations',
    ]);
    expect(shown.stages).toEqual(ROWS);
    expect(Object.keys(shown).toSorted()).toEqual(['plan', 'stages']);
  });

  it('is the plan with no stage rows for a row whose rows are not given', () => {
    expect(shownNativeProgress({ nativePlan: PLAN })).toEqual({
      plan: nativePlanView(PLAN),
      stages: [],
    });
  });

  it('is the plan as it is read: what the row holds beside it is not shown', () => {
    const held = {
      ...PLAN,
      writtenBy: 'run-1',
      phases: PLAN.phases.map((entry) => ({ ...entry, order: 9 })),
    };
    expect(shownNativeProgress({ nativePlan: held }, ROWS).plan).toEqual(nativePlanView(PLAN));
  });

  // The rows that an attempt before left are not the progress of an intent
  // that was started over: without a plan a page is given none of them.
  it.each([
    ['a row without a plan', { executionId: EXECUTION }],
    ['a row whose plan is null', { nativePlan: null }],
    ['no row', null],
    ['nothing in the place of a row', undefined],
    ['a plan without phases', { nativePlan: { scope: 'feature' } }],
    ['a plan with an empty list of phases', { nativePlan: { scope: 'feature', phases: [] } }],
    ['a plan that is a text', { nativePlan: JSON.stringify(PLAN) }],
    ['a plan that is a list', { nativePlan: PLAN.phases }],
    [
      'a plan that names a stage twice',
      {
        nativePlan: {
          phases: [phase({ stages: [{ id: 'intent-capture' }, { id: 'intent-capture' }] })],
        },
      },
    ],
    ['a plan with an id of another form', { nativePlan: { phases: [phase({ id: 'Inception' })] } }],
  ])('is no plan and no stage row for %s, whatever rows there are', (_label, meta) => {
    expect(shownNativeProgress(meta, ROWS)).toEqual({ plan: null, stages: [] });
  });

  // No stage row is deleted, so the rows there are can be of more stages than
  // the plan runs: of a stage that the run left out since, and of the attempt
  // before a start over. The plan says which rows are the stages of the intent.
  describe('of the rows there are', () => {
    // The plan with and without a scope: it leaves the same stage out.
    const PLANS = [
      ['a plan with a scope', PLAN],
      ['a plan without a scope', { ...PLAN, scope: null }],
    ];

    it.each(PLANS)(
      'is not the row of a stage that the run leaves out, for %s',
      (_label, nativePlan) => {
        const left = stored('reverse-engineering', 'SUCCEEDED');
        const shown = shownNativeProgress({ nativePlan }, [ROWS[0], left, ROWS[1]]);
        expect(shown.stages).toEqual(ROWS);
        expect(shown.plan).toEqual(nativePlanView(nativePlan));
      },
    );

    it.each(PLANS)(
      'is not the row of a stage that the plan does not name, for %s',
      (_label, nativePlan) => {
        const before = stored('a-stage-of-before', 'RUNNING');
        const shown = shownNativeProgress({ nativePlan }, [before, ...ROWS]);
        expect(shown.stages).toEqual(ROWS);
        expect(shown.plan).toEqual(nativePlanView(nativePlan));
      },
    );

    it('is the rows of the stages that the plan runs, whole and in the order they came in', () => {
      const rows = [
        stored('deployment', 'PENDING', 'operations'),
        stored('a-stage-of-before', 'FAILED'),
        stored('workspace-detection', 'SUCCEEDED'),
        stored('reverse-engineering', 'WAITING_FOR_HUMAN'),
        stored('functional-design', 'RUNNING', 'construction'),
      ];
      const { stages } = shownNativeProgress({ nativePlan: PLAN }, rows);
      // Not the order of the plan, in which the deployment is the last.
      expect(stages).toEqual([rows[0], rows[2], rows[4]]);
    });

    it('is the plan and no row when every row is of a stage that the plan does not run', () => {
      const rows = [
        stored('a-stage-of-before', 'RUNNING'),
        stored('reverse-engineering', 'FAILED'),
      ];
      expect(shownNativeProgress({ nativePlan: PLAN }, rows)).toEqual({
        plan: nativePlanView(PLAN),
        stages: [],
      });
    });
  });

  // From the launch of a start over until the claim of its loop the row holds
  // the progress of the attempt before, with the mark of the start over.
  describe('for a row that is marked for a start over', () => {
    const HELD = { executionId: EXECUTION, nativePlan: PLAN, ...AT };

    it('is no plan and no stage row, although the row holds a plan and its stages have rows', () => {
      expect(shownNativeProgress(HELD, ROWS)).toEqual({ plan: nativePlanView(PLAN), stages: ROWS });
      expect(shownNativeProgress({ ...HELD, nativeStartOver: true }, ROWS)).toEqual({
        plan: null,
        stages: [],
      });
    });

    it.each([
      ['holds no mark', {}],
      ['holds false for the mark', { nativeStartOver: false }],
    ])('changes nothing for a row that %s', (_label, mark) => {
      expect(shownNativeProgress({ ...HELD, ...mark }, ROWS)).toEqual({
        plan: nativePlanView(PLAN),
        stages: ROWS,
      });
    });
  });
});

describe('where a page is told a native intent is', () => {
  const PHASES = [{ id: 'inception', name: 'Inception', stages: [{ id: 'intent-capture' }] }];
  // Where the row says the intent is, as the loop wrote it with the plan.
  const AT = { currentPhase: 'inception', currentStage: 'intent-capture' };
  const NOWHERE = { scope: null, currentPhase: null, currentStage: null };

  it('is the scope of the plan, read as the plan is, so that it names the grid of that plan', () => {
    const meta = { nativePlan: { scope: '  Feature.v2  ', phases: PHASES } };
    expect(shownNativePlace(meta).scope).toBe('Feature.v2');
    expect(Object.keys(shownNativeProgress(meta).plan.scopeGrid)).toEqual(['Feature.v2']);
  });

  it('is the scope of the plan and not what the row holds as its scope', () => {
    const meta = { scope: 'bugfix', nativePlan: { scope: 'feature', phases: PHASES } };
    expect(shownNativePlace(meta).scope).toBe('feature');
  });

  it('is the phase and the stage of the row, with the scope of the plan, and nothing else', () => {
    const meta = {
      executionId: EXECUTION,
      nativePlan: { scope: 'feature', phases: PHASES },
      ...AT,
    };
    expect(shownNativePlace(meta)).toEqual({ scope: 'feature', ...AT });
    expect(Object.keys(shownNativePlace(meta)).toSorted()).toEqual([
      'currentPhase',
      'currentStage',
      'scope',
    ]);
  });

  it.each([
    ['a plan without a scope', { phases: PHASES }],
    ['a plan whose scope is null', { scope: null, phases: PHASES }],
  ])('has no scope for %s, and still the phase and the stage of the row', (_label, nativePlan) => {
    expect(shownNativePlace({ nativePlan, ...AT })).toEqual({ scope: null, ...AT });
  });

  it.each([
    ['holds neither', {}],
    ['holds null for both, as at the end of the work', { currentPhase: null, currentStage: null }],
  ])('holds null for the phase and the stage of a row with a plan that %s', (_label, at) => {
    const meta = { nativePlan: { scope: 'feature', phases: PHASES }, ...at };
    expect(shownNativePlace(meta)).toEqual({ ...NOWHERE, scope: 'feature' });
  });

  // A place is part of a plan: what is no plan gives none, also when the row
  // holds a phase and a stage.
  it.each([
    ['a row without a plan', { scope: 'feature', ...AT }],
    ['a row whose plan is null', { nativePlan: null, ...AT }],
    ['a scope without phases', { nativePlan: { scope: 'feature' }, ...AT }],
    ['a scope that is no name', { nativePlan: { scope: 7, phases: PHASES }, ...AT }],
    ['a scope of two lines', { nativePlan: { scope: 'a\nb', phases: PHASES }, ...AT }],
    ['a plan that is a text', { nativePlan: JSON.stringify({ phases: PHASES }), ...AT }],
    ['no row', null],
    ['nothing in the place of a row', undefined],
  ])('is no scope, no phase and no stage for %s', (_label, meta) => {
    expect(shownNativePlace(meta)).toEqual(NOWHERE);
  });

  // From the launch of a start over until the claim of its loop the row holds
  // the plan and the place of the attempt before.
  it('is no scope, no phase and no stage for a row that is marked for a start over, although it holds a plan and a place', () => {
    const held = { nativePlan: { scope: 'feature', phases: PHASES }, ...AT };
    expect(shownNativePlace(held)).toEqual({ scope: 'feature', ...AT });
    expect(shownNativePlace({ ...held, nativeStartOver: true })).toEqual(NOWHERE);
  });

  it.each([
    ['holds no mark', {}],
    ['holds false for the mark', { nativeStartOver: false }],
  ])('changes nothing for a row that %s', (_label, mark) => {
    const held = { nativePlan: { scope: 'feature', phases: PHASES }, ...AT, ...mark };
    expect(shownNativePlace(held)).toEqual({ scope: 'feature', ...AT });
  });
});

describe('the module of the progress of a native intent', () => {
  // The host works with what a turn reports (D83): the one module that knows
  // a methodology is its adapter in the runtime.
  it('names no methodology: no file, marker, phase or stage of one', async () => {
    const source = await readFile(new URL('../native-progress.js', import.meta.url), 'utf8');
    expect(source).not.toMatch(/aidlc|ai-dlc/i);
    expect(source).not.toMatch(/state\.md/i);
    expect(source).not.toMatch(/EXECUTE'?\s*:\s*'SKIP|\[x\]|\[\?\]|\[-\]/);
    expect(source).not.toMatch(/inception|construction|ideation/i);
  });
});
