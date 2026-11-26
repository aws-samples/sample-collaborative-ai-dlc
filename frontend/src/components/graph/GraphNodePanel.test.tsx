import { createRef } from 'react';
import { fireEvent, render, screen, within } from '@/test/query';
import { describe, expect, it, vi } from 'vitest';
import type { GraphEdge } from '@/services/sprintGraph';
import type { LayoutNode } from './graphTypes';
import { renderWikiLinks, GraphNodePanel } from './GraphNodePanel';
import { GraphPageProvider, type GraphNodeActions } from './GraphPageContext';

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

function renderPanel(node: LayoutNode, actions?: GraphNodeActions, panelEdges = edges) {
  const onSelectNode = vi.fn();
  const ui = (
    <GraphNodePanel
      selectedNodeData={node}
      edges={panelEdges}
      nodeMap={nodeMap}
      selectedNode={node.id}
      onSelectNode={onSelectNode}
      headingRef={createRef<HTMLHeadingElement>()}
    />
  );
  render(
    actions ? <GraphPageProvider value={{ nodeActions: actions }}>{ui}</GraphPageProvider> : ui,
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

  it('presents a document as type, title, actions, rendered excerpt and provenance', () => {
    const openDocument = vi.fn();
    const discuss = vi.fn();
    renderPanel(
      architecture,
      {
        openDocuments: (node) => [{ label: null, open: () => openDocument(node) }],
        discuss: (node) => () => discuss(node),
        producedBy: () => ({ stage: 'Reverse engineering', at: '2026-08-04T10:00:00Z' }),
      },
      [{ source: intent.id, target: architecture.id, label: 'CONTAINS' }],
    );

    const region = screen.getByRole('region', { name: 'Artifact details' });
    expect(within(region).getByText('Artifact')).toBeInTheDocument();
    const heading = screen.getByRole('heading', {
      name: 'Architecture — Retail Store Sample Application',
    });
    const open = screen.getByRole('button', { name: 'Open document' });
    const discussButton = screen.getByRole('button', { name: 'Discuss' });
    expect(Boolean(heading.compareDocumentPosition(open) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
      true,
    );

    fireEvent.click(open);
    expect(openDocument).toHaveBeenCalledWith(architecture);
    fireEvent.click(discussButton);
    expect(discuss).toHaveBeenCalledWith(architecture);

    const excerpt = screen.getByRole('region', { name: 'Excerpt' });
    expect(within(excerpt).getByRole('heading', { name: 'System Overview' })).toBeInTheDocument();
    expect(within(excerpt).queryByText(/^# Architecture/)).not.toBeInTheDocument();

    expect(screen.getByText(/Produced by Reverse engineering/)).toBeInTheDocument();
    expect(screen.queryByText('si-a6909fa6bfe3fee9')).not.toBeInTheDocument();
    expect(screen.queryByText('5230')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Technical details' }));
    expect(screen.getByText('si-a6909fa6bfe3fee9')).toBeInTheDocument();
    expect(screen.getByText('5230')).toBeInTheDocument();
  });

  it('omits document actions when the page provides none', () => {
    renderPanel(architecture);
    expect(screen.queryByRole('button', { name: 'Open document' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Discuss' })).not.toBeInTheDocument();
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
    renderPanel(node, undefined, []);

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
    renderPanel(architecture, undefined, [
      { source: intent.id, target: architecture.id, label: 'CONTAINS' },
    ]);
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
    renderPanel(checklist, undefined, []);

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
    renderPanel(decisions, undefined, []);

    const excerpt = screen.getByRole('region', { name: 'Excerpt' });
    expect(excerpt.innerHTML).not.toMatch(/\[\[|\]\]/);
    expect(excerpt).toHaveTextContent(
      /existing architecture, component-inventory, stories, and team…/,
    );
  });

  it('renders a dangling aliased wiki-link by its alias', () => {
    expect(renderWikiLinks('see [[docs/plan.md|the plan')).toBe('see the plan');
    expect(renderWikiLinks('see [[docs/plan.md')).toBe('see plan');
    expect(renderWikiLinks('kept [[a]] and [[b|B]] intact')).toBe('kept a and B intact');
    expect(renderWikiLinks('no link here')).toBe('no link here');
  });
});
