import { describe, expect, it } from 'vitest';
import type { Block } from '@/services/blocks';
import { displayPhasePathForPlacement, stageLabel } from './phaseDisplay';

const block = (over: Partial<Block>): Block =>
  ({ id: 'x', blockId: 'x', name: 'x', ...over }) as unknown as Block;

describe('stageLabel', () => {
  it('humanizes a stage whose name is still its slug', () => {
    expect(stageLabel('domain-design', block({ name: 'domain-design' }))).toEqual({
      name: 'Domain Design',
      variant: null,
    });
    expect(stageLabel('contract-design', undefined)).toEqual({
      name: 'Contract Design',
      variant: null,
    });
  });

  it('keeps a real display name', () => {
    expect(stageLabel('reverse-engineering', block({ name: 'Reverse Engineering' }))).toEqual({
      name: 'Reverse Engineering',
      variant: null,
    });
  });

  it('upper-cases known acronyms in auto-generated names', () => {
    expect(stageLabel('nfr-design', block({ name: 'Nfr Design' }))).toEqual({
      name: 'NFR Design',
      variant: null,
    });
  });

  it('applies the acronym rule when the id is namespaced away from the name', () => {
    expect(
      stageLabel('design-agent-accessibility-wcag', block({ name: 'Accessibility Wcag' })),
    ).toEqual({ name: 'Accessibility WCAG', variant: null });
    expect(stageLabel('shared-ai-dlc-principles', block({ name: 'Ai Dlc Principles' }))).toEqual({
      name: 'AI-DLC Principles',
      variant: null,
    });
    expect(
      stageLabel(
        'collab-dev-stage-nfr-requirements',
        block({ name: 'Nfr Requirements (collab-dev)' }),
      ),
    ).toEqual({ name: 'NFR Requirements', variant: 'Collab-dev' });
  });

  it('splits a trailing variant suffix off the name', () => {
    expect(
      stageLabel(
        'collab-dev-stage-requirements-analysis',
        block({ name: 'Requirements Analysis (collab-dev)' }),
      ),
    ).toEqual({ name: 'Requirements Analysis', variant: 'Collab-dev' });
  });

  it('leaves parentheses that are not a trailing suffix alone', () => {
    expect(stageLabel('x', block({ name: '(Draft) Research' }))).toEqual({
      name: '(Draft) Research',
      variant: null,
    });
  });
});

describe('displayPhasePathForPlacement', () => {
  const phase = (phaseId: string, path: string) => ({
    phaseId,
    name: phaseId,
    kind: 'phase',
    path,
    parentPath: null,
    order: Number(path),
  });
  const at = (phasePath: string | null) => ({
    stageId: 's',
    stageTenant: 'default',
    pinnedVersion: null,
    phasePath,
    order: 0,
    scopeMembership: {},
  });

  it('keeps a path a phase still holds', () => {
    expect(displayPhasePathForPlacement(at('02'), [phase('ideation', '02')], {})).toBe('02');
  });

  it('treats a path no phase holds any more as Unphased', () => {
    expect(displayPhasePathForPlacement(at('03'), [phase('ideation', '02')], {})).toBeNull();
    expect(displayPhasePathForPlacement(at('03'), [], {})).toBeNull();
  });
});
