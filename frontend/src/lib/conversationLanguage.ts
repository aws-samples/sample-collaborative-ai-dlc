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
    return { error: `Must be at most ${MAX_TAG_LENGTH} characters` };
  }
  let tag: string | undefined;
  try {
    [tag] = Intl.getCanonicalLocales(trimmed);
  } catch {
    return { error: `"${trimmed}" is not a well-formed BCP 47 language tag` };
  }
  if (!tag || !CANONICAL_TAG_PATTERN.test(tag)) {
    return { error: 'Use a language[-Script][-Region] tag such as "ko", "ja" or "pt-BR"' };
  }
  const englishName = NON_LANGUAGE_CODES.has(tag.split('-')[0]) ? null : displayName(tag, 'en');
  if (!englishName) return { error: `"${tag}" does not name a known language` };
  const nativeName = displayName(tag, tag) ?? englishName;
  return { value: { tag, englishName, nativeName } };
};

// `Korean (한국어)`, collapsing to `English` when both names agree.
export const conversationLanguageLabel = (
  language: ConversationLanguage | null | undefined,
): string | null => {
  if (!language?.englishName) return null;
  return language.nativeName && language.nativeName !== language.englishName
    ? `${language.englishName} (${language.nativeName})`
    : language.englishName;
};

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

// The common languages as `Language — native name`, sorted by label. The first
// part names the language alone (`Portuguese`) and the native part carries the
// variant (`português (Brasil)`, `português (Portugal)`), so the variants of a
// language sit together instead of under `Brazilian` and `European`. A tag this
// runtime cannot name is left out rather than shown raw.
export const commonConversationLanguages = (): ConversationLanguageOption[] =>
  COMMON_LANGUAGE_TAGS.flatMap((raw) => {
    const resolved = resolveConversationLanguage(raw);
    if ('error' in resolved || !resolved.value) return [];
    const { tag, englishName } = resolved.value;
    const language = displayName(tag.split('-')[0], 'en') ?? englishName;
    const native = displayName(tag, tag, 'standard') ?? resolved.value.nativeName;
    const label = native && native !== language ? `${language} — ${native}` : language;
    return [{ tag, label }];
  }).sort((a, b) => a.label.localeCompare(b.label, 'en'));
