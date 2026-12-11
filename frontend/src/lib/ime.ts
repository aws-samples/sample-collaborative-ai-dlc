import type { KeyboardEvent } from 'react';

/**
 * True while an IME (Japanese, Chinese, Korean, ...) composition is in
 * progress. Enter pressed then only confirms the conversion and must not
 * trigger submit/commit actions; Escape only cancels the composition and must
 * not close, cancel or clear anything.
 *
 * `keyCode === 229` covers browsers (Chrome on macOS) whose confirming keydown
 * arrives after `isComposing` has already turned false.
 */
export function isImeComposing(e: KeyboardEvent): boolean {
  return e.nativeEvent.isComposing || e.keyCode === 229;
}
