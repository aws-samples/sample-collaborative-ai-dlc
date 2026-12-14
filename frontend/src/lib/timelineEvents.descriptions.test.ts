import { describe, expect, it } from 'vitest';
import type { IntentActivityEvent } from '@/services/intents';
import {
  buildTimeline,
  describeTimelineEvent,
  filterTimeline,
  type TimelineContext,
} from './timelineEvents';

const ctx: TimelineContext = {
  stageNameOf: (id) => id,
  unitNameOf: () => 'Bookstore API',
  currentUser: { userId: 'ada', email: 'ada@example.com' },
};

let sequence = 0;
function event(
  type: string,
  summary: string | null,
  extra: Partial<IntentActivityEvent> = {},
): IntentActivityEvent {
  sequence += 1;
  return {
    eventId: `event-${sequence}`,
    type,
    summary,
    actor: 'agentcore',
    stageInstanceId: null,
    timestamp: new Date(Date.UTC(2026, 6, 18, 10, 0, sequence)).toISOString(),
    ...extra,
  };
}

describe('timeline delivery outcomes', () => {
  it.each([
    [
      'v2.unit.conflict',
      'Unit Bookstore API has merge conflicts',
      'Unit has merge conflicts',
      'waiting',
    ],
    [
      'v2.conflict.resolving',
      'Resolving conflicts for unit Bookstore API',
      'Resolving conflicts',
      'running',
    ],
    [
      'v2.conflict.resolved',
      'Conflicts resolved for unit Bookstore API',
      'Conflicts resolved',
      'success',
    ],
    [
      'v2.conflict.unresolved',
      'Conflicts unresolved for unit Bookstore API',
      'Conflicts unresolved',
      'error',
    ],
    ['v2.unit.failed', 'Unit Bookstore API failed', 'Unit failed', 'error'],
    ['v2.unit.blocked', 'Unit Bookstore API blocked', 'Unit blocked', 'waiting'],
    ['v2.unit.merged', 'Unit Bookstore API merged', 'Unit merged', 'success'],
  ])('%s retains its outcome and optional unit identity', (type, named, anonymous, tone) => {
    for (const unitSlug of ['bookstore-api', null]) {
      const result = describeTimelineEvent(event(type, 'Unit outcome recorded', { unitSlug }), ctx);
      expect(result).toMatchObject({
        label: unitSlug ? named : anonymous,
        tone,
        groupKey: null,
        category: tone === 'error' ? 'error' : 'delivery',
      });
    }
  });

  it('keeps merge and PR failures separate and visible in the Errors filter', () => {
    // Summary format emitted by commands/lane.js when one repository cannot merge.
    const merge = event(
      'v2.git.merge_failed',
      'Engine merge of aidlc/bookstore--s1-api failed: acme/bookstore conflicts: src/index.ts',
    );
    const open = event('v2.pr.failed', 'Cannot open PR for acme/bookstore on aidlc/bookstore');
    const record = event('v2.pr.record_failed', null);
    const errors = filterTimeline(buildTimeline([merge, open, record], ctx), 'errors');
    expect(errors).toHaveLength(1);
    expect(errors[0].entries.map((entry) => entry.label)).toEqual([
      'Pull request could not be opened',
      'Pull request could not be opened',
      'Merge failed: conflicts in bookstore',
    ]);
    expect(errors[0].entries.every((entry) => !entry.grouped && entry.tone === 'error')).toBe(true);
    expect(errors[0].entries[2].technical).toContainEqual({
      label: 'Summary',
      value: merge.summary,
      copy: true,
    });
    expect(errors[0].counts.errors).toBe(3);
  });

  it('names repositories once and keeps SHAs and branches in technical details', () => {
    const pushed = describeTimelineEvent(
      event(
        'v2.git.pushed',
        'Engine committed + pushed work (acme/api@deadbeef, acme/ui@abcdef12, acme/api@deadbeef)',
      ),
      ctx,
    );
    expect(pushed.label).toBe('Work pushed to 2 repositories');
    expect(describeTimelineEvent(event('v2.git.pushed', null), ctx).label).toBe(
      'Work pushed to the repository',
    );
    expect(describeTimelineEvent(event('v2.git.merged', null), ctx).label).toBe(
      'Work merged into the intent branch',
    );
    expect(describeTimelineEvent(event('v2.git.merge_failed', null), ctx).label).toBe(
      'Merge failed',
    );
    expect(describeTimelineEvent(event('v2.pr.recorded', 'Recorded PR #42'), ctx).label).toBe(
      'PR #42 recorded',
    );
  });

  it('keeps a failed tracker update readable without hiding its raw payload', () => {
    const summary = 'Could not update tracker\nRemote response contains diagnostic details';
    const result = describeTimelineEvent(event('v2.tracker.failed', summary), ctx);
    expect(result).toMatchObject({
      label: 'Tracker: failed',
      excerpt: 'Could not update tracker',
      category: 'error',
      tone: 'error',
      groupKey: null,
    });
    expect(result.technical).toContainEqual({ label: 'Summary', value: summary, copy: true });
  });
});

