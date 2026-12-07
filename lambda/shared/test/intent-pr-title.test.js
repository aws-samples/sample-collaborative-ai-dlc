import { describe, it, expect } from 'vitest';
import { conventionalPrTitle } from '../intent-pr.js';
import { conventionalHeader, conventionalSubject } from '../commit-description.js';

// A stage row whose `describe_changes` description was committed to `repos`.
const stage = (description, repos = ['group/app']) => ({
  sk: `STAGE#si-${Math.random()}`,
  commitDescription: {
    descriptionId: 'd',
    scope: null,
    breaking: false,
    breakingChange: null,
    ...description,
    committedRepos: repos,
  },
});
const title = (stages, over = {}) =>
  conventionalPrTitle({ stages, repoId: 'group/app', summary: 'Add invoice export', ...over });

describe('conventionalPrTitle', () => {
  it('uses the only described change on the branch', () => {
    expect(
      title([
        stage({
          type: 'feat',
          scope: 'tools',
          summary: 'remove hello_world proof-of-concept tool',
          breaking: true,
          breakingChange: 'The hello_world tool is removed.',
        }),
      ]),
    ).toBe('feat(tools)!: remove hello_world proof-of-concept tool');
  });

  it('takes the most significant type and its summary over docs and chores', () => {
    expect(
      title([
        stage({ type: 'docs', summary: 'record the delivery plan' }),
        stage({ type: 'fix', scope: 'api', summary: 'round invoice totals' }),
        stage({ type: 'chore', summary: 'bump the lint config' }),
      ]),
    ).toBe('fix(api): round invoice totals');
  });

  it('marks the title breaking when any described change is breaking', () => {
    expect(
      title([
        stage({ type: 'feat', scope: 'billing', summary: 'add invoice export' }),
        stage({
          type: 'refactor',
          summary: 'rename the totals field',
          breaking: true,
          breakingChange: 'totals is now total.',
        }),
      ]),
    ).toBe('feat(billing)!: add invoice export');
  });

  it('uses the intent title, without a scope, for several changes of the top type', () => {
    expect(
      title([
        stage({ type: 'feat', scope: 'api', summary: 'add the export endpoint' }),
        stage({ type: 'feat', scope: 'ui', summary: 'add the export button' }),
      ]),
    ).toBe('feat: add invoice export');
  });

  it('keeps a scope every change of the top type shares', () => {
    expect(
      title([
        stage({ type: 'feat', scope: 'api', summary: 'add the export endpoint' }),
        stage({ type: 'feat', scope: 'api', summary: 'page the export' }),
      ]),
    ).toBe('feat(api): add invoice export');
  });

  it('appends the key, as engine commit headers do', () => {
    expect(title([stage({ type: 'fix', summary: 'round totals' })], { key: 'ABC-12' })).toBe(
      'fix: round totals [ABC-12]',
    );
  });

  it('ignores descriptions committed only to other repositories', () => {
    expect(
      title([
        stage({ type: 'feat', summary: 'add the docs site' }, ['group/docs']),
        stage({ type: 'docs', summary: 'describe the export' }),
      ]),
    ).toBe('docs: describe the export');
  });

  it('is null when no commit on the branch used a description', () => {
    expect(title([])).toBeNull();
    expect(title([{ sk: 'STAGE#a' }, stage({ type: 'feat', summary: 'x' }, [])])).toBeNull();
  });

  it('skips a stored description that is no longer valid', () => {
    expect(
      title([
        stage({ type: 'feature', summary: 'not a type' }),
        stage({ type: 'fix', summary: 'round totals' }),
      ]),
    ).toBe('fix: round totals');
  });

  it('keeps the title within 100 characters', () => {
    const long = title(
      [
        stage({ type: 'feat', scope: 'api', summary: 'add the export endpoint' }),
        stage({ type: 'feat', scope: 'ui', summary: 'add the export button' }),
      ],
      { summary: 'Add '.repeat(40), key: 'ABC-12' },
    );
    expect(long.length).toBeLessThanOrEqual(100);
    expect(long).toMatch(/^feat: add .*\.\.\. \[ABC-12\]$/);
  });
});

describe('conventionalSubject', () => {
  it.each([
    [
      'Remove the hello_world proof-of-concept MCP tool.',
      'remove the hello_world proof-of-concept MCP tool',
    ],
    ['feat(api): Add export [ABC-12]', 'add export'],
    ['API: add export', 'API add export'],
  ])('%s gives %s', (text, subject) => {
    expect(conventionalSubject(text)).toBe(subject);
  });
});

describe('conventionalHeader', () => {
  it('builds type, scope, breaking marker, subject and key', () => {
    expect(
      conventionalHeader({
        type: 'feat',
        scope: 'tools',
        breaking: true,
        subject: 'remove hello_world',
        key: 'ABC-12',
      }),
    ).toBe('feat(tools)!: remove hello_world [ABC-12]');
    expect(conventionalHeader({ type: 'docs', subject: 'describe the export' })).toBe(
      'docs: describe the export',
    );
  });
});
