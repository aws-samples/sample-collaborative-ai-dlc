import { describe, expect, it } from 'vitest';
import { NOTIFICATION_BODY_LENGTH, withNotificationBody } from '../notification-display.js';
import { gateDetailText } from '../notification-events.js';
import {
  NOTIFICATION_DISPLAY_MAX_BYTES,
  validateCreateRequest,
} from '../notification-store-record.js';

describe('the body of a notification', () => {
  it('keeps the line breaks of the source', () => {
    expect(withNotificationBody({ excerpt: 'One two' }, ' One\n\n- two ')).toEqual({
      excerpt: 'One two',
      body: 'One\n\n- two',
    });
  });

  it.each([
    ['nothing', undefined],
    ['what the excerpt says already', 'One two'],
  ])('is left out for %s', (_case, value) => {
    expect(withNotificationBody({ excerpt: 'One two' }, value)).toEqual({ excerpt: 'One two' });
  });

  it.each(['x', '€', '😀'])('fits the store for a long text of %s', (character) => {
    const display = withNotificationBody(
      { authorName: '€'.repeat(256), excerpt: '€'.repeat(141) },
      character.repeat(10_000),
    );
    expect(display.body.endsWith(`${character}…`)).toBe(true);
    expect(display.body.length).toBeLessThanOrEqual(NOTIFICATION_BODY_LENGTH + 1);
    expect(display.body.isWellFormed()).toBe(true);
    expect(() =>
      validateCreateRequest({
        recipientKey: 'user#1',
        sourceEventId: 'event',
        eventType: 'discussion.reply',
        display,
      }),
    ).not.toThrow();
    expect(Buffer.byteLength(display.body)).toBeLessThan(NOTIFICATION_DISPLAY_MAX_BYTES);
  });
});

describe('the detail of a gate', () => {
  it('numbers the questions and lists the options of each', () => {
    const questions = JSON.stringify([
      { text: 'Which\nregion?', options: [{ label: 'Ireland' }, { label: 'Frankfurt' }] },
      { text: 'Which day?' },
    ]);
    expect(gateDetailText({ questions })).toBe(
      '1. Which region?\n  - Ireland\n  - Frankfurt\n2. Which day?',
    );
  });

  it('shows one question without a number, and a prompt as it was written', () => {
    expect(gateDetailText({ questions: [{ text: 'Ship?', options: [{ label: 'Yes' }] }] })).toBe(
      'Ship?\n- Yes',
    );
    expect(gateDetailText({ prompt: ' Review\n\nthe plan ' })).toBe('Review\n\nthe plan');
  });

  it.each([undefined, {}, { questions: '[{"text": "Wh' }, { questions: [null, {}] }])(
    'is empty for %j',
    (gate) => expect(gateDetailText(gate)).toBe(''),
  );
});
