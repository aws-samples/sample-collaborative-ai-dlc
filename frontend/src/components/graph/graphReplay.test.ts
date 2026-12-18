import { describe, expect, it } from 'vitest';
import type { GraphNode } from '@/services/sprintGraph';
import { buildReplayPlan, formatReplayTime, replayStepDelay, revealedIds } from './graphReplay';

const START = Date.parse('2026-12-14T09:00:00Z');
const at = (minutes: number) => new Date(START + minutes * 60_000).toISOString();
const node = (id: string, createdAt?: string | number): GraphNode => ({
  id,
  type: 'Artifact',
  label: id,
  ...(createdAt === undefined ? {} : { createdAt }),
});

describe('buildReplayPlan', () => {
  it('orders records by creation time and groups a burst into one step', () => {
    const plan = buildReplayPlan([
      node('design', at(30)),
      node('intent', at(0)),
      node('fr-2', at(10.5)),
      node('requirements', at(10)),
      node('fr-1', at(10.4)),
    ])!;
    expect(plan.steps.map((step) => step.ids)).toEqual([
      ['intent'],
      ['requirements', 'fr-1', 'fr-2'],
      ['design'],
    ]);
    // A step stands for the moment its last record was created.
    expect(plan.steps[1].time).toBe(Date.parse(at(10.5)));
    expect(plan.undated).toEqual([]);
  });

  it('keeps records without a usable creation time on the map from the start', () => {
    const plan = buildReplayPlan([
      node('intent', at(0)),
      node('knowledge'),
      node('broken', 'not a date'),
      node('numeric', START + 5 * 60_000),
      node('design', at(30)),
    ])!;
    expect(plan.undated).toEqual(['knowledge', 'broken']);
    expect(plan.steps.map((step) => step.ids)).toEqual([['intent'], ['numeric'], ['design']]);
  });

  it('has nothing to replay without two moments in time', () => {
    expect(buildReplayPlan([])).toBeNull();
    expect(buildReplayPlan([node('a'), node('b')])).toBeNull();
    expect(buildReplayPlan([node('a', at(0)), node('b', at(0.2)), node('c')])).toBeNull();
  });

  it('merges bursts until a long history stays watchable', () => {
    const many = Array.from({ length: 400 }, (_, index) => node(`n-${index}`, at(index * 3)));
    const plan = buildReplayPlan(many)!;
    expect(plan.steps.length).toBeLessThanOrEqual(48);
    expect(plan.steps.length).toBeGreaterThan(10);
    expect(plan.steps.flatMap((step) => step.ids)).toHaveLength(400);
    expect(plan.steps[0].ids[0]).toBe('n-0');
    expect(plan.steps.at(-1)!.ids.at(-1)).toBe('n-399');
  });
});

describe('replay progress', () => {
  const plan = buildReplayPlan([
    node('intent', at(0)),
    node('knowledge'),
    node('requirements', at(10)),
    node('design', at(30)),
  ])!;

  it('reveals the undated records first and one step at a time after that', () => {
    expect(revealedIds(plan, 0)).toEqual(new Set(['knowledge']));
    expect(revealedIds(plan, 1)).toEqual(new Set(['knowledge', 'intent']));
    expect(revealedIds(plan, 3)).toEqual(
      new Set(['knowledge', 'intent', 'requirements', 'design']),
    );
    expect(revealedIds(plan, 99).size).toBe(4);
    expect(revealedIds(plan, -1)).toEqual(new Set(['knowledge']));
  });

  it('paces a short history slowly and a long one within about twenty seconds', () => {
    expect(replayStepDelay(plan)).toBe(900);
    const long = buildReplayPlan(
      Array.from({ length: 400 }, (_, index) => node(`n-${index}`, at(index * 3))),
    )!;
    const delay = replayStepDelay(long);
    expect(delay).toBeGreaterThanOrEqual(260);
    expect(delay * long.steps.length).toBeLessThanOrEqual(21_000);
  });

  it('names the moment of a step', () => {
    expect(formatReplayTime(Date.parse('2026-12-14T09:00:00Z'))).toMatch(/2026/);
  });
});
