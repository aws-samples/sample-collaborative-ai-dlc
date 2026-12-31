import {
  repositoryCursor,
  offsetNumber,
  nativeToken,
  checkContinuation,
} from './repository-discovery.js';
// AWS CodeCommit provider — the uniform git-provider contract (documented in
// ../git-providers.js) implemented over the CodeCommit JSON-RPC API through the
// AWS SDK instead of `fetch` + bearer token.
//
// Four structural differences from github/gitlab/bitbucket shape this module:
//
//  1. There is no global host. Every CodeCommit endpoint is regional, so the
//     `gitHost` constant is null and callers resolve the host per repository
//     with `gitHostFor(repoId)`.
//  2. There is no owner/name pair. A repository is identified by its ARN
//     (see ./codecommit-repo.js), which carries partition, region, account and
//     name — everything a client and a clone URL need.
//  3. There is no token. `ctx.token` is a short-lived STS triple minted by the
//     credential broker (see ../codecommit-role.js) and used as SDK
//     credentials; the git remote itself is always credential-free (the
//     signature travels out of band, see ./codecommit-credential.js).
//  4. Parts of the contract have no CodeCommit equivalent at all: issues,
//     draft pull requests, reopening a closed pull request, CI check statuses.
//     Those throw ProviderError(501/409) instead of pretending, and the
//     exported `capabilities` map lets a caller branch before it calls.
//
// ctx = { token: { accessKeyId, secretAccessKey, sessionToken },
//         region?,            // only needed by listRepos (no repo ARN yet)
//         client?,            // injected CodeCommitClient (tests)
//         committerName?, committerEmail? }  // server-side merge attribution

import { createHash } from 'node:crypto';
import { Logger } from '@aws-lambda-powertools/logger';
import {
  CodeCommitClient,
  CreatePullRequestCommand,
  DeleteBranchCommand,
  EvaluatePullRequestApprovalRulesCommand,
  GetBranchCommand,
  GetCommentsForPullRequestCommand,
  GetDifferencesCommand,
  GetFileCommand,
  GetMergeOptionsCommand,
  GetPullRequestCommand,
  GetRepositoryCommand,
  ListBranchesCommand,
  ListPullRequestsCommand,
  ListRepositoriesCommand,
  MergeBranchesByThreeWayCommand,
  PostCommentForPullRequestCommand,
  PostCommentReplyCommand,
} from '@aws-sdk/client-codecommit';
import { ProviderError } from './errors.js';
import { codeCommitRepoArn, parseCodeCommitRepo } from './codecommit-repo.js';
import { codeCommitCloneUrl, codeCommitGitHost } from './codecommit-credential.js';

const logger = new Logger({
  persistentKeys: { component: 'git-provider', module: 'codecommit' },
});

// ---------------------------------------------------------------------------
// Identity / git plumbing
// ---------------------------------------------------------------------------

const id = 'codecommit';
const displayName = 'AWS CodeCommit';

// Deliberately null: CodeCommit has one git endpoint PER REGION
// (git-codecommit.<region>.amazonaws.com), so there is no single host constant
// to hand out. Callers that need a host must go through gitHostFor(repoId).
const gitHost = null;
// Likewise for the API endpoint — codecommit.<region>.amazonaws.com. The SDK
// resolves it from the client's region, so nothing here builds a URL.
const apiBase = null;

const parseRepo = (repoId) => {
  try {
    return parseCodeCommitRepo(repoId);
  } catch {
    throw new ProviderError(
      400,
      `Invalid gitRepo "${String(repoId)}": expected a CodeCommit repository ARN`,
    );
  }
};

const gitHostFor = (repoId) => codeCommitGitHost(parseRepo(repoId).region);

const apiBaseFor = (repoId) => {
  const { region, partition } = parseRepo(repoId);
  return `https://codecommit.${region}.${partition === 'aws-cn' ? 'amazonaws.com.cn' : 'amazonaws.com'}`;
};

// A CodeCommit remote NEVER carries credentials. Authentication is an HTTP
// Basic pair whose password is a per-repository SigV4 signature, produced by
// ./codecommit-credential.js and handed to git out of band. Accepting a token
// here would either be silently ignored or write a credential into a remote
// URL (and from there into .git/config), so a truthy token is a caller bug.
const buildCloneUrl = (repoId, token) => {
  const { region, repositoryName } = parseRepo(repoId);
  if (token) {
    throw new ProviderError(
      400,
      'CodeCommit clone URLs cannot embed a credential; sign the request instead',
      { capability: 'tokenizedCloneUrl' },
    );
  }
  return codeCommitCloneUrl(region, repositoryName);
};

// CodeCommit has a flat namespace per (partition, region, account), so the
// nearest thing to an "owner" is the account that owns the repository.
const splitOwnerRepo = (repoId) => {
  const { accountId, repositoryName, region, arn } = parseRepo(repoId);
  return { owner: accountId, repo: repositoryName, region, arn };
};

const consoleDomain = (region) =>
  region.startsWith('cn-') ? 'console.amazonaws.cn' : 'console.aws.amazon.com';

// CodeCommit's API returns no web URL for a pull request, so the console URL is
// composed from the coordinates we already hold.
const pullRequestUrl = ({ region, repositoryName, pullRequestId }) =>
  `https://${region}.${consoleDomain(region)}/codesuite/codecommit/repositories/${repositoryName}/pull-requests/${pullRequestId}?region=${region}`;

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

// One client per call site. `ctx.client` short-circuits construction (tests and
// callers that already hold a configured client); otherwise the region comes
// from the repository ARN, falling back to ctx.region for the repo-less
// discovery call.
const clientFor = (ctx, repoId = null) => {
  if (ctx?.client) return ctx.client;
  const region = repoId ? parseRepo(repoId).region : ctx?.region;
  if (!region) {
    throw new ProviderError(400, 'CodeCommit requires a region (from the repository ARN or ctx)');
  }
  return new CodeCommitClient({ region, ...(ctx?.token ? { credentials: ctx.token } : {}) });
};

