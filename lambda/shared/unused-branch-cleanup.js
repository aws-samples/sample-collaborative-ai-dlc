// Delete an intent's branches from a repository the intent never changed.
// Runs inside the source-control service beside the provider adapters, like
// inspectDelivery. The family is the intent branch plus every branch derived
// from it (`<branch>--…`: unit lanes and construction tasks). It is deleted
// only as a whole, and only when no branch in it carries a commit the base
// branch lacks or is the source of an open pull request. A repository with any
// work keeps every branch, so a rewind or a delivery retry finds what it left.
// Deletion failures are reported per branch, with the provider's status, and
// never thrown: a refused delete (for example a protected branch) is not a
// credential failure. With a `deadline` (epoch ms, the caller's fence), no
// branch is checked or deleted once it has passed; what is left is kept.
// deleteIntegratedBranch deletes one unit branch whose work is already on the
// intent branch, in a repository the intent may have changed.
import { ProviderError } from './git-providers/errors.js';

const KEEP = Object.freeze({
  BASE: 'base_branch',
  COMMITS: 'has_commits',
  OPEN_PR: 'open_pull_request',
  CHANGED: 'branch_changed',
  FAMILY: 'family_has_work',
  DELETE_FAILED: 'delete_failed',
  DEADLINE: 'deadline',
});

export const deleteUnusedBranches = async (
  provider,
  ctx,
  repo,
  { branch, baseBranch, deadline = null } = {},
  { now = Date.now } = {},
) => {
  if (typeof branch !== 'string' || !branch.trim())
    throw new ProviderError(400, 'A branch is required');
  if (deadline != null && !Number.isFinite(deadline))
    throw new ProviderError(400, 'The deadline must be a time in milliseconds');
  const expired = () => deadline != null && now() >= deadline;
  const defaultBranch = await provider.getDefaultBranch(ctx, repo);
  const base = baseBranch || defaultBranch;
  if (!base) throw new ProviderError(409, 'The base branch is unknown');

  const children = await provider.listBranchesWithPrefix(ctx, repo, `${branch}--`);
  // Children first, so the intent branch is the last to go: an interrupted
  // cleanup never leaves unit branches without the branch they merge into.
  const family = [...new Set(children), branch];
  if (family.some((name) => name === base || name === defaultBranch))
    return { baseBranch: base, deleted: [], kept: [{ branch, reason: KEEP.BASE }] };

  const heads = new Map();
  const kept = [];
  for (const name of family) {
    // Out of time before the family is known to be unused: delete nothing.
    if (expired())
      return {
        baseBranch: base,
        deleted: [],
        kept: family.map((member) => ({ branch: member, reason: KEEP.DEADLINE })),
      };
    const head = await provider.getBranchHead(ctx, repo, name);
    if (!head) continue; // already gone
    if (!(await provider.isCommitAncestor(ctx, repo, head, base))) {
      kept.push({ branch: name, reason: KEEP.COMMITS });
      continue;
    }
    const prs = await provider.listPullRequests(ctx, repo, {
      sourceBranch: name,
      includeTerminal: false,
    });
    if (prs.some((pr) => pr.state === 'open')) {
      kept.push({ branch: name, reason: KEEP.OPEN_PR });
      continue;
    }
    heads.set(name, head);
  }
  if (kept.length)
    return {
      baseBranch: base,
      deleted: [],
      kept: [...kept, ...[...heads.keys()].map((name) => ({ branch: name, reason: KEEP.FAMILY }))],
    };

  const deleted = [];
  for (const [name, head] of heads) {
    if (expired()) {
      kept.push({ branch: name, reason: KEEP.DEADLINE });
      break;
    }
    try {
      // The provider APIs cannot delete conditionally; re-read the head so a
      // push since the checks above keeps the branch.
      const current = await provider.getBranchHead(ctx, repo, name);
      if (!current) continue;
      if (current !== head) {
        kept.push({ branch: name, reason: KEEP.CHANGED });
        break;
      }
      if (expired()) {
        kept.push({ branch: name, reason: KEEP.DEADLINE });
        break;
      }
      await provider.deleteBranch(ctx, repo, name);
      deleted.push(name);
    } catch (error) {
      // The provider status (for example 403: the credential may not delete
      // branches) says why; the provider's message never leaves the service.
      kept.push({
        branch: name,
        reason: KEEP.DELETE_FAILED,
        status: Number.isInteger(error?.status) ? error.status : null,
      });
      break;
    }
  }
  // Stop at the first branch kept: the rest, including the intent branch,
  // stay for the next cleanup or for a relaunch to reuse.
  const remaining = [...heads.keys()].filter(
    (name) => !deleted.includes(name) && !kept.some((k) => k.branch === name),
  );
  return {
    baseBranch: base,
    deleted,
    kept: [...kept, ...remaining.map((name) => ({ branch: name, reason: KEEP.FAMILY }))],
  };
};

