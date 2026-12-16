import { describe, it, expect, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@/test/query';
import { ProvenanceTree } from './ProvenanceTree';
import { focusWorkProduct } from './workProductsFocus';
import type { IntentArtifact, IntentDetail, IntentGraphNode } from '@/services/intents';
import type { IntentStageRow } from '@/contexts/IntentContext';

vi.mock('@/components/discussion/DiscussButton', () => ({
  DiscussButton: () => <button data-testid="discuss" />,
}));
vi.mock('@/components/intent/IntentGraphPopover', () => ({
  IntentGraphPopover: () => <span data-testid="graph-popover" />,
}));
vi.mock('@/components/intent/ArtifactHistoryDrawer', () => ({
  ArtifactHistoryDrawer: ({ artifact }: { artifact: IntentArtifact }) =>
    (artifact.versionCount ?? 0) > 0 ? (
      <button aria-label={`History for ${artifact.title || artifact.id}`} />
    ) : null,
}));

const LONG = `# Heading\n\n${'Long-form markdown body. '.repeat(40)}`;

const doc = (over: Partial<IntentArtifact> = {}): IntentArtifact => ({
  id: 'a1',
  artifactType: 'requirements',
  title: 'A doc',
  createdByExecutionId: 'i1',
  createdByStageInstanceId: 'si-a',
  createdAt: '2026-01-01T00:00:00Z',
  content: LONG,
  ...over,
});

const row = (over: Partial<IntentStageRow> = {}): IntentStageRow => ({
  stageId: 'design',
  phase: '01',
  state: 'SUCCEEDED',
  stageInstanceId: 'si-a',
  unitSlug: null,
  runtimeError: null,
  startedAt: null,
  completedAt: null,
  waitMs: 0,
  parkedAt: null,
  pendingHumanTaskId: null,
  attempt: 0,
  cli: null,
  resolvedModel: null,
  order: 1,
  planned: true,
  ...over,
});

const PHASE_NAMES: Record<string, string> = {
  '01': 'Inception',
  '02': 'Construction',
  '03': 'Operation',
};
const phaseNameOf = (path: string) =>
  PHASE_NAMES[path] ?? (path ? path.charAt(0).toUpperCase() + path.slice(1) : path);

const renderTree = (overrides: Partial<React.ComponentProps<typeof ProvenanceTree>> = {}) =>
  render(
    <ProvenanceTree
      detail={{ artifacts: overrides.detail?.artifacts ?? [] } as IntentDetail}
      stageRows={overrides.stageRows ?? []}
      phaseNameOf={overrides.phaseNameOf ?? phaseNameOf}
      getNeighbors={() => []}
      itemsByArtifact={new Map()}
      derivedItems={[]}
      codeItems={[]}
      unitBranchItems={[]}
      openArtifactPreview={() => {}}
      openItemPreview={() => {}}
      {...overrides}
    />,
  );

describe('ProvenanceTree — cross-phase stage collision (CHANGE 1)', () => {
  it.each([
    { documentOrder: 'oldest-first' as const, codeFirst: false },
    { documentOrder: 'newest-first' as const, codeFirst: true },
  ])('places Code according to $documentOrder ordering', ({ documentOrder, codeFirst }) => {
    renderTree({
      detail: {
        artifacts: [
          doc({
            id: 'construction-doc',
            title: 'Construction document',
            createdByStageInstanceId: 'si-construction',
          }),
        ],
      } as IntentDetail,
      stageRows: [
        row({
          stageId: 'code-generation',
          stageInstanceId: 'si-construction',
          phase: '02',
        }),
      ],
      codeItems: [
        {
          repo: 'acme/api',
          provider: 'github',
          branch: 'aidlc/i1',
          baseBranch: 'main',
          branchUrl: 'https://github.com/acme/api/tree/aidlc/i1',
          prUrl: 'https://github.com/acme/api/pull/7',
          prNumber: '7',
        },
      ],
      documentOrder,
    });

    const code = document.getElementById('provenance-code')!;
    const construction = document.getElementById('provenance-phase-02')!;
    const first = codeFirst ? code : construction;
    const second = codeFirst ? construction : code;
    expect(first.compareDocumentPosition(second)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('two docs with the same stageId in different phases render under their own phases', async () => {
    const artifacts = [
      doc({ id: 'd1', title: 'Doc Phase1', createdByStageInstanceId: 'si-1' }),
      doc({ id: 'd2', title: 'Doc Phase2', createdByStageInstanceId: 'si-2' }),
    ];
    const stageRows = [
      row({ stageId: 'design', stageInstanceId: 'si-1', phase: '01', order: 1 }),
      row({ stageId: 'design', stageInstanceId: 'si-2', phase: '02', order: 2 }),
    ];

    renderTree({
      detail: { artifacts } as IntentDetail,
      stageRows,
    });

    expect(screen.getByText('Construction')).toBeInTheDocument();
    expect(screen.getByText('Inception')).toBeInTheDocument();

    const inceptionPhase = document.getElementById('provenance-phase-01');
    const constructionPhase = document.getElementById('provenance-phase-02');
    expect(inceptionPhase).not.toBeNull();
    expect(constructionPhase).not.toBeNull();

    // Each phase owns exactly its own stage node — under the pre-fix flat
    // lookup, phase 02's doc was filed into phase 01's 'design' node and
    // phase 02 rendered empty.
    expect(
      inceptionPhase!.querySelector('[id="provenance-stage-01/design/__common__"]'),
    ).not.toBeNull();
    expect(
      constructionPhase!.querySelector('[id="provenance-stage-02/design/__common__"]'),
    ).not.toBeNull();
    expect(
      inceptionPhase!.querySelector('[id="provenance-stage-02/design/__common__"]'),
    ).toBeNull();
  });
});

describe('ProvenanceTree — phase ordering', () => {
  it('orders multi-digit phase paths in workflow order, independent of locale collation', () => {
    const artifacts = [
      doc({ id: 'd1', title: 'Doc 01', createdByStageInstanceId: 'si-1' }),
      doc({ id: 'd2', title: 'Doc 02', createdByStageInstanceId: 'si-2' }),
      doc({ id: 'd3', title: 'Doc 10', createdByStageInstanceId: 'si-3' }),
    ];
    const stageRows = [
      row({ stageId: 'a', stageInstanceId: 'si-1', phase: '01', order: 1 }),
      row({ stageId: 'b', stageInstanceId: 'si-2', phase: '02', order: 1 }),
      row({ stageId: 'c', stageInstanceId: 'si-3', phase: '10', order: 1 }),
    ];

    renderTree({
      detail: { artifacts } as IntentDetail,
      stageRows,
      phaseNameOf: (path: string) => `Phase ${path}`,
    });

    const phaseIds = screen
      .getAllByRole('treeitem')
      .map((el) => el.id)
      .filter((id) => id.startsWith('provenance-phase-'));
    expect(phaseIds).toEqual(['provenance-phase-01', 'provenance-phase-02', 'provenance-phase-10']);
  });
});

describe('ProvenanceTree — document ordering', () => {
  const artifacts = [
    doc({ id: 'older', title: 'Older document', createdAt: '2026-01-01T10:00:00Z' }),
    doc({ id: 'newer', title: 'Newer document', createdAt: '2026-01-01T11:00:00Z' }),
  ];

  it('defaults to document production order within a stage', () => {
    renderTree({ detail: { artifacts } as IntentDetail, stageRows: [row()] });

    expect(
      screen
        .getByText('Older document')
        .compareDocumentPosition(screen.getByText('Newer document')),
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('reverses documents within a stage', () => {
    renderTree({
      detail: { artifacts } as IntentDetail,
      stageRows: [row()],
      documentOrder: 'newest-first',
    });

    expect(
      screen
        .getByText('Newer document')
        .compareDocumentPosition(screen.getByText('Older document')),
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('reverses phases and stages together', () => {
    const reversedArtifacts = [
      doc({
        id: 'inception-first',
        title: 'Inception first',
        createdByStageInstanceId: 'si-inception-first',
        createdAt: '2026-01-01T10:00:00Z',
      }),
      doc({
        id: 'inception-last',
        title: 'Inception last',
        createdByStageInstanceId: 'si-inception-last',
        createdAt: '2026-01-01T11:00:00Z',
      }),
      doc({
        id: 'operation',
        title: 'Operation document',
        createdByStageInstanceId: 'si-operation',
        createdAt: '2026-01-01T12:00:00Z',
      }),
    ];
    renderTree({
      detail: { artifacts: reversedArtifacts } as IntentDetail,
      stageRows: [
        row({
          stageId: 'research',
          stageInstanceId: 'si-inception-first',
          phase: '01',
          order: 1,
        }),
        row({
          stageId: 'requirements-analysis',
          stageInstanceId: 'si-inception-last',
          phase: '01',
          order: 2,
        }),
        row({ stageId: 'operate', stageInstanceId: 'si-operation', phase: '03', order: 1 }),
      ],
      documentOrder: 'newest-first',
    });

    expect(
      screen.getByText('Operation').compareDocumentPosition(screen.getByText('Inception')),
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(
      screen
        .getByRole('button', { name: /^Requirements Analysis/ })
        .compareDocumentPosition(screen.getByRole('button', { name: /^Research/ })),
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });
});

describe('ProvenanceTree — grouping and ordering edge cases', () => {
  it.each(['oldest-first', 'newest-first'] as const)(
    'keeps Other last and unit ties deterministic with %s ordering',
    (documentOrder) => {
      const artifacts = [
        doc({ id: 'unknown', title: 'Unknown document', createdByStageInstanceId: null }),
        doc({ id: 'b', title: 'Backend document', createdByStageInstanceId: 'si-b' }),
        doc({ id: 'a', title: 'API document', createdByStageInstanceId: 'si-a' }),
        doc({ id: 'common', title: 'Common document', createdByStageInstanceId: 'si-common' }),
        doc({ id: 'lost', title: 'Missing stage document', createdByStageInstanceId: 'gone' }),
      ];
      renderTree({
        documentOrder,
        detail: {
          artifacts: documentOrder === 'newest-first' ? artifacts.toReversed() : artifacts,
        } as IntentDetail,
        stageRows: [
          row({ stageInstanceId: 'si-b', phase: '02', unitSlug: 'backend' }),
          row({ stageInstanceId: 'si-a', phase: '02', unitSlug: 'api' }),
          row({ stageInstanceId: 'si-common', phase: '02' }),
          row({ stageInstanceId: null, phase: '03' }),
        ],
      });

      const ids = screen.getAllByRole('treeitem').map((element) => element.id);
      expect(ids.filter((id) => id.startsWith('provenance-phase-'))).toEqual([
        'provenance-phase-02',
        'provenance-phase-__other__',
      ]);
      const lanes = ['__common__', 'api', 'backend'];
      if (documentOrder === 'newest-first') lanes.reverse();
      expect(ids.filter((id) => id.startsWith('provenance-stage-02/'))).toEqual(
        lanes.map((lane) => `provenance-stage-02/design/${lane}`),
      );
      const general = screen.getByRole('button', { name: /^General/ });
      if (general.getAttribute('aria-expanded') !== 'true') fireEvent.click(general);
      expect(screen.getByText('Unknown document')).toBeInTheDocument();
      expect(screen.getByText('Missing stage document')).toBeInTheDocument();
    },
  );

  it('keeps an unnamed workflow phase separate from unassigned documents', () => {
    renderTree({
      detail: {
        artifacts: [
          doc({ id: 'known', title: 'Known stage document' }),
          doc({ id: 'unknown', title: 'Unassigned document', createdByStageInstanceId: null }),
        ],
      } as IntentDetail,
      stageRows: [row()],
      phaseNameOf: () => '',
    });
    const phaseIds = screen
      .getAllByRole('treeitem')
      .map((element) => element.id)
      .filter((id) => id.startsWith('provenance-phase-'));
    expect(phaseIds).toEqual(['provenance-phase-01', 'provenance-phase-__other__']);
    expect(screen.getAllByRole('button', { name: /^Other/ })).toHaveLength(2);
  });

  it('keeps the same unit in different sections separate', () => {
    renderTree({
      detail: {
        artifacts: [
          doc({ id: 's1', title: 'First section', createdByStageInstanceId: 'si-1' }),
          doc({ id: 's2', title: 'Second section', createdByStageInstanceId: 'si-2' }),
        ],
      } as IntentDetail,
      stageRows: [
        row({ stageInstanceId: 'si-1', phase: '02', unitSlug: 'api', sectionIndex: 1 }),
        row({ stageInstanceId: 'si-2', phase: '02', unitSlug: 'api', sectionIndex: 2 }),
      ],
    });

    for (const [section, title] of [
      [1, 'First section'],
      [2, 'Second section'],
    ] as const) {
      const stage = document.getElementById(`provenance-stage-02/design/s${section}:api`)!;
      const button = stage.querySelector('button')!;
      if (button.getAttribute('aria-expanded') !== 'true') fireEvent.click(button);
      expect(stage).toHaveTextContent(title);
      expect(stage.querySelectorAll('[id^="artifact-"]')).toHaveLength(1);
    }
  });

  it('opens the newest stage even when its first document has no timestamp', () => {
    renderTree({
      detail: {
        artifacts: [
          doc({ id: 'undated', title: 'Undated document', createdAt: null }),
          doc({ id: 'newest', title: 'Newest document', createdAt: '2026-02-01T00:00:00Z' }),
          doc({ id: 'older', title: 'Older document', createdAt: '2026-01-01T00:00:00Z' }),
          doc({ id: 'invalid', title: 'Invalid date', createdAt: 'unknown' }),
          doc({
            id: 'other-stage',
            title: 'Other stage document',
            createdByStageInstanceId: 'si-b',
            createdAt: '2026-01-15T00:00:00Z',
          }),
        ],
      } as IntentDetail,
      stageRows: [row(), row({ stageId: 'build', stageInstanceId: 'si-b', order: 2 })],
    });
    expect(screen.getByText('Newest document')).toBeInTheDocument();
    expect(screen.getByText('Undated document')).toBeInTheDocument();
    expect(screen.queryByText('Other stage document')).not.toBeInTheDocument();
  });
});

describe('ProvenanceTree — item type legend', () => {
  it('lists each present derived-item type once, and hides with a single type', () => {
    const stageRows = [row({ stageId: 'design', stageInstanceId: 'si-a', phase: '01', order: 1 })];
    const artifacts = [doc({ id: 'd1', title: 'Doc A' })];
    const items = (types: string[]): IntentGraphNode[] =>
      types.map((type, i) => ({
        id: `item-${i}`,
        type,
        label: `Item ${i}`,
        graphLayer: 'derived',
        artifactId: 'd1',
      }));

    const { unmount } = renderTree({
      detail: { artifacts } as IntentDetail,
      stageRows,
      derivedItems: items(['Requirement', 'Story', 'Requirement']),
    });

    expect(screen.getByText('Requirement')).toBeInTheDocument();
    expect(screen.getByText('Story')).toBeInTheDocument();
    unmount();

    renderTree({
      detail: { artifacts } as IntentDetail,
      stageRows,
      derivedItems: items(['Requirement']),
    });
    expect(screen.queryByText('Requirement')).not.toBeInTheDocument();
  });
});

describe('ProvenanceTree — document rows', () => {
  it('show no derived-item count; the chevron still opens the items', () => {
    const items: IntentGraphNode[] = ['One', 'Two'].map((label) => ({
      id: `item-${label}`,
      type: 'Requirement',
      label: `Requirement ${label}`,
      graphLayer: 'derived',
      artifactId: 'd1',
    }));
    renderTree({
      detail: { artifacts: [doc({ id: 'd1', title: 'Doc A' })] } as IntentDetail,
      stageRows: [row()],
      itemsByArtifact: new Map([['d1', items]]),
      derivedItems: items,
    });

    const docRow = document.getElementById('artifact-d1')!;
    expect(docRow).toHaveTextContent(/^Doc A$/);
    expect(
      screen.queryByRole('button', { name: /derived from this document/ }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Expand items for Doc A' }));
    expect(screen.getByText('Requirement One')).toBeInTheDocument();
    expect(screen.getByText('Requirement Two')).toBeInTheDocument();
  });
});

describe('ProvenanceTree — focus navigation', () => {
  const artifactId = 'sectioned-artifact';
  const contentKey = 'sectioned-logical-key';
  const item: IntentGraphNode = {
    id: 'sectioned-item',
    type: 'Requirement',
    label: 'Sectioned requirement',
    graphLayer: 'derived',
    artifactId,
  };

  const renderSectionedTree = () => {
    renderTree({
      detail: {
        artifacts: [
          doc({
            id: artifactId,
            contentKey,
            title: 'Sectioned design',
            createdByStageInstanceId: 'si-sectioned',
          }),
        ],
      } as IntentDetail,
      stageRows: [
        row({
          stageInstanceId: 'si-sectioned',
          unitSlug: 'auth',
          sectionIndex: 1,
        }),
      ],
      itemsByArtifact: new Map([[artifactId, [item]]]),
      derivedItems: [item],
    });

    const stage = document.getElementById('provenance-stage-01/design/s1:auth')!;
    const trigger = stage.querySelector('button')!;
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Sectioned design')).not.toBeInTheDocument();
    return trigger;
  };

  it('re-expands a collapsed sectioned unit stage when focusing its artifact', () => {
    const trigger = renderSectionedTree();

    act(() => focusWorkProduct({ kind: 'artifact', id: artifactId }));

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Sectioned design')).toBeInTheDocument();
  });

  it('re-expands a collapsed sectioned unit stage when focusing its derived item', () => {
    const trigger = renderSectionedTree();

    act(() => focusWorkProduct({ kind: 'item', id: item.id }));

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(item.label)).toBeInTheDocument();
  });

  // The anchor of a collapsed stage is not in the document when the focus
  // arrives, so the scroll retries. A retry that fired after the test file had
  // ended found no `document` and failed the whole run.
  it('stops looking for the anchor once the tree has unmounted', () => {
    vi.useFakeTimers();
    try {
      const anchorId = `artifact-${contentKey}`;
      const lookups = vi.spyOn(document, 'getElementById');
      const lookupsOfAnchor = () => lookups.mock.calls.filter(([id]) => id === anchorId).length;
      renderSectionedTree();

      act(() => focusWorkProduct({ kind: 'artifact', id: artifactId }));
      expect(lookupsOfAnchor()).toBe(1);

      cleanup();
      vi.advanceTimersByTime(2000);

      expect(lookupsOfAnchor()).toBe(1);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('opens each same-id document using its own logical address', () => {
    const openArtifactPreview = vi.fn();
    renderTree({
      detail: {
        artifacts: [
          doc({ title: 'Alpha document', contentKey: 'alpha-key' }),
          doc({ title: 'Beta document', contentKey: 'beta-key' }),
        ],
      } as IntentDetail,
      stageRows: [row()],
      openArtifactPreview,
    });
    fireEvent.click(screen.getByText('Alpha document'));
    expect(openArtifactPreview).toHaveBeenLastCalledWith('alpha-key');
    fireEvent.click(screen.getByText('Beta document'));
    expect(openArtifactPreview).toHaveBeenLastCalledWith('beta-key');
  });
});

describe('ProvenanceTree — artifact history', () => {
  it('shows history on versioned documents in the work-products tree', () => {
    const artifacts = [
      doc({ id: 'versioned', title: 'Versioned doc', versionCount: 2 }),
      doc({ id: 'current-only', title: 'Current doc', versionCount: 0 }),
    ];

    renderTree({
      detail: { artifacts } as IntentDetail,
      stageRows: [row()],
    });

    expect(screen.getByRole('button', { name: 'History for Versioned doc' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'History for Current doc' })).toBeNull();
  });
});

describe('ProvenanceTree — unit-lane split (CHANGE 2)', () => {
  it('two units running the same stageId produce two stage nodes each with its own badge', () => {
    const artifacts = [
      doc({ id: 'be-doc', title: 'Backend Doc', createdByStageInstanceId: 'si-be' }),
      doc({ id: 'fe-doc', title: 'Frontend Doc', createdByStageInstanceId: 'si-fe' }),
    ];
    const stageRows = [
      row({
        stageId: 'code-generation',
        stageInstanceId: 'si-be',
        phase: '02',
        order: 3,
        unitSlug: 'backend',
      }),
      row({
        stageId: 'code-generation',
        stageInstanceId: 'si-fe',
        phase: '02',
        order: 3,
        unitSlug: 'frontend',
      }),
    ];

    renderTree({
      detail: { artifacts } as IntentDetail,
      stageRows,
    });

    const badges = screen.getAllByText(/^(Backend|Frontend)$/);
    expect(badges).toHaveLength(2);
    expect(badges.map((b) => b.textContent).toSorted()).toEqual(['Backend', 'Frontend']);

    const stageLabels = screen.getAllByText('Code Generation');
    expect(stageLabels).toHaveLength(2);
  });

  it('places each unit branch between its code generation plan and code summary', () => {
    const artifacts = [
      doc({
        id: 'plan',
        artifactType: 'code-generation-plan',
        title: 'Code generation plan',
        createdByStageInstanceId: 'si-auth',
        createdAt: '2026-01-01T10:00:00Z',
      }),
      doc({
        id: 'summary',
        artifactType: 'code-summary',
        title: 'Code summary',
        createdByStageInstanceId: 'si-auth',
        createdAt: '2026-01-01T11:00:00Z',
      }),
    ];
    renderTree({
      detail: { artifacts } as IntentDetail,
      stageRows: [
        row({
          stageId: 'code-generation',
          stageInstanceId: 'si-auth',
          phase: '02',
          order: 3,
          unitSlug: 'auth',
          sectionIndex: 1,
        }),
      ],
      unitBranchItems: [
        {
          sectionIndex: 1,
          unitSlug: 'auth',
          branch: 'aidlc/i1--s1-unit-auth',
          targets: [
            {
              repo: 'acme/api',
              provider: 'github',
              url: 'https://github.com/acme/api/tree/aidlc/i1--s1-unit-auth',
              prUrl: 'https://github.com/acme/api/pull/12',
              prNumber: 12,
            },
            {
              repo: 'acme/web',
              provider: 'gitlab',
              url: 'https://gitlab.com/acme/web/-/tree/aidlc/i1--s1-unit-auth',
              prUrl: null,
              prNumber: null,
            },
          ],
        },
      ],
    });

    const planRow = screen.getByText('Code generation plan');
    const branchRows = screen.getAllByRole('link', { name: 'aidlc/i1--s1-unit-auth' });
    const branchRow = branchRows[0];
    const summaryRow = screen.getByText('Code summary');
    expect(branchRows).toHaveLength(2);
    expect(
      screen.getByTestId('unit-branch-1-auth').querySelectorAll('.lucide-git-branch'),
    ).toHaveLength(2);
    expect(planRow.compareDocumentPosition(branchRow)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(branchRow.compareDocumentPosition(summaryRow)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(branchRow).toHaveAttribute('target', '_blank');
    expect(branchRow).toHaveAttribute('title', 'acme/api · aidlc/i1--s1-unit-auth');
    const unitPrLink = screen.getByRole('link', { name: 'PR #12 for acme/api' });
    expect(unitPrLink).toHaveAttribute('href', 'https://github.com/acme/api/pull/12');
    expect(unitPrLink).toHaveTextContent('PR #12');
    expect(unitPrLink.querySelector('[aria-label="GitHub"]')).not.toBeNull();
    expect(screen.queryByText('Branch')).not.toBeInTheDocument();
    expect(screen.queryByText('acme/api')).not.toBeInTheDocument();
    expect(screen.queryByText('acme/web')).not.toBeInTheDocument();
  });

  it('shows plain branch text instead of a broken link when its URL is unavailable', () => {
    renderTree({
      detail: {
        artifacts: [
          doc({
            artifactType: 'code-summary',
            title: 'Code summary',
            createdByStageInstanceId: 'si-auth',
          }),
        ],
      } as IntentDetail,
      stageRows: [
        row({
          stageId: 'code-generation',
          stageInstanceId: 'si-auth',
          phase: '02',
          unitSlug: 'auth',
          sectionIndex: 1,
        }),
      ],
      unitBranchItems: [
        {
          sectionIndex: 1,
          unitSlug: 'auth',
          branch: 'aidlc/i1--s1-unit-auth',
          targets: [
            {
              repo: 'acme/api',
              provider: 'github',
              url: null,
              prUrl: null,
              prNumber: null,
            },
          ],
        },
      ],
    });

    expect(screen.getByText('aidlc/i1--s1-unit-auth')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'aidlc/i1--s1-unit-auth' })).not.toBeInTheDocument();
  });

  it('omits the unit branch row when no branch was recorded', () => {
    renderTree({
      detail: {
        artifacts: [
          doc({
            artifactType: 'code-summary',
            title: 'Code summary',
            createdByStageInstanceId: 'si-auth',
          }),
        ],
      } as IntentDetail,
      stageRows: [
        row({
          stageId: 'code-generation',
          stageInstanceId: 'si-auth',
          phase: '02',
          unitSlug: 'auth',
          sectionIndex: 1,
        }),
      ],
      unitBranchItems: [
        {
          sectionIndex: 1,
          unitSlug: 'auth',
          branch: null,
          targets: [],
        },
      ],
    });

    expect(screen.queryByTestId('unit-branch-1-auth')).not.toBeInTheDocument();
  });

  it('shows the provider icon next to the final intent PR link', () => {
    renderTree({
      codeItems: [
        {
          repo: 'acme/api',
          provider: 'bitbucket',
          branch: 'aidlc/i1',
          baseBranch: 'main',
          branchUrl: 'https://bitbucket.org/acme/api/src/aidlc/i1',
          prUrl: 'https://bitbucket.org/acme/api/pull-requests/4',
          prNumber: '4',
        },
      ],
    });

    fireEvent.click(screen.getByText('Code'));
    const intentPrLink = screen.getByRole('link', { name: 'PR #4 for acme/api' });
    expect(intentPrLink).toHaveAttribute('href', 'https://bitbucket.org/acme/api/pull-requests/4');
    expect(intentPrLink).toHaveTextContent('PR #4');
    expect(intentPrLink.querySelector('[aria-label="Bitbucket"]')).not.toBeNull();
  });

  it('each unit stage node contains only its own docs', () => {
    const artifacts = [
      doc({
        id: 'be-doc',
        title: 'Backend Doc',
        createdByStageInstanceId: 'si-be',
        createdAt: '2026-01-01T10:00:00Z',
      }),
      doc({
        id: 'fe-doc',
        title: 'Frontend Doc',
        createdByStageInstanceId: 'si-fe',
        createdAt: '2026-01-01T11:00:00Z',
      }),
    ];
    const stageRows = [
      row({
        stageId: 'code-generation',
        stageInstanceId: 'si-be',
        phase: '02',
        order: 3,
        unitSlug: 'backend',
      }),
      row({
        stageId: 'code-generation',
        stageInstanceId: 'si-fe',
        phase: '02',
        order: 3,
        unitSlug: 'frontend',
      }),
    ];

    renderTree({
      detail: { artifacts } as IntentDetail,
      stageRows,
    });

    const backendStage = document.getElementById('provenance-stage-02/code-generation/backend');
    const frontendStage = document.getElementById('provenance-stage-02/code-generation/frontend');
    expect(backendStage).not.toBeNull();
    expect(frontendStage).not.toBeNull();
    // The newest document's lane is the one open by default.
    expect(frontendStage!.textContent).toContain('Frontend Doc');
    expect(frontendStage!.textContent).not.toContain('Backend Doc');
    fireEvent.click(backendStage!.querySelector('button')!);
    expect(backendStage!.textContent).toContain('Backend Doc');
    expect(backendStage!.textContent).not.toContain('Frontend Doc');
  });
});

describe('ProvenanceTree — a tree with levels and progressive disclosure', () => {
  const twoStages = () => ({
    artifacts: [
      doc({
        id: 'early',
        title: 'Market research',
        createdByStageInstanceId: 'si-research',
        createdAt: '2026-01-01T10:00:00Z',
      }),
      doc({
        id: 'early-2',
        title: 'Competitive analysis',
        createdByStageInstanceId: 'si-research',
        createdAt: '2026-01-01T10:30:00Z',
      }),
      doc({
        id: 'late',
        title: 'Business logic model',
        createdByStageInstanceId: 'si-design',
        createdAt: '2026-01-02T10:00:00Z',
      }),
    ],
    stageRows: [
      row({ stageId: 'research', stageInstanceId: 'si-research', phase: '01', order: 1 }),
      row({ stageId: 'functional-design', stageInstanceId: 'si-design', phase: '02', order: 2 }),
    ],
  });

  // The old tree — a chevron per level, stages indented under their
  // phase, documents under their stage — not phases as headings with the
  // stages aligned on them.
  it('renders phases and stages as nested branches with chevrons', () => {
    const { artifacts, stageRows } = twoStages();
    renderTree({ detail: { artifacts } as IntentDetail, stageRows });

    expect(screen.getByRole('tree', { name: 'Work products' })).toBeInTheDocument();
    const inception = screen.getByRole('button', { name: /^Inception/ });
    expect(inception).toHaveAttribute('aria-expanded', 'true');
    expect(inception.querySelector('.lucide-chevron-down')).not.toBeNull();
    expect(screen.queryByRole('heading', { name: /Inception/ })).not.toBeInTheDocument();

    // The stage is inside its phase's group, one level in.
    const phase = document.getElementById('provenance-phase-01')!;
    const stage = document.getElementById('provenance-stage-01/research/__common__')!;
    expect(phase.querySelector('[role="group"]')).toContainElement(stage);
    expect(stage).toHaveAttribute('role', 'treeitem');
    expect(stage.parentElement).toHaveClass('pl-5');
    expect(stage.querySelector('button .lucide-chevron-right')).not.toBeNull();
  });

  it('folds a phase with everything under it and says what it holds', () => {
    const { artifacts, stageRows } = twoStages();
    renderTree({ detail: { artifacts } as IntentDetail, stageRows });

    const inception = screen.getByRole('button', { name: /^Inception/ });
    expect(inception).not.toHaveTextContent('2 documents');
    fireEvent.click(inception);
    expect(inception).toHaveAttribute('aria-expanded', 'false');
    expect(inception).toHaveTextContent('2 documents');
    expect(screen.queryByRole('button', { name: /^Research/ })).not.toBeInTheDocument();
    // The other phase is untouched.
    expect(screen.getByText('Business logic model')).toBeInTheDocument();
  });

  it('opens only the stage holding the newest document; closed stages are not mounted', () => {
    const { artifacts, stageRows } = twoStages();
    renderTree({ detail: { artifacts } as IntentDetail, stageRows });

    const open = screen.getByRole('button', { name: /^Functional Design/ });
    expect(open).toHaveAttribute('aria-expanded', 'true');
    // An open branch shows its documents; only a folded one says how many.
    expect(open).not.toHaveTextContent(/document/);
    expect(screen.getByText('Business logic model')).toBeInTheDocument();
    const folded = screen.getByRole('button', { name: /^Research/ });
    expect(folded).toHaveAttribute('aria-expanded', 'false');
    expect(folded).toHaveTextContent('2 documents');
    expect(screen.queryByText('Market research')).not.toBeInTheDocument();
  });

  it('prefers the stage that is running or waiting over the newest document', () => {
    const { artifacts, stageRows } = twoStages();
    renderTree({
      detail: { artifacts } as IntentDetail,
      stageRows: [
        { ...stageRows[0], state: 'WAITING_FOR_HUMAN' },
        { ...stageRows[1], state: 'SUCCEEDED' },
      ],
    });

    expect(screen.getByRole('button', { name: /^Research/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.getByRole('button', { name: /^Functional Design/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('shows no date beside a document or a stage', () => {
    const { artifacts, stageRows } = twoStages();
    const { container } = renderTree({
      detail: { artifacts } as IntentDetail,
      stageRows,
    });

    fireEvent.click(screen.getByRole('button', { name: /^Research/ }));
    expect(screen.getByText('Market research')).toBeInTheDocument();
    expect(container.querySelectorAll('time')).toHaveLength(0);
    expect(container).not.toHaveTextContent(/\bago\b/);
  });

  it('a text filter finds documents in closed stages and opens them, hiding the rest', () => {
    const { artifacts, stageRows } = twoStages();
    renderTree({ detail: { artifacts } as IntentDetail, stageRows, filter: 'competitive' });

    expect(screen.getByRole('button', { name: /^Research/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.getByText('Competitive analysis')).toBeInTheDocument();
    expect(screen.queryByText('Market research')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Functional Design/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Construction/ })).not.toBeInTheDocument();
  });

  it('a filter with no match says so instead of showing an empty tree', () => {
    const { artifacts, stageRows } = twoStages();
    renderTree({ detail: { artifacts } as IntentDetail, stageRows, filter: 'zzz-nothing' });

    expect(screen.getByText(/No documents match/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Research/ })).not.toBeInTheDocument();
  });

  it('never uses the artifact id as a label when the title is missing', () => {
    renderTree({
      detail: {
        artifacts: [doc({ id: 'f3a9c1d2-uuid', title: null, artifactType: 'requirements' })],
      } as IntentDetail,
      stageRows: [row()],
    });

    expect(screen.getByRole('button', { name: 'Requirements' })).toBeInTheDocument();
    expect(screen.queryByText(/f3a9c1d2/)).not.toBeInTheDocument();
  });

  it('shows the unit as a readable name rather than its slug', () => {
    renderTree({
      detail: {
        artifacts: [doc({ id: 'u', title: 'Code summary', createdByStageInstanceId: 'si-u' })],
      } as IntentDetail,
      stageRows: [
        row({
          stageId: 'code-generation',
          stageInstanceId: 'si-u',
          phase: '02',
          unitSlug: 'cart-badge-template',
        }),
      ],
    });

    expect(screen.getByText('Cart Badge Template')).toBeInTheDocument();
    expect(screen.queryByText('cart-badge-template')).not.toBeInTheDocument();
  });
});
