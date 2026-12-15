// The progress of a native intent: how far its methodology is, as a turn
// reports it, and what the host shows of it
// (docs/development/native-execution-plan.md).
//
// A turn can report `progress`: the phases of the methodology in their order,
// each with its stages in their order.
//
//   { scope, phases: [{ id, name, stages: [{ id, state }, { id, excluded: true }] }] }
//
// A stage is in one of five states: `pending`, `running`, `waiting` for a
// member, `done` or `skipped`. A stage that the methodology leaves out of this
// run is `excluded` and has no state. `scope` is the name the methodology gives
// its selection of stages, where it has one.
//
// The host keeps two things of it. The plan is the tree without its states,
// on the row of the intent: which phases and stages there are, and which are
// left out. The stage rows hold the state of every stage that is not left
// out. Both are a projection of what the last turn reported. The loop of the
// intent writes them and nothing reads them to decide what runs. The plan
// says which rows are the stages of the intent: no row is deleted, and a row
// of a stage that the plan does not run is shown on no page.
//
// The state of a row follows the report and what the host knows of the turn,
// which no methodology can say: a stage that is in progress runs while a turn
// runs, waits for a member while the run waits at a gate, and failed when the
// turn failed.
//
// This module knows no methodology: the ids and names are what a turn
// reported.

import { createHash } from 'node:crypto';

export const NATIVE_STAGE_STATES = Object.freeze([
  'pending',
  'running',
  'waiting',
  'done',
  'skipped',
]);

// The bounds of a report. The plan is a field of the intent's row, and the
// tree is part of the result of a durable step and of what a page loads. A
// tree within these bounds is some tens of kilobytes at most, so it needs no
// bound in sum.
export const NATIVE_PROGRESS_PHASES = 24;
export const NATIVE_PROGRESS_STAGES = 96;
export const NATIVE_PROGRESS_ID_CHARACTERS = 80;
export const NATIVE_PROGRESS_NAME_CHARACTERS = 80;

// An id as a methodology gives it to a phase or a stage: words in lower case,
// joined by hyphens.
const ID = /^[a-z0-9][a-z0-9-]*$/;
const isId = (value) =>
  typeof value === 'string' && value.length <= NATIVE_PROGRESS_ID_CHARACTERS && ID.test(value);

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The name of a phase or of a scope as a page shows it: one line within its
// bound.
const readName = (value) => {
  if (typeof value !== 'string' || value.length > NATIVE_PROGRESS_NAME_CHARACTERS) return null;
  const name = value.trim();
  return name && !/[\r\n]/.test(name) ? name : null;
};

// A stage of a report: its id with its state, or with the word that the run
// leaves it out. `withStates` is false for the plan, which holds no state.
const readStage = (stage, withStates) => {
  if (!isRecord(stage) || !isId(stage.id)) return null;
  if (stage.excluded === true) return { id: stage.id, excluded: true };
  if (!withStates) return { id: stage.id };
  return NATIVE_STAGE_STATES.includes(stage.state) ? { id: stage.id, state: stage.state } : null;
};

const readPhase = (phase, withStates) => {
  if (!isRecord(phase) || !isId(phase.id) || !Array.isArray(phase.stages)) return null;
  const name = readName(phase.name);
  const stages = phase.stages.map((stage) => readStage(stage, withStates));
  return name && !stages.includes(null) ? { id: phase.id, name, stages } : null;
};

const hasRepeats = (ids) => new Set(ids).size !== ids.length;

const readTree = (tree, withStates) => {
  if (!isRecord(tree) || !Array.isArray(tree.phases)) return null;
  if (tree.phases.length === 0 || tree.phases.length > NATIVE_PROGRESS_PHASES) return null;
  const scope = tree.scope === undefined || tree.scope === null ? null : readName(tree.scope);
  if (scope === null && tree.scope != null) return null;
  const phases = tree.phases.map((phase) => readPhase(phase, withStates));
  if (phases.includes(null)) return null;
  const stages = phases.flatMap((phase) => phase.stages.map((stage) => stage.id));
  if (stages.length === 0 || stages.length > NATIVE_PROGRESS_STAGES) return null;
  // A stage is joined with its row by its id, and a phase with its stages.
  if (hasRepeats(stages) || hasRepeats(phases.map((phase) => phase.id))) return null;
  return { scope, phases };
};

