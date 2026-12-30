import type { KeyboardEvent } from 'react';

/**
 * True while an IME (Japanese, Chinese, Korean, ...) composition is in
 * progress. Enter pressed then only confirms the conversion and must not
 * trigger submit/commit actions; Escape only cancels the composition and must
 * not close, cancel or clear anything.
 *
 * `keyCode === 229` covers browsers (Chrome on macOS) whose confirming keydown
 * arrives after `isComposing` has already turned false.
 *
 * Takes a React keyboard event or a DOM one (Radix hands its dismiss
 * handlers, such as `onEscapeKeyDown`, the DOM event).
 */
export function isImeComposing(e: KeyboardEvent | globalThis.KeyboardEvent): boolean {
  const isComposing = 'nativeEvent' in e ? e.nativeEvent.isComposing : e.isComposing;
  return isComposing || e.keyCode === 229;
}
