import { uiI18n } from '@/lib/i18n';
// Conversation language (#784) — client-side mirror of the backend's
// lambda/shared/conversation-language.js normalization, for live preview and
// pre-submit validation. The backend remains the authority: it re-resolves the
// tag on every write.

import type { ConversationLanguage } from '@/services/projects';

// language[-Script][-Region] after canonicalization; extensions, variants and
// private-use tags are rejected (the setting names a human language, not a
// full locale).
const CANONICAL_TAG_PATTERN = /^[a-z]{2,3}(-[A-Z][a-z]{3})?(-(?:[A-Z]{2}|\d{3}))?$/;
const MAX_TAG_LENGTH = 35;

const displayName = (
  ofTag: string,
  inLocale: string,
  languageDisplay: 'dialect' | 'standard' = 'dialect',
): string | null => {
  try {
    return (
      new Intl.DisplayNames([inLocale], { type: 'language', fallback: 'none', languageDisplay }).of(
        ofTag,
      ) ?? null
    );
  } catch {
    return null;
  }
};

// null for an empty input (= unset), a resolved value, or an error string.
// Mirrors lambda/shared/conversation-language.js: codes Intl still names but
// that name no language to write prose in.
const NON_LANGUAGE_CODES = new Set(['zxx', 'mul']);

export const resolveConversationLanguage = (
  raw: string,
): { value: ConversationLanguage | null } | { error: string } => {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null };
  if (trimmed.length > MAX_TAG_LENGTH) {
    return { error: uiI18n.t('conversationLanguage.mustBeAtMostMAXTAGLENGTH', { MAX_TAG_LENGTH }) };
  }
  let tag: string | undefined;
  try {
    [tag] = Intl.getCanonicalLocales(trimmed);
  } catch {
    return { error: uiI18n.t('conversationLanguage.trimmedIsNotAWellFormedBCP', { trimmed }) };
  }
  if (!tag || !CANONICAL_TAG_PATTERN.test(tag)) {
    return { error: uiI18n.t('conversationLanguage.useALanguageScriptRegionTagSuch') };
  }
  const englishName = NON_LANGUAGE_CODES.has(tag.split('-')[0]) ? null : displayName(tag, 'en');
  if (!englishName)
    return { error: uiI18n.t('conversationLanguage.tagDoesNotNameAKnownLanguage', { tag }) };
  const nativeName = displayName(tag, tag) ?? englishName;
  return { value: { tag, englishName, nativeName } };
};

// A runtime without `languageDisplay` support (older browsers) names a variant
// by its dialect (`Brazilian Portuguese`), which would sort away from its
// language; it gets the language alone and the native part names the variant.
const englishLabelName = (tag: string, storedName?: string): string => {
  const language = displayName(tag.split('-')[0], 'en') ?? storedName ?? tag;
  const withVariant = displayName(tag, 'en', 'standard');
  return withVariant?.startsWith(language) ? withVariant : language;
};

// `Language — native name`, the label the picker offers and the text shown for
// a saved value, so one language reads the same everywhere. Both parts name
// the variant in the standard form (`Portuguese (Brazil) — português
// (Brasil)`): the English part starts with the language, which keeps the
// variants of a language together when sorted, and names the region too, so
// two variants differ at a glance. Collapses to `English` when both names
// agree. `names` fills in whichever part this runtime cannot name. The
// timeline names a per-intent change with the same label
// (`pickerLanguageLabel` in lambda/shared/conversation-language.js).
export const languageLabel = (
  tag: string,
  names?: { englishName?: string; nativeName?: string },
): string => {
  const english = englishLabelName(tag, names?.englishName);
  const native = displayName(tag, tag, 'standard') ?? names?.nativeName;
  return native && native !== english ? `${english} — ${native}` : english;
};

export const conversationLanguageLabel = (
  language: ConversationLanguage | null | undefined,
): string | null => (language?.englishName ? languageLabel(language.tag, language) : null);

// Languages offered in the output-language picker, so a member chooses a name
// instead of typing a BCP 47 tag. Any other tag the backend accepts stays
// available through the picker's "Other" entry.
const COMMON_LANGUAGE_TAGS = [
  'ar',
  'cs',
  'da',
  'de',
  'el',
  'en',
  'es',
  'es-419',
  'fi',
  'fr',
  'he',
  'hi',
  'hu',
  'id',
  'it',
  'ja',
  'ko',
  'nb',
  'nl',
  'pl',
  'pt-BR',
  'pt-PT',
  'ro',
  'ru',
  'sv',
  'th',
  'tr',
  'uk',
  'vi',
  'zh-Hans',
  'zh-Hant',
];

export interface ConversationLanguageOption {
  tag: string;
  label: string;
}

// The common languages, labelled by `languageLabel` and sorted by label. A tag
// this runtime cannot name is left out rather than shown raw.
export const commonConversationLanguages = (): ConversationLanguageOption[] =>
  COMMON_LANGUAGE_TAGS.flatMap((raw) => {
    const resolved = resolveConversationLanguage(raw);
    if ('error' in resolved || !resolved.value) return [];
    return [{ tag: resolved.value.tag, label: languageLabel(resolved.value.tag, resolved.value) }];
  }).sort((a, b) => a.label.localeCompare(b.label, 'en'));