// The progress a turn reports, as the host takes it: `scope` (or null) and
// `phases`, each with `id`, `name` and `stages`. Null for what the host cannot
// show: no tree, no stage, more phases or stages than the bounds, an id or a
// name of another form, a state it does not know, a stage or a phase that is
// named twice. Nothing is cut and no stage is left out: a page shows the
// progress as it was reported, or none.
export const readNativeProgress = (progress) => readTree(progress, true);

// The plan on the row of an intent, read the same way. Null for another shape.
export const readNativePlan = (plan) => readTree(plan, false);

// The plan of a report: the tree without its states.
export const nativePlanOf = (progress) => ({
  scope: progress.scope,
  phases: progress.phases.map(({ id, name, stages }) => ({
    id,
    name,
    stages: stages.map((stage) => (stage.excluded ? stage : { id: stage.id })),
  })),
});

// The id of the row of a stage. It follows from the execution and the stage,
// so a report that is written twice writes the same rows. It is made as the
// stage engine makes the id of a stage that runs once (v2-execution-plan.js).
export const nativeStageInstanceId = (executionId, stageId) =>
  `si-${createHash('sha256').update(`${executionId}:${stageId}`).digest('hex').slice(0, 16)}`;

// What the host knows of a turn beside what its methodology reports.
export const NATIVE_TURN = Object.freeze({
  // A turn is about to run.
  BEGINS: 'begins',
  // The turn ended and the next one follows without a member.
  GOES_ON: 'goes-on',
  // The turn ended and the run waits for a member at a gate.
  WAITS: 'waits',
  // The turn failed.
  FAILED: 'failed',
  // The turn ended the work.
  DONE: 'done',
});

const ROW_STATE = Object.freeze({
  pending: 'PENDING',
  running: 'RUNNING',
  waiting: 'WAITING_FOR_HUMAN',
  done: 'SUCCEEDED',
  skipped: 'SKIPPED',
});

// The state of the row of a stage that is in progress: no stage runs while
// the run waits for a member, and none after the turn failed.
const IN_PROGRESS = Object.freeze({
  [NATIVE_TURN.WAITS]: 'WAITING_FOR_HUMAN',
  [NATIVE_TURN.FAILED]: 'FAILED',
});
const inProgress = (turn) => IN_PROGRESS[turn] ?? 'RUNNING';

// The states of a stage that an intent can be at, in the order they are asked.
const CURRENT = ['WAITING_FOR_HUMAN', 'RUNNING', 'FAILED'];

// The rows of the stages of a report: one for every stage that is not left
// out, with the id of its phase and its state.
const rowsOfReport = (executionId, progress, turn) =>
  progress.phases.flatMap((phase) =>
    phase.stages
      .filter((stage) => !stage.excluded)
      .map((stage) => ({
        stageInstanceId: nativeStageInstanceId(executionId, stage.id),
        stageId: stage.id,
        phase: phase.id,
        state: stage.state === 'running' ? inProgress(turn) : ROW_STATE[stage.state],
      })),
  );

// The states of a row that the host speaks for at a point of a turn. A turn
// that begins works on the stage that waited or failed. A run that waits does
// so with the stage that ran, and with the one that failed: a resume that
// meets an execution that is switched off waits before any turn of it began.
const SPOKEN_FOR = Object.freeze({
  [NATIVE_TURN.BEGINS]: ['WAITING_FOR_HUMAN', 'FAILED'],
  [NATIVE_TURN.WAITS]: ['RUNNING', 'FAILED'],
});

// The rows there are, as the host sees them at this point of a turn. A turn
// that ended without a report leaves the rows of the last one, and the host
// says of the stage in progress what it knows.
const rowsAsTheyAre = (rows, turn) =>
  rows.map(({ stageInstanceId: id, stageId, phase, state }) => ({
    stageInstanceId: id,
    stageId,
    phase: phase ?? null,
    state: (SPOKEN_FOR[turn] ?? ['RUNNING']).includes(state) ? inProgress(turn) : state,
  }));

// The stage rows a native intent is to have at this point of a turn:
// `stageInstanceId`, `stageId`, `phase` and `state` each. `progress` is the
// report of the turn that ended, as readNativeProgress read it, or nothing
// where the turn reported none; `rows` are the rows there are.
export const nativeStageRows = ({ executionId, progress = null, rows = [], turn }) =>
  progress ? rowsOfReport(executionId, progress, turn) : rowsAsTheyAre(rows, turn);

