// Managed environment refresh: rebuilds environments on a schedule an
// administrator sets in the UI, so OS updates reach them without a deployment,
// and follows base updates down the environment tree.
//
// Everything here is driven by one fixed-rate tick of the control lambda
// (`{ action: 'refresh' }`). The schedule itself is platform data
// (`SETTINGS#ENVIRONMENTS / REFRESH`), so changing it needs no deployment. Each
// tick, in order:
//
//   1. with the "no new findings" publish mode, accepts the findings of a
//      refresh revision in review when every Critical and High finding is
//      already in the environment's published revision; then publishes READY
//      refresh revisions, and a core update a deployment staged for Standard,
//      when a publish mode is set (an administrator's acceptance is never
//      published here); then announces, once, each refresh revision still
//      waiting for review as an `environment.review_needed` notification
//      event, with the findings its published revision does not have;
//   2. rebuilds environments whose base published a newer revision, when
//      "rebuild dependents" is on and saved, and the environment has Auto
//      rebuild on; an environment that cannot be built is tried once per base
//      revision, and the outcome is stored for the Refresh card;
//   3. starts the scheduled run when it is due: a patched Standard revision
//      (OS updates on the deployed core image) and a rebuild of every
//      environment whose recipe has OS updates on.
//
// A refresh never replaces an administrator's work in progress: it acts only on
// an environment whose current revision is its published one, or a failed
// revision the refresh itself created. A failed build is not retried until the
// next scheduled run or base update. Nothing follows bases until an
// administrator has saved the settings, so enabling the deployment flag starts
// no rebuild by itself.
import { randomUUID } from 'node:crypto';
import { orderRebuilds } from './fixed-tool-recipe.js';

export const REFRESH_FREQUENCIES = ['off', 'daily', 'weekly'];
// off: never publish. clean: publish a refresh revision that needed no
// security decision. known-findings: also accept and publish one whose
// Critical and High findings are all in the published revision already.
export const PUBLISH_MODES = ['off', 'clean', 'known-findings'];

export const DEFAULT_REFRESH_SETTINGS = Object.freeze({
  schedule: Object.freeze({
    frequency: 'off',
    day: 1,
    time: '03:00',
    timeZone: 'UTC',
  }),
  patchStandard: true,
  rebuildDependents: true,
  publishMode: 'off',
});

// Revisions the refresh creates.
const REFRESH_REASONS = new Set(['os-patch', 'latest-base']);
// A deployment's new core image, staged as a READY Standard revision
// (store.stageCoreRevision). While the refresh is enabled it follows the same
// publish mode as a refresh revision, judged on its image scan, and its
// dependents are then rebuilt as for any Standard publish. With the refresh
// disabled, publishing it stays an administrator decision.
const CORE_UPDATE_REASON = 'core-update';
const REFRESH_ACTOR = 'platform';
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

const badRequest = (message, issues) =>
  Object.assign(new Error(message), {
    statusCode: 400,
    ...(issues ? { issues } : {}),
  });

// An IANA name (Region/City) or UTC. Intl also accepts abbreviations such as
// BST, which it resolves to unrelated zones, so those are refused.
const IANA_TIME_ZONE = /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$/;
const validTimeZone = (timeZone) => {
  if (timeZone !== 'UTC' && !IANA_TIME_ZONE.test(timeZone)) return false;
  try {
    return Boolean(new Intl.DateTimeFormat('en-GB', { timeZone }).resolvedOptions().timeZone);
  } catch {
    return false;
  }
};

