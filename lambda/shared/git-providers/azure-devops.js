import {
  refreshFor,
  repositoryCursor,
  offsetNumber,
  nativeToken,
  checkContinuation,
} from './repository-discovery.js';
import { setTimeout as delay } from 'node:timers/promises';
import { ProviderError } from './errors.js';
import { azureRepoId, azureRepoUrl, parseAzureRepo } from './azure-devops-repo.js';
import { oauth } from './azure-devops-oauth.js';
import { deliveryMarkers, withDeliveryMarker } from '../delivery-marker.js';

const apiBase = 'https://dev.azure.com';
const accounts = 'https://app.vssps.visualstudio.com/_apis';
const HEADS = 'refs/heads/';
const shortRef = (ref) => ref?.replace(/^refs\/heads\//, '') ?? null;
const repoApi = (id) => {
  const [org, project, repo] = parseAzureRepo(id).map(encodeURIComponent);
  return `${apiBase}/${org}/${project}/_apis/git/repositories/${repo}`;
};

// Retry explicit throttling once within the request deadline. Never replay a
// write after an ambiguous network error or server failure.
async function request(ctx, path, { query = {}, method = 'GET', body } = {}) {
  const url = new URL(path);
  url.search = new URLSearchParams({ 'api-version': '7.1', ...query }).toString();
  let refreshed = false;
  let retried = false;
  for (;;) {
    const sentToken = ctx.token;
    const res = await (ctx.fetchImpl ?? fetch)(url.toString(), {
      method,
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${ctx.token}`,
        Accept: 'application/json',
        ...(body && { 'Content-Type': 'application/json' }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (res.ok) return res;
    if (res.status === 401 && ctx.onRefresh && !refreshed) {
      refreshed = true;
      ctx.token = await refreshFor(ctx, sentToken);
      continue;
    }
    if (res.status === 429) {
      const header = res.headers.get('Retry-After');
      const seconds =
        header && !Number.isNaN(Number(header))
          ? Number(header)
          : Math.ceil((Date.parse(header) - Date.now()) / 1000);
      if (!ctx.discovery && !retried && seconds >= 0 && seconds <= 3) {
        retried = true;
        await delay(seconds * 1000);
        continue;
      }
      throw new ProviderError(429, 'Azure DevOps rate limit reached', {
        retryAfter: seconds >= 0 ? seconds : undefined,
      });
    }
    throw new ProviderError(res.status, `Azure DevOps request failed (HTTP ${res.status})`);
  }
}
const json = async (...args) => (await request(...args)).json();
const rows = (data) => {
  if (!Array.isArray(data?.value)) throw new ProviderError(502, 'Invalid Azure DevOps collection');
  return data.value;
};
async function collection(ctx, path, query = {}) {
  const values = [];
  const seen = new Set();
  let token;
  do {
    const res = await request(ctx, path, {
      query: { ...query, ...(token && { continuationToken: token }) },
    });
    values.push(...rows(await res.json()));
    token = res.headers.get('x-ms-continuationtoken');
    if (token && seen.has(token))
      throw new ProviderError(502, 'Repeated Azure DevOps continuation token');
    seen.add(token);
  } while (token);
  return values;
}
const profile = (ctx) => json(ctx, `${accounts}/profile/profiles/me`);
async function getAuthenticatedUser(ctx) {
  const me = await profile(ctx);
  if (!me.id) throw new ProviderError(502, 'Azure DevOps profile has no ID');
  return {
    login: me.emailAddress || me.id,
    authorName: me.displayName || me.id,
    authorEmail: me.emailAddress || `${me.id}@users.noreply.dev.azure.com`,
  };
}
async function listRepos(ctx) {
  const me = await profile(ctx);
  const orgs = await collection(ctx, `${accounts}/accounts`, { memberId: me.id });
  const repos = [];
  for (const { accountName: org } of orgs) {
    const accessible = await collection(
      ctx,
      `${apiBase}/${encodeURIComponent(org)}/_apis/git/repositories`,
    );
    for (const r of accessible) {
      if (!r.isDisabled)
        repos.push({
          id: r.id,
          name: r.name,
          fullName: azureRepoId(org, r.project.name, r.name),
          private: r.project.visibility !== 'public',
          defaultBranch: shortRef(r.defaultBranch) || 'main',
        });
    }
  }
  return repos;
}
async function listReposProgressive(ctx, options = {}) {
  const cursor = repositoryCursor(
    ctx,
    'azure-devops',
    options,
    { organizations: null, index: 0, repositories: null },
    (s) => nativeToken(s?.organizations) && offsetNumber(s?.index) && nativeToken(s?.repositories),
  );
  const { organizations, index, repositories } = cursor.state;
  const me = await profile(ctx);
  if (!me.id) throw new ProviderError(502, 'Azure DevOps profile has no ID');
  const orgRes = await request(ctx, `${accounts}/accounts`, {
    query: { memberId: me.id, ...(organizations && { continuationToken: organizations }) },
  });
  const orgs = rows(await orgRes.json());
  const nextOrganizations = checkContinuation(
    orgRes.headers.get('x-ms-continuationtoken'),
    organizations,
  );
  const org = orgs[index]?.accountName;
  if (!org) {
    if (index !== 0)
      throw new ProviderError(409, 'Organization inventory changed; restart discovery');
    return cursor.result(
      [],
      nextOrganizations ? { organizations: nextOrganizations, index: 0, repositories: null } : null,
    );
  }
  const res = await request(ctx, `${apiBase}/${encodeURIComponent(org)}/_apis/git/repositories`, {
    query: { ...(repositories && { continuationToken: repositories }) },
  });
  const repos = rows(await res.json())
    .filter((r) => !r.isDisabled)
    .map((r) => ({
      id: r.id,
      name: r.name,
      fullName: azureRepoId(org, r.project.name, r.name),
      private: r.project.visibility !== 'public',
      defaultBranch: shortRef(r.defaultBranch) || 'main',
    }));
  const nextRepositories = checkContinuation(
    res.headers.get('x-ms-continuationtoken'),
    repositories,
  );
  const next = nextRepositories
    ? { organizations, index, repositories: nextRepositories }
    : index + 1 < orgs.length
      ? { organizations, index: index + 1, repositories: null }
      : nextOrganizations
        ? { organizations: nextOrganizations, index: 0, repositories: null }
        : null;
  return cursor.result(repos, next);
}

const getRepository = (ctx, id) => json(ctx, repoApi(id));
const getDefaultBranch = async (ctx, id) => shortRef((await getRepository(ctx, id)).defaultBranch);
async function getRepositoryAccess(ctx, id) {
  const r = await getRepository(ctx, id);
  const [org] = parseAzureRepo(id);
  // Git Repositories namespace, GenericContribute (4). Evaluate the caller's
  // effective permission, including inherited grants and explicit denies.
  const permissions = await json(
    ctx,
    `${apiBase}/${org}/_apis/permissions/2e9eb7ed-3c0a-47d4-87c1-0ffdd275fd87/4`,
    { query: { tokens: `repoV2/${r.project.id}/${r.id}`, alwaysAllowAdministrators: 'false' } },
  );
  const canWrite = rows(permissions)[0] === true && !r.isDisabled;
  return {
    canRead: true,
    canWrite,
    permission: canWrite ? 'write' : 'read',
    defaultBranch: shortRef(r.defaultBranch),
    private: r.project.visibility !== 'public',
  };
}

export { json as azureJson, rows as azureRows, getRepository };
const refs = (ctx, id, prefix) =>
  collection(ctx, `${repoApi(id)}/refs`, { filter: `heads/${prefix}`, $top: 1000 });
const listBranchesWithPrefix = async (ctx, id, prefix) =>
  (await refs(ctx, id, prefix)).map((r) => shortRef(r.name));
const listBranches = (ctx, id) => listBranchesWithPrefix(ctx, id, '');
const getBranchHead = async (ctx, id, name) =>
  (await refs(ctx, id, name)).find((r) => r.name === HEADS + name)?.objectId ?? null;
const getTree = async (ctx, id, branch = 'main') =>
  (
    await collection(ctx, `${repoApi(id)}/items`, {
      recursionLevel: 'Full',
      'versionDescriptor.version': branch,
    })
  )
    .filter((i) => i.gitObjectType === 'blob')
    .map((i) => ({ path: i.path.slice(1), sha: i.objectId, size: i.size ?? 0 }));
async function getFileContents(ctx, id, path, branch = 'main') {
  const item = await json(ctx, `${repoApi(id)}/items`, {
    query: { path, includeContent: true, 'versionDescriptor.version': branch, $format: 'json' },
  });
  return { path, sha: item.objectId, size: Buffer.byteLength(item.content), content: item.content };
}
async function updateRef(ctx, id, branch, oldObjectId, newObjectId) {
  const result = rows(
    await json(ctx, `${repoApi(id)}/refs`, {
      method: 'POST',
      body: [{ name: HEADS + branch, oldObjectId, newObjectId }],
    }),
  )[0];
  if (!result?.success)
    throw new ProviderError(
      409,
      `Azure DevOps ref update failed (${result?.updateStatus ?? 'unknown'})`,
    );
}
async function deleteBranch(ctx, id, branch) {
  const head = await getBranchHead(ctx, id, branch);
  if (!head) return false;
  await updateRef(ctx, id, branch, head, '0'.repeat(40));
  return true;
}
const diff = (ctx, id, base, target, baseType, targetType) =>
  json(ctx, `${repoApi(id)}/diffs/commits`, {
    query: {
      baseVersion: base,
      baseVersionType: baseType,
      targetVersion: target,
      targetVersionType: targetType,
      $top: 0,
    },
  });
async function isCommitAncestor(ctx, id, ancestor, descendant) {
  const comparison = await diff(
    ctx,
    id,
    ancestor,
    descendant,
    'commit',
    /^[a-f0-9]{40}$/i.test(descendant) ? 'commit' : 'branch',
  );
  return comparison.commonCommit === ancestor;
}
async function compareBranches(ctx, id, { base, head }) {
  base ||= await getDefaultBranch(ctx, id);
  if (!(await getBranchHead(ctx, id, head))) return { status: 'missing_head', base };
  if (!base || !(await getBranchHead(ctx, id, base))) return { status: 'missing_base', base };
  const { aheadCount } = await diff(ctx, id, base, head, 'branch', 'branch');
  if (!Number.isInteger(aheadCount))
    throw new ProviderError(502, 'Azure DevOps comparison omitted the ahead count');
  return { status: aheadCount ? 'ahead' : 'identical', aheadBy: aheadCount, base };
}
const constructionBranchPrefix = (branch) => `${branch}--task-`;
async function inspectTaskBranches(ctx, id, branch, cleanup) {
  const unmerged = [],
    counts = { deleted: 0, skipped: 0, failed: 0 };
  for (const ref of await refs(ctx, id, constructionBranchPrefix(branch))) {
    const task = shortRef(ref.name);
    try {
      if (!(await isCommitAncestor(ctx, id, ref.objectId, branch))) {
        unmerged.push(task);
        counts.skipped++;
      } else if (cleanup) {
        await updateRef(ctx, id, task, ref.objectId, '0'.repeat(40));
        counts.deleted++;
      }
    } catch (err) {
      if (!cleanup) throw err;
      counts.failed++;
    }
  }
  return cleanup ? counts : unmerged;
}
const getUnmergedConstructionTaskBranches = (ctx, id, branch) =>
  inspectTaskBranches(ctx, id, branch, false);
const cleanupConstructionTaskBranches = (ctx, id, branch) =>
  inspectTaskBranches(ctx, id, branch, true);

const pullUrl = (id, n) => `${repoApi(id)}/pullrequests/${encodeURIComponent(n)}`;
function status(id, p) {
  const state = { active: 'open', completed: 'merged', abandoned: 'closed' }[p.status];
  if (!p.pullRequestId || !state) throw new ProviderError(502, 'Invalid Azure DevOps pull request');
  return {
    providerId: p.pullRequestId,
    number: p.pullRequestId,
    url: `${azureRepoUrl(id)}/pullrequest/${p.pullRequestId}`,
    sourceBranch: shortRef(p.sourceRefName),
    targetBranch: shortRef(p.targetRefName),
    headSha: p.lastMergeSourceCommit?.commitId ?? null,
    targetSha: p.lastMergeTargetCommit?.commitId ?? null,
    state,
    draft: !!p.isDraft,
    mergeable: p.mergeStatus === 'conflicts' ? false : null,
    mergeableState: p.mergeStatus ?? null,
    mergedAt: state === 'merged' ? p.closedDate : null,
    mergeResultSha: state === 'merged' ? (p.lastMergeCommit?.commitId ?? null) : null,
    closedAt: p.closedDate ?? null,
    updatedAt: p.closedDate ?? null,
    title: p.title ?? '',
  };
}
async function getPullRequestStatus(ctx, id, n) {
  try {
    return status(id, await json(ctx, pullUrl(id, n)));
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}
const getPullRequestReviewInput = async (ctx, id, n) => {
  try {
    const pr = await json(ctx, pullUrl(id, n));
    return {
      ...status(id, pr),
      body: pr.description ?? '',
      sameRepository: !pr.forkSource,
      comments: await listPRComments(ctx, id, n),
    };
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
};
const patchPr = async (ctx, id, n, body) =>
  status(id, await json(ctx, pullUrl(id, n), { method: 'PATCH', body }));
const setPullRequestDraft = (ctx, id, n, draft) => patchPr(ctx, id, n, { isDraft: draft });
const reopenPullRequest = (ctx, id, n) => patchPr(ctx, id, n, { status: 'active' });
async function* sameRepoPullRequests(ctx, id, { sourceBranch, targetBranch, status: prStatus }) {
  const seen = new Set();
  for (let skip = 0; ;) {
    const page = rows(
      await json(ctx, `${repoApi(id)}/pullrequests`, {
        query: {
          'searchCriteria.sourceRefName': HEADS + sourceBranch,
          ...(targetBranch && { 'searchCriteria.targetRefName': HEADS + targetBranch }),
          'searchCriteria.status': prStatus,
          $top: 100,
          $skip: skip,
        },
      }),
    );
    if (!page.length) return;
    for (const summary of page) {
      if (seen.has(summary.pullRequestId))
        throw new ProviderError(502, 'Repeated pull request in Azure DevOps listing');
      seen.add(summary.pullRequestId);
      // Azure lists by target repository, including same-named branches in forks.
      if (!summary.forkSource) yield summary;
    }
    skip += page.length;
  }
}
async function listPullRequests(ctx, id, { sourceBranch, includeTerminal = true }) {
  const out = [];
  const matches = sameRepoPullRequests(ctx, id, {
    sourceBranch,
    status: includeTerminal ? 'all' : 'active',
  });
  for await (const summary of matches) {
    // The list API truncates descriptions to 400 characters. Ownership is
    // established by the marker at the very end of the full description.
    const p =
      typeof summary.description === 'string' && summary.description.length < 400
        ? summary
        : await json(ctx, pullUrl(id, summary.pullRequestId));
    out.push({ ...status(id, p), body: p.description ?? '' });
  }
  return out;
}
async function findPullRequest(ctx, id, { sourceBranch, targetBranch, state = 'open' }) {
  const matches = sameRepoPullRequests(ctx, id, {
    sourceBranch,
    targetBranch,
    status:
      { open: 'active', merged: 'completed', closed: 'abandoned' }[state.toLowerCase()] || state,
  });
  for await (const p of matches) return status(id, p);
  return null;
}
function description(body = '') {
  if (body.length <= 4000) return body;
  const marker = deliveryMarkers(body).at(-1);
  const suffix = marker ? withDeliveryMarker('', marker) : '';
  const tail = suffix && body.endsWith(suffix) ? suffix : '';
  return body.slice(0, 4000 - tail.length).toWellFormed() + tail;
}
async function createPullRequest(ctx, id, { branch, baseBranch, title, body, draft = false }) {
  const unmergedBranches = await getUnmergedConstructionTaskBranches(ctx, id, branch);
  if (unmergedBranches.length)
    return {
      conflict: true,
      error: `Unmerged construction branches for ${branch}`,
      unmergedBranches,
    };
  baseBranch ||= await getDefaultBranch(ctx, id);
  const find = () => findPullRequest(ctx, id, { sourceBranch: branch, targetBranch: baseBranch });
  let pr = await find();
  let existing = !!pr;
  if (!pr) {
    const comparison = await compareBranches(ctx, id, { base: baseBranch, head: branch });
    if (comparison.status === 'missing_head') return { failed: true, reason: 'head_missing' };
    if (comparison.status === 'missing_base') return { failed: true, reason: 'missing_base' };
    if (comparison.status === 'identical') return { skipped: true, reason: 'no_changes' };
    try {
      pr = status(
        id,
        await json(ctx, `${repoApi(id)}/pullrequests`, {
          method: 'POST',
          body: {
            sourceRefName: HEADS + branch,
            targetRefName: HEADS + baseBranch,
            title,
            description: description(body),
            isDraft: draft,
          },
        }),
      );
    } catch (err) {
      if (err.status !== 409) throw err;
      pr = await find();
      if (!pr) throw err;
      existing = true;
    }
  }
  await cleanupConstructionTaskBranches(ctx, id, branch);
  return {
    prNumber: pr.number,
    prUrl: pr.url,
    providerId: pr.providerId,
    headSha: pr.headSha,
    targetSha: pr.targetSha,
    draft: pr.draft,
    existing,
  };
}
const threadUrl = (id, n) => `${pullUrl(id, n)}/threads`;
const mapThread = (t) => {
  if (t.isDeleted || t.comments?.[0]?.commentType === 'system') return [];
  return (t.comments ?? [])
    .filter((c) => !c.isDeleted && c.commentType !== 'system')
    .map((c) => ({
      id: `${t.id}/${c.id}`,
      type: t.threadContext?.filePath ? 'review' : 'issue',
      body: c.content,
      user: { login: c.author?.displayName ?? '', avatarUrl: c.author?.imageUrl ?? null },
      bot: false,
      system: false,
      path: t.threadContext?.filePath?.replace(/^\//, '') ?? null,
      line: (t.threadContext?.rightFileStart ?? t.threadContext?.leftFileStart)?.line ?? null,
      createdAt: c.publishedDate,
      updatedAt: c.lastUpdatedDate,
      version: c.lastUpdatedDate || c.publishedDate,
    }));
};
const listPRComments = async (ctx, id, n) =>
  (await collection(ctx, threadUrl(id, n))).flatMap(mapThread);
async function addPRComment(ctx, id, n, { body, path, line, side }) {
  const key = side?.toUpperCase() === 'LEFT' ? 'leftFile' : 'rightFile';
  const point = { line, offset: 1 };
  const threadContext = path
    ? {
        filePath: `/${path.replace(/^\//, '')}`,
        ...(line && { [key + 'Start']: point, [key + 'End']: point }),
      }
    : undefined;
  const thread = await json(ctx, threadUrl(id, n), {
    method: 'POST',
    body: {
      comments: [{ parentCommentId: 0, content: body, commentType: 'text' }],
      status: 'active',
      threadContext,
    },
  });
  return mapThread(thread)[0];
}
async function mergeBranch(ctx, id, { base, head, message }) {
  const [baseSha, headSha] = await Promise.all([
    getBranchHead(ctx, id, base),
    getBranchHead(ctx, id, head),
  ]);
  if (!baseSha || !headSha) return { error: 'Merge branch does not exist' };
  if (await isCommitAncestor(ctx, id, headSha, baseSha)) return 'merged';
  if (await isCommitAncestor(ctx, id, baseSha, headSha)) {
    await updateRef(ctx, id, base, baseSha, headSha);
    return 'merged';
  }
  // The standalone merges endpoint requires code_manage. Complete a PR with
  // the delegated code_write permission, as the Bitbucket provider does.
  const pr = await json(ctx, `${repoApi(id)}/pullrequests`, {
    method: 'POST',
    body: {
      sourceRefName: HEADS + head,
      targetRefName: HEADS + base,
      title: message || `Merge ${head} into ${base}`,
    },
  });
  const url = pullUrl(id, pr.pullRequestId);
  let result = await json(ctx, url, {
    method: 'PATCH',
    body: {
      status: 'completed',
      lastMergeSourceCommit: { commitId: headSha },
      completionOptions: { mergeStrategy: 'noFastForward', deleteSourceBranch: false },
    },
  });
  for (
    let i = 0;
    i < 20 &&
    result.status === 'active' &&
    ['notSet', 'queued', 'succeeded'].includes(result.mergeStatus);
    i++
  ) {
    await delay(250);
    result = await json(ctx, url);
  }
  if (result.status === 'completed') return 'merged';
  if (result.status === 'active') await patchPr(ctx, id, pr.pullRequestId, { status: 'abandoned' });
  return result.mergeStatus === 'conflicts'
    ? 'conflict'
    : { error: 'Azure DevOps merge did not complete' };
}
export default {
  id: 'azure-devops',
  displayName: 'Azure Repos',
  gitHost: 'dev.azure.com',
  apiBase,
  buildCloneUrl: azureRepoUrl,
  oauth,
  capabilities: { issues: false, events: 'polling' },
  listRepos,
  listReposProgressive,
  listBranches,
  getDefaultBranch,
  getRepositoryAccess,
  getAuthenticatedUser,
  getTree,
  getFileContents,
  listBranchesWithPrefix,
  getBranchHead,
  deleteBranch,
  isCommitAncestor,
  compareBranches,
  constructionBranchPrefix,
  getUnmergedConstructionTaskBranches,
  cleanupConstructionTaskBranches,
  getPullRequestStatus,
  getPullRequestReviewInput,
  getPullRequestState: async (...args) => (await getPullRequestStatus(...args))?.state ?? null,
  listPullRequests,
  findPullRequest,
  createPullRequest,
  setPullRequestDraft,
  reopenPullRequest,
  listPRComments,
  addPRComment,
  mergeBranch,
};
