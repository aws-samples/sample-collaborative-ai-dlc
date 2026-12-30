import { describe, expect, it } from 'vitest';
import {
  gateOutlook,
  inPlaceReshapeViolations,
  reshapeCursor,
  supportsInPlaceReshape,
  walkPosition,
} from '../in-place-reshape.js';

const stage = (stageId, parallelSection = null) => ({
  stageId,
  stageInstanceId: `si-${stageId}`,
  phase: 'inception',
  execution: 'CONDITIONAL',
  parallelSection,
});
const plan = [stage('a'), stage('b'), stage('u1', 1), stage('u2', 1), stage('c')];
const without = (...ids) => plan.filter((s) => !ids.includes(s.stageId));

describe('supportsInPlaceReshape', () => {
  const meta = {
    status: 'WAITING',
    orchestratorRunId: 'run-1',
    reshapeRunId: 'run-1',
    pendingHumanTaskId: 'h1',
  };
  it.each([
    [{}, true],
    [{ status: 'FAILED' }, false],
    [{ status: 'RUNNING' }, false],
    // A run started by an orchestrator that does not re-read the selection.
    [{ reshapeRunId: undefined }, false],
    // A relaunch replaced the run that recorded the support.
    [{ orchestratorRunId: 'run-2' }, false],
    [{ pendingHumanTaskId: null }, false],
  ])('%o → %s', (over, expected) => {
    expect(supportsInPlaceReshape({ ...meta, ...over })).toBe(expected);
  });
});

describe('reshapeCursor', () => {
  it('is the stage of the gate, or the last stage of the section it belongs to', () => {
    expect(reshapeCursor(plan, { stageInstanceId: 'si-b' })).toBe('b');
    expect(reshapeCursor(plan, { sectionIndex: 1, stageInstanceId: null })).toBe('u2');
    expect(reshapeCursor(plan, { stageInstanceId: 'si-unknown' })).toBeNull();
    expect(reshapeCursor(plan, null)).toBeNull();
  });
});

describe('inPlaceReshapeViolations', () => {
  const check = (over) =>
    inPlaceReshapeViolations({ currentStages: plan, cursorStageId: 'b', ...over });

  it('accepts dropped and added stages after the cursor', () => {
    expect(check({ newStages: without('c') })).toEqual([]);
    expect(check({ newStages: [...plan, stage('d')] })).toEqual([]);
  });

  it('refuses a stage added or moved ahead of the cursor', () => {
    expect(check({ newStages: [stage('early'), ...plan] })).toHaveLength(1);
    expect(check({ newStages: [plan[0], plan[4], plan[1], plan[2], plan[3]] })).toHaveLength(1);
  });

  it('allows a stage the run already skipped to leave the plan', () => {
    expect(check({ newStages: without('a') })).toHaveLength(1);
    expect(check({ newStages: without('a'), skippedStageIds: new Set(['a']) })).toEqual([]);
  });

  it('refuses a changed section once its units are planned', () => {
    expect(check({ newStages: without('u2') })).toEqual([]);
    expect(check({ newStages: without('u2'), unitsPromoted: true })).toHaveLength(1);
  });
});

describe('gateOutlook', () => {
  it('names the next stage, and the skips only when skipping is enabled', () => {
    const stages = [stage('a'), stage('b'), stage('c')];
    expect(gateOutlook({ stages, stageId: 'a', stageSkipping: 'enabled' })).toEqual({
      nextStageId: 'b',
      skipTargets: ['c'],
      recomposeTargets: ['b', 'c'],
    });
    expect(gateOutlook({ stages, stageId: 'c', stageSkipping: 'disabled' })).toEqual({
      nextStageId: null,
      skipTargets: null,
      recomposeTargets: null,
    });
  });
});

describe('walkPosition', () => {
  it('finds the stage in the segments of the run', () => {
    const position = walkPosition({ stages: plan, firstStageId: 'b', stageId: 'b' });
    expect(position.runStages.map((s) => s.stageId)).toEqual(['b', 'u1', 'u2', 'c']);
    expect(position).toMatchObject({ segIdx: 0, stageIdx: 0, nextSection: { index: 1 } });
  });

  it('finds the section a run just finished, and null for a stage not in the plan', () => {
    expect(walkPosition({ stages: plan, firstStageId: 'a', stageId: 'u2' })).toMatchObject({
      segIdx: 1,
      segment: { kind: 'section', index: 1 },
    });
    expect(walkPosition({ stages: plan, firstStageId: 'a', stageId: 'gone' })).toBeNull();
  });
});
