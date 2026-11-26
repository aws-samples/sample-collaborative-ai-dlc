import { describe, expect, it } from 'vitest';
import type { ExecutionPreview, Placement } from '@/services/workflows';
import {
  countedPlacements,
  describePlanIssue,
  formatPlanCounts,
  formatPlanShape,
  planSummary,
} from './planSummary';

const placement = (
  stageId: string,
  phasePath: string | null,
  scopeMembership: Placement['scopeMembership'] = {},
): Placement => ({
  stageId,
  stageTenant: 'SYSTEM',
  pinnedVersion: null,
  phasePath,
  order: 0,
  scopeMembership,
});

const preview = (over: Partial<ExecutionPreview> = {}): ExecutionPreview => ({
  valid: true,
  errors: [],
  warnings: [],
  plan: {
    workflowId: 'collab-dev',
    workflowVersion: 87,
    scope: 'bugfix',
    namespace: 'default',
    sections: [],
    outOfScopeStageIds: [],
    stages: [
      { stageId: 'workspace-scaffold' },
      { stageId: 'state-init' },
      { stageId: 'reverse-engineering' },
      { stageId: 'code-generation' },
    ],
  },
  ...over,
});

const phases = [
  {
    phaseId: 'initialization',
    name: 'Initialization',
    kind: 'phase',
    path: '01',
    parentPath: null,
    order: 1,
  },
  {
    phaseId: 'inception',
    name: 'Inception',
    kind: 'phase',
    path: '02',
    parentPath: null,
    order: 2,
  },
];
const placements = [
  placement('workspace-scaffold', '01', { bugfix: 'EXECUTE' }),
  placement('state-init', null, { bugfix: 'EXECUTE' }),
  placement('reverse-engineering', '02', { bugfix: 'EXECUTE' }),
  placement('requirements', '02', { bugfix: 'SKIP' }),
  placement('code-generation', '02', { bugfix: 'EXECUTE' }),
];
const stagesById = {
  'state-init': { phase: 'initialization' },
} as never;

describe('countedPlacements', () => {
  it('drops initialization stages whether placed on the initialization phase or typed as such', () => {
    expect(countedPlacements(placements, phases, stagesById).map((p) => p.stageId)).toEqual([
      'reverse-engineering',
      'requirements',
      'code-generation',
    ]);
  });
});

describe('planSummary', () => {
  const counted = countedPlacements(placements, phases, stagesById);

  it('counts the plan over the stages shown on the board, never the hidden initialization ones', () => {
    const summary = planSummary(preview(), counted);
    expect(summary).toEqual({
      stagesPlaced: 3,
      stagesInScope: 2,
      errors: 0,
      warnings: 0,
      missingInputs: 0,
    });
    expect(formatPlanCounts(summary)).toBe('2 of 3 stages');
  });

  it('counts errors, warnings and the inputs the scope lacks', () => {
    const summary = planSummary(
      preview({
        valid: false,
        errors: [
          {
            code: 'dangling_consume',
            message:
              'stage "code-generation" consumes "design", which no stage in the workflow produces',
            stageId: 'code-generation',
            ref: 'design',
          },
        ],
        warnings: [
          {
            code: 'scope_absent_consume',
            message:
              'stage "code-generation" consumes "unit-of-work", whose producer is not in scope "bugfix"',
            stageId: 'code-generation',
            ref: 'unit-of-work',
          },
          {
            code: 'scope_absent_unit_dag',
            message: 'parallel section 1 …',
            ref: ['code-generation'],
          },
        ],
      }),
      counted,
    );
    expect(summary.errors).toBe(1);
    expect(summary.warnings).toBe(2);
    expect(summary.missingInputs).toBe(2);
  });

  it('has no in-scope count without a plan', () => {
    const summary = planSummary(preview({ plan: null }), counted);
    expect(summary.stagesInScope).toBeNull();
    expect(summary.stagesPlaced).toBe(3);
    expect(formatPlanCounts(summary)).toBe('3 stages');
    expect(planSummary(null, counted).stagesInScope).toBeNull();
  });
});

