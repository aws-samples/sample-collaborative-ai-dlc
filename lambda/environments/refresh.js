// Scheduled refresh submission: at a scheduled time (EventBridge Scheduler,
// refresh-schedule.js) or on Run now, request an OS-refresh rebuild of every
// opted-in environment through the shared rebuild path (rebuild.js), and
// record what each request did.
//
// The targets are Standard, when "patch Standard" is on (OS updates applied to
// the deployed core image), and every environment whose published recipe has
// Apply OS updates on. Each builds on its base's published revision as the run
// found it: a child does not wait for a parent revision from the same run.
// Everything after submission belongs to the normal lifecycle. Nothing is
// accepted or published here, and the published revision keeps serving until
// an administrator publishes the replacement.
import { refreshSettingsView } from './refresh-schedule.js';

export const REFRESH_REASON = 'os-refresh';

const targetOutcome = (environmentId, { outcome, revision }) => ({
  environmentId,
  outcome,
  revisionId: revision?.revisionId ?? null,
  status: revision?.status ?? null,
  buildId: revision?.buildId ?? null,
  buildLogUrl: revision?.buildLogUrl ?? null,
});

export const createRefreshSubmitter = ({
  store,
  rebuilder,
  // Create the request's revision: a patched Standard revision, or an
  // environment's published recipe on the captured base revision.
  createStandardPatch,
  cloneOnBase,
  logger,
  now = () => new Date(),
}) => {
  const optedIn = async (environment) => {
    if (environment.status === 'RETIRED' || !environment.publishedRevisionId) return false;
    if (!environment.baseEnvironmentId) return false;
    const published = await store.getRevision(
      environment.environmentId,
      environment.publishedRevisionId,
    );
    return published?.recipe?.osUpdates === true;
  };

  const submit = async ({ trigger, requestKey, actor }) => {
    const settings = refreshSettingsView(await store.getRefreshSettings());
    if (trigger === 'schedule' && !settings.enabled) return { skipped: 'disabled' };
    const startedAt = now().toISOString();
    const environments = await store.listEnvironments();
    // The published revision of every environment as the run starts: each
    // target's base is captured here, before any of the run's own requests.
    const publishedBase = new Map(
      environments.map((environment) => [
        environment.environmentId,
        environment.publishedRevisionId,
      ]),
    );
    const targets = [];
    for (const environment of environments) {
      if (environment.environmentId === 'standard') {
        if (settings.patchStandard && environment.publishedRevisionId) {
          targets.push({ environment, createRevision: (options) => createStandardPatch(options) });
        }
      } else if (await optedIn(environment)) {
        const baseRevisionId = publishedBase.get(environment.baseEnvironmentId);
        targets.push({
          environment,
          createRevision: (options) => cloneOnBase({ environment, baseRevisionId, ...options }),
        });
      }
    }
    const outcomes = [];
    for (const { environment, createRevision } of targets) {
      try {
        const result = await rebuilder.request({
          environment,
          requestId: requestKey,
          actor,
          protectCurrent: true,
          createRevision,
        });
        outcomes.push(targetOutcome(environment.environmentId, result));
      } catch (error) {
        logger.warn('Managed environment refresh could not rebuild an environment', {
          environmentId: environment.environmentId,
          error: error?.message,
        });
        outcomes.push({
          environmentId: environment.environmentId,
          outcome: 'failed',
          code: error?.code ?? null,
          error: error?.message ?? String(error),
        });
      }
    }
    const run = {
      runId: requestKey,
      trigger,
      requestedBy: actor,
      startedAt,
      completedAt: now().toISOString(),
      targets: outcomes,
    };
    await store.recordRefreshRun(run);
    logger.info('Managed environment refresh submitted', {
      runId: requestKey,
      trigger,
      targets: outcomes.length,
    });
    return run;
  };

  return { submit };
};
