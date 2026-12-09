import { describe, expect, it } from 'vitest';
import {
  gitBranchWebUrl,
  isGitProvider,
  isOAuthGitProvider,
  parseCodeCommitRepo,
  repoDisplayName,
  repoWebUrl,
  trackerIdForGitProvider,
} from './gitProvider';

const ARN = 'arn:aws:codecommit:eu-west-1:123456789012:widgets';

describe('provider classification', () => {
  it('knows the providers and which ones are OAuth-connected', () => {
    expect(isGitProvider('codecommit')).toBe(true);
    expect(isGitProvider('svn')).toBe(false);
    expect(isOAuthGitProvider('github')).toBe(true);
    expect(isOAuthGitProvider('codecommit')).toBe(false);
    expect(isOAuthGitProvider('')).toBe(false);
  });
  it('maps code-host-only providers to no tracker', () => {
    expect(trackerIdForGitProvider('github')).toBe('github-issues');
    expect(trackerIdForGitProvider('codecommit')).toBeNull();
  });
});

describe('CodeCommit repository ids', () => {
  it('parses an ARN and renders a readable name', () => {
    expect(parseCodeCommitRepo(ARN)).toEqual({
      arn: ARN,
      partition: 'aws',
      region: 'eu-west-1',
      accountId: '123456789012',
      name: 'widgets',
    });
    expect(parseCodeCommitRepo('owner/repo')).toBeNull();
    expect(repoDisplayName('codecommit', ARN)).toBe('widgets (eu-west-1)');
    expect(repoDisplayName('github', 'owner/repo')).toBe('owner/repo');
  });
});

describe('repoWebUrl', () => {
  it('keeps the SaaS URLs unchanged, branch encoded segment by segment', () => {
    expect(repoWebUrl('github', 'owner/repo')).toBe('https://github.com/owner/repo');
    expect(repoWebUrl('github', 'owner/repo', { branch: 'feat/x y' })).toBe(
      'https://github.com/owner/repo/tree/feat/x%20y',
    );
    expect(repoWebUrl('gitlab', 'owner/repo', { branch: 'feat/x' })).toBe(
      'https://gitlab.com/owner/repo/-/tree/feat/x',
    );
    expect(repoWebUrl('bitbucket', 'ws/slug', { branch: 'main' })).toBe(
      'https://bitbucket.org/ws/slug/src/main',
    );
  });
  it('links to the Azure Repos homepage when no branch or path is requested', () => {
    expect(repoWebUrl('azure-devops', 'azure-devops:example/My%20Team/App%20One')).toBe(
      'https://dev.azure.com/example/My%20Team/_git/App%20One',
    );
  });
  it('returns null when the Azure Repos ID is missing the repository name', () => {
    expect(repoWebUrl('azure-devops', 'azure-devops:example/My%20Team')).toBeNull();
  });
  it('displays Azure Repos names and encodes branch and file links', () => {
    const id = 'azure-devops:example/My%20Team/App%20One';
    expect(repoDisplayName('azure-devops', id)).toBe('example/My Team/App One');
    const url = new URL(
      repoWebUrl('azure-devops', id, { branch: 'feature/x', path: 'docs/A & B.md' })!,
    );
    expect(url.pathname).toBe('/example/My%20Team/_git/App%20One');
    expect(url.searchParams.get('version')).toBe('GBfeature/x');
    expect(url.searchParams.get('path')).toBe('/docs/A & B.md');
  });
  it('keeps nested GitLab links on the selected host', () => {
    const repo = 'gitlab:git.example.com/team/sub/repo';
    expect(repoWebUrl('gitlab', repo)).toBe('https://git.example.com/team/sub/repo');
    expect(gitBranchWebUrl('gitlab', repo, 'feature/new item')).toBe(
      'https://git.example.com/team/sub/repo/-/tree/feature/new%20item',
    );
  });
  it('keeps enterprise GitHub repository and branch links on their registered host and port', () => {
    const repo = 'github:git.example.com:8443/owner/repo';
    expect(repoDisplayName('github', repo)).toBe('git.example.com:8443/owner/repo');
    expect(repoWebUrl('github', repo)).toBe('https://git.example.com:8443/owner/repo');
    expect(gitBranchWebUrl('github', repo, 'feature/new item')).toBe(
      'https://git.example.com:8443/owner/repo/tree/feature/new%20item',
    );
  });
  it('points a CodeCommit ARN at the regional console', () => {
    expect(repoWebUrl('codecommit', ARN)).toBe(
      'https://eu-west-1.console.aws.amazon.com/codesuite/codecommit/repositories/widgets/browse?region=eu-west-1',
    );
    expect(repoWebUrl('codecommit', ARN, { branch: 'feat/x' })).toBe(
      'https://eu-west-1.console.aws.amazon.com/codesuite/codecommit/repositories/widgets/browse/refs/heads/feat/x/--/?region=eu-west-1',
    );
    expect(repoWebUrl('codecommit', 'arn:aws-cn:codecommit:cn-north-1:123456789012:w')).toBe(
      'https://cn-north-1.console.amazonaws.cn/codesuite/codecommit/repositories/w/browse?region=cn-north-1',
    );
    expect(repoWebUrl('codecommit', 'not-an-arn')).toBeNull();
  });
});
