import { describe, expect, it } from 'vitest';
import type { IntentActivityEvent, IntentArtifact } from '@/services/intents';
import { timelineDocuments } from './timelineDocuments';

const document: IntentArtifact = {
  id: 'doc-req',
  title: 'requirements.md',
  artifactType: 'requirements',
  createdByStageInstanceId: 'si-req',
  createdByExecutionId: 'i1',
  createdAt: '2026-12-02T14:14:08Z',
};
const stamp: IntentActivityEvent = {
  eventId: 'stamp',
  type: 'v2.artifact.stamped',
  stageInstanceId: 'si-req',
  actor: 'agent',
  summary: 'Artifact requirements written under recorded authorization',
  timestamp: '2026-12-02T14:14:08Z',
};

describe('timelineDocuments', () => {
  it('uses the recorded document id even if the title or producer changed', () => {
    const renamed = {
      ...document,
      title: 'Updated requirements',
      createdByStageInstanceId: 'si-other',
    };
    expect(
      timelineDocuments([{ ...stamp, detail: { artifactId: document.id } }], [renamed]),
    ).toEqual([renamed]);
  });

  it('resolves an old artifact id through its preserved alias', () => {
    const current = { ...document, id: 'canonical', aliases: [document.id] };
    expect(
      timelineDocuments([{ ...stamp, detail: { artifactId: document.id } }], [current]),
    ).toEqual([current]);
  });

  it('keeps same-id lanes separate when events record logical keys', () => {
    const api = { ...document, unitSlug: 'api', contentKey: 'api-key' };
    const ui = { ...document, unitSlug: 'ui', contentKey: 'ui-key' };
    expect(
      timelineDocuments(
        [
          { ...stamp, detail: { artifactId: 'api-key' } },
          { ...stamp, detail: { artifactId: 'ui-key' } },
          { ...stamp, detail: { artifactId: 'api-key' } },
        ],
        [api, ui],
      ),
    ).toEqual([api, ui]);
    expect(timelineDocuments([{ ...stamp, unitSlug: 'api' }], [api, ui])).toEqual([api]);
    expect(
      timelineDocuments([{ ...stamp, detail: { artifactId: document.id } }], [api, ui]),
    ).toEqual([]);
  });

  it('never substitutes a same-type document for a missing recorded id', () => {
    expect(
      timelineDocuments([{ ...stamp, detail: { artifactId: 'removed' } }], [document]),
    ).toEqual([]);
  });

  it('matches legacy stamps within their producing stage and unit', () => {
    const otherUnit = { ...document, id: 'other', unitSlug: 'ui' };
    const selected = { ...document, unitSlug: 'api' };
    expect(timelineDocuments([{ ...stamp, unitSlug: 'api' }], [otherUnit, selected])).toEqual([
      selected,
    ]);
    expect(
      timelineDocuments([stamp], [{ ...document, createdByStageInstanceId: 'si-other' }]),
    ).toEqual([]);
    expect(timelineDocuments([{ ...stamp, stageInstanceId: null }], [document])).toEqual([]);
  });

  it('omits ambiguous types and ids reused across lanes instead of opening the wrong preview', () => {
    expect(timelineDocuments([stamp], [document, { ...document, id: 'other' }])).toEqual([]);
    expect(
      timelineDocuments(
        [{ ...stamp, unitSlug: 'api' }],
        [
          { ...document, unitSlug: 'api' },
          { ...document, unitSlug: 'ui' },
        ],
      ),
    ).toEqual([]);
  });

  it.each([
    ['created', 'Artifact created: requirements.md'],
    ['updated', 'Artifact updated: requirements.md'],
    ['repaired', 'Artifact repaired: requirements.md'],
    ['edited', 'Someone edited "requirements.md" — 2 downstream artifact(s) marked possibly stale'],
    ['verified', 'Someone verified "requirements.md" against the upstream edit'],
  ])('links legacy %s events by their exact recorded name', (action, summary) => {
    expect(
      timelineDocuments([{ ...stamp, type: `v2.artifact.${action}`, summary }], [document]),
    ).toEqual([document]);
  });

  it('retains each document in a folded entry without duplicating repeated writes', () => {
    const second = { ...document, id: 'stories', title: 'stories.md' };
    expect(
      timelineDocuments(
        [
          { ...stamp, detail: { artifactId: document.id } },
          { ...stamp, detail: { artifactId: second.id } },
          { ...stamp, detail: { artifactId: document.id } },
        ],
        [document, second],
      ),
    ).toEqual([document, second]);
  });

  it('does not infer a document from unrelated or unrecognized prose', () => {
    expect(
      timelineDocuments(
        [{ ...stamp, type: 'v2.question.answered', detail: { artifactId: document.id } }],
        [document],
      ),
    ).toEqual([]);
    expect(
      timelineDocuments([{ ...stamp, summary: 'Talking about requirements' }], [document]),
    ).toEqual([]);
    expect(timelineDocuments([stamp], [])).toEqual([]);
  });
});
