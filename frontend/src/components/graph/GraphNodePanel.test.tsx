import { createRef } from 'react';
import { fireEvent, render, screen, within } from '@/test/query';
import { describe, expect, it, vi } from 'vitest';
import type { GraphEdge } from '@/services/sprintGraph';
import type { LayoutNode } from './graphTypes';
import { renderWikiLinks, GraphNodePanel } from './GraphNodePanel';

const rule: LayoutNode = {
  id: 'rule-id',
  type: 'LearningRule',
  label: 'Nutrition Planner: wellness-only',
  x: 0,
  y: 0,
  vx: 0,
  vy: 0,
  layer: 'project-learnings',
  pairing: 'feedforward-only',
  createdByIntentId: 'intent-uuid',
  contentPreview: 'Always present nutrition assessments as general wellness guidance.',
  contentLength: '1106',
};

const intent: LayoutNode = {
  id: 'intent-id',
  type: 'Intent',
  label: 'Add task list functionality to project',
  x: 0,
  y: 0,
  vx: 0,
  vy: 0,
};

const source: LayoutNode = {
  id: 'source-id',
  type: 'Intent',
  label: 'Set project guardrails',
  x: 0,
  y: 0,
  vx: 0,
  vy: 0,
};

const architecture: LayoutNode = {
  id: 'art-1',
  type: 'Artifact',
  label: 'Architecture — Retail Store Sample Application',
  x: 0,
  y: 0,
  vx: 0,
  vy: 0,
  artifactType: 'architecture',
  createdByStageInstanceId: 'si-a6909fa6bfe3fee9',
  createdAt: '2026-08-04T10:00:00Z',
  contentPreview:
    '# Architecture\n\n## System Overview\n\nThe Retail Store is a polyglot microservices application composed of 5 services.',
  contentLength: 5230,
};

const edges: GraphEdge[] = [
  { source: 'rule-id', target: 'intent-id', label: 'INFORMS' },
  { source: 'source-id', target: 'rule-id', label: 'CREATED' },
];

const nodeMap = new Map([
  [rule.id, rule],
  [intent.id, intent],
  [source.id, source],
  [architecture.id, architecture],
]);

function renderPanel(node: LayoutNode, panelEdges = edges) {
  const onSelectNode = vi.fn();
  render(
    <GraphNodePanel
      selectedNodeData={node}
      edges={panelEdges}
      nodeMap={nodeMap}
      selectedNode={node.id}
      onSelectNode={onSelectNode}
      headingRef={createRef<HTMLHeadingElement>()}
    />,
  );
  return { onSelectNode };
}

