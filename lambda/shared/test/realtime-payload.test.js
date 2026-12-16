import { describe, expect, it } from 'vitest';
import { serializeRealtimePayload } from '../realtime-payload.js';

describe('discussion realtime payloads', () => {
  it('preserves the full payload of ordinary messages', () => {
    const payload = {
      action: 'discussion.message',
      discussionId: 'd1',
      message: { id: 'm1', content: 'hello' },
    };
    expect(serializeRealtimePayload(payload)).toBe(JSON.stringify(payload));
  });
  it('turns a legal large text-and-attachment message into a scoped refresh', () => {
    const payload = {
      action: 'discussion.message',
      intentId: 'i1',
      discussionId: 'd1',
      message: {
        id: 'dm-12345678',
        content: '漢'.repeat(10000),
        attachments: Array.from({ length: 20 }, (_, index) => ({
          attachmentId: `file-${index}`,
          filename: `${'n'.repeat(240)}.txt`,
          versionId: 'v1',
        })),
      },
    };
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeGreaterThan(32 * 1024);
    expect(JSON.parse(serializeRealtimePayload(payload))).toEqual({
      action: 'discussion.message',
      intentId: 'i1',
      discussionId: 'd1',
      messageId: 'dm-12345678',
      refresh: true,
    });
    expect(payload.message.attachments).toHaveLength(20);
  });
});