// Delete a branch derived from the intent branch (`<intentBranch>--…`, a unit
// lane) once its work is on the intent branch. Its head must be an ancestor of
// the intent branch (a merge commit, an engine merge, or no changes), or the
// head the caller confirmed was delivered (`expectedHeadSha`: a squash or
// rebase merge never puts it on the intent branch). A branch with any other
// head, or one that is the source of an open pull request, is kept. Failures
// are reported, never thrown, as for deleteUnusedBranches. `absent` is true
// when the branch is gone, whether deleted now or earlier (a retried cleanup).
// With a `deadline` (epoch ms, the caller's lease), nothing is checked or
// deleted once it has passed.
export const deleteIntegratedBranch = async (
  provider,
  ctx,
  repo,
  { branch, intentBranch, expectedHeadSha = null, deadline = null } = {},
  { now = Date.now } = {},
) => {
  if (typeof intentBranch !== 'string' || !intentBranch.trim())
    throw new ProviderError(400, 'An intent branch is required');
  const prefix = `${intentBranch}--`;
  if (typeof branch !== 'string' || !branch.startsWith(prefix) || branch.length === prefix.length)
    throw new ProviderError(400, 'Only a branch derived from the intent branch can be deleted');
  if (deadline != null && !Number.isFinite(deadline))
    throw new ProviderError(400, 'The deadline must be a time in milliseconds');
  const keep = (reason, extra = {}) => ({
    deleted: [],
    kept: [{ branch, reason, ...extra }],
    absent: false,
  });
  const gone = { deleted: [], kept: [], absent: true };
  const expired = () => deadline != null && now() >= deadline;

  if (expired()) return keep(KEEP.DEADLINE);
  if (branch === (await provider.getDefaultBranch(ctx, repo))) return keep(KEEP.BASE);
  const head = await provider.getBranchHead(ctx, repo, branch);
  if (!head) return gone;
  const delivered =
    (expectedHeadSha && head === expectedHeadSha) ||
    (await provider.isCommitAncestor(ctx, repo, head, intentBranch));
  if (!delivered) return keep(KEEP.COMMITS);
  const prs = await provider.listPullRequests(ctx, repo, {
    sourceBranch: branch,
    includeTerminal: false,
  });
  if (prs.some((pr) => pr.state === 'open')) return keep(KEEP.OPEN_PR);

  try {
    // Re-read the head so a push since the checks above keeps the branch.
    const current = await provider.getBranchHead(ctx, repo, branch);
    if (!current) return gone;
    if (current !== head) return keep(KEEP.CHANGED);
    if (expired()) return keep(KEEP.DEADLINE);
    const removed = await provider.deleteBranch(ctx, repo, branch);
    // An adapter's false ("already gone") can also be a refusal (GitHub
    // answers both with 422): only a branch that's no longer there is absent.
    if (await provider.getBranchHead(ctx, repo, branch))
      return keep(KEEP.DELETE_FAILED, { status: null });
    return { deleted: removed === false ? [] : [branch], kept: [], absent: true };
  } catch (error) {
    return keep(KEEP.DELETE_FAILED, {
      status: Number.isInteger(error?.status) ? error.status : null,
    });
  }
};