describe('GraphNodePanel', () => {
  it('leads with useful learning content and keeps technical fields available on demand', () => {
    renderPanel(rule);

    expect(
      screen.getByRole('heading', { name: 'Nutrition Planner: wellness-only' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Always present nutrition assessments as general wellness guidance/),
    ).toBeInTheDocument();
    expect(screen.queryByText('0 incoming')).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /leads to: informs: add task list functionality/i }),
    ).toBeVisible();
    expect(
      screen.getByRole('button', { name: /comes from: created: set project guardrails/i }),
    ).toBeVisible();

    const disclosure = screen.getByRole('button', { name: 'Technical details' });
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('intent-uuid')).not.toBeInTheDocument();
    fireEvent.click(disclosure);
    expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('intent-uuid')).toBeInTheDocument();
    expect(screen.getByText('1106')).toBeInTheDocument();
    expect(document.querySelector('details')).toBeNull();

    const relationships = screen.getByRole('heading', { name: 'Relations' });
    expect(
      Boolean(relationships.compareDocumentPosition(disclosure) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(screen.getByRole('region', { name: 'Learning Rule details' })).toHaveClass(
      'bottom-0',
      'max-h-[72%]',
    );
  });

  it('presents a document as type, title and rendered excerpt', () => {
    renderPanel(architecture, [{ source: intent.id, target: architecture.id, label: 'CONTAINS' }]);

    const region = screen.getByRole('region', { name: 'Artifact details' });
    expect(within(region).getByText('Artifact')).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Architecture — Retail Store Sample Application' }),
    ).toBeInTheDocument();

    const excerpt = screen.getByRole('region', { name: 'Excerpt' });
    expect(within(excerpt).getByRole('heading', { name: 'System Overview' })).toBeInTheDocument();
    expect(within(excerpt).queryByText(/^# Architecture/)).not.toBeInTheDocument();

    expect(screen.queryByText('si-a6909fa6bfe3fee9')).not.toBeInTheDocument();
    expect(screen.queryByText('5230')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Technical details' }));
    expect(screen.getByText('si-a6909fa6bfe3fee9')).toBeInTheDocument();
    expect(screen.getByText('5230')).toBeInTheDocument();
  });

  it('keeps a hub readable and lets the user reach the remaining relationships', () => {
    const others = Array.from({ length: 8 }, (_, index) => ({
      ...source,
      id: `s-${index}`,
      label: `Related ${index}`,
    }));
    const onSelectNode = vi.fn();
    render(
      <GraphNodePanel
        selectedNodeData={rule}
        selectedNode={rule.id}
        edges={others.map((other) => ({ source: rule.id, target: other.id, label: 'CONTAINS' }))}
        nodeMap={new Map(others.map((node) => [node.id, node]))}
        headingRef={createRef()}
        onSelectNode={onSelectNode}
      />,
    );
    expect(screen.queryByText('Related 7')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show 3 more relations' }));
    fireEvent.click(screen.getByText('Related 7'));
    expect(onSelectNode).toHaveBeenCalledWith('s-7');
  });

  it('selects a related node and exposes an accessible close control', () => {
    const { onSelectNode } = renderPanel(rule);

    fireEvent.click(
      screen.getByRole('button', { name: /leads to: informs: add task list functionality/i }),
    );
    expect(onSelectNode).toHaveBeenCalledWith(intent.id);

    fireEvent.click(screen.getByRole('button', { name: 'Close node details' }));
    expect(onSelectNode).toHaveBeenCalledWith(null);
  });

  it('labels and navigates a relationship coming into the selected node', () => {
    const { onSelectNode } = renderPanel(rule);

    fireEvent.click(
      screen.getByRole('button', { name: /comes from: created: set project guardrails/i }),
    );
    expect(onSelectNode).toHaveBeenCalledWith(source.id);
  });

  it('keeps long raw content readable on demand without repeating it in technical details', () => {
    const fullContent = 'Original learning rule. '.repeat(30);
    const node = { ...rule, content: fullContent, contentPreview: 'A shorter preview.' };
    renderPanel(node, []);

    expect(screen.queryByText('A shorter preview.')).not.toBeInTheDocument();
    const excerpt = screen.getByRole('region', { name: 'Excerpt' });
    expect(excerpt).toHaveTextContent(/^Original learning rule\./);
    expect(excerpt.textContent?.length).toBeLessThan(fullContent.length);

    const showFull = screen.getByRole('button', { name: 'Show full text' });
    expect(showFull).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(showFull);
    expect(screen.getByText(fullContent.trim())).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Technical details' }));
    expect(screen.queryByText('A shorter preview.')).not.toBeInTheDocument();
    expect(document.querySelector('details')).toBeNull();
  });

  it('never renders text below the 11 px floor', () => {
    renderPanel(architecture, [{ source: intent.id, target: architecture.id, label: 'CONTAINS' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Technical details' }));
    const html = document.body.innerHTML;
    expect(html).not.toMatch(/text-\[(?:[0-9]|10)px\]/);
  });

  it('renders wiki-links in the excerpt as readable text and keeps the eyebrow in sentence case', () => {
    const checklist = {
      ...architecture,
      id: 'art-a11y',
      label: 'Accessibility Compliance Checklist — Cart Badge',
      contentPreview:
        '## Context\n\nThis checklist verifies WCAG 2.1 AA compliance per [[requirements]] req-badge-accessibility, [[stories|user stories]] story-badge-a11y, and [[design/wireframes]] annotations.',
    };
    renderPanel(checklist, []);

    const excerpt = screen.getByRole('region', { name: 'Excerpt' });
    expect(excerpt.textContent).not.toMatch(/\[\[|\]\]/);
    expect(excerpt).toHaveTextContent(/per requirements req-badge-accessibility/);
    expect(excerpt).toHaveTextContent(/user stories story-badge-a11y/);
    expect(excerpt).toHaveTextContent(/and wireframes annotations/);
    expect(excerpt).toHaveClass('line-clamp-6');

    const region = screen.getByRole('region', { name: 'Artifact details' });
    const eyebrow = within(region).getByText('Artifact');
    expect(eyebrow.closest('[class*="uppercase"]')).toBeNull();
  });

  // A server-side preview cut in the middle of a wiki-link left
  // "[[team…" in the DOM, hidden only by the line clamp.
  it('keeps raw wiki-link markup out of the DOM even when the preview is cut mid-link', () => {
    const decisions = {
      ...architecture,
      id: 'art-dec',
      label: 'Architecture Decisions',
      contentPreview:
        '# Architecture Decisions\n\nIt applies them within the context of the existing [[architecture]], [[component-inventory]], [[stories]], and [[team…',
    };
    renderPanel(decisions, []);

    const excerpt = screen.getByRole('region', { name: 'Excerpt' });
    expect(excerpt.innerHTML).not.toMatch(/\[\[|\]\]/);
    expect(excerpt).toHaveTextContent(
      /existing architecture, component-inventory, stories, and team…/,
    );
  });

  const record = (fields: Record<string, unknown>) =>
    ({ id: 'record', label: 'Record', x: 0, y: 0, vx: 0, vy: 0, ...fields }) as LayoutNode;

  it.each<[string, Record<string, unknown>, string[]]>([
    [
      'a requirement',
      {
        type: 'Requirement',
        description: 'Save a card',
        acceptance_criteria: 'Given a saved card',
      },
      ['Description', 'Save a card', 'Acceptance criteria', 'Given a saved card'],
    ],
    [
      'a story of one point',
      { type: 'UserStory', story_points: '1', description: 'As a shopper' },
      ['Estimate', '1 point', 'As a shopper'],
    ],
    ['a story of several points', { type: 'UserStory', story_points: 5 }, ['5 points']],
    [
      'a task',
      { type: 'Task', status: 'IN_PROGRESS', dependencies: '["a","b"]', description: 'Wire it' },
      ['In Progress', '2 tasks must complete first', 'Wire it'],
    ],
    [
      'a task that waits for one other',
      { type: 'Task', status: 'todo', dependencies: '["a"]' },
      ['Todo', '1 task must complete first'],
    ],
    [
      'a code file',
      {
        type: 'CodeFile',
        file_path: 'src/cards.ts',
        summary: 'Stores cards',
        repository: 'org/shop',
        unit_slug: 'checkout-api',
        file_kind: 'source',
      },
      ['Stores cards', 'src/cards.ts', 'org/shop', 'Checkout API', 'Source'],
    ],
    [
      'a review',
      {
        type: 'Review',
        status: 'APPROVED',
        comments: 'Fine',
        blind_review: 'No findings',
        full_review: 'Meets the story',
      },
      ['Approved', 'Fine', 'Technical review', 'No findings', 'Business review', 'Meets the story'],
    ],
    [
      'a pull request',
      {
        type: 'PullRequest',
        pr_url: 'https://example.com/pull/12',
        pr_number: 12,
        branch: 'feat/cards',
        base_branch: 'main',
        unit_slug: 'checkout-api',
        section_index: 2,
        provider: 'github',
        state: 'OPEN',
      },
      ['Open pull request #12', 'Checkout API · section 2', 'github · Open', 'feat/cards', 'main'],
    ],
    [
      'a pull request without a link',
      { type: 'UnitPullRequest', pr_number: '7', source_branch: 'feat/list', target_branch: 'dev' },
      ['#7', 'feat/list', 'dev'],
    ],
    [
      'a record of any other type',
      { type: 'Decision', outcome: 'accepted', slug: 'not-shown' },
      ['Outcome', 'accepted'],
    ],
  ])('shows what %s has to say', (_name, fields, texts) => {
    renderPanel(record(fields), []);
    for (const text of texts) expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByText('No details available yet')).not.toBeInTheDocument();
    expect(screen.queryByText('not-shown')).not.toBeInTheDocument();
  });

  it.each([
    'Artifact',
    'Requirement',
    'UserStory',
    'Task',
    'CodeFile',
    'Review',
    'Question',
    'PullRequest',
    'Decision',
  ])('says so when a %s has nothing to show yet', (type) => {
    renderPanel(record({ type }), []);
    expect(screen.getByText('No details available yet')).toBeInTheDocument();
  });

  it('renders a dangling aliased wiki-link by its alias', () => {
    expect(renderWikiLinks('see [[docs/plan.md|the plan')).toBe('see the plan');
    expect(renderWikiLinks('see [[docs/plan.md')).toBe('see plan');
    expect(renderWikiLinks('kept [[a]] and [[b|B]] intact')).toBe('kept a and B intact');
    expect(renderWikiLinks('no link here')).toBe('no link here');
  });
});
