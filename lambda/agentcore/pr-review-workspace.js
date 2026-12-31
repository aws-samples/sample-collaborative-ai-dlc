import { mkdir } from 'node:fs/promises';
import { Logger } from '@aws-lambda-powertools/logger';
import { buildCloneUrl } from '../shared/git-providers.js';
import { runGitCommand } from './git-runner.js';
import { withGitCredential } from './git-auth.js';
import { trustGitDirectory } from './workspace.js';

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const logger = new Logger({
  persistentKeys: { component: 'agentcore', module: 'pr-review-workspace' },
});

// A fresh, complete repository with a detached HEAD. No branch creation,
// shallow-history fallback, publishing or reuse of an intent workspace.
export const checkoutPrReview = async (
  { row, scope, targetDir, deadlineAt },
  { runner = runGitCommand, credential = withGitCredential, now = Date.now, log = logger } = {},
) => {
  if (!SHA.test(row.headSha) || !SHA.test(row.baseSha)) throw new Error('Invalid review revisions');
  await mkdir(targetDir, { recursive: true });
  // Managed storage may report a different owner from the runtime user. Apply
  // the same exact-directory trust as intent checkouts, also for the review CLI.
  if (!(await trustGitDirectory({ targetDir, runner })))
    throw new Error('Review checkout directory could not be trusted');
  const git = async (args, env = {}, { allowMissing = false } = {}) => {
    const remaining = Date.parse(deadlineAt) - now();
    if (remaining <= 0) throw new Error('Review deadline exceeded');
    const result = await runner('git', args, {
      cwd: targetDir,
      captureOutput: true,
      env,
      timeoutMs: remaining,
    });
    if (result.code !== 0 && allowMissing && !result.timedOut) return null;
    if (result.code !== 0) {
      // Remote output can contain credentials or repository-authored text.
      // Record the operation and known failure signals, never the raw output.
      log.warn('PR review Git command failed', {
        operation: args[0],
        exitCode: result.code,
        timedOut: Boolean(result.timedOut),
        ownershipRejected: /dubious ownership/i.test(result.stderr ?? ''),
      });
      throw new Error(result.timedOut ? 'Review checkout timed out' : 'Review checkout failed');
    }
    return (result.stdout ?? '').trim();
  };
  await git(['init', ...(row.headSha.length === 64 ? ['--object-format=sha256'] : []), '.']);
  const { provider, repository } = row.pullRequest;
  const url = buildCloneUrl(provider, repository, '');
  await git(['remote', 'add', 'origin', url]);
  await credential(
    {
      executionId: row.executionId,
      projectId: row.projectId,
      provider,
      repository,
      directory: targetDir,
      requiredAccess: 'read',
      prReview: scope,
    },
    async ({ env }) => {
      // Fetch advertised history first: some providers refuse requests for a
      // commit by SHA even when that commit is in an advertised branch's past.
      await git(['fetch', '--no-tags', 'origin', '+refs/heads/*:refs/remotes/origin/*'], env);
      for (const sha of new Set([row.headSha, row.baseSha])) {
        if ((await git(['cat-file', '-e', `${sha}^{commit}`], {}, { allowMissing: true })) === null)
          await git(['fetch', '--no-tags', 'origin', sha], env);
      }
    },
  );
  await git(['checkout', '--detach', row.headSha]);
  const head = await git(['rev-parse', 'HEAD']);
  if (head !== row.headSha) throw new Error('Review checkout has a different head');
  const mergeBaseSha = await git(['merge-base', row.baseSha, row.headSha]);
  if (!SHA.test(mergeBaseSha)) throw new Error('Review merge base could not be resolved');
  return { headSha: head, baseSha: row.baseSha, mergeBaseSha };
};
