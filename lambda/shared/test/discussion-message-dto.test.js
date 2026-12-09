import { describe, expect, it } from 'vitest';
import { discussionMessageDto } from '../engine-graph-ops.js';
import { mapMessage } from '../../discussions/mappers.js';

// The live channel and the discussions API describe a message the same way, so
// a live update never drops what a reload would show.
const stored = (extra = {}) =>
  new Map(
    Object.entries({
      id: ['msg-1'],
      content: ['hello'],
      author_id: ['u-1'],
      author_name: ['Ada'],
      author_type: ['user'],
      mentions: ['[]'],
      created_at: ['2026-01-01T00:00:00.000Z'],
      updated_at: ['2026-01-01T00:00:01.000Z'],
      discussion_id: ['d-1'],
      intent_id: ['i-1'],
      ...extra,
    }),
  );

describe('discussionMessageDto', () => {
  it('carries who redacted a message, and when', () => {
    const row = stored({
      redacted: ['true'],
      redacted_by: ['u-2'],
      redacted_by_name: ['Grace'],
      redacted_at: ['2026-01-02T00:00:00.000Z'],
    });
    expect(discussionMessageDto(row)).toMatchObject({
      redacted: true,
      redactedBy: 'u-2',
      redactedByName: 'Grace',
      redactedAt: '2026-01-02T00:00:00.000Z',
    });
    expect(discussionMessageDto(row)).toEqual(mapMessage(row));
  });

  it('leaves the redaction fields out of a message that was not redacted', () => {
    const dto = discussionMessageDto(stored());
    expect(dto.redacted).toBe(false);
    expect(dto.redactedBy).toBeUndefined();
    expect(dto).toEqual(mapMessage(stored()));
  });
});
