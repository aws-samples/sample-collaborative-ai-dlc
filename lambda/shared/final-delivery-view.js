import { repoProvider } from './repo-provider.js';

export const isDeliveryRepositoryDone = (repo) => ['succeeded', 'no_change'].includes(repo.status);
export const deliveryStatus = (repositories) => {
  if (!repositories.length || repositories.every((repo) => repo.status === 'no_change'))
    return 'no_change';
  if (repositories.every(isDeliveryRepositoryDone)) return 'succeeded';
  if (repositories.some(isDeliveryRepositoryDone)) return 'partial';
  return 'failed';
};

export const deliveryView = (meta, delivery) => {
  if (!delivery)
    return {
      status: 'unknown',
      repositories: [],
      message: 'Couldn\u2019t confirm whether a pull request was opened.',
    };
  const expired =
    delivery.status === 'in_progress' && Date.parse(delivery.leaseUntil) <= Date.now();
  return {
    status: expired ? 'unknown' : delivery.status,
    message: expired
      ? 'The last attempt stopped responding. Check for an existing pull request.'
      : null,
    leaseUntil: delivery.leaseUntil,
    repositories: (delivery.repositories ?? []).map(
      ({
        repoId,
        provider,
        branch,
        baseBranch,
        status,
        reason,
        retryable,
        pr,
        prMatch,
        prState,
        conflictingPrUrls,
      }) => ({
        repoId,
        provider,
        branch,
        baseBranch,
        status,
        reason,
        retryable,
        ...(prState ? { prState } : {}),
        ...(conflictingPrUrls ? { conflictingPrUrls } : {}),
        pr: status === 'succeeded' || prMatch ? pr : undefined,
      }),
    ),
    updatedAt: delivery.updatedAt,
  };
};

export const currentDelivery = (records) =>
  (records.deliveries ?? []).find(
    (delivery) => delivery.orchestratorRunId === records.meta?.orchestratorRunId,
  ) ?? null;

export const deliveryPullRequestRows = (delivery) =>
  delivery.repositories
    .filter((repo) => repo.pr?.prUrl)
    .map((repo) => ({
      id: repo.pr.prUrl,
      repository: repo.repoId,
      prUrl: repo.pr.prUrl,
      prNumber: repo.pr.prNumber == null ? null : String(repo.pr.prNumber),
      branch: repo.pr.branch ?? repo.branch ?? null,
      baseBranch: repo.pr.baseBranch ?? repo.baseBranch ?? null,
      createdAt: repo.pr.createdAt ?? null,
    }));

export const deliveryTargets = (meta) => {
  if (!Array.isArray(meta.repos))
    throw Object.assign(new Error('This run has no saved repository list. Check its settings.'), {
      code: 'delivery_repositories_unknown',
      statusCode: 409,
    });
  return meta.repos.map((repo) => {
    const repoId = typeof repo === 'string' ? repo : repo.url;
    return {
      repoId,
      provider: repoProvider(repoId, meta.gitProvider, meta.repoProviders),
      branch: meta.branch,
      baseBranch: meta.baseBranches?.[repoId] ?? meta.baseBranch ?? null,
      status: 'pending',
    };
  });
};

export const usesLegacyPrRecords = ({ meta, deliveries }) =>
  meta?.status === 'SUCCEEDED' &&
  !meta.deliveryPolicyVersion &&
  !meta.rewindFromStageId &&
  !deliveries?.length;

// Old graph/tracker rows are not evidence of a later run's publication after rewind.
export const recordedPullRequests = (records, graphPrs = []) => {
  const { meta, trackerSync } = records;
  const current = currentDelivery(records);
  const legacy = !current && usesLegacyPrRecords(records);
  if (!current && (!legacy || !Array.isArray(meta.repos))) return null;
  const tracked = trackerSync?.pullRequests ?? [];
  const repositories = (current?.repositories ?? deliveryTargets(meta)).map((repo) => {
    const matches = tracked.filter((pr) => pr.repoId === repo.repoId && pr.branch === repo.branch);
    const graph = graphPrs.filter(
      (pr) => pr.repository === repo.repoId && pr.branch === repo.branch,
    );
    const candidates = [...matches, ...graph].filter((pr) => pr.prUrl && pr.prNumber != null);
    const urls = new Set(candidates.map((pr) => pr.prUrl));
    if (legacy && urls.size > 1)
      return {
        ...repo,
        status: 'uncertain',
        retryable: false,
        conflictingPrUrls: [...urls].toSorted(),
        reason:
          'Several pull requests were recorded for this branch. Check the requests in the repository.',
      };
    const pr = repo.pr ?? (legacy ? candidates[0] : null);
    if (!pr) return legacy ? { ...repo, status: 'unknown' } : repo;
    const trackedPr = matches.some((candidate) => candidate.prUrl === pr.prUrl);
    const merged = trackedPr && ['PR_MERGED', 'COMPLETED'].includes(trackerSync.state);
    const closed =
      trackedPr &&
      tracked.length === 1 &&
      trackerSync.lastError?.code === 'PR_CLOSED_WITHOUT_MERGE';
    return {
      ...repo,
      ...(legacy
        ? {
            status: 'succeeded',
            retryable: false,
            pr: {
              repoId: repo.repoId,
              provider: repo.provider,
              prUrl: pr.prUrl,
              prNumber: pr.prNumber,
              branch: pr.branch,
              baseBranch: pr.baseBranch ?? null,
            },
          }
        : {}),
      ...(merged || closed ? { prState: merged ? 'merged' : 'closed' } : {}),
    };
  });
  if (current) return { ...current, repositories };
  if (!repositories.some((repo) => isDeliveryRepositoryDone(repo) || repo.conflictingPrUrls))
    return null;
  return { repositories, status: deliveryStatus(repositories) };
};
