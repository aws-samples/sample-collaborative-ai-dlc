import { describe, expect, it } from 'vitest';
import { buildNotificationMessages, parseNotificationMessage } from '../notification-message.js';
import { notificationTypes } from '../notification-registry.js';
describe('space notification messages', () => {
  const space = {
    audience: 'space',
    eventType: 'question.pending',
    sourceEventId: 'gate:i1:q1',
    projectId: 'p1',
  };
  it('carries one shared audience without adding personal recipients', () => {
    const messages = buildNotificationMessages(space, { types: notificationTypes });
    expect(messages).toEqual([{ version: 1, ...space }]);
    expect(parseNotificationMessage(messages[0])).toMatchObject({
      audience: 'space',
      recipients: [],
    });
  });
  it.each([
    { projectId: undefined },
    { recipients: ['other-user'] },
    { eventType: 'discussion.mention' },
    { audience: 'other' },
    { action: 'replace-display' },
  ])('rejects an invalid space request %j at publication and ingestion', (change) => {
    expect(() =>
      buildNotificationMessages({ ...space, ...change }, { types: notificationTypes }),
    ).toThrow();
    expect(() => parseNotificationMessage({ version: 1, ...space, ...change })).toThrow();
  });
});
