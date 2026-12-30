// The shared rebuild path. Manual rebuilds (the rebuild routes) and scheduled
// ones (refresh.js) both admit a rebuild here, then hand the revision to the
// normal environment lifecycle: build, scan, verification, review and
// publication are not decided here.
//
// Each request has a stable identity per environment: its revision id is
// derived from the environment and the request id, so a retry of the same
// request (a Lambda retry of a scheduled invocation, a repeated API call)
// finds the revision instead of creating another. A revision whose submission
// was interrupted is carried on from where it stopped:
//
//   DRAFT                 created, build context never prepared -> startBuild
//   QUEUED, no buildId    prepared, CodeBuild never confirmed   -> submitBuild
//
// submitBuild passes the revision id as the CodeBuild idempotency token, so a
// submission repeated within CodeBuild's token window returns the same build;
// after the window it fails the revision instead of submitting again
// (index.js resumeSubmission).
//
// A request that resumes an earlier request's revision records it under its
// own revision id (a REQUEST lookup), so a retry of that request finds the
// revision it resumed, even once it is published.
import { createHash } from 'node:crypto';

export const requestRevisionId = (environmentId, requestId) =>
  `r-req-${createHash('sha256')
    .update(`${environmentId}\n${requestId}`)
    .digest('hex')
    .slice(0, 24)}`;

const isConditionalFailure = (error) => error?.name === 'ConditionalCheckFailedException';

// A request's revision that stopped before its build was submitted.
const interrupted = (revision) =>
  Boolean(revision?.requestId) &&
  (revision.status === 'DRAFT' || (revision.status === 'QUEUED' && !revision.buildId));

export const createRebuilder = ({ store, startBuild, submitBuild }) => {
  // Takes the revision through whatever submission step it still needs. Another
  // invocation carrying the same revision on at the same time loses the
  // conditional status write; its revision is then reported as it stands.
  const carryOn = async (environment, revision, actor, outcome) => {
    const step =
      revision.status === 'DRAFT' ? startBuild : interrupted(revision) ? submitBuild : null;
    if (!step) return { outcome: 'reused', environment, revision };
    try {
      const started = await step({
        environment: await store.getEnvironment(environment.environmentId),
        revision,
        actor,
      });
      return { outcome, ...started };
    } catch (error) {
      if (!isConditionalFailure(error)) throw error;
      return {
        outcome: 'reused',
        environment,
        revision: await store.getRevision(environment.environmentId, revision.revisionId),
      };
    }
  };

  // protectCurrent (background rebuilds): the environment's current work is
  // kept unless it is the published revision, a failed request revision, or a
  // request revision whose submission was interrupted (carried on instead of
  // replaced). The write also checks the current revision is still the one
  // read here, so a draft an administrator saves in between stays current.
  const request = async ({ environment, requestId, actor, createRevision, protectCurrent }) => {
    const { environmentId } = environment;
    const revisionId = requestRevisionId(environmentId, requestId);
    const existing = await store.getRevision(environmentId, revisionId);
    if (existing?.requestId === requestId) return carryOn(environment, existing, actor, 'started');
    // Only a background request resumes another request's revision.
    const resumed = protectCurrent ? await store.getLookup('REQUEST', revisionId) : null;
    if (resumed) {
      const revision = await store.getRevision(environmentId, resumed.revisionId);
      return carryOn(environment, revision, actor, 'resumed');
    }
    if (protectCurrent && environment.currentRevisionId !== environment.publishedRevisionId) {
      const current = await store.getRevision(environmentId, environment.currentRevisionId);
      if (interrupted(current)) {
        await store.putLookup('REQUEST', revisionId, environmentId, current.revisionId);
        return carryOn(environment, current, actor, 'resumed');
      }
      if (!(current?.requestId && current.status === 'FAILED')) {
        return { outcome: 'busy', environment, revision: current };
      }
    }
    let revision;
    try {
      revision = await createRevision({
        revisionId,
        requestId,
        expectedCurrentRevisionId: protectCurrent ? environment.currentRevisionId : null,
      });
    } catch (error) {
      if (error?.code !== 'CURRENT_REVISION_CHANGED') throw error;
      const latest = await store.getEnvironment(environmentId);
      return {
        outcome: 'busy',
        environment: latest,
        revision: await store.getRevision(environmentId, latest?.currentRevisionId),
      };
    }
    return carryOn(environment, revision, actor, 'started');
  };

  return { request };
};
