// Managed environment refresh: rebuilds environments on a schedule an
// administrator sets in the UI, so OS updates reach them without a deployment,
// and follows base updates down the environment tree.
//
// Everything here is driven by one fixed-rate tick of the control lambda
// (`{ action: 'refresh' }`). The schedule itself is platform data
// (`SETTINGS#ENVIRONMENTS / REFRESH`), so changing it needs no deployment. Each
// tick, in order:
//
//   1. records a core update a deployment staged as a run of its own (trigger
//      `deployment`), reading its image scan again until it has finished, and
//      holds it in security review when that scan is not clean; it then takes
//      the steps below like any revision the refresh created. With
//      the "no new findings" publish mode, accepts the findings of a refresh
//      revision in review when every Critical and High finding is already in
//      the environment's published revision; then publishes READY refresh
//      revisions when a publish mode is set (an administrator's acceptance is
//      never published here); then announces, once, each refresh revision
//      still waiting for review as an `environment.review_needed`
//      notification event, with the findings its published revision does not
//      have;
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

// Revisions the refresh acts on: the ones its runs create (os-patch,
// latest-base), and a deployment's new core image, which store.stageCoreRevision
// stages as a READY Standard revision (core-update). While the refresh is
// enabled a core update is one more trigger: from the revision on it takes the
// same steps as a run's revision (scan gate, known-findings acceptance, the
// review announcement, the publish mode, dependents' rebuilds and a run record
// on the Refresh card). It is never built, so the scan gate is applied to its
// image scan here: once the scan has finished and is not clean, the revision
// moves to SECURITY_REVIEW, as a built revision the gate holds, and is accepted
// the same way. The status poll (status.js) then returns it to READY rather
// than creating a runtime, since it already runs on the core runtime. With the
// refresh disabled it stays READY and publishing it is an administrator
// decision.
const CORE_UPDATE_REASON = 'core-update';
const REFRESH_REASONS = new Set(['os-patch', 'latest-base', CORE_UPDATE_REASON]);
const REFRESH_ACTOR = 'platform';
// How long a claimed run, or a refresh draft whose build is being started, is
// left to the invocation working on it. The tick Lambda times out after 60
// seconds, so past this the invocation is gone and a later tick takes over.
const REFRESH_LEASE_MS = 5 * 60 * 1000;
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
// needs to reach READY without a security decision. An enhanced (ACTIVE)
// scan is finished only once it has settled: until then ECR may hold none or
// only some of its findings, which the scan gate (readGateScan) treats as
// pending too.
const finishedScan = (scan) =>
  Boolean(scan) &&
  (scan.status === 'COMPLETE' || (scan.status === 'ACTIVE' && scan.settled === true));