/** Validated settings from a request body, with defaults for omitted fields. */
export const normalizeRefreshSettings = (input = {}) => {
  const schedule = { ...DEFAULT_REFRESH_SETTINGS.schedule, ...input.schedule };
  const settings = {
    schedule: {
      frequency: schedule.frequency,
      day: Number(schedule.day),
      time: String(schedule.time ?? ''),
      timeZone: String(schedule.timeZone ?? ''),
    },
    patchStandard: input.patchStandard ?? DEFAULT_REFRESH_SETTINGS.patchStandard,
    rebuildDependents: input.rebuildDependents ?? DEFAULT_REFRESH_SETTINGS.rebuildDependents,
    publishMode: input.publishMode ?? DEFAULT_REFRESH_SETTINGS.publishMode,
  };
  const issues = [];
  if (!REFRESH_FREQUENCIES.includes(settings.schedule.frequency)) {
    issues.push({
      path: 'schedule.frequency',
      message: 'frequency must be off, daily or weekly',
    });
  }
  if (
    !Number.isInteger(settings.schedule.day) ||
    settings.schedule.day < 0 ||
    settings.schedule.day > 6
  ) {
    issues.push({
      path: 'schedule.day',
      message: 'day must be 0 (Sunday) to 6 (Saturday)',
    });
  }
  if (!TIME_PATTERN.test(settings.schedule.time)) {
    issues.push({
      path: 'schedule.time',
      message: 'time must be HH:MM (24-hour)',
    });
  }
  if (!settings.schedule.timeZone || !validTimeZone(settings.schedule.timeZone)) {
    issues.push({
      path: 'schedule.timeZone',
      message: 'time zone must be an IANA name',
    });
  }
  if (!PUBLISH_MODES.includes(settings.publishMode)) {
    issues.push({
      path: 'publishMode',
      message: 'publishMode must be off, clean or known-findings',
    });
  }
  for (const flag of ['patchStandard', 'rebuildDependents']) {
    if (typeof settings[flag] !== 'boolean') {
      issues.push({ path: flag, message: `${flag} must be true or false` });
    }
  }
  if (issues.length) throw badRequest('Invalid refresh settings', issues);
  return settings;
};

/** The stored item as the API returns it: defaults filled in, keys dropped. */
export const refreshSettingsView = (item) => ({
  schedule: { ...DEFAULT_REFRESH_SETTINGS.schedule, ...item?.schedule },
  patchStandard: item?.patchStandard ?? DEFAULT_REFRESH_SETTINGS.patchStandard,
  rebuildDependents: item?.rebuildDependents ?? DEFAULT_REFRESH_SETTINGS.rebuildDependents,
  publishMode: item?.publishMode ?? DEFAULT_REFRESH_SETTINGS.publishMode,
  nextRunAt: item?.nextRunAt ?? null,
  // A Run now request the next tick has not started yet.
  pendingRun: item?.pendingRun ?? null,
  lastRun: item?.lastRun ?? null,
  // The last base-update rebuilds the tick started, and the environments it
  // could not rebuild on their base's current revision.
  lastFollow: item?.lastFollow ?? null,
  updatedAt: item?.updatedAt ?? null,
  updatedBy: item?.updatedBy ?? null,
});

const zonedParts = (epochMs, timeZone) => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(epochMs));
  return Object.fromEntries(
    parts.filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]),
  );
};

// The zone's offset from UTC at an instant, in milliseconds.
const zoneOffset = (epochMs, timeZone) => {
  const p = zonedParts(epochMs, timeZone);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wall - Math.floor(epochMs / 1000) * 1000;
};

// The instant a wall-clock time in a zone happens. Two passes settle the offset
// across a DST change; a time skipped by a spring-forward lands an hour later.
const zonedTimeToEpoch = (year, month, day, hour, minute, timeZone) => {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const first = wall - zoneOffset(wall, timeZone);
  return wall - zoneOffset(first, timeZone);
};

