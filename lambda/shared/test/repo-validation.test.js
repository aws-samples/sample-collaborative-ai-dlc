import { describe, expect, it } from 'vitest';

import {
  assertUniqueCheckoutPaths,
  findCheckoutPathCollision,
  isValidRepoPath,
  repoCheckoutPath,
} from '../repo-validation.js';

const ARN = 'arn:aws:codecommit:eu-west-1:123456789012:my-service';

describe('repoCheckoutPath', () => {
  it('keeps the whole CodeCommit identity under a provider namespace', () => {
    expect(repoCheckoutPath(ARN)).toBe('codecommit/aws/eu-west-1/123456789012/my-service');
    expect(repoCheckoutPath('arn:aws-cn:codecommit:cn-north-1:123456789012:svc.api')).toBe(
      'codecommit/aws-cn/cn-north-1/123456789012/svc.api',
    );
  });
  it('isolates the same subgroup path on public and private GitLab instances', () => {
    const repo = 'group/sub/repo';
    const privateRepo = `gitlab:git.example.org:8443/${repo}`;
    expect(repoCheckoutPath(privateRepo)).toBe(`gitlab/git.example.org_8443/${repo}`);
    expect(isValidRepoPath(privateRepo)).toBe(true);
    expect(
      findCheckoutPathCollision([repo, privateRepo, `gitlab:git.example.org/${repo}`]),
    ).toBeNull();
    expect(isValidRepoPath('gitlab:git.example.org/group/../repo')).toBe(false);
    expect(isValidRepoPath('gitlab:git.example.org:99999/group/repo')).toBe(false);
  });
  it('leaves path ids untouched', () => {
    expect(repoCheckoutPath('octo/hello')).toBe('octo/hello');
    expect(repoCheckoutPath('group/sub/project')).toBe('group/sub/project');
    expect(repoCheckoutPath(null)).toBeNull();
  });
  it('gives same-name repositories in different regions different directories', () => {
    const west1 = 'arn:aws:codecommit:eu-west-1:123456789012:app';
    const west2 = 'arn:aws:codecommit:eu-west-2:123456789012:app';
    expect(repoCheckoutPath(west1)).not.toBe(repoCheckoutPath(west2));
    expect(findCheckoutPathCollision([west1, west2])).toBeNull();
  });
});

describe('checkout path collisions', () => {
  it('detects distinct repositories that share or nest a directory', () => {
    expect(findCheckoutPathCollision(['codecommit/aws', ARN])).toEqual({
      first: 'codecommit/aws',
      second: ARN,
    });
    expect(findCheckoutPathCollision(['team/app', 'team/app/sub'])).toEqual({
      first: 'team/app',
      second: 'team/app/sub',
    });
    expect(findCheckoutPathCollision(['octo/hello', 'octo/world', ARN])).toBeNull();
  });
  it('does not treat the same repository listed twice as a collision', () => {
    expect(findCheckoutPathCollision([ARN, ARN])).toBeNull();
  });
  it('detects a parent directory listed after the repository nested in it', () => {
    expect(findCheckoutPathCollision(['team/app/sub', 'octo/hello', 'team/app'])).toEqual({
      first: 'team/app/sub',
      second: 'team/app',
    });
  });
  it('reports the earliest colliding repository when several collide with one url', () => {
    expect(
      findCheckoutPathCollision(['team/app/sub/deep', 'team/app/sub', 'octo/hello', 'team/app']),
    ).toEqual({ first: 'team/app/sub/deep', second: 'team/app/sub' });
    expect(findCheckoutPathCollision(['team/app/x', 'team/app/y', 'team/app'])).toEqual({
      first: 'team/app/x',
      second: 'team/app',
    });
    expect(findCheckoutPathCollision(['team/app', 'team/app', 'team/app/sub'])).toEqual({
      first: 'team/app',
      second: 'team/app/sub',
    });
  });
  it('does not treat a shared name prefix without a separator as nesting', () => {
    expect(findCheckoutPathCollision(['team/app', 'team/app-web', 'team/apps/x'])).toBeNull();
  });
  it('matches a pairwise comparison of every earlier repository', () => {
    // Reference: compare each url with every earlier one, in order.
    const pairwise = (urls) => {
      const seen = [];
      for (const url of urls) {
        const rel = repoCheckoutPath(url);
        if (typeof rel !== 'string') continue;
        for (const prior of seen) {
          if (prior.url === url) continue;
          const nested = rel.startsWith(`${prior.rel}/`) || prior.rel.startsWith(`${rel}/`);
          if (prior.rel === rel || nested) return { first: prior.url, second: url };
        }
        seen.push({ url, rel });
      }
      return null;
    };
    // Small deterministic generator so the batches are reproducible.
    let state = 7;
    const next = (n) => {
      state = (state * 1103515245 + 12345) % 2147483648;
      // The low bits of this generator repeat quickly; use the high ones.
      return Math.floor(state / 65536) % n;
    };
    const segments = ['a', 'b', 'a-b', 'codecommit', 'aws'];
    let collisions = 0;
    for (let round = 0; round < 500; round += 1) {
      const urls = Array.from({ length: 1 + next(6) }, () => {
        if (next(8) === 0) return ARN;
        return Array.from({ length: 1 + next(3) }, () => segments[next(segments.length)]).join('/');
      });
      const expected = pairwise(urls);
      if (expected) collisions += 1;
      expect(findCheckoutPathCollision(urls), urls.join(' ')).toEqual(expected);
    }
    // Guard against a generator that stops producing colliding batches.
    expect(collisions).toBeGreaterThan(100);
  });
  it('throws a typed error for a colliding batch', () => {
    expect(() => assertUniqueCheckoutPaths(['codecommit/aws/eu-west-1', ARN])).toThrow(
      expect.objectContaining({ code: 'REPOSITORY_PATH_COLLISION' }),
    );
    expect(() => assertUniqueCheckoutPaths(['octo/hello', ARN])).not.toThrow();
  });
});

describe('isValidRepoPath', () => {
  it('accepts owner/repo paths as before', () => {
    expect(isValidRepoPath('octo/hello')).toBe(true);
    expect(isValidRepoPath('group/sub/project')).toBe(true);
    expect(isValidRepoPath('just-a-name')).toBe(false);
    expect(isValidRepoPath('a/../b')).toBe(false);
    expect(isValidRepoPath('a/./b')).toBe(false);
  });
  it('accepts a CodeCommit repository ARN', () => {
    expect(isValidRepoPath(ARN)).toBe(true);
  });
  it('rejects ARN look-alikes that are not a CodeCommit repository', () => {
    for (const bad of [
      'arn:aws:codecommit:eu-west-1:123456789012:', // empty name
      'arn:aws:codecommit:eu-west-1:12345:name', // short account
      'arn:aws:codecommit:europe:123456789012:name', // not a region
      'arn:aws:s3:::bucket', // other service
      'arn:aws:iam::123456789012:role/x', // other service
      'arn:aws:codecommit:eu-west-1:123456789012:name/with/slash',
      'arn:aws:codecommit:eu-west-1:123456789012:name;rm', // shell char
      'arn:aws:codecommit:eu-west-1:123456789012:..', // traversal
    ]) {
      expect(isValidRepoPath(bad)).toBe(false);
    }
  });
});