describe('formatPlanShape', () => {
  const plan = (over: Partial<NonNullable<ExecutionPreview['plan']>>) => ({
    ...preview().plan!,
    ...over,
  });

  it('describes gates, parallel sections and per-unit stages', () => {
    expect(
      formatPlanShape(
        plan({
          summary: {
            executedStages: 4,
            totalStages: 30,
            approvalGates: 4,
            perUnitStages: 2,
            skippedStages: 0,
            outOfScopeStages: 26,
          },
          sections: [
            { index: 0, stageIds: ['a'] },
            { index: 1, stageIds: ['b'] },
          ],
          stages: [
            { stageId: 'a', forEach: 'unit-of-work' },
            { stageId: 'b', forEach: 'unit-of-work' },
            { stageId: 'c' },
          ],
        }),
      ),
    ).toBe('4 approval gates · 2 parallel sections · 2 stages per unit of work');
  });

  it('gives the degraded clause a subject', () => {
    expect(
      formatPlanShape(
        plan({
          summary: {
            executedStages: 4,
            totalStages: 30,
            approvalGates: 1,
            perUnitStages: 1,
            skippedStages: 0,
            outOfScopeStages: 26,
          },
          stages: [{ stageId: 'a', forEach: 'unit-of-work', forEachDegraded: true }],
        }),
      ),
    ).toBe('1 approval gate · 1 stage per unit of work · 1 stage runs once instead of per unit');
    expect(
      formatPlanShape(
        plan({
          stages: [
            { stageId: 'a', forEach: 'unit-of-work', forEachDegraded: true },
            { stageId: 'b', forEach: 'unit-of-work', forEachDegraded: true },
          ],
        }),
      ),
    ).toBe('2 stages per unit of work · 2 stages run once instead of per unit');
  });

  it('is null when the plan has nothing to say', () => {
    expect(formatPlanShape(plan({ stages: [{ stageId: 'a' }] }))).toBeNull();
    expect(formatPlanShape(null)).toBeNull();
  });
});

describe('describePlanIssue', () => {
  const stageName = (id: string) =>
    ({
      'scope-definition': 'Scope Definition',
      'collab-dev-stage-code-generation': 'Code Generation',
    })[id] ?? id;
  const scopeName = (id: string) => (id === 'mvp' ? 'MVP' : 'Bugfix');
  const names = { stageName, scopeName, scope: 'Bugfix' };

  it('names the stage and the artifact a stage lacks', () => {
    const described = describePlanIssue(
      {
        code: 'dangling_consume',
        message:
          'stage "scope-definition" consumes "intent-statement", which no stage in the workflow produces',
        stageId: 'scope-definition',
        ref: 'intent-statement',
      },
      names,
    );
    expect(described.sentence).toBe(
      'Scope Definition needs Intent Statement, which no stage in this workflow produces.',
    );
    expect(described.technical).toContain('stage "scope-definition"');
  });

  it('explains a degraded parallel section in plain words', () => {
    const described = describePlanIssue(
      {
        code: 'scope_absent_unit_dag',
        message:
          'parallel section 1 (collab-dev-stage-code-generation) has no in-scope producer of "unit-of-work-dependency"; its stages run once per workflow (degraded)',
        ref: ['collab-dev-stage-code-generation'],
      },
      names,
    );
    expect(described.sentence).toBe(
      'Code Generation runs once instead of once per unit of work: nothing in Bugfix produces Unit of Work Dependency.',
    );
  });

  it('says what a scope shortcut means', () => {
    expect(
      describePlanIssue(
        {
          code: 'scope_absent_consume',
          message:
            'stage "collab-dev-stage-code-generation" consumes "unit-of-work", whose producer …',
          stageId: 'collab-dev-stage-code-generation',
          ref: 'unit-of-work',
        },
        names,
      ).sentence,
    ).toBe(
      'Code Generation needs Unit of Work, which nothing in Bugfix produces; it runs without it.',
    );
  });

  it('falls back to the engine message with stage names substituted for unknown codes', () => {
    const described = describePlanIssue(
      {
        code: 'something_new',
        message: 'stage "scope-definition" did something with "intent-statement"',
        stageId: 'scope-definition',
      },
      names,
    );
    expect(described.sentence).toBe('Scope Definition did something with "intent-statement"');
    expect(described.technical).toBe(
      'something_new: stage "scope-definition" did something with "intent-statement"',
    );
  });

  it('names a scope the workflow does not define', () => {
    expect(
      describePlanIssue(
        {
          code: 'scope_not_found',
          message: 'scope "mvp" is not defined in workflow "new-workflow"',
          ref: 'mvp',
        },
        names,
      ).sentence,
    ).toBe('Scope MVP is not defined in this workflow, so nothing can run in it.');
  });
});
