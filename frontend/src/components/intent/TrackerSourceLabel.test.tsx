import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TrackerSourceLabel } from './TrackerSourceLabel';

const { getIssue } = vi.hoisted(() => ({ getIssue: vi.fn() }));
vi.mock('@/services/trackers', () => ({ trackersService: { getIssue } }));

const source = {
  bindingId: 'boards',
  provider: 'azure-boards',
  instance: null,
  resourceType: 'issue',
  resourceId: '3',
  resourceUrl: null,
};

beforeEach(() => {
  getIssue.mockReset();
});

describe('TrackerSourceLabel', () => {
  it('shows the original issue title beside its provider-specific identifier', async () => {
    getIssue.mockResolvedValue({ entityType: 'Story', title: 'Build search' });
    render(
      <TrackerSourceLabel
        projectId="p1"
        source={{ ...source, provider: 'jira-cloud', resourceId: 'APP-42' }}
        includeTitle
      />,
    );
    expect(await screen.findByText('Story APP-42: Build search')).toBeInTheDocument();
  });

  it('uses the selected title without refetching the issue', () => {
    render(
      <TrackerSourceLabel
        projectId="p1"
        source={source}
        includeTitle
        selectedIssue={{
          bindingId: 'boards',
          resourceId: '3',
          entityType: 'Epic',
          title: 'Build search',
        }}
      />,
    );
    expect(screen.getByText('Epic #3: Build search')).toBeInTheDocument();
    expect(getIssue).not.toHaveBeenCalled();
  });
  it('retains the selected type when the wizard opens the saved draft', () => {
    render(
      <TrackerSourceLabel
        projectId="p1"
        source={source}
        selectedIssue={{
          bindingId: 'boards',
          resourceId: '3',
          entityType: 'Epic',
        }}
      />,
    );
    expect(screen.getByText('Epic #3')).toBeInTheDocument();
    expect(getIssue).not.toHaveBeenCalled();
  });

  it('loads the type when reopening a draft without selection metadata', async () => {
    getIssue.mockResolvedValue({ entityType: 'Task' });
    render(<TrackerSourceLabel projectId="p1" source={source} />);
    expect(await screen.findByText('Task #3')).toBeInTheDocument();
    expect(getIssue).toHaveBeenCalledExactlyOnceWith('p1', 'boards', '3');
  });

  it('keeps a readable fallback when the tracker is unavailable', async () => {
    getIssue.mockRejectedValue(new Error('Tracker disconnected'));
    await act(async () => {
      render(<TrackerSourceLabel projectId="p1" source={source} />);
    });
    expect(screen.getByText('Issue #3')).toBeInTheDocument();
  });

  it('does not refetch when the selected provider explicitly supplies no type', () => {
    render(
      <TrackerSourceLabel
        projectId="p1"
        source={{ ...source, provider: 'github-issues' }}
        selectedIssue={{
          bindingId: 'boards',
          resourceId: '3',
          entityType: null,
        }}
      />,
    );
    expect(screen.getByText('Issue #3')).toBeInTheDocument();
    expect(getIssue).not.toHaveBeenCalled();
  });

  it('ignores selection metadata and late results from another tracker binding', async () => {
    let finishOld!: (issue: { entityType: string }) => void;
    getIssue.mockReturnValueOnce(
      new Promise((resolve) => {
        finishOld = resolve;
      }),
    );
    const view = render(<TrackerSourceLabel projectId="p1" source={source} />);
    getIssue.mockResolvedValueOnce({ entityType: 'Task' });
    view.rerender(
      <TrackerSourceLabel
        projectId="p1"
        source={{ ...source, bindingId: 'other-boards' }}
        selectedIssue={{
          bindingId: 'boards',
          resourceId: '3',
          entityType: 'Epic',
        }}
      />,
    );
    await waitFor(() => expect(screen.getByText('Task #3')).toBeInTheDocument());
    await act(async () => finishOld({ entityType: 'Epic' }));
    expect(screen.getByText('Task #3')).toBeInTheDocument();
    expect(screen.queryByText('Epic #3')).not.toBeInTheDocument();
  });
});
