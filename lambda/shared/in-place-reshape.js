// In-place reshape: a parked run takes over a changed stage selection without
// being relaunched. The intents API validates the grid and writes it to META
// under a new `reshapeId`; the orchestrator re-reads META once the parked stage
// (or parallel section) is done and continues on the new plan.
import { planSegments } from './v2-execution-plan.js';
import { resolveRecomposeSkips, skipTargetsFrom } from './stage-skip.js';

// Only a run whose orchestrator re-reads the selection may be reshaped in
// place. It records its run id once, so runs started by an earlier version, and
// a run that a relaunch replaced, do not qualify.
const supportsInPlaceReshape = (meta) =>
  meta?.status === 'WAITING' &&
  Boolean(meta.orchestratorRunId) &&
  meta.reshapeRunId === meta.orchestratorRunId &&
  Boolean(meta.pendingHumanTaskId);

// The stage after which the parked run reads its selection again: the stage of
// the gate, or the last stage of the section for a gate of a parallel section.
const reshapeCursor = (stages, gate) => {
  if (gate?.sectionIndex != null) {
    return stages.findLast((stage) => stage.parallelSection === gate.sectionIndex)?.stageId ?? null;
  }
  if (!gate?.stageInstanceId) return null;
  return stages.find((stage) => stage.stageInstanceId === gate.stageInstanceId)?.stageId ?? null;
};

const idsThrough = (stages, stageId) =>
  stages.slice(0, stages.findIndex((stage) => stage.stageId === stageId) + 1).map((s) => s.stageId);

const sectionLayout = (stages) =>
  stages
    .filter((stage) => stage.parallelSection != null)
    .map((stage) => `${stage.parallelSection}:${stage.stageId}`)
    .join('|');

// Why the new plan cannot replace the current one while the run is parked at
// `cursorStageId`. The walk continues after the cursor, so everything up to it
// must be the same in both plans: a stage added or moved ahead of the cursor
// would never run, and one moved behind it would run twice. `skippedStageIds`
// are the stages the run already skipped, which the new grid leaves out.
const inPlaceReshapeViolations = ({
  currentStages,
  newStages,
  cursorStageId,
  skippedStageIds = new Set(),
  unitsPromoted = false,
}) => {
  const before = idsThrough(currentStages, cursorStageId).filter((id) => !skippedStageIds.has(id));
  const after = idsThrough(newStages, cursorStageId);
  const violations = [];
  if (before.join('|') !== after.join('|')) {
    violations.push(
      `the selection changes the stages up to "${cursorStageId}", which the run has already reached — rewind instead`,
    );
  }
  if (unitsPromoted && sectionLayout(currentStages) !== sectionLayout(newStages)) {
    violations.push('the units of work are already planned — their stages can no longer change');
  }
  return violations;
};

// What a pending validation gate tells the reviewer about the stages after it.
const gateOutlook = ({ stages, stageId, stageSkipping }) => {
  const segment = planSegments(stages).find((s) => s.stages.some((x) => x.stageId === stageId));
  const skipping = stageSkipping === 'enabled';
  const skipTargets = skipping
    ? skipTargetsFrom(
        segment.stages,
        segment.stages.findIndex((stage) => stage.stageId === stageId),
      )
    : [];
  const recomposeTargets = skipping
    ? resolveRecomposeSkips({
        stages,
        currentStageId: stageId,
        requested: stages.map((stage) => stage.stageId),
      }).applied
    : [];
  return {
    nextStageId:
      stages[stages.findIndex((stage) => stage.stageId === stageId) + 1]?.stageId ?? null,
    skipTargets: skipTargets.length ? skipTargets : null,
    recomposeTargets: recomposeTargets.length ? recomposeTargets : null,
  };
};

// Where the walk stands in the new plan. `firstStageId` is where this run
// started (a relaunch starts past the first stage of the plan).
const walkPosition = ({ stages, firstStageId, stageId }) => {
  const start = Math.max(
    0,
    stages.findIndex((stage) => stage.stageId === firstStageId),
  );
  const runStages = stages.slice(start);
  const segments = planSegments(runStages);
  const segIdx = segments.findIndex((s) => s.stages.some((stage) => stage.stageId === stageId));
  if (segIdx < 0) return null;
  const segment = segments[segIdx];
  return {
    runStages,
    segments,
    segIdx,
    segment,
    stageIdx: segment.stages.findIndex((stage) => stage.stageId === stageId),
    nextSection: segments.slice(segIdx + 1).find((s) => s.kind === 'section') ?? null,
  };
};

export {
  supportsInPlaceReshape,
  reshapeCursor,
  inPlaceReshapeViolations,
  gateOutlook,
  walkPosition,
};
