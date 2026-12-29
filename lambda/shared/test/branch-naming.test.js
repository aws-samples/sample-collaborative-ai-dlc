import { describe, expect, it } from 'vitest';
import {
  BRANCH_NAMING_RULE,
  BRANCH_TYPES,
  FALLBACK_REASONS,
  MAX_BRANCH_LENGTH,
  TYPE_WAYS,
  acceptType,
  effectiveScope,
  fallbackType,
  intentBranch,
  isConventionalBranchName,
  isGeneratedIntentBranch,
  isGitBranchName,
  isTakenBy,
  isUnitBranchOf,
  shortIdOf,
  slugOf,
  unitBranch,
  unitBranchPrefix,
  unitSlugOf,
} from '../branch-naming.js';

const INTENT_ID = '95ba63d1-192d-4599-bf04-5db4e7e724ab';
const SHORT_ID = '95ba63d1';

// Conventional Branch, checked without the module's own pattern: a known type,
// one slash, lowercase letters, digits and single hyphens, none at an end.
const expectConventional = (name) => {
  const [type, ...rest] = name.split('/');
  expect(BRANCH_TYPES).toContain(type);
  expect(rest).toHaveLength(1);
  expect(rest[0]).toMatch(/^[a-z0-9-]+$/);
  expect(rest[0]).not.toMatch(/--|^-|-$/);
  expect(name.length).toBeLessThanOrEqual(MAX_BRANCH_LENGTH);
  expect(isGitBranchName(name)).toBe(true);
  expect(isConventionalBranchName(name)).toBe(true);
};

describe('fixed lists', () => {
  it('names the four types, the ways, the reasons and the rule', () => {
    expect(BRANCH_TYPES).toEqual(['feat', 'fix', 'chore', 'hotfix']);
    expect(Object.values(TYPE_WAYS)).toEqual(['classified', 'fallback-scope', 'fallback-default']);
    expect(FALLBACK_REASONS).toEqual(['timeout', 'failed', 'rejected', 'unavailable', 'denied']);
    expect(BRANCH_NAMING_RULE).toBe(2);
  });
});

describe('slugOf', () => {
  it.each([
    ['Add login', 'add-login'],
    ['  Fix:  the   crash!! ', 'fix-the-crash'],
    // Diacritics are removed; a letter without a decomposition (ß) is a separator.
    ['Überprüfung der Größe', 'uberprufung-der-gro-e'],
    ['Crème brûlée', 'creme-brulee'],
    ['feat/aidlc_x.y', 'feat-aidlc-x-y'],
    ['日本語', ''],
    ['', ''],
    [null, ''],
    [undefined, ''],
  ])('turns %j into %j', (text, slug) => {
    expect(slugOf(text)).toBe(slug);
  });

  it('cuts to 60 characters and leaves no hyphen at the end', () => {
    const slug = slugOf(`${'a'.repeat(59)} b c`);
    expect(slug).toBe('a'.repeat(59));
    expect(slugOf('x'.repeat(300))).toHaveLength(60);
  });

  it('reads only the first 200 characters', () => {
    expect(slugOf(`${' '.repeat(200)}late`)).toBe('');
  });
});

describe('shortIdOf', () => {
  it('is the first 8 characters of the id without hyphens', () => {
    expect(shortIdOf(INTENT_ID)).toBe(SHORT_ID);
    expect(shortIdOf('ab-cd-ef-01-23')).toBe('abcdef01');
  });
});