describe('timeline reviews and document history', () => {
  it.each([
    ['ada', 'You are reviewing'],
    ['aidlc-product-lead-agent', 'Product Lead Agent is reviewing'],
    ['agentcore', 'Review in progress'],
  ])('names the active reviewer %s', (actor, label) => {
    expect(describeTimelineEvent(event('v2.review.running', null, { actor }), ctx)).toMatchObject({
      label,
      category: 'review',
      tone: 'running',
    });
  });

  it.each([
    ['v2.review.ready', 'ready', 'success', 'review'],
    ['v2.review.not_ready', 'changes needed', 'waiting', 'review'],
    ['v2.review.inconclusive', 'inconclusive', 'waiting', 'review'],
    ['v2.review.failed', 'failed', 'error', 'error'],
  ])(
    'preserves the %s verdict without including the raw report',
    (type, outcome, tone, category) => {
      for (const actor of ['ada', 'agentcore']) {
        expect(
          describeTimelineEvent(event(type, 'Reviewer failed: diagnostic payload', { actor }), ctx),
        ).toMatchObject({
          label: `${actor === 'ada' ? 'Your' : 'Reviewer'} review: ${outcome}`,
          category,
          tone,
          excerpt: null,
          groupKey: null,
        });
      }
    },
  );

  it('uses a generic check name when historical sensor metadata is missing', () => {
    expect(describeTimelineEvent(event('v2.sensor.flagged', null), ctx)).toMatchObject({
      label: 'Required check flagged: check',
      category: 'review',
      tone: 'waiting',
      groupKey: null,
    });
    expect(describeTimelineEvent(event('v2.sensor.gate', null), ctx)).toMatchObject({
      label: 'Gate sensors',
      excerpt: null,
    });
  });

  it('keeps an upstream verification understandable without a human actor or readable title', () => {
    expect(
      describeTimelineEvent(
        event(
          'v2.artifact.verified',
          'orchestrator verified "Requirements" against the upstream edit',
        ),
        ctx,
      ),
    ).toMatchObject({ label: 'Document verified: Requirements', category: 'document' });
    expect(
      describeTimelineEvent(
        event(
          'v2.artifact.verified',
          'orchestrator verified "ada@example.com" against the upstream edit',
        ),
        ctx,
      ).label,
    ).toBe('Document verified');
    expect(describeTimelineEvent(event('v2.artifact.verified', null), ctx).label).toBe(
      'Document verified',
    );
    expect(describeTimelineEvent(event('v2.artifact.stamped', null), ctx)).toMatchObject({
      label: 'Document written',
      excerpt: null,
    });
  });

  it('handles an edit with no stale downstream documents and the older title-only format', () => {
    expect(
      describeTimelineEvent(
        event('v2.artifact.edited', 'ada edited "Requirements"', { actor: 'ada' }),
        ctx,
      ),
    ).toMatchObject({ label: 'You edited Requirements', excerpt: null });
    expect(
      describeTimelineEvent(event('v2.artifact.edited', 'Artifact edited: Requirements'), ctx),
    ).toMatchObject({ label: 'Document edited: Requirements', category: 'document' });
    expect(describeTimelineEvent(event('v2.artifact.created', null), ctx).label).toBe(
      'Document created',
    );
    expect(describeTimelineEvent(event('v2.artifact.updated', null), ctx).label).toBe(
      'Document updated',
    );
  });

  it('keeps a graph update failure separate from successful updates', () => {
    const events = [
      event('v2.derive.completed', 'Projection rebuilt'),
      event('v2.derive.partial', 'Projection partially rebuilt'),
      event('v2.derive.failed', 'Projection could not be rebuilt'),
    ];
    const [group] = buildTimeline(events, ctx);
    expect(group.entries.map((entry) => entry.label)).toEqual([
      'Knowledge graph update failed',
      'Knowledge graph updated 2 times',
    ]);
    expect(filterTimeline([group], 'errors')[0].entries).toHaveLength(1);
  });

  it('folds repeated document updates while retaining all original events', () => {
    const events = ['Requirements', 'Design', 'API', 'Tests'].map((title) =>
      event('v2.artifact.repaired', `Artifact repaired: ${title}`),
    );
    const [group] = buildTimeline(events, ctx);
    expect(group.entries).toHaveLength(1);
    expect(group.entries[0]).toMatchObject({
      label: '4 documents updated',
      excerpt: 'Requirements, Design, API and 1 more',
      events,
    });
  });

  it('lists each flagged advisory check once and retains repeated review rounds', () => {
    const [group] = buildTimeline(
      [
        event('v2.sensor.flagged', 'Sensor required-sections (advisory) → FAIL'),
        event('v2.sensor.flagged', 'Sensor required-sections (advisory) → FAIL'),
        event('v2.review.running', 'Reviewer started'),
        event('v2.review.running', 'Reviewer restarted'),
      ],
      ctx,
    );
    expect(group.entries).toHaveLength(2);
    expect(group.entries[0]).toMatchObject({
      label: 'Review in progress (2 rounds)',
      excerpt: null,
    });
    expect(group.entries[1]).toMatchObject({
      label: '2 advisory checks flagged',
      excerpt: 'Required Sections',
    });
  });
});

