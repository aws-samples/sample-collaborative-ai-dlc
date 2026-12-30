// The one owner of every rule that builds or recognises an AI-DLC branch name
// on the backend. Pure: no store, no clock, no repository, no workspace import.
//
// Naming rule 2 (recorded as `branchNaming: 2` on the execution):
//   intent branch  <type>/aidlc-<slug>[-<short id>]
//   unit branch    <intent branch>-s<section>-unit-<unit slug>
// An execution without `branchNaming` uses the rule from before:
//   unit branch    <intent branch>--s<section>-unit-<unit name>
// The rule of an execution is its recorded attribute. It is never guessed from
// the look of a name.
import { createHash } from 'node:crypto';

export const BRANCH_TYPES = Object.freeze(['feat', 'fix', 'chore', 'hotfix']);
export const TYPE_WAYS = Object.freeze({
  CLASSIFIED: 'classified',
  FALLBACK_SCOPE: 'fallback-scope',
  FALLBACK_DEFAULT: 'fallback-default',
});
export const FALLBACK_REASONS = Object.freeze([
  'timeout',
  'failed',
  'rejected',
  'unavailable',
  'denied',
]);
export const BRANCH_NAMING_RULE = 2;
export const MAX_BRANCH_LENGTH = 200;

const SLUG_INPUT_LENGTH = 200;
const SLUG_LENGTH = 60;
const SHORT_ID_LENGTH = 8;
const UNIT_HASH_LENGTH = 6;
const SLUG_PATTERN = '[a-z0-9]+(?:-[a-z0-9]+)*';
const GENERATED_NAME = new RegExp(`^(?:${BRANCH_TYPES.join('|')})/aidlc-${SLUG_PATTERN}$`);
const UNIT_SUFFIX = new RegExp(`^-s\\d+-unit-${SLUG_PATTERN}$`);
// `s<digits>` directly followed by the word `unit`, the start of a unit suffix.
const UNIT_SEQUENCE = /(^|-)(s\d+)-unit(?=-|$)/g;

const FALLBACK_TYPE_BY_SCOPE = Object.freeze({
  bugfix: 'fix',
  'security-patch': 'hotfix',
  refactor: 'chore',
  infra: 'chore',
});

export const slugOf = (text) =>
  String(text || '')
    .slice(0, SLUG_INPUT_LENGTH)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_LENGTH)
    .replace(/-+$/, '');

export const shortIdOf = (intentId) =>
  String(intentId ?? '')
    .replace(/-/g, '')
    .slice(0, SHORT_ID_LENGTH);

// The stock scope a selection is based on. The scope of a composed selection
// without a recorded base is only a display label, so it gives none.
export const effectiveScope = ({ scope, policyScope, composedGrid } = {}) =>
  policyScope ?? (composedGrid ? null : (scope ?? null));

export const fallbackType = (selection = {}) => {
  const type = FALLBACK_TYPE_BY_SCOPE[effectiveScope(selection)];
  return type
    ? { type, way: TYPE_WAYS.FALLBACK_SCOPE }
    : { type: 'feat', way: TYPE_WAYS.FALLBACK_DEFAULT };
};

export const acceptType = (answer) => {
  if (typeof answer !== 'string') return null;
  const type = answer.trim();
  return BRANCH_TYPES.includes(type) ? type : null;
};

