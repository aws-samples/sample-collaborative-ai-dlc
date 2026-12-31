import { uiI18n } from '@/lib/i18n';
import { useEffect, useState } from 'react';

// Stage timing helpers shared by the stage list, the activity sidebar and the
// unit lane board. Stage status rendering lives in the shared status registry
// (lib/statusModel + ui/status-pill), not here.

// "3m 42s" style duration between two ISO timestamps (end defaults to now, for
// live-ticking rows). Returns null when the start is missing/unparsable.
export function formatDuration(
  startedAt: string | null,
  completedAt?: string | null,
): string | null {
  if (!startedAt) return null;
  const start = new Date(startedAt).getTime();
  if (!Number.isFinite(start)) return null;
  const end = completedAt ? new Date(completedAt).getTime() : Date.now();
  const s = Math.max(0, Math.round((end - start) / 1000));
  return formatSeconds(s);
}

function formatSeconds(s: number): string {
  if (s < 60) return uiI18n.t('agentStreamPanel.sS', { s });
  const days = Math.floor(s / 86_400);
  if (days > 0) {
    const hours = Math.floor((s % 86_400) / 3_600);
    return uiI18n.t('duration.daysHours', { days, hours });
  }
  const m = Math.floor(s / 60);
  if (m < 60) return uiI18n.t('agentStreamPanel.mMRemS', { m, rem: s % 60 });
  return uiI18n.t('duration.hoursMinutes', { hours: Math.floor(m / 60), minutes: m % 60 });
}

// Total vs. agent-active duration for a stage. Total is the wall clock from
// first RUNNING to completion (including human waits — startedAt survives
// park/resume cycles). Active subtracts the accumulated waitMs plus the OPEN
// park window: while WAITING_FOR_HUMAN the wait hasn't been folded into
// waitMs yet, so it's derived live from parkedAt (capped at the end bound so
// a stage that parked and then failed doesn't go negative). Both null when
// the stage never started.
export function stageDurations(row: {
  startedAt: string | null;
  completedAt: string | null;
  waitMs?: number;
  parkedAt?: string | null;
}): { total: string; active: string; waiting: string | null; waitedMs: number } | null {
  if (!row.startedAt) return null;
  const start = new Date(row.startedAt).getTime();
  if (!Number.isFinite(start)) return null;
  const end = row.completedAt ? new Date(row.completedAt).getTime() : Date.now();
  const openParkStart = row.parkedAt ? new Date(row.parkedAt).getTime() : NaN;
  const openParkMs = Number.isFinite(openParkStart)
    ? Math.max(0, Math.min(end, Date.now()) - openParkStart)
    : 0;
  const waitedMs = Math.max(0, row.waitMs ?? 0) + openParkMs;
  const totalMs = Math.max(0, end - start);
  const activeMs = Math.max(0, totalMs - waitedMs);
  return {
    total: formatSeconds(Math.round(totalMs / 1000)),
    active: formatSeconds(Math.round(activeMs / 1000)),
    waiting: waitedMs >= 1000 ? formatSeconds(Math.round(waitedMs / 1000)) : null,
    waitedMs,
  };
}

// 1s re-render tick while `active` — drives live elapsed time on RUNNING rows
// without ticking the whole page.
export function useTick(active: boolean) {
  const [, setN] = useState(0);
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setN((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [active]);
}