describe('intentBranch', () => {
  it.each(BRANCH_TYPES)('builds a %s branch', (type) => {
    const name = intentBranch({ type, title: 'Add login', intentId: INTENT_ID });
    expect(name).toBe(`${type}/aidlc-add-login`);
    expectConventional(name);
  });

  it('refuses a type outside the four', () => {
    for (const type of ['feature', 'bugfix', 'release', 'FEAT', '', undefined]) {
      expect(() => intentBranch({ type, title: 'x', intentId: INTENT_ID })).toThrow(
        /Not a branch type/,
      );
    }
  });

  it('takes the slug from the title, else the description, else the short id', () => {
    const from = (title, description) =>
      intentBranch({ type: 'feat', title, description, intentId: INTENT_ID });
    expect(from('Add login', 'Other text')).toBe('feat/aidlc-add-login');
    expect(from('', 'Described here')).toBe('feat/aidlc-described-here');
    expect(from('!!!', 'Described here')).toBe('feat/aidlc-described-here');
    expect(from(null, null)).toBe(`feat/aidlc-${SHORT_ID}`);
    expect(from('日本語', '???')).toBe(`feat/aidlc-${SHORT_ID}`);
  });

  it('appends the short id only when asked, for a taken name', () => {
    const name = intentBranch({
      type: 'fix',
      title: 'Add login',
      intentId: INTENT_ID,
      withId: true,
    });
    expect(name).toBe(`fix/aidlc-add-login-${SHORT_ID}`);
    expectConventional(name);
  });

  it('gives two intents with one title different names once the first is taken', () => {
    const first = intentBranch({ type: 'feat', title: 'Same title', intentId: INTENT_ID });
    const other = 'aaaaaaaa-0000-4000-8000-000000000000';
    const second = intentBranch({ type: 'feat', title: 'Same title', intentId: other });
    expect(second).toBe(first);
    expect(isTakenBy(second, [first])).toBe(true);
    expect(intentBranch({ type: 'feat', title: 'Same title', intentId: other, withId: true })).toBe(
      'feat/aidlc-same-title-aaaaaaaa',
    );
  });

  it('joins the word unit to a preceding s<digits> word', () => {
    const from = (title) => intentBranch({ type: 'feat', title, intentId: INTENT_ID });
    expect(from('Add login s2 unit tests')).toBe('feat/aidlc-add-login-s2unit-tests');
    expect(from('s2 unit')).toBe('feat/aidlc-s2unit');
    expect(from('x s10 unit s3 unit y')).toBe('feat/aidlc-x-s10unit-s3unit-y');
    // Not the sequence: other words stay as they are.
    expect(from('s2 units')).toBe('feat/aidlc-s2-units');
    expect(from('ss2 unit')).toBe('feat/aidlc-ss2-unit');
    expect(from('s unit')).toBe('feat/aidlc-s-unit');
  });

  it('repairs after the cut to 60 characters', () => {
    const title = `${'a'.repeat(51)} s2 unit tests`;
    const name = intentBranch({ type: 'feat', title, intentId: INTENT_ID });
    expect(name).toBe(`feat/aidlc-${'a'.repeat(51)}-s2unit`);
  });

  it('never yields a name that matches the unit pattern of another intent branch', () => {
    const titles = ['Add login s1 unit api', 's0 unit x', 'a s12 unit b s3 unit c'];
    for (const title of titles) {
      for (const withId of [false, true]) {
        const name = intentBranch({ type: 'chore', title, intentId: INTENT_ID, withId });
        expect(isGeneratedIntentBranch(name)).toBe(true);
        for (let cut = 1; cut < name.length; cut += 1) {
          const owner = { branch: name.slice(0, cut), branchNaming: BRANCH_NAMING_RULE };
          expect(isUnitBranchOf(owner, name)).toBe(false);
        }
      }
    }
  });

  it('keeps the longest name within the limits', () => {
    const name = intentBranch({
      type: 'hotfix',
      title: 'x'.repeat(300),
      intentId: INTENT_ID,
      withId: true,
    });
    expect(name).toHaveLength('hotfix/aidlc-'.length + 60 + 1 + 8);
    expectConventional(name);
  });

  it('fails instead of returning a name that does not pass the check', () => {
    expect(() => intentBranch({ type: 'feat', title: '', intentId: '' })).toThrow(
      /failed its check/,
    );
    expect(() =>
      intentBranch({ type: 'feat', title: 'ok', intentId: 'UPPER', withId: true }),
    ).toThrow(/failed its check/);
  });
});

