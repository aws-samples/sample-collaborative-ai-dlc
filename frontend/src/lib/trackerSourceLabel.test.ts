import { describe, expect, it } from 'vitest';
import { formatTrackerSourceLabel } from './trackerSourceLabel';

describe('formatTrackerSourceLabel', () => {
  it.each([
    ['github-issues', '51', null, 'Issue #51'],
    ['github', '51', null, 'Issue #51'],
    ['gitlab-issues', '42', 'task', 'Task #42'],
    ['gitlab', '42', 'issue', 'Issue #42'],
    ['bitbucket-issues', '3', null, 'Issue #3'],
    ['azure-boards', '3', 'Epic', 'Epic #3'],
    ['azure-boards', '42', 'Task', 'Task #42'],
    ['azure-boards', '8', 'Product Backlog Item', 'Product Backlog Item #8'],
    ['azure-boards', '8', null, 'Issue #8'],
    ['jira-cloud', 'TEAM-42', 'Task', 'Task TEAM-42'],
    ['jira-cloud', 'TEAM-42', null, 'TEAM-42'],
    ['gitlab-issues', '#42', ' task ', 'Task #42'],
  ])('formats %s item %s with type %s', (provider, resourceId, entityType, expected) => {
    expect(formatTrackerSourceLabel({ provider, resourceId, entityType })).toBe(expected);
  });
  it('uses numbered issue labels for GitHub and GitLab', () => {
    expect(formatTrackerSourceLabel({ provider: 'github-issues', resourceId: '2' })).toBe(
      'Issue #2',
    );
    expect(formatTrackerSourceLabel({ provider: 'gitlab-issues', resourceId: '3' })).toBe(
      'Issue #3',
    );
  });

  it('keeps Jira resource keys and uses the subtype when available', () => {
    expect(
      formatTrackerSourceLabel({
        provider: 'jira-cloud',
        resourceId: 'TAS-01',
      }),
    ).toBe('TAS-01');
    expect(
      formatTrackerSourceLabel({
        provider: 'jira-cloud',
        resourceId: 'TAS-01',
        entityType: 'Task',
      }),
    ).toBe('Task TAS-01');
  });
});