const retryAfterSeconds = (error) => {
  const headers = error?.$response?.headers ?? {};
  const raw = headers['retry-after'] ?? headers['Retry-After'];
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

// Pull-request and comment APIs. A denial here says nothing about repository
// access (a tenant role may omit PR permissions, or scope them with conditions,
// while GitPull/GetRepository still work), so it fails the one operation and
// is marked `scope: 'operation'`: callers must not invalidate the binding for
// it. Denials on repository, branch and content APIs keep the default scope.
const OPERATION_SCOPED_ACTIONS = new Set([
  'GetPullRequest',
  'ListPullRequests',
  'CreatePullRequest',
  'EvaluatePullRequestApprovalRules',
  'GetCommentsForPullRequest',
  'PostCommentForPullRequest',
  'PostCommentReply',
]);

// SDK exception -> ProviderError. The exception NAME is carried through (it is
// a stable, documented enum) but the SDK's message text never is: it can quote
// caller input, repository paths or ARNs, and this error is surfaced to API
// consumers.
const mapError = (error, action) => {
  if (error instanceof ProviderError) return error;
  const exception = error?.name || 'UnknownError';
  const extra = { action, exception };
  const message = `CodeCommit ${action} failed: ${exception}`;
  if (exception.endsWith('DoesNotExistException')) return new ProviderError(404, message, extra);
  if (/AccessDenied|Unauthorized/.test(exception)) {
    return new ProviderError(403, message, {
      ...extra,
      ...(OPERATION_SCOPED_ACTIONS.has(action) ? { scope: 'operation' } : {}),
    });
  }
  if (/Throttl|TooManyRequests|RequestLimitExceeded/.test(exception)) {
    return new ProviderError(429, message, { ...extra, retryAfter: retryAfterSeconds(error) });
  }
  if (exception === 'ManualMergeRequiredException') return new ProviderError(409, message, extra);
  // A request the API rejects as malformed is the caller's bug, not an outage.
  if (exception === 'CommitIdRequiredException') return new ProviderError(400, message, extra);
  // A reused creation token with different parameters: a caller bug, surfaced
  // as a conflict instead of a generic provider failure.
  if (exception === 'IdempotencyParameterMismatchException') {
    return new ProviderError(409, message, extra);
  }
  if (/FileTooLarge|FolderContentSizeLimitExceeded/.test(exception)) {
    return new ProviderError(413, message, extra);
  }
  return new ProviderError(502, message, extra);
};

const call = async (client, command, action) => {
  try {
    return await client.send(command);
  } catch (error) {
    throw mapError(error, action);
  }
};

// Swallow one expected status (mirrors the `if (res.status === 404) return []`
// shape the fetch-based providers use).
const callOr = async (client, command, action, status, fallback) => {
  try {
    return await call(client, command, action);
  } catch (error) {
    if (error instanceof ProviderError && error.status === status) return fallback;
    throw error;
  }
};

const iso = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const HEADS = 'refs/heads/';
const shortRef = (ref) => String(ref ?? '').replace(/^refs\/heads\//, '');
const sameRef = (a, b) => Boolean(a) && Boolean(b) && shortRef(a) === shortRef(b);

// ---------------------------------------------------------------------------
// OAuth / authenticated user
// ---------------------------------------------------------------------------

// No `oauth` export by design: CodeCommit access is IAM, brokered by
// ../codecommit-role.js (auth type `codecommit-role`). There is also no
// getAuthenticatedUser: none of CodeCommit's actions returns the caller's
// identity, so the committer is CONFIGURED on the binding rather than
// discovered (see source-control-credentials.js).

// ---------------------------------------------------------------------------
// Repo browse
// ---------------------------------------------------------------------------

const regionOfArn = (arn) => {
  try {
    return parseCodeCommitRepo(arn).region;
  } catch {
    return null;
  }
};

// RepositoryMetadata -> the github-shaped GitRepo. `fullName` is the ARN
// because that IS the platform's repoId for CodeCommit; `private` is always
// true (CodeCommit has no public repositories).
const mapRepo = (r) => ({
  id: r?.repositoryId ?? r?.Arn ?? null,
  name: r?.repositoryName ?? null,
  fullName: r?.Arn ?? null,
  private: true,
  defaultBranch: r?.defaultBranch ?? null,
  arn: r?.Arn ?? null,
  accountId: r?.accountId ?? null,
  region: r?.Arn ? regionOfArn(r.Arn) : null,
  cloneUrl: r?.cloneUrlHttp ?? null,
});

const LIST_REPO_PAGES = 20;

// Repository discovery is per (region, account) and is one ListRepositories
// call per page of up to 1,000 names. ARNs are deterministic, so they are built
// here instead of fetched: no per-repository BatchGetRepositories fan-out, no
// permission for it on the tenant role, and no partial-denial retries. The
// default branch is read on demand (GetRepository, via getDefaultBranch and the
// branches route), under a repository-scoped session.
// The list can name repositories the role may not read: their names are
// already visible through ListRepositories on "*", and binding one fails.
const listRepos = async (ctx) => {
  const region = ctx?.region;
  const accountId = ctx?.accountId;
  if (!region || !accountId) {
    throw new ProviderError(400, 'CodeCommit discovery requires the region and account id');
  }
  const client = clientFor(ctx);
  const repos = [];
  let nextToken;
  for (let page = 0; page < LIST_REPO_PAGES; page += 1) {
    const res = await call(client, new ListRepositoriesCommand({ nextToken }), 'ListRepositories');
    for (const repo of res.repositories ?? []) {
      if (!repo?.repositoryName) continue;
      repos.push(
        mapRepo({
          repositoryId: repo.repositoryId,
          repositoryName: repo.repositoryName,
          accountId,
          Arn: codeCommitRepoArn({ region, accountId, repositoryName: repo.repositoryName }),
        }),
      );
    }
    nextToken = res.nextToken;
    if (!nextToken) break;
  }
  return repos;
};

// ListRepositories has no page-size parameter. Re-read its native page and
// probe only the next 20 candidates. The cursor never includes denied names.
const listReposProgressive = async (ctx, options = {}) => {
  const cursor = repositoryCursor(
    ctx,
    'codecommit',
    options,
    { token: null, offset: 0 },
    (s) => nativeToken(s?.token) && offsetNumber(s?.offset) && s.offset < 1000,
  );
  const { token, offset } = cursor.state;
  const res = await call(
    clientFor(ctx),
    new ListRepositoriesCommand({
      ...(token && { nextToken: token }),
      sortBy: 'repositoryName',
      order: 'ascending',
    }),
    'ListRepositories',
  );
  if (!Array.isArray(res.repositories))
    throw new ProviderError(502, 'Invalid CodeCommit repository list');
  if (offset > res.repositories.length)
    throw new ProviderError(409, 'Repository inventory changed; restart discovery');
  const nextToken = checkContinuation(res.nextToken || null, token);
  const candidates = res.repositories.slice(offset, offset + 20);
  const readable = [];
  // Four waves of at most five probes, including denied/empty candidates.
  for (let i = 0; i < candidates.length; i += 5) {
    const batch = await Promise.all(
      candidates.slice(i, i + 5).map(async (r) => {
        if (!r.repositoryName) throw new ProviderError(502, 'Invalid CodeCommit repository');
        const repo = mapRepo({
          ...r,
          accountId: ctx.accountId,
          Arn: codeCommitRepoArn({
            region: ctx.region,
            accountId: ctx.accountId,
            repositoryName: r.repositoryName,
          }),
        });
        try {
          await getRepositoryAccess(ctx, repo.fullName);
          return repo;
        } catch (error) {
          if ([403, 404].includes(error.status)) return null;
          throw error;
        }
      }),
    );
    readable.push(...batch.filter(Boolean));
  }
  const scanned = offset + candidates.length;
  return cursor.result(
    readable,
    scanned < res.repositories.length
      ? { token, offset: scanned }
      : nextToken
        ? { token: nextToken, offset: 0 }
        : null,
  );
};

const LIST_BRANCH_PAGES = 50;

// ListBranches returns names only — which is exactly the contract's shape, so
// no per-branch GetBranch fan-out is needed here.
const listBranches = async (ctx, repoId) => {
  const { repositoryName } = parseRepo(repoId);
  const client = clientFor(ctx, repoId);
  const names = [];
  let nextToken;
  for (let page = 0; page < LIST_BRANCH_PAGES; page += 1) {
    const res = await callOr(
      client,
      new ListBranchesCommand({ repositoryName, nextToken }),
      'ListBranches',
      404,
      null,
    );
    if (!res) return [];
    names.push(...(res.branches ?? []));
    nextToken = res.nextToken;
    if (!nextToken) break;
  }
  return names;
};

const getRepositoryMetadata = async (ctx, repoId) => {
  const { repositoryName } = parseRepo(repoId);
  const client = clientFor(ctx, repoId);
  const res = await call(client, new GetRepositoryCommand({ repositoryName }), 'GetRepository');
  return res.repositoryMetadata ?? null;
};

// `defaultBranch` is absent on a repository with no commits yet, so null here
// means "unknown or empty" and the caller falls back to its configured base.
const getDefaultBranch = async (ctx, repoId) => {
  try {
    const metadata = await getRepositoryMetadata(ctx, repoId);
    return metadata?.defaultBranch ?? null;
  } catch {
    return null;
  }
};

// CodeCommit exposes no permissions object anywhere in its API, so read/write
// authority cannot be interrogated — it is decided by the IAM session policy
// the broker attached when it minted `ctx.token` (see ../codecommit-role.js).
// A successful GetRepository proves read; write is reported optimistically and
// surfaces as a push/merge failure if the tenant role lacks GitPush.
const getRepositoryAccess = async (ctx, repoId) => {
  const metadata = await getRepositoryMetadata(ctx, repoId);
  if (!metadata) throw new ProviderError(404, 'CodeCommit repository not found');
  return {
    defaultBranch: metadata.defaultBranch ?? null,
    private: true,
    permissions: {},
    canRead: true,
    canWrite: true,
  };
};

// GetDifferences with no `beforeCommitSpecifier` reports every file in the
// commit as an addition, recursively and paginated, so a full tree costs one
// call per 400 files. A breadth-first GetFolder walk needs one call per folder
// and, on a few hundred folders, outlasts API Gateway's 29-second integration
// timeout or is throttled. The page cap is defensive (20,000 files); hitting it
// sets a non-enumerable `truncated` flag on the returned array (so the JSON
// shape stays a plain list).
const TREE_PAGE_SIZE = 400;
const TREE_MAX_PAGES = 50;
// Symbolic links and submodules are not blobs; the fetch-based providers filter
// them out too.
const NON_BLOB_MODES = new Set(['120000', '160000']);

const getTree = async (ctx, repoId, branch = 'main') => {
  const { repositoryName } = parseRepo(repoId);
  const client = clientFor(ctx, repoId);
  const files = [];
  let nextToken;
  let pages = 0;
  let truncated = false;

  do {
    if (pages >= TREE_MAX_PAGES) {
      truncated = true;
      break;
    }
    pages += 1;
    const res = await call(
      client,
      new GetDifferencesCommand({
        repositoryName,
        afterCommitSpecifier: branch,
        MaxResults: TREE_PAGE_SIZE,
        NextToken: nextToken,
      }),
      'GetDifferences',
    );
    for (const difference of res.differences ?? []) {
      const blob = difference.afterBlob;
      if (!blob?.path || NON_BLOB_MODES.has(blob.mode)) continue;
      // GetDifferences carries no file size; callers treat null as "unknown".
      files.push({ path: blob.path, sha: blob.blobId ?? '', size: null });
    }
    nextToken = res.NextToken;
  } while (nextToken);

  if (truncated) {
    logger.warn('CodeCommit tree listing truncated', { repositoryName, branch, pages });
  }
  Object.defineProperty(files, 'truncated', { value: truncated, enumerable: false });
  return files;
};

const getFileContents = async (ctx, repoId, filePath, branch = 'main') => {
  const { repositoryName } = parseRepo(repoId);
  const client = clientFor(ctx, repoId);
  const res = await call(
    client,
    new GetFileCommand({ repositoryName, commitSpecifier: branch, filePath }),
    'GetFile',
  );
  return {
    path: res.filePath ?? filePath,
    sha: res.blobId ?? null,
    size: Number(res.fileSize ?? 0),
    content: Buffer.from(res.fileContent ?? []).toString('utf-8'),
  };
};

// ---------------------------------------------------------------------------
// Issues — not a CodeCommit concept
// ---------------------------------------------------------------------------

// CodeCommit has no issue tracker: none of its actions creates, reads or closes
// one. These throw 501 rather than being absent so a caller that reaches them
// gets a classified error instead of a TypeError; `capabilities.issues` is the
// cheap check to make first.
const noIssueTracker = () => {
  throw new ProviderError(501, 'CodeCommit has no issue tracker', { capability: 'issues' });
};

const listIssues = async () => noIssueTracker();
const getIssue = async () => noIssueTracker();
const listIssueComments = async () => noIssueTracker();
const addIssueComment = async () => noIssueTracker();
const closeIssue = async () => noIssueTracker();

// ---------------------------------------------------------------------------
// Pull requests
// ---------------------------------------------------------------------------

const prTarget = (pr) => pr?.pullRequestTargets?.[0] ?? {};

const getPullRequestRaw = async (ctx, repoId, prNumber) => {
  const client = clientFor(ctx, repoId);
  const res = await callOr(
    client,
    new GetPullRequestCommand({ pullRequestId: String(prNumber) }),
    'GetPullRequest',
    404,
    null,
  );
  return res?.pullRequest ?? null;
};

// ListPullRequests has no source-branch filter and returns bare ids, so each
// candidate costs one GetPullRequest. It does filter by author, an exact match
// on the STS session ARN (verified live): every pull request the platform
// opens is authored by the session in ctx.token.assumedRoleArn (see
// PLATFORM_SESSION in codecommit-role.js), so only those are listed. A pull
// request opened by hand is not reused.
// https://docs.aws.amazon.com/codecommit/latest/APIReference/API_ListPullRequests.html
const LIST_PR_PAGES = 10;
// GetPullRequest calls in flight per batch: cuts the lookup to about a tenth
// of the sequential walk, while staying small enough not to trip throttling.
const PR_LOOKUP_CONCURRENCY = 10;

const prStatusFilter = (state) => {
  if (state === 'closed') return 'CLOSED';
  if (state === 'all') return undefined;
  return 'OPEN';
};

const findPullRequest = async (
  ctx,
  repoId,
  { sourceBranch, targetBranch = null, state = 'open' },
) => {
  const { repositoryName } = parseRepo(repoId);
  // Without the session identity the filter would match nothing and a lookup
  // would silently miss the platform's own pull request: fail instead.
  const authorArn = ctx?.token?.assumedRoleArn;
  if (!authorArn) {
    throw new ProviderError(500, 'CodeCommit pull-request lookup needs the session identity', {
      action: 'ListPullRequests',
    });
  }
  const client = clientFor(ctx, repoId);
  const pullRequestStatus = prStatusFilter(state);
  let nextToken;

  for (let page = 0; page < LIST_PR_PAGES; page += 1) {
    const res = await callOr(
      client,
      new ListPullRequestsCommand({ repositoryName, pullRequestStatus, authorArn, nextToken }),
      'ListPullRequests',
      404,
      null,
    );
    if (!res) return null;
    // Candidates are fetched in parallel, a few at a time: the author filter
    // narrows the list but does not bound it (CodeCommit allows 1,000 open
    // PRs), and a sequential walk could outlast the Lambda timeout. The
    // first match in list order wins, as with the sequential walk.
    const ids = res.pullRequestIds ?? [];
    const isMatch = (pr) => {
      const target = prTarget(pr);
      return (
        sameRef(target.sourceReference, sourceBranch) &&
        (targetBranch === null || sameRef(target.destinationReference, targetBranch))
      );
    };
    for (let i = 0; i < ids.length; i += PR_LOOKUP_CONCURRENCY) {
      const settled = await Promise.allSettled(
        ids.slice(i, i + PR_LOOKUP_CONCURRENCY).map((id) => getPullRequestRaw(ctx, repoId, id)),
      );
      // Read the batch in list order, exactly as the sequential walk did: a
      // match returns even if a later candidate failed, and a failure before
      // any match is thrown (the earliest one in list order).
      for (const outcome of settled) {
        if (outcome.status === 'rejected') throw outcome.reason;
        if (isMatch(outcome.value)) return outcome.value;
      }
    }
    nextToken = res.nextToken;
    if (!nextToken) return null;
  }
  // Pages remain: "not found" cannot be claimed, and returning null would let
  // createPullRequest open a duplicate. Deterministic, so terminal (409).
  logger.warn('CodeCommit pull-request lookup truncated', { repositoryName });
  throw new ProviderError(409, 'CodeCommit pull-request lookup did not reach the last page', {
    action: 'ListPullRequests',
    code: 'PR_LOOKUP_TRUNCATED',
  });
};

// Pull requests from `sourceBranch` for final-delivery ownership checks.
// ListPullRequests cannot filter by branch, so each listed id costs one
// GetPullRequest. Listing every pull request of a long-lived repository would
// be unbounded and, past the page cap, would fail on every attempt. So:
//   - open pull requests are always listed, from every author (delivery reuses
//     an open pull request whoever opened it); CodeCommit caps how many can be
//     open;
//   - closed and merged ones are listed only with `includeTerminal` (this run
//     recorded a create request), and then only those the platform session
//     authored: it is the only author of a pull request carrying a delivery
//     marker. Without a session identity the walk is unfiltered. Skip this pass
//     if the complete open set contains a candidate: selectDeliveryPr decides
//     from open candidates before considering any terminal ownership evidence.
// Strict: a truncated listing throws instead of reporting fewer pull requests.
const listPullRequests = async (ctx, repoId, { sourceBranch, includeTerminal = true }) => {
  const { region, repositoryName } = parseRepo(repoId);
  const client = clientFor(ctx, repoId);
  const authorArn = ctx?.token?.assumedRoleArn;
  const passes = [
    { pullRequestStatus: 'OPEN' },
    ...(includeTerminal
      ? [{ pullRequestStatus: 'CLOSED', ...(authorArn ? { authorArn } : {}) }]
      : []),
  ];
  const prs = [];
  for (const filter of passes) {
    let nextToken;
    let page = 0;
    do {
      if (page === LIST_PR_PAGES) {
        logger.warn('CodeCommit pull-request listing truncated', {
          repositoryName,
          pullRequestStatus: filter.pullRequestStatus,
        });
        throw new ProviderError(409, 'CodeCommit pull-request lookup did not reach the last page', {
          action: 'ListPullRequests',
          code: 'PR_LOOKUP_TRUNCATED',
        });
      }
      page += 1;
      const res = await call(
        client,
        new ListPullRequestsCommand({ repositoryName, ...filter, nextToken }),
        'ListPullRequests',
      );
      const ids = res.pullRequestIds ?? [];
      for (let i = 0; i < ids.length; i += PR_LOOKUP_CONCURRENCY) {
        const batch = await Promise.all(
          ids
            .slice(i, i + PR_LOOKUP_CONCURRENCY)
            .map((pullRequestId) => getPullRequestRaw(ctx, repoId, pullRequestId)),
        );
        for (const pr of batch) {
          const target = prTarget(pr);
          if (!pr || !sameRef(target.sourceReference, sourceBranch)) continue;
          prs.push({
            number: pr.pullRequestId,
            url: pullRequestUrl({ region, repositoryName, pullRequestId: pr.pullRequestId }),
            sourceBranch: shortRef(target.sourceReference),
            targetBranch: shortRef(target.destinationReference) || null,
            headSha: target.sourceCommit ?? null,
            state:
              pr.pullRequestStatus === 'OPEN'
                ? 'open'
                : target.mergeMetadata?.isMerged
                  ? 'merged'
                  : 'closed',
            body: pr.description ?? '',
          });
        }
      }
      nextToken = res.nextToken;
    } while (nextToken);
    if (filter.pullRequestStatus === 'OPEN' && prs.some((pr) => pr.state === 'open')) return prs;
  }
  return prs;
};

// Merge options for a ref pair. Errors are thrown as ProviderError;
// compareBranches decides which of them mean "cannot compare".
const mergeOptionsFor = async (ctx, repoId, { source, destination }) => {
  const { repositoryName } = parseRepo(repoId);
  const client = clientFor(ctx, repoId);
  return call(
    client,
    new GetMergeOptionsCommand({
      repositoryName,
      sourceCommitSpecifier: source,
      destinationCommitSpecifier: destination,
    }),
    'GetMergeOptions',
  );
};

const branchExists = async (ctx, repoId, branch) => {
  const { repositoryName } = parseRepo(repoId);
  const client = clientFor(ctx, repoId);
  const res = await callOr(
    client,
    new GetBranchCommand({ repositoryName, branchName: shortRef(branch) }),
    'GetBranch',
    404,
    null,
  );
  return Boolean(res?.branch);
};

// Compare base...head. `aheadBy` is always null: CodeCommit has no action that
// counts commits between two refs (GetDifferences counts changed FILES), and
// GetCommitsFromMergeBase is an IAM permission rather than a callable action.
//
// Only a comparison CodeCommit documents as impossible is reported as
// `unknown`. Throttling, service errors and access denials are thrown, so the
// caller retries or surfaces them instead of reading "unknown" as a result.
// https://docs.aws.amazon.com/codecommit/latest/APIReference/API_GetMergeOptions.html
const INCOMPARABLE_EXCEPTIONS = new Set([
  'TipsDivergenceExceededException',
  'MaximumItemsToCompareExceededException',
  'MaximumFileContentToLoadExceededException',
]);

const getBranchHead = async (ctx, repoId, branch) => {
  const { repositoryName } = parseRepo(repoId);
  const res = await callOr(
    clientFor(ctx, repoId),
    new GetBranchCommand({ repositoryName, branchName: shortRef(branch) }),
    'GetBranch',
    404,
    null,
  );
  return res?.branch?.commitId ?? null;
};

const compareBranches = async (ctx, repoId, { base, head }) => {
  const resolvedBase = base || (await getDefaultBranch(ctx, repoId)) || 'main';
  let options;
  try {
    options = await mergeOptionsFor(ctx, repoId, { source: head, destination: resolvedBase });
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    const exception = error.extra?.exception ?? 'UnknownError';
    if (error.status === 404) {
      if (!(await branchExists(ctx, repoId, head))) {
        return { status: 'missing_head', base: resolvedBase };
      }
      if (!(await branchExists(ctx, repoId, resolvedBase))) {
        return { status: 'missing_base', base: resolvedBase };
      }
      // Both refs exist, yet a commit could not be resolved.
      return { status: 'unknown', base: resolvedBase, detail: exception };
    }
    if (INCOMPARABLE_EXCEPTIONS.has(exception)) {
      return { status: 'unknown', base: resolvedBase, detail: exception };
    }
    throw error;
  }

  const { baseCommitId, sourceCommitId, destinationCommitId } = options;
  let status = 'diverged';
  if (sourceCommitId && sourceCommitId === destinationCommitId) {
    status = 'identical';
  } else if (baseCommitId && baseCommitId === destinationCommitId) {
    // The merge base IS the destination tip: head carries commits base lacks.
    status = 'ahead';
  } else if (baseCommitId && baseCommitId === sourceCommitId) {
    status = 'behind';
  }
  return { status, aheadBy: null, base: resolvedBase };
};

// `ancestorSha` must be a commit id: the merge base is compared by SHA, so a
// ref name never matches. Any failure is reported as "not an ancestor", the
// same conservative answer the fetch-based providers give on a failed compare.
const isCommitAncestor = async (ctx, repoId, ancestorSha, descendantRef) => {
  try {
    const options = await mergeOptionsFor(ctx, repoId, {
      source: descendantRef,
      destination: ancestorSha,
    });
    return Boolean(options?.baseCommitId) && options.baseCommitId === ancestorSha;
  } catch {
    return false;
  }
};

// ---------------------------------------------------------------------------
// Construction-task branches
// ---------------------------------------------------------------------------

const constructionBranchPrefix = (branch) => `${HEADS}${branch}--task-`;

const listConstructionTaskBranches = async (ctx, repoId, branch) => {
  const prefix = `${branch}--task-`;
  const branches = await listBranches(ctx, repoId);
  return branches.filter((name) => name.startsWith(prefix));
};

// "Could not check" is not "not merged": an impossible comparison is an error,
// never a verdict. Cleanup counts it as failed and keeps the branch; the
// pre-PR gate surfaces it instead of reporting a false conflict. A 409, never
// a 403, so it cannot invalidate the binding.
const isBranchMergedInto = async (ctx, repoId, sourceBranch, targetBranch) => {
  const { status, detail } = await compareBranches(ctx, repoId, {
    base: targetBranch,
    head: sourceBranch,
  });
  if (status === 'unknown') {
    throw new ProviderError(409, 'CodeCommit could not tell whether the branch is merged', {
      action: 'GetMergeOptions',
      code: 'MERGE_STATUS_UNKNOWN',
      exception: detail ?? null,
    });
  }
  // The source brings nothing the target lacks -> it is contained in target.
  return status === 'identical' || status === 'behind';
};

const getUnmergedConstructionTaskBranches = async (ctx, repoId, branch) => {
  const taskBranches = await listConstructionTaskBranches(ctx, repoId, branch);
  const unmerged = [];
  for (const taskBranch of taskBranches) {
    if (!(await isBranchMergedInto(ctx, repoId, taskBranch, branch))) unmerged.push(taskBranch);
  }
  return unmerged;
};

const cleanupConstructionTaskBranches = async (ctx, repoId, branch) => {
  const { repositoryName } = parseRepo(repoId);
  const client = clientFor(ctx, repoId);
  let taskBranches;
  try {
    taskBranches = await listConstructionTaskBranches(ctx, repoId, branch);
  } catch (err) {
    logger.error('Failed to list construction task branches', err);
    return { deleted: 0, failed: 1, skipped: 0 };
  }
  let deleted = 0;
  let failed = 0;
  let skipped = 0;
  for (const taskBranch of taskBranches) {
    let merged = false;
    try {
      merged = await isBranchMergedInto(ctx, repoId, taskBranch, branch);
    } catch (err) {
      failed += 1;
      logger.error('Failed to check merge status of construction task branch', err);
      continue;
    }
    if (!merged) {
      skipped += 1;
      logger.error('Skipping unmerged construction task branch', { taskBranch });
      continue;
    }
    try {
      await call(
        client,
        new DeleteBranchCommand({ repositoryName, branchName: taskBranch }),
        'DeleteBranch',
      );
      deleted += 1;
    } catch (err) {
      failed += 1;
      logger.error('Failed to delete construction task branch', { taskBranch, err });
    }
  }
  if (deleted || failed || skipped) {
    logger.info('Construction task branch cleanup complete', { deleted, failed, skipped });
  }
  return { deleted, failed, skipped };
};

// Every branch whose name starts with `prefix`, from every page; throws instead
// of returning a partial list (listBranches stops quietly at its page limit).
const listBranchesWithPrefix = async (ctx, repoId, prefix) => {
  const { repositoryName } = parseRepo(repoId);
  const client = clientFor(ctx, repoId);
  const names = [];
  let nextToken;
  for (let page = 0; page < LIST_BRANCH_PAGES; page += 1) {
    const res = await call(
      client,
      new ListBranchesCommand({ repositoryName, nextToken }),
      'ListBranches',
    );
    names.push(...(res.branches ?? []).filter((name) => name.startsWith(prefix)));
    nextToken = res.nextToken;
    if (!nextToken) return names;
  }
  throw new ProviderError(502, 'Branch listing exceeds the inspection limit', {
    action: 'ListBranches',
    code: 'BRANCH_LISTING_TRUNCATED',
  });
};

// Delete a branch. Returns false when it no longer exists.
const deleteBranch = async (ctx, repoId, branch) => {
  const { repositoryName } = parseRepo(repoId);
  const res = await callOr(
    clientFor(ctx, repoId),
    new DeleteBranchCommand({ repositoryName, branchName: shortRef(branch) }),
    'DeleteBranch',
    404,
    null,
  );
  return Boolean(res?.deletedBranch);
};

// ---------------------------------------------------------------------------
// PR creation
// ---------------------------------------------------------------------------

// Idempotency token for ONE logical creation attempt: (repo, head, base) plus
// the caller's `attemptKey`. A retry of the same attempt reuses the token, so
// it never opens a second pull request. Replacing a closed pull request is a
// new attempt and must get a new token: CodeCommit returns the original PR for
// a reused token with identical parameters, and rejects it with
// IdempotencyParameterMismatchException when the title or body changed.
// (A closed CodeCommit PR cannot be reopened, so replacement is the only
// recovery.) CodeCommit caps the token at 64 characters.
// https://docs.aws.amazon.com/codecommit/latest/APIReference/API_CreatePullRequest.html
const clientRequestTokenFor = (arn, head, base, attemptKey = '') =>
  `aidlc-${createHash('sha256')
    .update(`${arn}\n${head}\n${base}\n${attemptKey}`)
    .digest('hex')
    .slice(0, 40)}`;

// Bound on replacements chained within one createPullRequest call (each closed
// PR a token replays leads to the next token). Far above any real history.
const MAX_REPLAYED_ATTEMPTS = 20;

const prSummary = (pr, { region, repositoryName }, extraFields = {}) => ({
  prUrl: pullRequestUrl({ region, repositoryName, pullRequestId: pr.pullRequestId }),
  prNumber: pr.pullRequestId,
  ...extraFields,
});

const draftFields = (pr) => {
  const target = prTarget(pr);
  return {
    providerId: pr.pullRequestId,
    headSha: target.sourceCommit ?? null,
    targetSha: target.destinationCommit ?? null,
    // CodeCommit has no draft concept; a created PR is always ready for review.
    draft: false,
  };
};

// Create a pull request. Mirrors the github return contract:
//   { prUrl, prNumber }                       created
//   { prUrl, prNumber, existing: true }       an open PR already covers it
//   { prUrl, prNumber, retargetedBase }       base was missing, retried on HEAD
//   { skipped: true, reason: 'no_changes' }   head brings nothing
//   { failed: true, reason: 'head_missing' }  the branch was never pushed
//   { conflict: true, unmergedBranches }      construction guard tripped
// `draft` is accepted and ignored beyond echoing draft:false — see capabilities.
const createPullRequest = async (
  ctx,
  repoId,
  { branch, baseBranch, title, body, draft = false, attemptKey = '', allowRetarget = true },
) => {
  const { arn, region, repositoryName } = parseRepo(repoId);
  const coordinates = { region, repositoryName };
  const client = clientFor(ctx, repoId);

  const unmergedBranches = await getUnmergedConstructionTaskBranches(ctx, repoId, branch);
  if (unmergedBranches.length) {
    return {
      conflict: true,
      error: `Cannot create PR: ${unmergedBranches.length} construction task branch(es) are not merged into ${branch}`,
      unmergedBranches,
    };
  }

  let resolvedBase = baseBranch || (await getDefaultBranch(ctx, repoId)) || 'main';
  let retargetedBase = null;

  const existing = await findPullRequest(ctx, repoId, {
    sourceBranch: branch,
    targetBranch: resolvedBase,
    state: 'open',
  });
  if (existing) {
    await cleanupConstructionTaskBranches(ctx, repoId, branch);
    return prSummary(existing, coordinates, {
      existing: true,
      ...(draft ? draftFields(existing) : {}),
    });
  }

  // CodeCommit reports "nothing to merge" and "no such ref" as exceptions
  // rather than a structured error, so the branch comparison happens up front:
  // it distinguishes a benign no-change repo from a never-pushed branch, which
  // must never be reported as benign.
  const comparison = await compareBranches(ctx, repoId, { base: resolvedBase, head: branch });
  if (comparison.status === 'missing_head') {
    return {
      failed: true,
      reason: 'head_missing',
      error: `Head branch "${branch}" does not exist on the remote — the intent branch was never pushed`,
    };
  }
  if (comparison.status === 'missing_base') {
    if (!allowRetarget) return { failed: true, reason: 'missing_base' };
    const defaultBranch = await getDefaultBranch(ctx, repoId);
    if (!defaultBranch || defaultBranch === resolvedBase) {
      return {
        failed: true,
        reason: 'base_missing',
        error: `Base branch "${resolvedBase}" does not exist in the repository`,
      };
    }
    resolvedBase = defaultBranch;
    retargetedBase = defaultBranch;
  } else if (comparison.status === 'identical' || comparison.status === 'behind') {
    return { skipped: true, reason: 'no_changes' };
  }

  const create = (key) =>
    call(
      client,
      new CreatePullRequestCommand({
        title,
        description: body,
        clientRequestToken: clientRequestTokenFor(arn ?? repoId, branch, resolvedBase, key),
        targets: [
          {
            repositoryName,
            sourceReference: `${HEADS}${shortRef(branch)}`,
            destinationReference: `${HEADS}${shortRef(resolvedBase)}`,
          },
        ],
      }),
      'CreatePullRequest',
    );
  // No open PR covers the branch pair (checked above), so a CLOSED pull
  // request coming back is CodeCommit replaying the token of an attempt that
  // already ended, not a creation. Never report it as opened: create again
  // with a token bound to that terminal PR. The chain is deterministic, so a
  // retry of this call converges on the same replacement instead of opening
  // another one.
  let key = String(attemptKey ?? '');
  let pr = null;
  for (let hop = 0; hop <= MAX_REPLAYED_ATTEMPTS; hop += 1) {
    pr = (await create(key)).pullRequest;
    if (!pr?.pullRequestId) {
      throw new ProviderError(502, 'CodeCommit CreatePullRequest returned no pull request');
    }
    if (pr.pullRequestStatus !== 'CLOSED') break;
    if (!allowRetarget) throw new ProviderError(409, 'The previous pull request is closed');
    key = `${attemptKey ?? ''}\nreplaces:${pr.pullRequestId}`;
  }
  if (pr.pullRequestStatus === 'CLOSED') {
    throw new ProviderError(409, 'CodeCommit kept returning closed pull requests for this branch', {
      action: 'CreatePullRequest',
      code: 'PULL_REQUEST_REPLAYED',
    });
  }

  await cleanupConstructionTaskBranches(ctx, repoId, branch);
  return prSummary(pr, coordinates, {
    ...(retargetedBase ? { retargetedBase } : {}),
    ...(draft ? draftFields(pr) : {}),
  });
};

// ---------------------------------------------------------------------------
// PR state
// ---------------------------------------------------------------------------

// CodeCommit has no commit-status or check-run action at all, so "is CI green"
// is unanswerable here (capabilities.checkStatuses === false). The nearest
// server-side gate is approval rules, which this reports separately.
const approvalStateFor = async (ctx, repoId, { pullRequestId, revisionId }) => {
  if (!revisionId) return null;
  const client = clientFor(ctx, repoId);
  try {
    const res = await call(
      client,
      new EvaluatePullRequestApprovalRulesCommand({ pullRequestId, revisionId }),
      'EvaluatePullRequestApprovalRules',
    );
    const evaluation = res.evaluation ?? {};
    return {
      approved: Boolean(evaluation.approved),
      overridden: Boolean(evaluation.overridden),
      rulesSatisfied: evaluation.approvalRulesSatisfied ?? [],
      rulesNotSatisfied: evaluation.approvalRulesNotSatisfied ?? [],
    };
  } catch (err) {
    // A stale revisionId (RevisionNotCurrentException) must not fail a status
    // read — the caller re-reads with the fresh revision.
    logger.warn('CodeCommit approval-rule evaluation unavailable', {
      pullRequestId,
      exception: err?.extra?.exception ?? null,
    });
    return null;
  }
};

const getPullRequestStatus = async (ctx, repoId, prNumber, { review = false } = {}) => {
  const { region, repositoryName } = parseRepo(repoId);
  const pr = await getPullRequestRaw(ctx, repoId, prNumber);
  if (!pr) return null;
  const target = prTarget(pr);
  const open = pr.pullRequestStatus === 'OPEN';
  const merged = Boolean(target.mergeMetadata?.isMerged);
  const activity = iso(pr.lastActivityDate);

  // mergeable is not a field on a CodeCommit pull request; it is derived from
  // whether any merge strategy would currently succeed. Only asked for an open
  // PR — a closed one cannot be merged and the extra call would be wasted.
  let mergeable = null;
  let mergeableState = null;
  if (open) {
    try {
      const options = await mergeOptionsFor(ctx, repoId, {
        source: target.sourceReference,
        destination: target.destinationReference,
      });
      mergeable = (options?.mergeOptions?.length ?? 0) > 0;
      mergeableState = mergeable ? 'clean' : 'dirty';
    } catch {
      mergeable = null;
      mergeableState = 'unknown';
    }
  }

  return {
    ...(review
      ? { body: pr.description ?? '', sameRepository: target.repositoryName === repositoryName }
      : {}),
    providerId: pr.pullRequestId,
    number: pr.pullRequestId,
    url: pullRequestUrl({ region, repositoryName, pullRequestId: pr.pullRequestId }),
    sourceBranch: shortRef(target.sourceReference) || null,
    targetBranch: shortRef(target.destinationReference) || null,
    headSha: target.sourceCommit ?? null,
    targetSha: target.destinationCommit ?? null,
    state: open ? 'open' : merged ? 'merged' : 'closed',
    // Always false: CodeCommit has no draft pull requests.
    draft: false,
    mergeable,
    mergeableState,
    // CodeCommit records no merge/close timestamp of its own; lastActivityDate
    // is the closest thing the API exposes.
    mergedAt: !open && merged ? activity : null,
    mergeResultSha: !open && merged ? (target.mergeMetadata?.mergeCommitId ?? null) : null,
    closedAt: !open ? activity : null,
    updatedAt: activity,
    title: pr.title ?? '',
    revisionId: pr.revisionId ?? null,
    mergeBase: target.mergeBase ?? null,
    approval: open
      ? await approvalStateFor(ctx, repoId, {
          pullRequestId: pr.pullRequestId,
          revisionId: pr.revisionId,
        })
      : null,
  };
};
const getPullRequestReviewInput = async (ctx, repoId, number) => {
  const pr = await getPullRequestStatus(ctx, repoId, number, { review: true });
  return pr
    ? { ...pr, comments: await listPRComments(ctx, repoId, number, { strict: true }) }
    : null;
};

const getPullRequestState = async (ctx, repoId, prNumber) => {
  const status = await getPullRequestStatus(ctx, repoId, prNumber);
  return status?.state ?? null;
};

// CodeCommit has no draft pull requests. Marking ready (draft=false) is a
// no-op that returns the current status. Asking for a draft is refused: the
// caller relies on it to keep the PR unmergeable, and returning an open PR as
// if that had worked would silently drop the safeguard.
const setPullRequestDraft = async (ctx, repoId, prNumber, draft) => {
  if (draft) {
    throw new ProviderError(409, 'CodeCommit pull requests cannot be marked as draft', {
      capability: 'draftPullRequests',
      code: 'DRAFT_UNSUPPORTED',
    });
  }
  return getPullRequestStatus(ctx, repoId, prNumber);
};

// UpdatePullRequestStatus documents the only legal transitions as OPEN->OPEN,
// OPEN->CLOSED and CLOSED->CLOSED: closed is terminal, so reopening is not
// merely unimplemented but impossible.
const reopenPullRequest = async () => {
  throw new ProviderError(
    409,
    'CodeCommit pull requests cannot be reopened; open a new pull request',
    { capability: 'reopenPullRequest' },
  );
};

// ---------------------------------------------------------------------------
// PR comments
// ---------------------------------------------------------------------------

// GetCommentsForPullRequest groups comments by the revision pair and location
// they were left against, so `group` supplies the path/line a github review
// comment carries on the comment itself.
const mapComment = (comment, group) => {
  const filePath = group?.location?.filePath ?? null;
  const position = group?.location?.filePosition;
  return {
    id: comment.commentId,
    type: filePath ? 'review' : 'issue',
    body: comment.content ?? '',
    // CodeCommit identifies an author by IAM ARN and has no avatar concept.
    user: { login: comment.authorArn ?? '', avatarUrl: null },
    bot: false,
    system: false,
    path: filePath,
    line: position == null ? null : Number(position),
    createdAt: iso(comment.creationDate),
    updatedAt: iso(comment.lastModifiedDate),
    version: iso(comment.lastModifiedDate) ?? iso(comment.creationDate),
    inReplyTo: comment.inReplyTo ?? null,
  };
};

const COMMENT_PAGES = 20;
// GetCommentsForPullRequest caps maxResults at 500.
const COMMENT_PAGE_SIZE = 500;

// GetCommentsForPullRequest requires BOTH beforeCommitId and afterCommitId as
// soon as repositoryName is supplied, and a commit pair narrows the result to
// one revision (dropping comments made on earlier pushes). So the request names
// only the pull request, which already identifies the repository, and the
// returned groups are filtered on it defensively.
// https://docs.aws.amazon.com/codecommit/latest/APIReference/API_GetCommentsForPullRequest.html
const listPRComments = async (ctx, repoId, prNumber, { strict = false } = {}) => {
  const { repositoryName } = parseRepo(repoId);
  const client = clientFor(ctx, repoId);
  const comments = [];
  let nextToken;
  for (let page = 0; page < COMMENT_PAGES; page += 1) {
    const res = await callOr(
      client,
      new GetCommentsForPullRequestCommand({
        pullRequestId: String(prNumber),
        maxResults: COMMENT_PAGE_SIZE,
        nextToken,
      }),
      'GetCommentsForPullRequest',
      404,
      null,
    );
    if (!res) return [];
    for (const group of res.commentsForPullRequestData ?? []) {
      if (group.repositoryName && group.repositoryName !== repositoryName) continue;
      for (const comment of group.comments ?? []) {
        // A deleted comment keeps its id but loses its content; surfacing it as
        // empty feedback would be noise.
        if (comment?.deleted) continue;
        comments.push(mapComment(comment, group));
      }
    }
    nextToken = res.nextToken;
    if (!nextToken) break;
  }
  if (strict && nextToken) throw new ProviderError(502, 'PR comments exceed the inspection limit');
  return comments.toSorted(
    (a, b) => new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime(),
  );
};

// PostCommentForPullRequest REQUIRES the revision pair (beforeCommitId /
// afterCommitId), which only GetPullRequest can supply — hence two calls.
// `inReplyTo` routes to PostCommentReply instead, which threads onto an
// existing comment and needs no location.
const addPRComment = async (ctx, repoId, prNumber, { body, path, line, side, inReplyTo } = {}) => {
  const { repositoryName } = parseRepo(repoId);
  const client = clientFor(ctx, repoId);

  if (inReplyTo) {
    const reply = await call(
      client,
      new PostCommentReplyCommand({ inReplyTo, content: body }),
      'PostCommentReply',
    );
    const comment = reply.comment ?? {};
    return {
      id: comment.commentId ?? null,
      body: comment.content ?? body,
      user: { login: comment.authorArn ?? '', avatarUrl: null },
      url: null,
      createdAt: iso(comment.creationDate),
    };
  }

  const pr = await getPullRequestRaw(ctx, repoId, prNumber);
  if (!pr) throw new ProviderError(404, 'CodeCommit pull request not found');
  const target = prTarget(pr);
  const beforeCommitId = target.destinationCommit;
  const afterCommitId = target.sourceCommit;
  if (!beforeCommitId || !afterCommitId) {
    throw new ProviderError(400, 'Could not determine the pull request revision commits');
  }

  const res = await call(
    client,
    new PostCommentForPullRequestCommand({
      pullRequestId: String(prNumber),
      repositoryName,
      beforeCommitId,
      afterCommitId,
      content: body,
      // Omitting `location` posts a general (non-file) comment.
      ...(path && line
        ? {
            location: {
              filePath: path,
              filePosition: Number(line),
              relativeFileVersion: side === 'LEFT' ? 'BEFORE' : 'AFTER',
            },
          }
        : {}),
    }),
    'PostCommentForPullRequest',
  );
  const comment = res.comment ?? {};
  return {
    id: comment.commentId ?? null,
    body: comment.content ?? body,
    user: { login: comment.authorArn ?? '', avatarUrl: null },
    url: null,
    createdAt: iso(comment.creationDate),
  };
};

// ---------------------------------------------------------------------------
// Server-side merge
// ---------------------------------------------------------------------------

const DEFAULT_AUTHOR_NAME = 'Collaborative AI-DLC';
const defaultAuthorEmail = (accountId) => `aidlc-bot@${accountId || 'codecommit'}.invalid`;

// Merge a task branch into the sprint branch. Returns 'merged' | 'conflict' |
// { error }, like the other providers.
//
// Two CodeCommit specifics: the commit author cannot be discovered (no identity
// action), so it is configured on ctx or defaulted; and the branches API is not
// the pull-request API — MergeBranchesByThreeWay moves the ref but leaves any
// open PR OPEN, which matches the other providers' merge-a-branch semantics.
const mergeBranch = async (ctx, repoId, { base, head, message }) => {
  const { repositoryName, accountId } = parseRepo(repoId);
  const client = clientFor(ctx, repoId);
  const command = new MergeBranchesByThreeWayCommand({
    repositoryName,
    sourceCommitSpecifier: shortRef(head),
    destinationCommitSpecifier: shortRef(base),
    targetBranch: shortRef(base),
    commitMessage: message || `Merge ${head} into ${base} (auto)`,
    authorName: ctx?.committerName || DEFAULT_AUTHOR_NAME,
    email: ctx?.committerEmail || defaultAuthorEmail(accountId),
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await call(client, command, 'MergeBranchesByThreeWay');
      return 'merged';
    } catch (error) {
      const exception = error?.extra?.exception ?? error?.name ?? 'UnknownError';
      if (exception === 'ManualMergeRequiredException') return 'conflict';
      // Someone else moved the destination ref between read and write; one
      // retry is enough to distinguish a race from a persistent failure.
      if (exception === 'ConcurrentReferenceUpdateException' && attempt === 0) {
        logger.warn('Retrying CodeCommit merge after concurrent reference update', {
          repositoryName,
          base,
          head,
        });
        continue;
      }
      return { error: `CodeCommit MergeBranchesByThreeWay failed: ${exception}` };
    }
  }
  return { error: 'CodeCommit MergeBranchesByThreeWay failed: ConcurrentReferenceUpdateException' };
};

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

// Declared contract gaps, so a caller can branch BEFORE it calls a method that
// can only throw. CodeCommit has no webhook integration here; the existing
// scheduled watchdog polls pull-request state for reconciliation.
const capabilities = Object.freeze({
  issues: false,
  draftPullRequests: false,
  reopenPullRequest: false,
  checkStatuses: false,
  approvalRules: true,
  events: 'polling',
});

export {
  id,
  displayName,
  DEFAULT_AUTHOR_NAME,
  defaultAuthorEmail,
  gitHost,
  gitHostFor,
  apiBase,
  apiBaseFor,
  buildCloneUrl,
  splitOwnerRepo,
  pullRequestUrl,
  capabilities,
  mapRepo,
  listRepos,
  listReposProgressive,
  listBranches,
  getDefaultBranch,
  getRepositoryAccess,
  getTree,
  getFileContents,
  listIssues,
  getIssue,
  listIssueComments,
  addIssueComment,
  closeIssue,
  listPRComments,
  addPRComment,
  getUnmergedConstructionTaskBranches,
  cleanupConstructionTaskBranches,
  listBranchesWithPrefix,
  deleteBranch,
  getBranchHead,
  findPullRequest,
  listPullRequests,
  createPullRequest,
  compareBranches,
  getPullRequestState,
  getPullRequestStatus,
  getPullRequestReviewInput,
  setPullRequestDraft,
  reopenPullRequest,
  isCommitAncestor,
  mergeBranch,
  constructionBranchPrefix,
};
export default {
  id,
  displayName,
  DEFAULT_AUTHOR_NAME,
  defaultAuthorEmail,
  gitHost,
  gitHostFor,
  apiBase,
  apiBaseFor,
  buildCloneUrl,
  splitOwnerRepo,
  pullRequestUrl,
  capabilities,
  mapRepo,
  listRepos,
  listReposProgressive,
  listBranches,
  getDefaultBranch,
  getRepositoryAccess,
  getTree,
  getFileContents,
  listIssues,
  getIssue,
  listIssueComments,
  addIssueComment,
  closeIssue,
  listPRComments,
  addPRComment,
  getUnmergedConstructionTaskBranches,
  cleanupConstructionTaskBranches,
  listBranchesWithPrefix,
  deleteBranch,
  getBranchHead,
  findPullRequest,
  listPullRequests,
  createPullRequest,
  compareBranches,
  getPullRequestState,
  getPullRequestStatus,
  getPullRequestReviewInput,
  setPullRequestDraft,
  reopenPullRequest,
  isCommitAncestor,
  mergeBranch,
  constructionBranchPrefix,
};