describe('name checks', () => {
  it('accepts and refuses names by the Git rules', () => {
    for (const name of ['main', 'release/1.2.x', 'feat/aidlc-x', 'aidlc/x--s1-unit-a']) {
      expect(isGitBranchName(name)).toBe(true);
    }
    for (const name of [
      '',
      '@',
      'HEAD',
      '-x',
      'a..b',
      'a@{b',
      'a b',
      'a~b',
      'a^b',
      'a:b',
      'a?b',
      'a*b',
      'a[b',
      'a\\b',
      'a.',
      'a//b',
      '/a',
      'a/',
      'a/.b',
      'a/b.lock',
      'x'.repeat(201),
      null,
      42,
    ]) {
      expect(isGitBranchName(name)).toBe(false);
    }
  });

  it('accepts only Conventional Branch names of the four types', () => {
    for (const name of ['feat/aidlc-x', 'hotfix/aidlc-a-b-1', 'fix/aidlc-x-s1-unit-api']) {
      expect(isConventionalBranchName(name)).toBe(true);
    }
    for (const name of [
      'aidlc/x',
      'feature/aidlc-x',
      'feat/x',
      'feat/aidlc-',
      'feat/aidlc-x--y',
      'feat/aidlc-x-',
      'feat/aidlc-X',
      'feat/aidlc-x/y',
      'feat/aidlc-x.y',
    ]) {
      expect(isConventionalBranchName(name)).toBe(false);
    }
  });

  it('does not accept a unit branch as an intent branch', () => {
    expect(isGeneratedIntentBranch('feat/aidlc-x')).toBe(true);
    expect(isGeneratedIntentBranch('feat/aidlc-x-s1-unit-api')).toBe(false);
    expect(isGeneratedIntentBranch('feat/aidlc-x-s1-unit')).toBe(false);
  });
});

describe('fallbackType', () => {
  it.each([
    ['bugfix', 'fix', 'fallback-scope'],
    ['security-patch', 'hotfix', 'fallback-scope'],
    ['refactor', 'chore', 'fallback-scope'],
    ['infra', 'chore', 'fallback-scope'],
    ['feature', 'feat', 'fallback-default'],
    ['mvp', 'feat', 'fallback-default'],
    ['unknown-scope', 'feat', 'fallback-default'],
    [null, 'feat', 'fallback-default'],
    [undefined, 'feat', 'fallback-default'],
  ])('maps the scope %j to %s (%s)', (scope, type, way) => {
    expect(fallbackType({ scope })).toEqual({ type, way });
  });

  it('uses the recorded base scope of a composed selection', () => {
    const selection = { scope: 'my-label', policyScope: 'bugfix', composedGrid: { a: 1 } };
    expect(effectiveScope(selection)).toBe('bugfix');
    expect(fallbackType(selection)).toEqual({ type: 'fix', way: 'fallback-scope' });
  });

  it('treats the scope of a composed selection without a base as a label only', () => {
    const selection = { scope: 'bugfix', composedGrid: { a: 1 } };
    expect(effectiveScope(selection)).toBeNull();
    expect(fallbackType(selection)).toEqual({ type: 'feat', way: 'fallback-default' });
  });

  it('falls back to feat for a native intent, which has no scope', () => {
    expect(fallbackType({})).toEqual({ type: 'feat', way: 'fallback-default' });
    expect(fallbackType()).toEqual({ type: 'feat', way: 'fallback-default' });
  });
});

describe('acceptType', () => {
  it('accepts exactly one of the four types, whitespace around it removed', () => {
    for (const type of BRANCH_TYPES) {
      expect(acceptType(type)).toBe(type);
      expect(acceptType(`  ${type}\n`)).toBe(type);
    }
  });

  it('rejects everything else', () => {
    for (const answer of [
      'Feat',
      'feature',
      'release',
      'feat.',
      'feat fix',
      'The type is feat',
      '`feat`',
      '',
      null,
      undefined,
      42,
      ['feat'],
    ]) {
      expect(acceptType(answer)).toBeNull();
    }
  });
});

