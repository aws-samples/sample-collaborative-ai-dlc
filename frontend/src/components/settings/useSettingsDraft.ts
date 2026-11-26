import { useCallback, useMemo, useState } from 'react';

export interface SettingsDraft<D> {
  /** The saved value: the server's, or what this form saved since it was read. */
  saved: D | undefined;
  /** What the form shows: the edit, or the saved value while there is none. */
  draft: D | undefined;
  dirty: boolean;
  edit: (update: (current: D) => D) => void;
  discard: () => void;
  /** After a successful write: `value` stays saved until a newer read than `basis`. */
  markSaved: (value: D, basis: unknown) => void;
}

/**
 * Form state over a cached settings record. Without an edit the form follows
 * the record, so a background refresh re-seeds it; an edit is kept across
 * refreshes until it is saved or discarded.
 */
export function useSettingsDraft<S, D>(
  data: S | undefined,
  toDraft: (record: S) => D,
  same: (a: D, b: D) => boolean,
): SettingsDraft<D> {
  const fromServer = useMemo(
    () => (data === undefined ? undefined : toDraft(data)),
    [data, toDraft],
  );
  const [savedHere, setSavedHere] = useState<{ value: D; basis: unknown } | null>(null);
  const saved = savedHere && savedHere.basis === data ? savedHere.value : fromServer;
  const [pending, setPending] = useState<D | null>(null);
  const draft = pending ?? saved;
  const dirty = pending !== null && saved !== undefined && !same(pending, saved);

  const edit = useCallback(
    (update: (current: D) => D) => {
      if (saved === undefined) return;
      setPending((current) => {
        const next = update(current ?? saved);
        return same(next, saved) ? null : next;
      });
    },
    [saved, same],
  );
  const discard = useCallback(() => setPending(null), []);
  const markSaved = useCallback((value: D, basis: unknown) => {
    setSavedHere({ value, basis });
    setPending(null);
  }, []);

  return { saved, draft, dirty, edit, discard, markSaved };
}
