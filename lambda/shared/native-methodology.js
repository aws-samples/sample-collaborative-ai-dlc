// The methodology of a space's native intents: which methodology they run,
// and that methodology's own settings. The design is in
// docs/development/native-execution-plan.md (D83, D84).
//
// The setting is `{ id, settings }`. `id` names the methodology. `settings`
// belongs to it and is checked by its rules, not here: this module knows the
// envelope and which rules go with which id, and nothing of what the settings
// of a methodology mean.
//
// AI-DLC is the only methodology. Its settings are the AI-DLC source
// (shared/aidlc-source.js), and any other id is refused. There is no registry
// to add a methodology to: a second one adds its id and its rules here.
import {
  aidlcSourceRepositories,
  aidlcSourceRepositoryPaths,
  describeAidlcSource,
  normalizeAidlcSource,
} from './aidlc-source.js';

export const AIDLC_METHODOLOGY = 'aidlc';

// The methodology of a space that named none.
export const DEFAULT_NATIVE_METHODOLOGY = AIDLC_METHODOLOGY;

// The name a member reads for a methodology, for the host's own texts: the
// host knows an id and no methodology (D83). An id without a name reads as it
// is.
const METHODOLOGY_NAMES = Object.freeze({ [AIDLC_METHODOLOGY]: 'AI-DLC' });
export const nativeMethodologyName = (id) =>
  typeof id === 'string' && Object.hasOwn(METHODOLOGY_NAMES, id)
    ? METHODOLOGY_NAMES[id]
    : `${id ?? ''}`;

const SETTING_KEYS = ['id', 'settings'];

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isBlank = (value) => value === undefined || value === null || value === '';

// Validate + normalize a caller-supplied setting. Returns
// `{ valid, issues, value }` like normalizeCliModels. `value` is what is
// stored: `{ id, settings }`, or `null` when nothing is set (null, undefined,
// or a setting whose methodology is the default and whose settings set
// nothing), which means AI-DLC with its default source. The path of an issue
// in the settings starts with `settings.`.
export const normalizeNativeMethodology = (raw) => {
  if (raw === undefined || raw === null) return { valid: true, issues: [], value: null };
  if (!isPlainObject(raw)) {
    return {
      valid: false,
      issues: [{ path: '', message: 'Must be an object or null.' }],
      value: null,
    };
  }
  const issues = [];
  for (const key of Object.keys(raw)) {
    if (!SETTING_KEYS.includes(key)) {
      issues.push({ path: key, message: `Unknown key. Allowed: ${SETTING_KEYS.join(', ')}.` });
    }
  }
  const id = isBlank(raw.id) ? DEFAULT_NATIVE_METHODOLOGY : raw.id;
  if (id !== AIDLC_METHODOLOGY) {
    // The settings of an unknown methodology are not judged: which rules
    // apply to them depends on the methodology.
    issues.push({ path: 'id', message: `Must be: ${AIDLC_METHODOLOGY}.` });
    return { valid: false, issues, value: null };
  }
  const settings = normalizeAidlcSource(raw.settings);
  for (const { path, message } of settings.issues) {
    issues.push({ path: path ? `settings.${path}` : 'settings', message });
  }
  if (issues.length > 0) return { valid: false, issues, value: null };
  return { valid: true, issues, value: settings.value ? { id, settings: settings.value } : null };
};

// The stored property back as `{ value, invalid }`. `value` is the normalized
// setting, or `null` when the space set nothing. The property is only written
// through normalizeNativeMethodology, but a value that reaches `git clone` is
// never taken on trust: it is checked again here. One that no longer passes
// the rules, for example after they were tightened, comes back as `invalid`
// with no value. A reader that acts on the setting must refuse an invalid one
// rather than fall back to the default: the space asked for something else.
export const parseStoredNativeMethodology = (stored) => {
  if (!stored) return { value: null, invalid: false };
  try {
    const { valid, value } = normalizeNativeMethodology(JSON.parse(stored));
    return { value, invalid: !valid };
  } catch {
    return { value: null, invalid: true };
  }
};

// The setting as the API reports it. The default is filled in, so a reader
// always sees which methodology is used and with which settings.
export const describeNativeMethodology = (value) => ({
  id: value?.id ?? DEFAULT_NATIVE_METHODOLOGY,
  settings: describeAidlcSource(value?.settings ?? null),
});

// The methodology an intent was started with, as its execution row holds it
// (`nativeMethodology`): `{ id, settings }`, where `settings` is `null` for the
// default of that methodology. Start captures it from the space, and the row is
// what a native intent works from afterwards (D85). Returns `{ value }`, or
// `{ value: null, invalid: true }` for a row without one and for one that does
// not pass the rules. A captured setting always names its methodology: an
// empty id is no default here. The value reaches `git`, so it is checked again here and
// never taken on trust; a reader refuses an invalid one, as for the space.
export const parseCapturedNativeMethodology = (captured) => {
  if (!isPlainObject(captured) || typeof captured.id !== 'string' || captured.id === '') {
    return { value: null, invalid: true };
  }
  const { valid, value } = normalizeNativeMethodology(captured);
  if (!valid) return { value: null, invalid: true };
  return { value: { id: captured.id, settings: value?.settings ?? null }, invalid: false };
};

// Every repository the setting of an intent names, in the order its
// methodology fetches them: `{ provider?, repository, ref }`. `setting` is a
// value that passed the rules above.
export const nativeMethodologyRepositories = (setting) =>
  aidlcSourceRepositories(setting?.settings ?? null);

// The same repositories, each with the `path` of the field of the setting that
// names it. The host connects the ones that have a provider, and a save that
// it refuses for one of them names that field.
export const nativeMethodologyRepositoryFields = (setting) => {
  const paths = aidlcSourceRepositoryPaths(setting?.settings ?? null);
  return nativeMethodologyRepositories(setting).map((repository, index) => ({
    ...repository,
    path: `settings.${paths[index]}`,
  }));
};