describe('timeline events with incomplete historical metadata', () => {
  it.each([
    ['v2.execution.failed', 'Run failed', 'error'],
    ['v2.execution.cancelled', 'Run cancelled', 'run'],
    ['v2.execution.rewound', 'Run retried', 'run'],
    ['v2.execution.recomposed', 'Someone reshaped the run', 'run'],
    ['v2.compose.completed', 'Composer proposed a plan', 'run'],
    ['v2.question.asked', 'Agent asked 1 question', 'question'],
    ['v2.unit.started', 'Unit started', 'stage'],
    ['v2.unit.lane_ready', 'Unit workspace ready', 'workspace'],
    ['v2.units.section_started', 'Section started', 'stage'],
    ['v2.units.plan_ready', 'Unit plan ready', 'stage'],
    ['v2.units.promoted', 'Unit plan promoted', 'stage'],
    ['v2.units.autonomy_set', 'Construction autonomy set', 'run'],
    ['v2.units.skeleton_approved', 'Walking skeleton approved', 'stage'],
    ['v2.units.fan_in', 'Section complete', 'stage'],
    ['v2.workspace.initializing', 'Preparing workspace', 'workspace'],
    ['v2.plan.warnings', 'Plan resolved with warnings', 'review'],
  ])('%s remains readable without a summary', (type, label, category) => {
    expect(describeTimelineEvent(event(type, null), ctx)).toMatchObject({
      label,
      category,
      excerpt:
        type === 'v2.execution.failed' ? 'The run stopped because of an internal error.' : null,
    });
  });

  it('reads the promoted unit plan counts without leaking the skeleton slug', () => {
    expect(
      describeTimelineEvent(
        event(
          'v2.units.plan_ready',
          'Unit plan ready: 5 unit(s), 3 wave(s), skeleton bookstore-api',
        ),
        ctx,
      ),
    ).toMatchObject({ label: 'Unit plan ready', excerpt: '5 units in 3 waves' });
    expect(
      describeTimelineEvent(
        event('v2.units.skeleton_approved', 'Walking skeleton approved', {
          unitSlug: 'bookstore-api',
        }),
        ctx,
      ).label,
    ).toBe('Walking skeleton Bookstore API approved');
    expect(
      describeTimelineEvent(
        event('v2.units.fanout_approved', 'Fan-out approved for section 2: 5 unit(s)'),
        ctx,
      ),
    ).toMatchObject({ label: 'Fan-out approved for section 2', excerpt: '5 units' });
  });

  it('personalizes an older recompose summary when no structured counts are present', () => {
    const result = describeTimelineEvent(
      event('v2.execution.recomposed', 'ada@example.com adjusted the scope', {
        actor: 'ada@example.com',
      }),
      ctx,
    );
    expect(result).toMatchObject({
      label: 'You reshaped the run',
      excerpt: 'You adjusted the scope',
      runLevel: true,
    });
  });

  it('keeps question navigation metadata even without question text', () => {
    const result = describeTimelineEvent(
      event('v2.question.asked', null, { humanTaskId: 'question-1' }),
      ctx,
    );
    expect(result.technical).toContainEqual({
      label: 'Question id',
      value: 'question-1',
      copy: true,
    });
  });

  it('does not infer a no-changes reason for skipped PRs without that evidence', () => {
    const events = [event('v2.pr.skipped', null), event('v2.pr.skipped', null)];
    const [group] = buildTimeline(events, ctx);
    expect(group.entries[0]).toMatchObject({
      label: '2 pull requests skipped',
      excerpt: null,
      tone: 'waiting',
      events,
    });
  });
});