/** The next scheduled run strictly after `after`, as an ISO string, or null. */
export const nextScheduledRun = (schedule, after) => {
  if (!schedule || schedule.frequency === 'off') return null;
  const afterMs = after instanceof Date ? after.getTime() : Date.parse(after);
  const [hour, minute] = schedule.time.split(':').map(Number);
  const today = zonedParts(afterMs, schedule.timeZone);
  for (let offset = 0; offset <= 8; offset += 1) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
    if (schedule.frequency === 'weekly' && date.getUTCDay() !== schedule.day) continue;
    const candidate = zonedTimeToEpoch(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate(),
      hour,
      minute,
      schedule.timeZone,
    );
    if (candidate > afterMs) return new Date(candidate).toISOString();
  }
  return null;
};

const GATED_SEVERITIES = new Set(['CRITICAL', 'HIGH']);
const gatedFindings = (scan) =>
  scan.findings.filter((finding) => GATED_SEVERITIES.has(finding.severity));
const findingKey = (finding) => `${finding.id ?? finding.name}|${finding.packageName ?? ''}`;

// A scan that can be compared: finished, with every Critical and High finding
// in its stored list (the list matches the severity counts).
const comparableScan = (scan) => {
  if (!scan || !['COMPLETE', 'ACTIVE'].includes(scan.status)) return false;
  if (scan.findingsTruncated || scan.incomplete || !Array.isArray(scan.findings)) return false;
  const gated = gatedFindings(scan);
  // An unnamed finding could match any other unnamed one, so it is not compared.
  if (gated.some((finding) => !(finding.id ?? finding.name))) return false;
  const counts = scan.severityCounts ?? {};
  return gated.length === Number(counts.CRITICAL ?? 0) + Number(counts.HIGH ?? 0);
};

/**
 * The Critical and High findings of `scan` that are not in `baseline`, matched
 * by finding id and package. Null when either scan cannot be compared. A
 * finding fixed in an earlier revision and found again counts as new, because
 * the baseline is always the revision in use.
 */
export const newGatedFindings = (scan, baseline) => {
  if (!comparableScan(scan) || !comparableScan(baseline)) return null;
  const known = new Set(gatedFindings(baseline).map(findingKey));
  return gatedFindings(scan).filter((finding) => !known.has(findingKey(finding)));
};

// A finished scan with no Critical or High finding: what a built revision
// needs to reach READY without a security decision.
const cleanScan = (scan) => {
  if (!scan || !['COMPLETE', 'ACTIVE'].includes(scan.status) || scan.incomplete) return false;
  const counts = scan.severityCounts ?? {};
  return Number(counts.CRITICAL ?? 0) + Number(counts.HIGH ?? 0) === 0;
};

// The store's error when the environment or revision moved between the read
// and the publish: another writer won, so this revision is skipped.
const isPublishConflict = (error) =>
  error?.code === 'PUBLISH_CONFLICT' ||
  error?.statusCode === 409 ||
  error?.name === 'TransactionCanceledException' ||
  error?.name === 'ConditionalCheckFailedException';

// A base-follow failure, keyed by the base revision it was tried on.
const failureKey = (environmentId, baseRevisionId) => `${environmentId}|${baseRevisionId}`;

const isDue = (settings, nowMs) =>
  Boolean(settings.nextRunAt) && Date.parse(settings.nextRunAt) <= nowMs;