const cleanScan = (scan) => {
  if (!finishedScan(scan) || scan.incomplete) return false;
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
  // yet; the service otherwise reads it only when it starts. Resolves to
  // { revision, scanUnavailable } (the scan status when the scan cannot run),
  // or null.
  rescanCoreUpdate = async () => null,
  // Publishes a notification event; resolves true when it was accepted.
  notify = async () => false,
  logger,
  now = () => new Date(),
  ids = randomUUID,
}) => {
  // Staged core updates whose image scan cannot run, as this tick's
  // readPendingCoreScans read them. Such an update has no stored scan, so it
  // is read again on every tick and this set follows the latest read.
  let unscannableCoreUpdates = new Set();
  // Whether the refresh may replace the environment's current revision: its
  // published one, or a failed revision of the refresh's own. A refresh
  // revision waiting for review or a publish (a staged core update included)
  // is not replaced: Standard, or the environment, is busy until it is decided.
  // The exception is a staged core update whose image scan cannot run, which
  // is never decided: the patch run replaces it, as the scan gate fails a
  // built revision in that state (image_scan_failed). A refresh DRAFT older
  // than the run lease is replaced too: its build was never started (the
  // invocation stopped, or preparing the build failed), and nothing else will.
  // The write that replaces it checks the current revision is still the one
  // read here (expectedCurrentRevisionId), so a draft an administrator saves
  // in the meantime stays current.
  const idle = async (environment) => {
    if (!environment?.currentRevisionId || environment.status === 'RETIRED') return false;
    if (environment.currentRevisionId === environment.publishedRevisionId) return true;
    const current = await store.getRevision(
      environment.environmentId,
      environment.currentRevisionId,
    );
    if (current?.createdBy !== REFRESH_ACTOR) return false;
    if (current.status === 'FAILED') return true;
    if (current.status === 'DRAFT') {
      const createdAt = Date.parse(current.createdAt ?? '');
      return !Number.isNaN(createdAt) && now().getTime() - createdAt >= REFRESH_LEASE_MS;
    }
    return (
      current.status === 'READY' &&
      isCoreUpdate(current) &&
      unscannableCoreUpdates.has(current.revisionId)
    );
  };

  const build = async (environment, createRevision, run) => {
    const revision = await createRevision({
      expectedCurrentRevisionId: environment.currentRevisionId,
    });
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
      // An administrator saved a draft after the check: their work stays
      // current and the environment is busy, as if it had been seen first.
      if (error?.code === 'CURRENT_REVISION_CHANGED') {
        run.skipped.push({ environmentId: environment.environmentId, reason: 'busy' });
        return;
      }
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

  const isCoreUpdate = (revision) => revision.reason === CORE_UPDATE_REASON;

  // Refresh revisions held at the scan gate with no decision yet.
  const inReview = async () =>
    (await store.listRevisionsByStatus('SECURITY_REVIEW')).filter(
      (revision) => isRefreshRevision(revision) && !revision.securityFindingsAcceptedAt,
    );

  // The scan gate (status.js) holds a built revision in SECURITY_REVIEW when its
  // finished scan has a Critical or High finding, or was cut short. A staged
  // core update is never built, so the same gate is applied to its image scan:
  // Standard's current core update with a finished scan that is not clean, and
  // no acceptance, moves to SECURITY_REVIEW. That includes one whose platform
  // acceptance a rescan withdrew. Standard's own status follows in
  // syncCoreUpdateStatus.
  const holdCoreUpdates = async () => {
    const held = [];
    for (const revision of await store.listRevisionsByStatus('READY')) {
      if (!isRefreshRevision(revision) || !isCoreUpdate(revision)) continue;
      if (revision.securityFindingsAcceptedAt) continue;
      if (!finishedScan(revision.scanFindings) || cleanScan(revision.scanFindings)) continue;
      try {
        const environment = await store.getEnvironment(revision.environmentId);
        if (!environment || environment.status === 'RETIRED') continue;
        if (environment.currentRevisionId !== revision.revisionId) continue;
        await store.updateRevision(
          environment.environmentId,
          revision.revisionId,
          { status: 'SECURITY_REVIEW' },
          { fromStatus: 'READY' },
        );
        held.push({ environmentId: environment.environmentId, revisionId: revision.revisionId });
      } catch (error) {
        // Another writer moved it first (an administrator published it).
        if (error?.name === 'ConditionalCheckFailedException') continue;
        // Still READY and unclean, it is not published (see publishable) and is
        // tried again on the next tick.
        logger.warn('Managed environment refresh could not hold a core update for review', {
          environmentId: revision.environmentId,
          revisionId: revision.revisionId,
          error: error?.message,
        });
      }
    }
    return held;
  };

  // Standard's status follows its current core update: SECURITY_REVIEW while
  // the update is held, and READY once its acceptance returned it to READY.
  // Checked on every tick, so a status write that failed after the revision
  // moved (here, or in the status poll) is made on the next one.
  const syncCoreUpdateStatus = async () => {
    try {
      const environment = await store.getEnvironment('standard');
      if (!environment?.currentRevisionId || environment.status === 'RETIRED') return;
      if (environment.currentRevisionId === environment.publishedRevisionId) return;
      const revision = await store.getRevision('standard', environment.currentRevisionId);
      if (!revision || !isRefreshRevision(revision) || !isCoreUpdate(revision)) return;
      const status =
        revision.status === 'SECURITY_REVIEW'
          ? 'SECURITY_REVIEW'
          : revision.status === 'READY' && environment.status === 'SECURITY_REVIEW'
            ? 'READY'
            : null;
      if (!status || environment.status === status) return;
      await store.updateEnvironment(
        'standard',
        { status },
        { ifCurrentRevisionId: revision.revisionId, unlessRetired: true },
      );
    } catch (error) {
      // Standard moved on to another revision first: nothing to follow.
      if (error?.name === 'ConditionalCheckFailedException') return;
      logger.warn('Managed environment refresh could not set Standard status', {
        error: error?.message,
      });
    }
  };

  // A staged core update can be staged before its image scan finishes. It is
  // read again on each tick until it has finished (an enhanced scan until it
  // has settled), as a build waits in SCANNING; the service otherwise reads it
  // only when it starts.
  const readPendingCoreScans = async () => {
    const unscannable = new Set();
    for (const revision of await store.listRevisionsByStatus('READY')) {
      if (!isRefreshRevision(revision) || !isCoreUpdate(revision)) continue;
      if (finishedScan(revision.scanFindings)) continue;
      try {
        const result = await rescanCoreUpdate();
        if (result?.scanUnavailable) {
          unscannable.add(result.revision?.revisionId ?? revision.revisionId);
        }
      } catch (error) {
        logger.warn('Managed environment refresh could not read the core image scan', {
          revisionId: revision.revisionId,
          error: error?.message,
        });
      }
    }
    unscannableCoreUpdates = unscannable;
  };

  // A run record for a core update a deployment staged, as a scheduled run or
  // Run now records the revisions it started. Recorded once, while it is
  // Standard's unpublished current revision, and only when no later run was.
  const recordDeployment = async (lastRun) => {
    const standard = await store.getEnvironment('standard');
    if (!standard?.currentRevisionId) return null;
    if (standard.currentRevisionId === standard.publishedRevisionId) return null;
    const revision = await store.getRevision('standard', standard.currentRevisionId);
    if (!revision || !isRefreshRevision(revision) || !isCoreUpdate(revision)) return null;
    if (lastRun) {
      if (lastRun.started?.some((entry) => entry.revisionId === revision.revisionId)) return null;
      if (!revision.createdAt || !(revision.createdAt > lastRun.startedAt)) return null;
    }
    const stagedAt = revision.createdAt ?? now().toISOString();
    const run = {
      runId: ids(),
      trigger: 'deployment',
      requestedBy: REFRESH_ACTOR,
      startedAt: stagedAt,
      completedAt: stagedAt,
      started: [
        { environmentId: 'standard', revisionId: revision.revisionId, reason: revision.reason },
      ],
      skipped: [],
    };
    await store.recordRefreshRun(run);
    return run;
  };

  // A refresh revision in review whose Critical and High findings are all in
  // the environment's published revision: accepted as the platform, recording
  // the revision it was compared with. The status poll then continues it as for
  // an administrator's acceptance: a built revision to runtime validation, a
  // staged core update back to READY for the publish step.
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
    // The acceptance is for this scan: a rescan since the comparison fails
    // the write, and publication checks the scan is still this one.
    const scanEvaluatedAt = revision.scanFindings?.evaluatedAt ?? null;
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
            scanEvaluatedAt,
          },
        },
        { fromStatus: revision.status, scanEvaluatedAt },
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
    for (const revision of await inReview()) {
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
    for (const revision of await inReview()) {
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
          { fromStatus: revision.status },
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

  // A refresh revision may be published when it passed the scan gate with no
  // security decision, or (known-findings mode) when the platform accepted its
  // findings against the revision still published. A built revision passed the
  // gate to reach READY. A staged core update is READY before its image scan
  // has finished, so it passes the gate only on a clean scan; one that is not
  // clean is held in review (holdCoreUpdates).
  const publishable = (revision, environment, mode) => {
    if (!revision.securityFindingsAcceptedAt) {
      return !isCoreUpdate(revision) || cleanScan(revision.scanFindings);
    }
    return (
      mode === 'known-findings' &&
      revision.securityFindingsAcceptedBy === REFRESH_ACTOR &&
      revision.securityFindingsAcceptance?.basis === 'known-findings' &&
      revision.securityFindingsAcceptance.baselineRevisionId === environment.publishedRevisionId &&
      revision.securityFindingsAcceptance.scanEvaluatedAt ===
        (revision.scanFindings?.evaluatedAt ?? null)
    );
  };

  const publishClean = async (mode = 'clean') => {
    const published = [];
    for (const revision of await store.listRevisionsByStatus('READY')) {
      if (!isRefreshRevision(revision)) continue;
      const environment = await store.getEnvironment(revision.environmentId);
      if (!environment || environment.status === 'RETIRED') continue;
      if (environment.currentRevisionId !== revision.revisionId) continue;
      if (!publishable(revision, environment, mode)) continue;
      try {
        // The write checks what was decided on: the revision is still current
        // (no administrator draft since) and still holds the scan judged.
        await store.publishRevision({
          environment,
          revision,
          actor: REFRESH_ACTOR,
          expectedCurrentRevisionId: revision.revisionId,
          expectedScanEvaluatedAt: revision.scanFindings?.evaluatedAt ?? null,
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
        reason: revision.reason,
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
          ({ expectedCurrentRevisionId }) =>
            cloneOnLatestBase({
              store,
              environment,
              actor: REFRESH_ACTOR,
              reason: 'latest-base',
              expectedCurrentRevisionId,
            }),
          outcome,
        ),
      );
      // Only a failed rebuild is remembered; one that lost to an
      // administrator's draft is tried again once the environment is idle.
      for (const failure of outcome.skipped.filter((entry) => entry.reason === 'failed')) {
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

  // A scheduled or manual run. `runId` and `resumed` when a later tick takes
  // over a run whose invocation stopped: the environments it already started
  // are busy, so the rest are started and the run is recorded.
  const runNow = async ({ trigger, actor, settings, runId = ids(), resumed = false }) => {
    const run = {
      runId,
      trigger,
      requestedBy: actor,
      startedAt: now().toISOString(),
      ...(resumed ? { resumed: true } : {}),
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
            ({ expectedCurrentRevisionId }) =>
              createStandardPatchRevision({
                store,
                actor: REFRESH_ACTOR,
                expectedCurrentRevisionId,
              }),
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
          ({ expectedCurrentRevisionId }) =>
            cloneOnLatestBase({
              store,
              environment,
              actor: REFRESH_ACTOR,
              reason: environment.updateAvailable ? 'latest-base' : 'os-patch',
              expectedCurrentRevisionId,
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
    // A deployment's core update is a trigger like a due run: recorded, then
    // taken through the same steps as the revisions a run starts.
    await readPendingCoreScans();
    const held = await holdCoreUpdates();
    await syncCoreUpdateStatus();
    const deployment = await recordDeployment(view.lastRun);
    const accepted = mode === 'known-findings' ? await acceptKnownFindings() : [];
    const published = mode !== 'off' ? await publishClean(mode) : [];
    const reviewNotified = await notifyReviewNeeded(mode);
    let followed = null;
    if (settings.rebuildDependents) {
      followed = await followBases(view.lastFollow);
      await recordFollow(followed, view.lastFollow);
    }
    const current = now();
    const leaseUntil = new Date(current.getTime() + REFRESH_LEASE_MS).toISOString();
    let run = null;
    const active = item?.activeRun;
    if (active) {
      // A claimed run with no record yet. Within its lease another invocation
      // may still be running it; after that it was interrupted and is taken
      // over, once. A due run waits until it is settled.
      if (Date.parse(active.leaseUntil) <= current.getTime()) {
        const taken = await store.reclaimRefreshRun({
          runId: active.runId,
          expectedLeaseUntil: active.leaseUntil,
          leaseUntil,
        });
        if (taken)
          run = await runNow({
            trigger: taken.trigger,
            actor: taken.requestedBy,
            settings,
            runId: taken.runId,
            resumed: true,
          });
      }
    } else if (isDue(settings, current.getTime())) {
      // A run an administrator asked for (Run now) is started here too, so the
      // API request only records it and never waits for the builds.
      const runId = ids();
      const trigger = item?.pendingRun ? 'manual' : 'schedule';
      const requestedBy = item?.pendingRun?.requestedBy ?? REFRESH_ACTOR;
      const claimed = await store.claimRefreshRun({
        expectedNextRunAt: settings.nextRunAt,
        nextRunAt: nextScheduledRun(settings.schedule, current),
        activeRun: { runId, trigger, requestedBy, claimedAt: current.toISOString(), leaseUntil },
      });
      if (claimed) run = await runNow({ trigger, actor: requestedBy, settings, runId });
    }
    return { deployment, held, accepted, reviewNotified, published, followed, run };
  };

  return { tick, runNow, acceptKnownFindings, publishClean, followBases };
};
