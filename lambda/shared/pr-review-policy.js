// Spaces opt in explicitly. Only the prompt inherits a platform default, and
// the resolved policy is captured when an intent is first configured.
export const PR_REVIEW_MODES = ['off', 'on-request', 'automatic'];
export const PR_REVIEW_PUBLISH_MODES = ['hold', 'auto'];
export const DEFAULT_PR_REVIEW_PROMPT = 'Review the pull request.';
// SSM Standard String parameters hold at most 4 KiB, including UTF-8 encoding.
export const PR_REVIEW_PROMPT_MAX_BYTES = 4096;

const promptError = (value) => {
  if (typeof value !== 'string') return 'prReview prompt must be a string';
  if (Buffer.byteLength(value, 'utf8') > PR_REVIEW_PROMPT_MAX_BYTES)
    return `prReview prompt must not exceed ${PR_REVIEW_PROMPT_MAX_BYTES} UTF-8 bytes`;
  return null;
};

export const normalizePrReviewPrompt = (value) => {
  if (value === undefined || value === null)
    return { valid: true, value: DEFAULT_PR_REVIEW_PROMPT };
  const error = promptError(value);
  return error
    ? { valid: false, error }
    : { valid: true, value: value.trim() ? value : DEFAULT_PR_REVIEW_PROMPT };
};

export const normalizePrReview = (input) => {
  const raw = input ?? {};
  if (typeof raw !== 'object' || Array.isArray(raw))
    return { valid: false, error: 'prReview must be an object' };
  if (Object.keys(raw).some((key) => !['mode', 'publish', 'prompt'].includes(key)))
    return { valid: false, error: 'prReview accepts only mode, publish and prompt' };
  const { mode = 'off', publish = 'hold', prompt = null } = raw;
  if (!PR_REVIEW_MODES.includes(mode))
    return { valid: false, error: `prReview.mode must be one of: ${PR_REVIEW_MODES.join(', ')}` };
  if (!PR_REVIEW_PUBLISH_MODES.includes(publish))
    return {
      valid: false,
      error: `prReview.publish must be one of: ${PR_REVIEW_PUBLISH_MODES.join(', ')}`,
    };
  if (prompt !== null) {
    const error = promptError(prompt);
    if (error) return { valid: false, error };
  }
  return { valid: true, value: { mode, publish, prompt: prompt?.trim() ? prompt : null } };
};

export const parseStoredPrReview = (raw) => {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return normalizePrReview(parsed).value ?? normalizePrReview().value;
  } catch {
    return normalizePrReview().value;
  }
};

export const effectivePrReview = (policy, platformPrompt) => {
  const normalized = parseStoredPrReview(policy);
  return {
    ...normalized,
    prompt:
      normalized.prompt ??
      normalizePrReviewPrompt(platformPrompt).value ??
      DEFAULT_PR_REVIEW_PROMPT,
  };
};
