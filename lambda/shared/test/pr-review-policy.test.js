import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PR_REVIEW_PROMPT,
  effectivePrReview,
  normalizePrReview,
  normalizePrReviewPrompt,
  parseStoredPrReview,
} from '../pr-review-policy.js';

describe('pull request review policy', () => {
  it('keeps old spaces off and resolves an inherited prompt only when capturing the policy', () => {
    expect(parseStoredPrReview(undefined)).toEqual({ mode: 'off', publish: 'hold', prompt: null });
    const policy = normalizePrReview({ mode: 'on-request' }).value;
    const captured = effectivePrReview(policy, 'Review the pull request using REVIEW.md.');
    expect(captured).toEqual({
      mode: 'on-request',
      publish: 'hold',
      prompt: 'Review the pull request using REVIEW.md.',
    });
    policy.mode = 'off';
    expect(captured.mode).toBe('on-request');
    expect(effectivePrReview()).toEqual({
      mode: 'off',
      publish: 'hold',
      prompt: DEFAULT_PR_REVIEW_PROMPT,
    });
  });

  it.each([
    { mode: 'sometimes' },
    { publish: 'approve' },
    { prompt: 42 },
    { prompt: 'x'.repeat(4097) },
    { prompt: 'é'.repeat(2049) },
    { extra: true },
    [],
    'automatic',
  ])('refuses an invalid setting %j', (input) => {
    expect(normalizePrReview(input).valid).toBe(false);
  });

  it('accepts all planned modes without enabling any behavior and supports restoring the prompt default', () => {
    for (const mode of ['off', 'on-request', 'automatic']) {
      expect(normalizePrReview({ mode, publish: 'auto', prompt: 'Review changes.' })).toEqual({
        valid: true,
        value: { mode, publish: 'auto', prompt: 'Review changes.' },
      });
    }
    expect(
      effectivePrReview({ mode: 'on-request', prompt: 'Own rules.' }, 'Global rules.').prompt,
    ).toBe('Own rules.');
    expect(normalizePrReview({ prompt: '   ' }).value.prompt).toBeNull();
    expect(normalizePrReviewPrompt('é'.repeat(2048)).valid).toBe(true);
    expect(normalizePrReviewPrompt(' '.repeat(4097)).valid).toBe(false);
    expect(normalizePrReviewPrompt(null).value).toBe(DEFAULT_PR_REVIEW_PROMPT);
    expect(parseStoredPrReview('{broken')).toEqual({ mode: 'off', publish: 'hold', prompt: null });
  });
});
