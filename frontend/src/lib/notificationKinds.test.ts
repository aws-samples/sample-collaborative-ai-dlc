import { describe, expect, it } from 'vitest';
import type { NotificationEntry } from '@/services/notifications';
import { describeNotification } from './notificationKinds';

const entry = (fields: Partial<NotificationEntry>): NotificationEntry => ({
  notificationId: 'n1',
  eventType: 'discussion.mention',
  projectId: 'p1',
  intentId: 'i1',
  createdAt: 1_700_000_000_000,
  ...fields,
});

describe('describeNotification', () => {
  it('opens the intent of a mention and hands over the thread', () => {
    expect(
      describeNotification(
        entry({
          target: { discussionId: 'd1', messageId: 'm1' },
          display: { authorName: 'Ada Lovelace', excerpt: 'Can you look at this?' },
        }),
      ),
    ).toEqual({
      kind: 'mention',
      text: 'Ada Lovelace mentioned you',
      excerpt: 'Can you look at this?',
      link: {
        to: '/space/p1/intent/i1',
        state: { notificationThread: { projectId: 'p1', intentId: 'i1', discussionId: 'd1' } },
      },
    });
  });

  it('opens the intent of a reply and hands over the thread', () => {
    expect(
      describeNotification(
        entry({
          eventType: 'discussion.reply',
          target: { discussionId: 'd2', messageId: 'm9' },
          display: { authorName: 'Grace Hopper', excerpt: 'Done.' },
        }),
      ),
    ).toEqual({
      kind: 'reply',
      text: 'Grace Hopper replied',
      excerpt: 'Done.',
      link: {
        to: '/space/p1/intent/i1',
        state: { notificationThread: { projectId: 'p1', intentId: 'i1', discussionId: 'd2' } },
      },
    });
  });

  // Nothing writes these four kinds yet: sample records stand in for them.
  it('opens a question on its intent with the gate in the address', () => {
    expect(
      describeNotification(entry({ eventType: 'gate.pending', target: { humanTaskId: 'task 1' } })),
    ).toEqual({
      kind: 'question',
      text: 'A question is waiting for your answer',
      excerpt: undefined,
      link: { to: '/space/p1/intent/i1?gate=task%201' },
    });
  });

  it('opens a validation gate on its review page', () => {
    expect(
      describeNotification(
        entry({ eventType: 'gate.pending', target: { humanTaskId: 't2', kind: 'validation' } }),
      ),
    ).toEqual({
      kind: 'validation-gate',
      text: 'A review is waiting for your decision',
      excerpt: undefined,
      link: { to: '/space/p1/intent/i1/review/t2' },
    });
  });

  it('opens an access request on the Members tab of the space settings', () => {
    expect(
      describeNotification(entry({ eventType: 'space.access.requested', intentId: undefined })),
    ).toEqual({
      kind: 'access-request',
      text: 'Someone asked to join a space',
      excerpt: undefined,
      link: {
        to: '/space/p1/settings?tab=members',
        state: { fromAccessRequestNotification: true },
      },
    });
  });

  it('opens the space of an "added to a space" entry', () => {
    expect(
      describeNotification(entry({ eventType: 'space.member.added', intentId: undefined })),
    ).toEqual({
      kind: 'member-added',
      text: 'You were added to a space',
      excerpt: undefined,
      link: { to: '/space/p1' },
    });
  });

  it('shows an unknown kind with its stored text and without a link', () => {
    expect(
      describeNotification(
        entry({
          eventType: 'something.new',
          target: { discussionId: 'd1', humanTaskId: 't1' },
          display: { authorName: 'Ada', excerpt: 'The build of release 4 failed' },
        }),
      ),
    ).toEqual({
      kind: 'unknown',
      text: 'You have a notification',
      excerpt: 'The build of release 4 failed',
      link: undefined,
    });
  });

  it('shows an unknown kind that holds no text as a notification without a link', () => {
    expect(describeNotification(entry({ eventType: 'something.new' }))).toEqual({
      kind: 'unknown',
      text: 'You have a notification',
      excerpt: undefined,
      link: undefined,
    });
  });

  it.each<[string, Partial<NotificationEntry>]>([
    ['a mention without a space', { projectId: undefined, target: { discussionId: 'd1' } }],
    ['a mention without an intent', { intentId: undefined, target: { discussionId: 'd1' } }],
    ['a mention without a thread', { target: { messageId: 'm1' } }],
    ['a mention without a target', {}],
    ['a question without its task', { eventType: 'gate.pending', target: {} }],
    [
      'a question without an intent',
      { eventType: 'gate.pending', intentId: undefined, target: { humanTaskId: 't1' } },
    ],
    [
      'a validation gate without its task',
      { eventType: 'gate.pending', target: { kind: 'validation' } },
    ],
    ['an access request without a space', { eventType: 'space.access.requested', projectId: '' }],
    [
      '"added to a space" without a space',
      { eventType: 'space.member.added', projectId: undefined },
    ],
  ])('shows %s without a link', (_name, fields) => {
    expect(describeNotification(entry(fields)).link).toBeUndefined();
  });

  it('names the author "Someone" when the record holds no name', () => {
    expect(describeNotification(entry({ target: { discussionId: 'd1' } })).text).toBe(
      'Someone mentioned you',
    );
    expect(
      describeNotification(entry({ eventType: 'discussion.reply', display: { authorName: '' } }))
        .text,
    ).toBe('Someone replied');
  });

  it('encodes the IDs it puts in an address', () => {
    expect(
      describeNotification(
        entry({ projectId: 'p/1', intentId: 'i?1', target: { discussionId: 'd1' } }),
      ).link?.to,
    ).toBe('/space/p%2F1/intent/i%3F1');
  });

  it('ignores a field that is not text', () => {
    const odd = entry({
      target: { discussionId: 7 } as unknown as Record<string, string>,
      display: { authorName: { first: 'Ada' } } as unknown as Record<string, string>,
    });
    expect(describeNotification(odd)).toMatchObject({ text: 'Someone mentioned you' });
    expect(describeNotification(odd).link).toBeUndefined();
  });
});
