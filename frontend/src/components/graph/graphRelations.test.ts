import { describe, expect, it } from 'vitest';
import type { GraphEdge } from '@/services/sprintGraph';
import { lineageOf, relationKind } from './graphRelations';

describe('relationKind', () => {
  it('separates membership, lineage and context', () => {
    for (const label of ['CONTAINS', 'HAS_ITEM', 'HAS_PR', 'HAS_UNIT_PR']) {
      expect(relationKind(label), label).toBe('structure');
    }
    for (const label of ['DERIVED_FROM', 'PRODUCES', 'CONSUMES', 'DEPENDS_ON', 'IMPLEMENTED_BY']) {
      expect(relationKind(label), label).toBe('flow');
    }
    for (const label of ['INFLUENCES', 'INFORMS', 'DISCUSSES', 'RELATES_TO', 'CITES']) {
      expect(relationKind(label), label).toBe('context');
    }
  });

  it('draws a relation it does not know as lineage', () => {
    expect(relationKind('SOMETHING_NEW')).toBe('flow');
  });
});

describe('lineageOf', () => {
  // requirements → stories → design → unit → code, in the directions the graph API returns.
  const edges: GraphEdge[] = [
    { source: 'intent', target: 'requirements', label: 'CONTAINS' },
    { source: 'intent', target: 'design', label: 'CONTAINS' },
    { source: 'stories', target: 'requirements', label: 'DERIVED_FROM' },
    { source: 'design', target: 'stories', label: 'CONSUMES' },
    { source: 'requirements', target: 'fr-1', label: 'HAS_ITEM' },
    { source: 'story-1', target: 'fr-1', label: 'COVERS' },
    { source: 'unit', target: 'design', label: 'DERIVED_FROM' },
    { source: 'unit', target: 'code', label: 'IMPLEMENTED_BY' },
    { source: 'unit', target: 'contract', label: 'EXPOSES' },
    { source: 'other-unit', target: 'contract', label: 'CONSUMES_CONTRACT' },
    { source: 'steering', target: 'design', label: 'INFLUENCES' },
    { source: 'design', target: 'notes', label: 'RELATES_TO' },
  ];

  it('walks back to what a record was made from and forward to what it led to', () => {
    const lineage = lineageOf('design', edges);
    expect([...lineage.upstream].toSorted()).toEqual(['requirements', 'steering', 'stories']);
    expect([...lineage.downstream].toSorted()).toEqual(['code', 'contract', 'other-unit', 'unit']);
  });

  it('reads each relation in the direction of time, whichever way it points', () => {
    // "story covers requirement": the requirement came first.
    expect(lineageOf('fr-1', edges).downstream).toEqual(new Set(['story-1']));
    // "unit exposes contract", "other unit consumes contract": provider, contract, consumer.
    expect(lineageOf('contract', edges).upstream).toEqual(
      new Set(['unit', 'design', 'stories', 'steering', 'requirements']),
    );
    expect(lineageOf('contract', edges).downstream).toEqual(new Set(['other-unit']));
  });

  it('does not follow membership of the intent or undirected relations', () => {
    const lineage = lineageOf('requirements', edges);
    expect(lineage.upstream.size).toBe(0);
    expect(lineage.downstream.has('intent')).toBe(false);
    expect(lineageOf('notes', edges)).toEqual({
      upstream: new Set(),
      downstream: new Set(),
      edgeIndexes: new Set(),
    });
    expect(lineageOf('intent', edges).edgeIndexes.size).toBe(0);
  });

  it('returns the relations along the chains as indexes into the edges', () => {
    const lineage = lineageOf('stories', edges);
    // Up: stories → requirements. Down: design, then unit, code, contract, other-unit.
    expect([...lineage.edgeIndexes].toSorted((a, b) => a - b)).toEqual([2, 3, 6, 7, 8, 9]);
  });

  it('terminates on a cycle and leaves the record itself out', () => {
    const cycle: GraphEdge[] = [
      { source: 'a', target: 'b', label: 'DEPENDS_ON' },
      { source: 'b', target: 'c', label: 'DEPENDS_ON' },
      { source: 'c', target: 'a', label: 'DEPENDS_ON' },
      { source: 'a', target: 'a', label: 'DEPENDS_ON' },
    ];
    const lineage = lineageOf('a', cycle);
    expect(lineage.upstream).toEqual(new Set(['b', 'c']));
    expect(lineage.downstream).toEqual(new Set(['b', 'c']));
    expect(lineage.edgeIndexes).toEqual(new Set([0, 1, 2]));
  });
});