// Git's rules for a branch name (git check-ref-format), for names a caller
// supplies, such as a base branch.
export const isGitBranchName = (value) =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= MAX_BRANCH_LENGTH &&
  value !== '@' &&
  value !== 'HEAD' &&
  !value.startsWith('-') &&
  !value.includes('..') &&
  !value.includes('@{') &&
  !/[\p{Cc}\s~^:?*[\\]/u.test(value) &&
  !value.endsWith('.') &&
  value.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'));

// Conventional Branch: a known type, one slash, then lowercase letters and
// digits in words joined by single hyphens.
export const isConventionalBranchName = (value) =>
  isGitBranchName(value) && GENERATED_NAME.test(value);

// A generated intent branch must also never look like the unit branch of
// another intent, or that intent's cleanup and lanes would claim it.
export const isGeneratedIntentBranch = (value) =>
  isConventionalBranchName(value) && !/-s\d+-unit(?:-|$)/.test(value);

export const intentBranch = ({ type, title, description, intentId, withId = false }) => {
  if (!BRANCH_TYPES.includes(type)) throw new Error(`Not a branch type: ${type}`);
  const shortId = shortIdOf(intentId);
  const slug = (slugOf(title) || slugOf(description)).replace(UNIT_SEQUENCE, '$1$2unit') || shortId;
  const name = `${type}/aidlc-${slug}${withId ? `-${shortId}` : ''}`;
  if (!isGeneratedIntentBranch(name)) throw new Error('Generated branch name failed its check');
  return name;
};

const isNewRule = (branchNaming) => {
  if (branchNaming == null) return false;
  if (branchNaming === BRANCH_NAMING_RULE) return true;
  throw new Error(`Unknown branch naming rule: ${branchNaming}`);
};

// Part of naming rule 2: changing the hash renames the branches of running units.
const unitHash = (unitName) =>
  createHash('sha256').update(String(unitName), 'utf8').digest('hex').slice(0, UNIT_HASH_LENGTH);

// Never reached in practice: it takes distinct names whose hashes stay equal.
const MAX_UNIT_SLUG_ATTEMPTS = 100;

// Attempt 0 hashes the exact name; a later attempt also hashes its number.
const hashedUnitSlug = (slug, name, attempt) => {
  const hash = unitHash(attempt === 0 ? name : `${name}\n${attempt}`);
  return slug ? `${slug}-${hash}` : hash;
};

// The slugs of all units of a section. A unit name that is already a slug keeps
// it. Any other unit takes its slug, or its hashed slug when the slug is empty
// or shared with another unit. A unit whose choice is the slug of a unit kept
// before, or the choice of another unit too, tries the next attempt instead.
// Each attempt depends on the set of names only, never on their order.
const unitSlugsOf = (unitNames) => {
  const names = [...new Set(unitNames.map((name) => String(name ?? '')))];
  const slugs = new Map();
  let pending = [];
  for (const name of names) {
    const slug = slugOf(name);
    if (slug && slug === name) slugs.set(name, slug);
    else pending.push({ name, slug });
  }
  const isShared = ({ name, slug }) =>
    names.some((other) => other !== name && slugOf(other) === slug);
  for (let attempt = 0; pending.length > 0; attempt++) {
    if (attempt === MAX_UNIT_SLUG_ATTEMPTS) throw new Error('Unit slugs failed to be distinct');
    const choices = pending.map((unit) => ({
      ...unit,
      choice:
        attempt === 0 && unit.slug && !isShared(unit)
          ? unit.slug
          : hashedUnitSlug(unit.slug, unit.name, attempt),
    }));
    const taken = new Set(slugs.values());
    const counts = new Map();
    for (const { choice } of choices) counts.set(choice, (counts.get(choice) ?? 0) + 1);
    pending = [];
    for (const unit of choices) {
      if (taken.has(unit.choice) || counts.get(unit.choice) > 1) pending.push(unit);
      else slugs.set(unit.name, unit.choice);
    }
  }
  return slugs;
};

export const unitSlugOf = (unitName, sectionUnitNames = []) =>
  unitSlugsOf([...sectionUnitNames, unitName]).get(String(unitName ?? ''));

export const unitBranch = ({
  branch,
  branchNaming,
  sectionIndex,
  unitName,
  sectionUnitNames = [],
}) =>
  isNewRule(branchNaming)
    ? `${branch}-s${sectionIndex}-unit-${unitSlugOf(unitName, sectionUnitNames)}`
    : `${branch}--s${sectionIndex}-unit-${unitName}`;

// The prefix a provider lists to find the branches derived from an intent branch.
export const unitBranchPrefix = ({ branch, branchNaming }) =>
  isNewRule(branchNaming) ? `${branch}-s` : `${branch}--`;

// Rule 2: the exact unit pattern only. Before: every name under `<branch>--`
// (unit lanes and construction tasks), as the cleanup family always was.
export const isUnitBranchOf = ({ branch, branchNaming }, candidate) => {
  if (typeof candidate !== 'string' || !branch) return false;
  if (!isNewRule(branchNaming)) return candidate.startsWith(`${branch}--`);
  return candidate.startsWith(branch) && UNIT_SUFFIX.test(candidate.slice(branch.length));
};

// A candidate is taken when another execution recorded it, or recorded a branch
// the candidate would own as a unit branch.
export const isTakenBy = (candidate, recordedBranches) => {
  for (const recorded of recordedBranches) {
    if (recorded === candidate) return true;
    if (isUnitBranchOf({ branch: candidate, branchNaming: BRANCH_NAMING_RULE }, recorded)) {
      return true;
    }
  }
  return false;
};