// Whether the row there is says what is due of its stage.
const asDue = (was, row) =>
  Boolean(was) &&
  was.state === row.state &&
  (was.phase ?? null) === row.phase &&
  was.stageId === row.stageId;

// What has to be written so that the rows there are say what is due: the rows
// that are new or changed. Nothing for a row that is as it should be, so a
// report that is written twice writes once. A row of a stage that is no
// longer due is left as it is: nothing deletes a stage row of a native intent,
// and a page is given the rows of the stages that the plan runs and no other
// (shownNativeProgress).
export const nativeStageWrites = (rows, due) => {
  const held = new Map(rows.map((row) => [row.stageInstanceId, row]));
  return due.filter((row) => !asDue(held.get(row.stageInstanceId), row));
};

// The stage a native intent is at, with its phase: the first one that waits
// for a member, else the first that runs, else the first that failed. Null
// for both where no stage is held, as before the first report and at the end.
export const nativeCurrentStage = (due) => {
  const at = CURRENT.map((state) => due.find((row) => row.state === state)).find(Boolean);
  return { currentPhase: at?.phase ?? null, currentStage: at?.stageId ?? null };
};

const pad = (number) => String(number).padStart(2, '0');

// The plan of a native intent in the shape a page joins stage rows against,
// which is the shape of a compiled workflow: `phases` with a `path` each, the
// stages as `graph.nodes` in their order with the path of their phase, and
// `scopeGrid` with the stages that the scope of the plan runs and leaves out.
// A plan without a scope has no grid, and lists the stages it runs alone.
export const nativePlanView = (plan) => {
  const phases = plan.phases.map((phase, index) => ({
    phaseId: phase.id,
    name: phase.name,
    kind: 'phase',
    path: pad(index + 1),
    parentPath: null,
    order: index + 1,
  }));
  const stages = plan.phases.flatMap((phase, index) =>
    phase.stages.map((stage) => ({ ...stage, phasePath: phases[index].path })),
  );
  const listed = plan.scope ? stages : stages.filter((stage) => !stage.excluded);
  return {
    phases,
    scopeGrid: plan.scope
      ? {
          [plan.scope]: Object.fromEntries(
            stages.map((stage) => [stage.id, stage.excluded ? 'SKIP' : 'EXECUTE']),
          ),
        }
      : {},
    graph: {
      nodes: listed.map((stage, index) => ({
        stageId: stage.id,
        phasePath: stage.phasePath,
        order: index + 1,
      })),
      edges: [],
    },
  };
};

// The plan that the pages of a native intent are given: the one on its row.
// None for an intent that is to be started over. From the launch of a start
// over on, what the row holds is the progress of the attempt before, whose
// workspace the run that follows empties; the loop of that run takes it off
// the row with its claim.
const shownPlan = (meta) =>
  meta?.nativeStartOver === true ? null : readNativePlan(meta?.nativePlan);

// What a page is given of the progress of a native intent, from its row and
// its stage rows: the plan in the shape above, and the rows of the stages that
// the plan runs. A row of any other stage is of a plan before: of a stage that
// the run left out since, or of the attempt before a start over. Without a
// plan a page is given no row at all.
export const shownNativeProgress = (meta, stages = []) => {
  const plan = shownPlan(meta);
  if (!plan) return { plan: null, stages: [] };
  const run = new Set(
    plan.phases.flatMap((phase) =>
      phase.stages.filter((stage) => !stage.excluded).map((stage) => stage.id),
    ),
  );
  return { plan: nativePlanView(plan), stages: stages.filter((row) => run.has(row.stageId)) };
};

// Where a page is told a native intent is: the scope of its plan, read as the
// plan is, so that it is the key of the grid of that plan, and the phase and
// the stage it is at, which the loop writes with the plan. None of the three
// without a plan.
export const shownNativePlace = (meta) => {
  const plan = shownPlan(meta);
  return {
    scope: plan?.scope ?? null,
    currentPhase: (plan && meta.currentPhase) ?? null,
    currentStage: (plan && meta.currentStage) ?? null,
  };
};