export const createRefresher = ({
  store,
  startBuild,
  cloneOnLatestBase,
  createStandardPatchRevision,
  // Reads the core image scan again for a staged core update that has none
  // yet; the service otherwise reads it only when it starts.
  rescanCoreUpdate = async () => null,
  // Publishes a notification event; resolves true when it was accepted.
  notify = async () => false,
  logger,
  now = () => new Date(),
  ids = randomUUID,
}) => {
  // Whether the refresh may replace the environment's current revision: its
  // published one, or a failed revision of the refresh's own. A staged core
  // update is not replaced: the publish step decides it as it does a refresh
  // revision, and until then Standard is busy.
  const idle = async (environment) => {
    if (!environment?.currentRevisionId || environment.status === 'RETIRED') return false;
    if (environment.currentRevisionId === environment.publishedRevisionId) return true;
    const current = await store.getRevision(
      environment.environmentId,
      environment.currentRevisionId,
    );
    if (current?.createdBy !== REFRESH_ACTOR) return false;
    return current.status === 'FAILED';
  };

  const build = async (environment, createRevision, run) => {
    const revision = await createRevision();
    const started = await startBuild({
      store,
      environment: await store.getEnvironment(environment.environmentId),
      revision,
      actor: REFRESH_ACTOR,
    });
    run.started.push({
      environmentId: environment.environmentId,
      revisionId: started.revision.revisionId,
      reason: revision.reason,
    });
  };

  const attempt = async (environment, run, fn) => {
    try {
      await fn();
    } catch (error) {
      logger.warn('Managed environment refresh skipped an environment', {
        environmentId: environment.environmentId,
        error: error?.message,
      });
      run.skipped.push({
        environmentId: environment.environmentId,
        reason: 'failed',
        code: error?.code ?? null,
        error: error?.message ?? String(error),
      });
    }
  };

  // Environments that are not Standard, retired, or opted out.
  const candidates = async () =>
    (await store.listEnvironments()).filter(
      (environment) =>
        environment.environmentId !== 'standard' &&
        environment.baseEnvironmentId &&
        environment.status !== 'RETIRED' &&
        environment.autoRebuild !== false,
    );

  const isRefreshRevision = (revision) =>
    revision.createdBy === REFRESH_ACTOR && REFRESH_REASONS.has(revision.reason);

  const isStagedCoreUpdate = (revision) =>
    revision.environmentId === 'standard' &&
    revision.createdBy === REFRESH_ACTOR &&
    revision.reason === CORE_UPDATE_REASON;

  // A refresh revision in review whose Critical and High findings are all in
  // the environment's published revision: accepted as the platform, recording
  // the revision it was compared with. The status poll then continues it to
  // runtime validation, as for an administrator's acceptance.
  const acceptIfKnown = async (revision) => {
    const environment = await store.getEnvironment(revision.environmentId);
    if (!environment || environment.status === 'RETIRED') return null;
    if (environment.currentRevisionId !== revision.revisionId) return null;
    if (!environment.publishedRevisionId) return null;
    const baseline = await store.getRevision(
      environment.environmentId,
      environment.publishedRevisionId,
    );
    const added = newGatedFindings(revision.scanFindings, baseline?.scanFindings);
    if (added === null || added.length > 0) return null;
    try {
      await store.updateRevision(
        environment.environmentId,
        revision.revisionId,
        {
          securityFindingsAcceptedAt: now().toISOString(),
          securityFindingsAcceptedBy: REFRESH_ACTOR,
          securityFindingsAcceptance: {
            basis: 'known-findings',
            baselineRevisionId: environment.publishedRevisionId,
          },
        },
        { fromStatus: 'SECURITY_REVIEW' },
      );
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return null;
      throw error;
    }
    return {
      environmentId: environment.environmentId,
      revisionId: revision.revisionId,
      baselineRevisionId: environment.publishedRevisionId,
    };
  };

  const acceptKnownFindings = async () => {
    const accepted = [];
    for (const revision of await store.listRevisionsByStatus('SECURITY_REVIEW')) {
      if (!isRefreshRevision(revision) || revision.securityFindingsAcceptedAt) continue;
      try {
        const result = await acceptIfKnown(revision);
        if (result) accepted.push(result);
      } catch (error) {
        // One revision's store error must not stop the rest of the tick.
        logger.warn('Managed environment refresh could not compare findings', {
          environmentId: revision.environmentId,
          revisionId: revision.revisionId,
          error: error?.message,
        });
      }
    }
    return accepted;
  };

  // Announces each refresh revision that waits for an administrator's review,
  // once: `reviewNotifiedAt` is set only after the event was accepted, so an
  // unavailable bus is retried on the next tick.
  const NOTIFIED_FINDINGS = 20;
  const notifyReviewNeeded = async (mode) => {
    const notified = [];
    for (const revision of await store.listRevisionsByStatus('SECURITY_REVIEW')) {
      if (!isRefreshRevision(revision) || revision.securityFindingsAcceptedAt) continue;
      if (revision.reviewNotifiedAt) continue;
      try {
        const environment = await store.getEnvironment(revision.environmentId);
        if (!environment || environment.status === 'RETIRED') continue;
        if (environment.currentRevisionId !== revision.revisionId) continue;
        const baseline = environment.publishedRevisionId
          ? await store.getRevision(environment.environmentId, environment.publishedRevisionId)
          : null;
        const added = newGatedFindings(revision.scanFindings, baseline?.scanFindings);
        const sent = await notify('environment.review_needed', {
          eventId: `${environment.environmentId}:${revision.revisionId}:review`,
          environmentId: environment.environmentId,
          environmentName: environment.name ?? null,
          revisionId: revision.revisionId,
          reason: revision.reason,
          baselineRevisionId: environment.publishedRevisionId ?? null,
          publishMode: mode,
          severityCounts: revision.scanFindings?.severityCounts ?? {},
          // Null when the scans could not be compared (for example truncated).
          newFindings:
            added === null
              ? null
              : added.slice(0, NOTIFIED_FINDINGS).map((finding) => ({
                  id: finding.id ?? finding.name,
                  packageName: finding.packageName ?? null,
                  severity: finding.severity,
                })),
          newFindingCount: added === null ? null : added.length,
          createdAt: now().toISOString(),
        });
        if (!sent) continue;
        await store.updateRevision(
          environment.environmentId,
          revision.revisionId,
          { reviewNotifiedAt: now().toISOString() },
          { fromStatus: 'SECURITY_REVIEW' },
        );
        notified.push({
          environmentId: environment.environmentId,
          revisionId: revision.revisionId,
        });
      } catch (error) {
        if (error?.name === 'ConditionalCheckFailedException') continue;
        logger.warn('Managed environment refresh could not announce a review', {
          environmentId: revision.environmentId,
          revisionId: revision.revisionId,
          error: error?.message,
        });
      }
    }
    return notified;
  };

  // A refresh revision may be published when it needed no security decision,
  // or (known-findings mode) when the platform accepted its findings against
  // the revision still published.
  const publishable = (revision, environment, mode) => {
    if (!revision.securityFindingsAcceptedAt) return true;
    return (
      mode === 'known-findings' &&
      revision.securityFindingsAcceptedBy === REFRESH_ACTOR &&
      revision.securityFindingsAcceptance?.basis === 'known-findings' &&
      revision.securityFindingsAcceptance.baselineRevisionId === environment.publishedRevisionId
    );
  };

  // A staged core update has no build, so no security gate: its image scan
  // decides it here instead. Clean, or (known-findings) no Critical or High
  // finding that is not in Standard's published revision, recorded as the
  // platform's acceptance. Returns the revision to publish, or null while the
  // scan is missing, partial or has a new finding: it then waits, for a later
  // tick or an administrator.
  const publishableCoreUpdate = async (revision, environment, mode) => {
    let current = revision;
    if (!current.scanFindings) {
      try {
        const rescanned = await rescanCoreUpdate();
        if (rescanned?.revisionId === revision.revisionId) current = rescanned;
      } catch (error) {
        logger.warn('Managed environment refresh could not read the core image scan', {
          revisionId: revision.revisionId,
          error: error?.message,
        });
      }
    }
    if (cleanScan(current.scanFindings)) return current;
    if (mode !== 'known-findings' || !environment.publishedRevisionId) return null;
    const baseline = await store.getRevision(
      environment.environmentId,
      environment.publishedRevisionId,
    );
    const added = newGatedFindings(current.scanFindings, baseline?.scanFindings);
    if (added === null || added.length > 0) return null;
    return store.updateRevision(
      environment.environmentId,
      revision.revisionId,
      {
        securityFindingsAcceptedAt: now().toISOString(),
        securityFindingsAcceptedBy: REFRESH_ACTOR,
        securityFindingsAcceptance: {
          basis: 'known-findings',
          baselineRevisionId: environment.publishedRevisionId,
        },
      },
      { fromStatus: 'READY' },
    );
  };

  const publishClean = async (mode = 'clean') => {
    const published = [];
    for (const revision of await store.listRevisionsByStatus('READY')) {
      const coreUpdate = isStagedCoreUpdate(revision);
      if (!coreUpdate && !isRefreshRevision(revision)) continue;
      const environment = await store.getEnvironment(revision.environmentId);
      if (!environment || environment.status === 'RETIRED') continue;
      if (environment.currentRevisionId !== revision.revisionId) continue;
      try {
        const target = coreUpdate
          ? await publishableCoreUpdate(revision, environment, mode)
          : publishable(revision, environment, mode) && revision;
        if (!target) continue;
        await store.publishRevision({
          environment,
          revision: target,
          actor: REFRESH_ACTOR,
        });
      } catch (error) {
        if (!isPublishConflict(error)) throw error;
        logger.info('Managed environment refresh skipped a revision another change published', {
          environmentId: environment.environmentId,
          revisionId: revision.revisionId,
          code: error?.code ?? error?.name,
        });
        continue;
      }
      await store.markDependentsUpdateAvailable(environment.environmentId, revision.revisionId);
      published.push({
        environmentId: environment.environmentId,
        revisionId: revision.revisionId,
        ...(coreUpdate ? { reason: CORE_UPDATE_REASON } : {}),
      });
    }
    return published;
  };

  // Environments whose base published a revision newer than the one their
  // published revision is built on. A rebuild that fails is remembered against
  // the base revision it was tried on (`previous`, the stored lastFollow), so an
  // environment that cannot be built is tried again only when its base
  // publishes another revision, not on every tick.
  const followBases = async (previous = null) => {
    const remembered = new Map(
      (previous?.skipped ?? []).map((entry) => [
        failureKey(entry.environmentId, entry.baseRevisionId),
        entry,
      ]),
    );
    const run = { started: [], skipped: [] };
    for (const environment of orderRebuilds(await candidates())) {
      if (!environment.updateAvailable) continue;
      const base = await store.getEnvironment(environment.baseEnvironmentId);
      if (!base?.publishedRevisionId) continue;
      const published = environment.publishedRevisionId
        ? await store.getRevision(environment.environmentId, environment.publishedRevisionId)
        : null;
      // A tool recommendation also sets updateAvailable; a rebuild on the same
      // base would not apply it.
      if (published?.recipe?.base?.revisionId === base.publishedRevisionId) continue;
      if (!(await idle(environment))) continue;
      const earlier = remembered.get(
        failureKey(environment.environmentId, base.publishedRevisionId),
      );
      if (earlier) {
        run.skipped.push(earlier);
        continue;
      }
      const outcome = { started: run.started, skipped: [] };
      await attempt(environment, outcome, () =>
        build(
          environment,
          () =>
            cloneOnLatestBase({
              store,
              environment,
              actor: REFRESH_ACTOR,
              reason: 'latest-base',
            }),
          outcome,
        ),
      );
      for (const failure of outcome.skipped) {
        run.skipped.push({
          ...failure,
          baseRevisionId: base.publishedRevisionId,
          failedAt: now().toISOString(),
        });
      }
    }
    return run;
  };

  // Stores the base-follow outcome for the Refresh card when it changed: a
  // rebuild started, or the set of environments that could not be rebuilt.
  const recordFollow = async (followed, previous) => {
    const keys = (entries) =>
      (entries ?? [])
        .map((entry) => failureKey(entry.environmentId, entry.baseRevisionId))
        .toSorted()
        .join(',');
    if (!followed.started.length && keys(followed.skipped) === keys(previous?.skipped)) return;
    await store.recordRefreshFollow({ completedAt: now().toISOString(), ...followed });
  };

  // A scheduled or manual run.
  const runNow = async ({ trigger, actor, settings }) => {
    const run = {
      runId: ids(),
      trigger,
      requestedBy: actor,
      startedAt: now().toISOString(),
      started: [],
      skipped: [],
    };
    const rebuilding = new Set();
    if (settings.patchStandard) {
      const standard = await store.getEnvironment('standard');
      if (await idle(standard)) {
        await attempt(standard, run, async () => {
          await build(
            standard,
            () => createStandardPatchRevision({ store, actor: REFRESH_ACTOR }),
            run,
          );
          rebuilding.add('standard');
        });
      } else {
        run.skipped.push({ environmentId: 'standard', reason: 'busy' });
      }
    }
    for (const environment of orderRebuilds(await candidates())) {
      const published = environment.publishedRevisionId
        ? await store.getRevision(environment.environmentId, environment.publishedRevisionId)
        : null;
      if (!published?.recipe?.osUpdates) continue;
      // Rebuilt when its base publishes the revision this run started, which
      // only happens with Rebuild dependents on; otherwise rebuilt now, on the
      // base as published. Its own dependents then follow it in turn.
      if (settings.rebuildDependents && rebuilding.has(environment.baseEnvironmentId)) {
        run.skipped.push({
          environmentId: environment.environmentId,
          reason: 'follows-base',
        });
        rebuilding.add(environment.environmentId);
        continue;
      }
      if (!(await idle(environment))) {
        run.skipped.push({
          environmentId: environment.environmentId,
          reason: 'busy',
        });
        continue;
      }
      await attempt(environment, run, async () => {
        await build(
          environment,
          () =>
            cloneOnLatestBase({
              store,
              environment,
              actor: REFRESH_ACTOR,
              reason: environment.updateAvailable ? 'latest-base' : 'os-patch',
            }),
          run,
        );
        rebuilding.add(environment.environmentId);
      });
    }
    run.completedAt = now().toISOString();
    await store.recordRefreshRun(run);
    logger.info('Managed environment refresh run', {
      runId: run.runId,
      trigger,
      started: run.started.length,
      skipped: run.skipped.length,
    });
    return run;
  };

  const tick = async () => {
    const item = await store.getRefreshSettings();
    const view = refreshSettingsView(item);
    // Bases are followed only once an administrator has saved the settings
    // (updatedAt is set only by a save, not by Run now), so enabling the
    // deployment flag does not rebuild every environment with a pending base
    // update. A run before then rebuilds its environments in place.
    const settings = {
      ...view,
      rebuildDependents: Boolean(item?.updatedAt) && view.rebuildDependents,
    };
    const mode = settings.publishMode;
    const accepted = mode === 'known-findings' ? await acceptKnownFindings() : [];
    const published = mode !== 'off' ? await publishClean(mode) : [];
    const reviewNotified = await notifyReviewNeeded(mode);
    let followed = null;
    if (settings.rebuildDependents) {
      followed = await followBases(view.lastFollow);
      await recordFollow(followed, view.lastFollow);
    }
    const current = now();
    let run = null;
    if (isDue(settings, current.getTime())) {
      // A run an administrator asked for (Run now) is started here too, so the
      // API request only records it and never waits for the builds.
      const claimed = await store.claimRefreshRun({
        expectedNextRunAt: settings.nextRunAt,
        nextRunAt: nextScheduledRun(settings.schedule, current),
      });
      if (claimed)
        run = await runNow({
          trigger: claimed.pendingRun ? 'manual' : 'schedule',
          actor: claimed.pendingRun?.requestedBy ?? REFRESH_ACTOR,
          settings,
        });
    }
    return { accepted, reviewNotified, published, followed, run };
  };

  return { tick, runNow, acceptKnownFindings, publishClean, followBases };
};
