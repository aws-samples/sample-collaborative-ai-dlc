// The connections of a space: what the source-control binding section and the
// AI-DLC source card both offer.

import { describe, expect, it } from 'vitest';
import type { ProjectRepo } from './projects';
import { sourceControlConnection, sourceControlConnections } from './sourceControl';

const repo = (url: string, provider?: string) => ({ url, provider }) as ProjectRepo;

describe('sourceControlConnections', () => {
  it('has one connection per provider and one per GitLab instance', () => {
    const connections = sourceControlConnections(
      [
        repo('acme/api', 'github'),
        repo('acme/web', 'github'),
        repo('group/app', 'gitlab'),
        repo('gitlab:git.example.com/group/app', 'gitlab'),
        repo('gitlab:git.example.com/group/lib', 'gitlab'),
        repo('gitlab:git.example.com:8443/group/lib', 'gitlab'),
      ],
      'github',
    );

    expect(connections).toEqual([
      { provider: 'github', instance: undefined, key: 'github' },
      { provider: 'gitlab', instance: undefined, key: 'gitlab' },
      { provider: 'gitlab', instance: 'git.example.com', key: 'gitlab:git.example.com' },
      { provider: 'gitlab', instance: 'git.example.com:8443', key: 'gitlab:git.example.com:8443' },
    ]);
  });

  it("uses the space's provider for a repository without one", () => {
    expect(sourceControlConnections([repo('ws/app')], 'bitbucket')).toEqual([
      { provider: 'bitbucket', instance: undefined, key: 'bitbucket' },
    ]);
  });

  it('has no connection for a space without repositories', () => {
    expect(sourceControlConnections(undefined, 'github')).toEqual([]);
    expect(sourceControlConnections([], 'github')).toEqual([]);
  });
});

describe('sourceControlConnection', () => {
  it('finds the connection of a repository id', () => {
    expect(sourceControlConnection('gitlab', 'gitlab:git.example.com/group/app').key).toBe(
      'gitlab:git.example.com',
    );
    // Only GitLab has instances.
    expect(sourceControlConnection('github', 'gitlab:git.example.com/group/app').key).toBe(
      'github',
    );
  });
});
