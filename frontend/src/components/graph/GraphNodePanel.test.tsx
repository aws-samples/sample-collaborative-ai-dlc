import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { GraphNodePanel } from './GraphNodePanel';
import type { LayoutNode } from './graphTypes';

const discussion: LayoutNode = {
  id: 'discussion',
  type: 'Discussion',
  label: 'Which region?',
  entityType: 'question',
  questionIndex: 1,
  status: 'open',
  anchorUnavailableReason: 'not-projected',
  x: 0,
  y: 0,
  vx: 0,
  vy: 0,
};
const view = (node: LayoutNode) =>
  render(
    <GraphNodePanel
      selectedNodeData={node}
      selectedNode={node.id}
      edges={[]}
      nodeMap={new Map([[node.id, node]])}
      onSelectNode={vi.fn()}
    />,
  );

it('labels recorded pull-request status as a snapshot rather than a live provider check', () => {
  view({
    ...discussion,
    type: 'PullRequest',
    label: 'Recorded request',
    pr_url: 'https://example.invalid/pull/7',
    pr_number: '7',
    repository: 'org/repo',
    recordedOnly: true,
  });
  expect(screen.getByRole('status')).toHaveTextContent('saved delivery evidence');
  expect(screen.getByRole('status')).toHaveTextContent('provider has not been checked');
  expect(screen.getByRole('link')).toHaveAttribute('href', 'https://example.invalid/pull/7');
});

it('explains recorded file provenance and references that no longer match current revisions', () => {
  view({
    ...discussion,
    type: 'CodeFile',
    label: 'src/app.ts',
    file_path: 'src/app.ts',
    recordedOnly: true,
    evidenceStale: true,
    unresolvedEvidenceCount: 1,
  });
  expect(screen.getByRole('status')).toHaveTextContent('recorded commit');
  expect(screen.getByRole('status')).toHaveTextContent('older revisions');
  expect(screen.getByRole('status')).toHaveTextContent('unresolved when recorded');
});

describe('discussion graph details', () => {
  it('retains the indexed topic and explains unprojected anchors without inventing answers', () => {
    view(discussion);
    expect(screen.getByText('Which region?')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('original topic is not present');
    expect(screen.queryByText('Awaiting answer')).not.toBeInTheDocument();
  });

  describe('stored decisions', () => {
    it.each(['answer', 'structured_answer'])(
      'renders the recorded %s wire shape without claiming it is pending',
      (field) => {
        view({
          ...discussion,
          type: 'Question',
          label: 'Recorded choice',
          status: 'answered',
          questions: JSON.stringify([
            { text: 'Which database?', options: [{ label: 'PostgreSQL' }] },
          ]),
          [field]: JSON.stringify({
            answers: [{ selectedOptions: [0], freeText: 'Keep transactions' }],
          }),
          answeredByName: 'Reviewer',
        });

        expect(screen.getByText('PostgreSQL')).toBeInTheDocument();
        expect(screen.getByText('Keep transactions')).toBeInTheDocument();
        expect(screen.getByText('Reviewer')).toBeInTheDocument();
        expect(screen.queryByText('Awaiting answer')).not.toBeInTheDocument();
      },
    );
    it('shows plain recorded answers and retired questions without an active-gate claim', () => {
      const rendered = view({
        ...discussion,
        type: 'Question',
        label: 'Recorded choice',
        status: 'answered',
        questions: JSON.stringify([{ text: 'Continue?' }]),
        answer: JSON.stringify('Approved in the source run'),
      });
      expect(screen.getByText('Approved in the source run')).toBeInTheDocument();
      expect(screen.queryByText('Awaiting answer')).not.toBeInTheDocument();
      rendered.unmount();
      view({
        ...discussion,
        type: 'Question',
        label: 'Retired choice',
        status: 'superseded',
        questions: JSON.stringify([{ text: 'Previous question' }]),
        answer: null,
      });
      expect(screen.getByText('Question retired')).toBeInTheDocument();
      expect(screen.queryByText('Awaiting answer')).not.toBeInTheDocument();
    });
  });
  it('distinguishes ambiguous artifact topics from available relationships', () => {
    const rendered = view({ ...discussion, anchorUnavailableReason: 'ambiguous-artifact' });
    expect(screen.getByRole('status')).toHaveTextContent('artifact reference is ambiguous');
    rendered.unmount();
    view({ ...discussion, anchorUnavailableReason: undefined });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