describe('unit branches of naming rule 2', () => {
  const branch = 'feat/aidlc-add-login';
  const names = ['api', 'API', 'web ui'];
  const of = (unitName, sectionIndex = 1, sectionUnitNames = names) =>
    unitBranch({
      branch,
      branchNaming: BRANCH_NAMING_RULE,
      sectionIndex,
      unitName,
      sectionUnitNames,
    });

  it('builds <branch>-s<k>-unit-<unit slug>', () => {
    expect(of('api')).toBe('feat/aidlc-add-login-s1-unit-api');
    expect(of('web ui')).toBe('feat/aidlc-add-login-s1-unit-web-ui');
    expect(of('api', 0)).toBe('feat/aidlc-add-login-s0-unit-api');
    expect(of('api', 12)).toBe('feat/aidlc-add-login-s12-unit-api');
  });

  it('gives units with equal slugs branches of their own, with a pinned hash', () => {
    expect(of('API')).toBe('feat/aidlc-add-login-s1-unit-api-c8e599');
    expect(new Set(names.map((name) => of(name))).size).toBe(3);
    // Neither name equals the slug, so both carry their hash.
    expect(unitSlugOf('Web UI', ['Web UI', 'web ui'])).toBe('web-ui-aadbcf');
    expect(unitSlugOf('web ui', ['Web UI', 'web ui'])).toBe('web-ui-e76957');
  });

  it('keeps the slug of a unit whose name needs normalising but is alone', () => {
    expect(unitSlugOf('Web UI', ['Web UI', 'api'])).toBe('web-ui');
    expect(unitSlugOf('Web UI')).toBe('web-ui');
  });

  it('names a unit whose slug is empty by the hash of its exact name', () => {
    expect(unitSlugOf('!!!', ['!!!', 'api'])).toBe('e84c53');
    expect(of('!!!', 1, ['!!!'])).toBe('feat/aidlc-add-login-s1-unit-e84c53');
  });

  it('is the same on every call and does not depend on the order of the section', () => {
    expect(of('API', 1, ['web ui', 'API', 'api'])).toBe(of('API'));
    expect(of('API')).toBe(of('API'));
  });

  // Every order of a list, to show that the slugs depend on the set of names only.
  const orders = (list) =>
    list.length <= 1
      ? [list]
      : list.flatMap((name, i) =>
          orders([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [name, ...rest]),
        );
  const slugsOf = (section) => section.map((name) => unitSlugOf(name, section));

  it.each([
    ['a hashed slug equals the name of another unit', ['API', 'api', 'api-c8e599']],
    ['the hash of a name without a slug equals the name of another unit', ['!!!', 'e84c53']],
    ['a hashed slug equals the plain slug of another unit', ['API', 'api', 'Api C8E599']],
  ])('never gives two units the same slug when %s', (_case, section) => {
    for (const order of orders(section)) {
      const slugs = slugsOf(order);
      expect(new Set(slugs).size, order.join(', ')).toBe(section.length);
      // The slug of each unit is the same in every order of the section.
      expect(Object.fromEntries(order.map((name, i) => [name, slugs[i]]))).toEqual(
        Object.fromEntries(section.map((name, i) => [name, slugsOf(section)[i]])),
      );
      for (const name of order) expectConventional(of(name, 1, order));
    }
  });

  it('keeps a unit name that is a slug, and moves only the units that would share it', () => {
    expect(unitSlugOf('api-c8e599', ['API', 'api', 'api-c8e599'])).toBe('api-c8e599');
    expect(unitSlugOf('api', ['API', 'api', 'api-c8e599'])).toBe('api');
    expect(unitSlugOf('API', ['API', 'api', 'api-c8e599'])).toMatch(/^api-[0-9a-f]{6}$/);
    expect(unitSlugOf('API', ['API', 'api', 'api-c8e599'])).not.toBe('api-c8e599');
    expect(unitSlugOf('e84c53', ['!!!', 'e84c53'])).toBe('e84c53');
    expect(unitSlugOf('!!!', ['!!!', 'e84c53'])).toMatch(/^[0-9a-f]{6}$/);
    expect(unitSlugOf('!!!', ['!!!', 'e84c53'])).not.toBe('e84c53');
    // A unit beside them keeps its slug.
    expect(unitSlugOf('Web UI', ['API', 'api', 'api-c8e599', 'Web UI'])).toBe('web-ui');
  });

  it('passes the Git and Conventional Branch rules, also at the longest', () => {
    const longest = unitBranch({
      branch: intentBranch({
        type: 'hotfix',
        title: 'x'.repeat(300),
        intentId: INTENT_ID,
        withId: true,
      }),
      branchNaming: BRANCH_NAMING_RULE,
      sectionIndex: 9999,
      unitName: 'Y'.repeat(300),
      sectionUnitNames: ['Y'.repeat(300), 'y'.repeat(60)],
    });
    expect(longest.length).toBeLessThanOrEqual(165);
    expectConventional(longest);
    for (const name of [...names, '!!!', 'Über Größe']) expectConventional(of(name));
  });

  it('refuses an unknown naming rule', () => {
    for (const branchNaming of [1, 3, '2', true]) {
      expect(() => unitBranch({ branch, branchNaming, sectionIndex: 1, unitName: 'api' })).toThrow(
        /Unknown branch naming rule/,
      );
      expect(() => unitBranchPrefix({ branch, branchNaming })).toThrow(
        /Unknown branch naming rule/,
      );
      expect(() => isUnitBranchOf({ branch, branchNaming }, `${branch}-s1-unit-api`)).toThrow(
        /Unknown branch naming rule/,
      );
    }
  });

  it('recognises a unit branch only by the exact pattern', () => {
    const owner = { branch, branchNaming: BRANCH_NAMING_RULE };
    expect(unitBranchPrefix(owner)).toBe('feat/aidlc-add-login-s');
    for (const name of [
      'feat/aidlc-add-login-s1-unit-api',
      'feat/aidlc-add-login-s0-unit-web-ui',
      'feat/aidlc-add-login-s12-unit-api-c8e599',
    ]) {
      expect(isUnitBranchOf(owner, name)).toBe(true);
    }
    for (const name of [
      branch,
      'feat/aidlc-add-login-suffix',
      'feat/aidlc-add-login-s2unit-tests',
      'feat/aidlc-add-login-s1-unit-',
      'feat/aidlc-add-login-s1-unit',
      'feat/aidlc-add-login-s-unit-api',
      'feat/aidlc-add-login-sx-unit-api',
      'feat/aidlc-add-login-s1-unit-API',
      'feat/aidlc-add-login-s1-unit-a--b',
      'feat/aidlc-add-login--s1-unit-api',
      'feat/aidlc-add-login-95ba63d1',
      'fix/aidlc-add-login-s1-unit-api',
      null,
      undefined,
    ]) {
      expect(isUnitBranchOf(owner, name)).toBe(false);
    }
  });
});

describe('unit branches of an execution without a naming rule', () => {
  it.each([undefined, null])('keeps <branch>--s<k>-unit-<name> (rule %j)', (branchNaming) => {
    const owner = { branch: 'aidlc/i1', branchNaming };
    expect(unitBranch({ ...owner, sectionIndex: 1, unitName: 'auth' })).toBe(
      'aidlc/i1--s1-unit-auth',
    );
    // The unit name is used as it is, and the other units do not matter.
    expect(
      unitBranch({ ...owner, sectionIndex: 2, unitName: 'Web_UI', sectionUnitNames: ['web-ui'] }),
    ).toBe('aidlc/i1--s2-unit-Web_UI');
    expect(unitBranchPrefix(owner)).toBe('aidlc/i1--');
  });

  it('keeps the old rule also when the branch looks like a new name', () => {
    expect(unitBranch({ branch: 'feat/aidlc-x', sectionIndex: 0, unitName: 'api' })).toBe(
      'feat/aidlc-x--s0-unit-api',
    );
  });

  it('counts every name under <branch>-- as derived, as the cleanup family always was', () => {
    const owner = { branch: 'aidlc/i1' };
    expect(isUnitBranchOf(owner, 'aidlc/i1--s1-unit-auth')).toBe(true);
    expect(isUnitBranchOf(owner, 'aidlc/i1--task-1')).toBe(true);
    expect(isUnitBranchOf(owner, 'aidlc/i1-s1-unit-auth')).toBe(false);
    expect(isUnitBranchOf(owner, 'aidlc/i1')).toBe(false);
    expect(isUnitBranchOf(owner, 'aidlc/i10--s1-unit-auth')).toBe(false);
  });
});

describe('isTakenBy', () => {
  it('is taken by an equal recorded branch', () => {
    expect(isTakenBy('feat/aidlc-x', ['aidlc/other', 'feat/aidlc-x'])).toBe(true);
  });

  it('is taken when a recorded branch would be a unit branch of the candidate', () => {
    expect(isTakenBy('feat/aidlc-x', ['feat/aidlc-x-s1-unit-api'])).toBe(true);
  });

  it('is free otherwise', () => {
    expect(isTakenBy('feat/aidlc-x', [])).toBe(false);
    expect(
      isTakenBy('feat/aidlc-x', [
        'fix/aidlc-x',
        'feat/aidlc-x-95ba63d1',
        'feat/aidlc-xy',
        'feat/aidlc-x--s1-unit-api',
        'aidlc/x',
        null,
        undefined,
      ]),
    ).toBe(false);
  });

  it('reads any iterable of recorded branches', () => {
    expect(isTakenBy('feat/aidlc-x', new Set(['feat/aidlc-x']))).toBe(true);
  });
});
