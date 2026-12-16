import { describe, expect, it } from 'vitest';
import { parseStructuredBlock } from './structuredArtifactBlock';

describe('parseStructuredBlock', () => {
  it('reads multiple items, quoted scalars, inline lists and nested fields', () => {
    expect(
      parseStructuredBlock(
        [
          '# Recorded decisions',
          '',
          'decisions:',
          '  - id: first',
          "    title: 'Don''t add a service'",
          '    context: "Keep the \\"existing\\" API: it works"',
          '    tags: [api, "reuse", , \'small\']',
          '    consequences:',
          "      - 'Less work'",
          '      - No migration',
          '    ownership:',
          '      team: Platform',
          '      contacts: [Ada, Lin]',
          '      note:',
          '    status: accepted',
          '  -',
          '    id: second',
          '    title: Follow up',
          '    empty:',
          '    status: proposed',
        ].join('\r\n'),
      ),
    ).toEqual({
      key: 'decisions',
      items: [
        {
          id: 'first',
          title: "Don't add a service",
          context: 'Keep the "existing" API: it works',
          tags: 'api, reuse, small',
          consequences: ['Less work', 'No migration'],
          ownership: { team: 'Platform', contacts: 'Ada, Lin', note: '' },
          status: 'accepted',
        },
        { id: 'second', title: 'Follow up', empty: '', status: 'proposed' },
      ],
    });
  });

  it.each([
    {
      name: 'unindented item list',
      source: 'items:\n- id: one\n  title: First',
      items: [{ id: 'one', title: 'First' }],
    },
    {
      name: 'empty list items',
      source: 'items:\n  -\n  -',
      items: [{}, {}],
    },
    {
      name: 'nested list as the first item field',
      source: 'items:\n  - tags:\n      - first\n      - second\n  - id: next',
      items: [{ tags: ['first', 'second'] }, { id: 'next' }],
    },
    {
      name: 'empty inline list followed by nested values',
      source: 'items:\n  - tags: []\n      - one',
      items: [{ tags: ['one'] }],
    },
    {
      name: 'single-character and unmatched quote values',
      source: 'items:\n  - short: x\n    quote: \'\n    open: "unfinished',
      items: [{ short: 'x', quote: "'", open: '"unfinished' }],
    },
    {
      name: 'duplicate field replacement',
      source: 'items:\n  - title: Old\n    title: New',
      items: [{ title: 'New' }],
    },
    {
      name: 'comment and blank lines within an item',
      source: 'items:\n  - id: one\n    # A comment\n\n    title: First',
      items: [{ id: 'one', title: 'First' }],
    },
  ])('preserves $name', ({ source, items }) => {
    expect(parseStructuredBlock(source)).toEqual({ key: 'items', items });
  });

  it.each([
    ['empty input', ''],
    ['comments only', '# Nothing yet\n\n'],
    ['invalid header', 'not a mapping\n  - id: one'],
    ['indented header', '  items:\n    - id: one'],
    ['inline top-level value', 'items: []'],
    ['header without items', 'items:'],
    ['mapping before an item', 'items:\n  id: one'],
    ['scalar item', 'items:\n  - scalar'],
    ['literal scalar at item start', 'items:\n  - description: |'],
    ['folded scalar after a field', 'items:\n  - id: one\n    description: >'],
    ['inline mapping', 'items:\n  - value: {key: value}'],
    ['invalid field syntax', 'items:\n  - id: one\n    no-colon'],
    ['second top-level key', 'items:\n  - id: one\nother:\n  - id: two'],
    ['nested list under a scalar', 'items:\n  - tags: text\n      - one'],
    ['nested list at field indentation', 'items:\n  - tags:\n    - one'],
    ['mapping mixed with a list', 'items:\n  - value:\n      - one\n      key: two'],
    ['list mixed with a mapping', 'items:\n  - value:\n      key: one\n      - two'],
    ['nested field under a scalar', 'items:\n  - value: text\n      key: one'],
    ['unsupported nested scalar', 'items:\n  - value:\n      text: |'],
    ['dedented item field', 'items:\n  - id: one\n   title: Wrong indentation'],
  ])('keeps %s as raw text by returning null', (_name, source) => {
    expect(parseStructuredBlock(source)).toBeNull();
  });
});
