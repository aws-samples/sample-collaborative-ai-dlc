// The step that names the branch of a new execution. It runs once per
// execution, behind the run claim and before the first Git operation of the
// engine: it chooses the type, builds the name, checks that the name is free,
// and records it with its naming rule in one conditional write. It only reads
// repositories; it creates no branch.
import {
  BRANCH_NAMING_RULE,
  FALLBACK_REASONS,
  TYPE_WAYS,
  acceptType,
  effectiveScope,
  fallbackType,
  intentBranch,
  isTakenBy,
} from '../shared/branch-naming.js';
import { repoProvider, repoUrl } from '../shared/repo-provider.js';

// Stamped on the checkpointed start data of a run. A history from before the
// step has no marker and replays without it.
export const BRANCH_RESOLUTION_VERSION = 1;

const CLASSIFY_LIMIT_MS = 20_000;
const LOOKUP_LIMIT_MS = 5_000;
const LISTED_EXECUTIONS = 1000;

// Decided from the checkpointed start data alone, so every replay decides the same.
export const needsBranchResolution = (meta) =>
  meta?.branchResolutionVersion === BRANCH_RESOLUTION_VERSION &&
  !meta.branch &&
  meta.status === 'CREATED';

const recordedName = ({ branch, branchNaming }) => ({
  branch,
  ...(branchNaming != null ? { branchNaming } : {}),
});

const aborted = (signal) =>
  new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

const classificationRequest = (meta) => ({
  action: 'classify-branch-type',
  executionId: meta.executionId,
  intentId: meta.intentId ?? meta.executionId,
  title: meta.title ?? null,
  description: meta.prompt ?? null,
  scope: effectiveScope(meta),
  attachments: (Array.isArray(meta.attachments) ? meta.attachments : []).map(
    ({ s3Key, s3VersionId, filename, mimeType, size }) => ({
      s3Key,
      s3VersionId,
      filename,
      mimeType,
      size,
    }),
  ),
});

// One attempt, with a limit this step counts itself. An answer after the limit
// is discarded. Never throws: every outcome is a type or one fallback reason.
const classifiedType = async ({ meta, classify, limitMs }) => {
  if (typeof classify !== 'function') return { reason: 'unavailable' };
  const signal = AbortSignal.timeout(limitMs);
  let answer;
  try {
    answer = await Promise.race([
      classify(classificationRequest(meta), { signal }),
      aborted(signal),
    ]);
  } catch (error) {
    if (signal.aborted) return { reason: 'timeout' };
    return { reason: FALLBACK_REASONS.includes(error?.reason) ? error.reason : 'unavailable' };
  }
  const inputCut = answer?.inputCut === true;
  if (answer?.ok === true) {
    const type = acceptType(answer.type);
    return type ? { type, inputCut } : { reason: 'rejected', inputCut };
  }
  // The limit is counted here, so the classifier cannot report it.
  const reason =
    FALLBACK_REASONS.includes(answer?.reason) && answer.reason !== 'timeout'
      ? answer.reason
      : 'failed';
  return { reason, inputCut };
};

const chooseType = async ({ meta, classify, limitMs }) => {
  const classified = await classifiedType({ meta, classify, limitMs });
  const answered = classified.inputCut !== undefined ? { inputCut: classified.inputCut } : {};
  if (classified.type) return { type: classified.type, way: TYPE_WAYS.CLASSIFIED, ...answered };
  return { ...fallbackType(meta), fallbackReason: classified.reason, ...answered };
};

// True when the branch exists in a repository of the intent, or when that could
// not be found out within one limit for all repositories.
const existsInRepository = async ({ meta, branch, sourceControlOperation, limitMs, logger }) => {
  const repos = meta.repos ?? [];
  if (repos.length === 0) return false;
  const signal = AbortSignal.timeout(limitMs);
  const lookups = repos.map(async (repo) => {
    const head = await sourceControlOperation({
      projectId: meta.projectId,
      provider: repoProvider(repo, meta.gitProvider, meta.repoProviders),
      repo: repoUrl(repo),
      operation: 'branch-head',
      args: { branch },
      signal,
    });
    return Boolean(head);
  });
  try {
    const found = await Promise.race([Promise.all(lookups), aborted(signal)]);
    return found.some(Boolean);
  } catch (error) {
    logger?.warn('intent branch lookup had no answer; the name counts as taken', {
      code: signal.aborted ? null : (error?.code ?? null),
      timedOut: signal.aborted,
    });
    return true;
  } finally {
    // A lookup that ends after the limit has nobody waiting for it.
    for (const lookup of lookups) lookup.catch(() => {});
  }
};

const isTaken = async ({ meta, branch, store, sourceControlOperation, limitMs, logger }) => {
  const executions = await store.listProjectExecutions({
    projectId: meta.projectId,
    limit: LISTED_EXECUTIONS,
  });
  const recorded = executions
    .filter((other) => other.executionId !== meta.executionId)
    .map((other) => other.branch)
    .filter(Boolean);
  if (isTakenBy(branch, recorded)) return true;
  return existsInRepository({ meta, branch, sourceControlOperation, limitMs, logger });
};

const isRefusedWrite = (error) => error?.name === 'ConditionalCheckFailedException';

export const resolveBranch = async ({
  meta,
  store,
  classify,
  sourceControlOperation,
  logger,
  limits = {},
}) => {
  const { executionId } = meta;
  const read = () => store.getExecution(executionId, { consistentRead: true });
  const current = await read();
  if (!current) throw new Error('The execution to name a branch for was not found');
  if (current.branch) return recordedName(current);

  const choice = await chooseType({
    meta: current,
    classify,
    limitMs: limits.classifyMs ?? CLASSIFY_LIMIT_MS,
  });
  const name = {
    type: choice.type,
    title: current.title,
    description: current.prompt,
    intentId: current.intentId ?? executionId,
  };
  const candidate = intentBranch(name);
  const taken = await isTaken({
    meta: current,
    branch: candidate,
    store,
    sourceControlOperation,
    limitMs: limits.lookupMs ?? LOOKUP_LIMIT_MS,
    logger,
  });
  const branch = taken ? intentBranch({ ...name, withId: true }) : candidate;

  let result = { branch, branchNaming: BRANCH_NAMING_RULE };
  let recorded = true;
  try {
    await store.updateExecution({
      executionId,
      branch,
      branchNaming: BRANCH_NAMING_RULE,
      ifNoBranch: true,
    });
  } catch (error) {
    // Another run of this execution may have recorded its name first. A run
    // never goes on with a name that is not on the record.
    const after = isRefusedWrite(error) ? await read() : null;
    if (!after?.branch) throw error;
    result = recordedName(after);
    recorded = false;
  }
  // No title, description, file name or file content: the entry says only how
  // the type was chosen.
  logger?.info('branch type chosen', {
    executionId,
    way: choice.way,
    type: choice.type,
    ...(choice.fallbackReason ? { fallbackReason: choice.fallbackReason } : {}),
    ...(choice.inputCut !== undefined ? { inputCut: choice.inputCut } : {}),
    recorded,
  });
  return result;
};