// What a native run records: the events it shares with a platform run, and
// five of its own. The summaries are the backend's.
describe('timeline events of a native run', () => {
  const INSTALLED = 'AI-DLC 2.11.5 installed from awslabs/aidlc-workflows at 30d674ed';
  const orchestrator = { actor: 'orchestrator' };

  it('names the install and keeps what was installed, in the colour of the workspace', () => {
    const installed = describeTimelineEvent(
      event('v2.native.installed', INSTALLED, orchestrator),
      ctx,
    );
    expect(installed).toMatchObject({
      label: 'Methodology installed',
      // The version and the commit stay readable: nothing of the text is cut.
      excerpt: INSTALLED,
      tone: 'workspace',
      category: 'workspace',
      runLevel: true,
      groupKey: null,
    });
    expect(installed.tone).toBe(
      describeTimelineEvent(event('v2.workspace.initialized', 'Workspace prepared'), ctx).tone,
    );
  });

  it('shows a run that needs a member as something that waits, with the reason', () => {
    const why = 'The run needs a member: the agent stopped without a question';
    const attention = describeTimelineEvent(event('v2.native.attention', why, orchestrator), ctx);
    expect(attention).toMatchObject({
      label: 'The run needs attention',
      excerpt: why,
      tone: 'waiting',
      category: 'question',
      runLevel: true,
    });
    expect(attention.tone).toBe(
      describeTimelineEvent(event('v2.question.asked', 'The agent asked: Which plan?'), ctx).tone,
    );
  });

  it('shows who resumed a run as the line itself, as work that goes on', () => {
    const resumed = describeTimelineEvent(
      event('v2.native.resumed', 'Run resumed by Ada Lovelace', orchestrator),
      ctx,
    );
    expect(resumed).toMatchObject({
      label: 'Run resumed by Ada Lovelace',
      // The summary is the line: it is not said a second time below it.
      excerpt: null,
      tone: 'running',
      category: 'run',
      runLevel: true,
      groupKey: null,
    });
    expect(resumed.tone).toBe(
      describeTimelineEvent(event('v2.stage.resumed', 'Stage resumed'), ctx).tone,
    );
    // A resume that names nobody.
    expect(
      describeTimelineEvent(event('v2.native.resumed', 'Run resumed', orchestrator), ctx),
    ).toMatchObject({ label: 'Run resumed', excerpt: null, category: 'run' });
  });

  it('does not make an identifier the line of a resumed run', () => {
    const byId = event(
      'v2.native.resumed',
      'Run resumed by 3f2a9c1e-5b7d-4e8a-9c0f-1a2b3c4d5e6f',
      orchestrator,
    );
    expect(describeTimelineEvent(byId, ctx)).toMatchObject({ label: 'Run resumed', excerpt: null });
  });

  it('keeps the resume in the entries of the run, after the failure it follows', () => {
    const [group] = buildTimeline(
      [
        event('v2.execution.failed', 'native_turn_timeout', orchestrator),
        event('v2.native.resumed', 'Run resumed by Ada Lovelace', orchestrator),
      ],
      { ...ctx, native: true },
    );
    expect(group.kind).toBe('run');
    expect(group.entries.map((entry) => entry.label)).toEqual([
      'Run resumed by Ada Lovelace',
      'Run failed',
    ]);
  });

  it('shows who started a run over as the line itself, as work that goes on', () => {
    const startedOver = describeTimelineEvent(
      event('v2.native.startedOver', 'Run started over by Ada Lovelace', orchestrator),
      ctx,
    );
    expect(startedOver).toMatchObject({
      label: 'Run started over by Ada Lovelace',
      // The summary is the line: it is not said a second time below it.
      excerpt: null,
      tone: 'running',
      category: 'run',
      runLevel: true,
      groupKey: null,
    });
    // As a resumed run, in everything but its words.
    const resumed = describeTimelineEvent(
      event('v2.native.resumed', 'Run resumed by Ada Lovelace', orchestrator),
      ctx,
    );
    for (const key of ['excerpt', 'tone', 'category', 'runLevel', 'groupKey'] as const) {
      expect(startedOver[key], key).toEqual(resumed[key]);
    }
    // A start over that names nobody.
    expect(
      describeTimelineEvent(event('v2.native.startedOver', 'Run started over', orchestrator), ctx),
    ).toMatchObject({ label: 'Run started over', excerpt: null, category: 'run', runLevel: true });
  });

  it('does not make an identifier the line of a run that was started over', () => {
    const byId = event(
      'v2.native.startedOver',
      'Run started over by 3f2a9c1e-5b7d-4e8a-9c0f-1a2b3c4d5e6f',
      orchestrator,
    );
    expect(describeTimelineEvent(byId, ctx)).toMatchObject({
      label: 'Run started over',
      excerpt: null,
      tone: 'running',
      category: 'run',
      runLevel: true,
    });
  });

  it('keeps the start over in the entries of the run, between the failure and the work that follows', () => {
    const [group, ...others] = buildTimeline(
      [
        event('v2.execution.failed', 'native_checkout_missing', orchestrator),
        event('v2.native.startedOver', 'Run started over by Ada Lovelace', orchestrator),
        event(
          'v2.workspace.initializing',
          'Preparing the workspace (2 repositories)…',
          orchestrator,
        ),
        event('v2.workspace.initialized', 'Workspace prepared', orchestrator),
        event('v2.native.installed', INSTALLED, orchestrator),
        event('v2.execution.succeeded', 'Completed after 1 run of the agent', orchestrator),
      ],
      { ...ctx, native: true },
    );
    expect(others).toEqual([]);
    expect(group.kind).toBe('run');
    expect(group.entries.map((entry) => entry.label)).toEqual([
      'Run completed',
      'Methodology installed',
      'Workspace ready',
      'Run started over by Ada Lovelace',
      'Run failed',
    ]);
  });

  const UNREAD = 'The progress of the run could not be read, so its stages are not shown';

  it('says that the progress could not be read as the line itself, as a notice of the run', () => {
    const unread = describeTimelineEvent(
      event('v2.native.progressUnread', UNREAD, orchestrator),
      ctx,
    );
    expect(unread).toMatchObject({
      label: UNREAD,
      // The summary is the line: it is not said a second time below it.
      excerpt: null,
      tone: 'waiting',
      category: 'run',
      runLevel: true,
      groupKey: null,
    });
    // Nothing failed, and nobody is asked: it is neither an error nor a question.
    expect(unread.tone).toBe(
      describeTimelineEvent(event('v2.pr.skipped', 'No PR for shop: nothing changed'), ctx).tone,
    );
  });

  it('keeps unread progress out of the errors and the questions of a run', () => {
    const groups = buildTimeline(
      [
        event('v2.workspace.initialized', 'Workspace prepared', orchestrator),
        event('v2.native.progressUnread', UNREAD, orchestrator),
      ],
      { ...ctx, native: true },
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].kind).toBe('run');
    expect(groups[0].entries.map((entry) => entry.label)).toEqual([UNREAD, 'Workspace ready']);
    expect(filterTimeline(groups, 'errors')).toEqual([]);
    expect(filterTimeline(groups, 'questions')).toEqual([]);
  });

  it('does not make an identifier the line of unread progress', () => {
    const withId = event(
      'v2.native.progressUnread',
      'Progress of 3f2a9c1e-5b7d-4e8a-9c0f-1a2b3c4d5e6f could not be read',
      orchestrator,
    );
    expect(describeTimelineEvent(withId, ctx)).toMatchObject({ label: UNREAD, excerpt: null });
  });

  it.each([
    ['v2.native.installed', 'Methodology installed'],
    ['v2.native.attention', 'The run needs attention'],
    ['v2.native.resumed', 'Run resumed'],
    ['v2.native.startedOver', 'Run started over'],
    ['v2.native.progressUnread', UNREAD],
  ])('%s remains readable without a summary', (type, label) => {
    expect(describeTimelineEvent(event(type, null), ctx)).toMatchObject({ label, excerpt: null });
  });

  it('leaves a cancelled run neutral: it is neither a success nor a failure', () => {
    expect(
      describeTimelineEvent(event('v2.execution.cancelled', 'Run cancelled'), ctx),
    ).toMatchObject({ label: 'Run cancelled', tone: 'neutral', category: 'run' });
  });

  it('keeps the two steps of the checkout in one entry and the install in its own', () => {
    const [group] = buildTimeline(
      [
        event(
          'v2.workspace.initializing',
          'Preparing the workspace (2 repositories)…',
          orchestrator,
        ),
        event('v2.workspace.initialized', 'Workspace prepared', orchestrator),
        event('v2.native.installed', INSTALLED, orchestrator),
      ],
      { ...ctx, native: true },
    );
    expect(group.kind).toBe('run');
    expect(group.entries.map((entry) => entry.label)).toEqual([
      'Methodology installed',
      'Workspace ready',
    ]);
  });

  it('says why a run failed without a stage, and as before without the mark of a native intent', () => {
    const failed = event('v2.execution.failed', 'cli_nonzero_exit: exit code 1', orchestrator);
    expect(describeTimelineEvent(failed, { ...ctx, native: true })).toMatchObject({
      label: 'Run failed',
      excerpt: 'The agent exited with an error before it finished.',
      tone: 'error',
    });
    expect(describeTimelineEvent(failed, ctx)).toMatchObject({
      label: 'Run failed',
      excerpt: 'The agent exited with an error before finishing the stage.',
    });
    // A reason only a native run has.
    const timeout = event('v2.execution.failed', 'native_turn_timeout', orchestrator);
    expect(describeTimelineEvent(timeout, { ...ctx, native: true }).excerpt).toBe(
      'The agent did not finish its work within the time allowed.',
    );
  });
});
