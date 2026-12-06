import { beforeEach, describe, expect, it, vi } from 'vitest';
import { trackersService, type TrackerIssue } from './trackers';
import { importTrackerIssue } from './trackerIssueImport';

vi.mock('./trackers', () => ({
  trackersService: { getIssue: vi.fn(), listComments: vi.fn() },
}));

const issue = {
  resourceId: '42',
  resourceType: 'issue',
  title: 'Add search',
  body: 'Find books',
} as TrackerIssue;

beforeEach(() => {
  vi.mocked(trackersService.getIssue)
    .mockReset()
    .mockResolvedValue({
      ...issue,
      body: 'Full requirements',
      entityType: 'Task',
    });
  vi.mocked(trackersService.listComments).mockReset().mockResolvedValue([]);
});

describe('importTrackerIssue', () => {
  it.each(['azure-boards', 'jira-cloud'])('loads the full %s description', async (provider) => {
    const result = await importTrackerIssue('p1', { id: 'b1', provider }, issue);
    expect(trackersService.getIssue).toHaveBeenCalledWith('p1', 'b1', '42');
    expect(result.issue.entityType).toBe('Task');
    expect(result.prompt).toBe('# Add search\n\nFull requirements');
  });

  it('uses the GitHub issue body and includes comments in the brief', async () => {
    vi.mocked(trackersService.listComments).mockResolvedValue([
      {
        id: 'c1',
        author: { handle: 'reviewer' },
        body: 'Include filters',
        createdAt: '2026-12-04T10:00:00Z',
        updatedAt: '2026-12-04T10:00:00Z',
      },
    ]);
    const result = await importTrackerIssue('p1', { id: 'b1', provider: 'github-issues' }, issue);
    expect(trackersService.getIssue).not.toHaveBeenCalled();
    expect(trackersService.listComments).toHaveBeenCalledWith('p1', 'b1', '42');
    expect(result.prompt).toBe(
      '# Add search\n\nFind books\n\n---\n\n## Discussion (1 comment)\n\n### @reviewer — 2026-12-04\n\nInclude filters',
    );
  });

  it('imports the issue even if comments cannot be read', async () => {
    vi.mocked(trackersService.listComments).mockRejectedValue(new Error('Comments unavailable'));
    const result = await importTrackerIssue('p1', { id: 'b1', provider: 'jira-cloud' }, issue);
    expect(result.prompt).toBe('# Add search\n\nFull requirements');
  });

  it.each(['azure-boards', 'jira-cloud'])(
    'keeps the available %s brief and warns when the full description cannot be fetched',
    async (provider) => {
      vi.mocked(trackersService.getIssue).mockRejectedValue(new Error('Issue unavailable'));
      const result = await importTrackerIssue('p1', { id: 'b1', provider }, issue);
      expect(result.issue).toEqual(issue);
      expect(result.prompt).toBe('# Add search\n\nFind books');
      expect(result.warning).toContain('Could not load the full issue description');
      expect(result.warning).toContain('select the issue again to retry');
    },
  );
});
