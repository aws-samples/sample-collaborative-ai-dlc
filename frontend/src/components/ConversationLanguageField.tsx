import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
// Output-language picker (#784), used by the intent draft and the space's agent
// settings. Members choose a language by name from a list; "Other" opens a
// field for any other BCP 47 tag, with a live display-name preview. Only a
// VALIDATED tag (or an explicit clear) is committed, so a half-typed tag can
// never make the shared autosave fail for every member.

import { useEffect, useMemo, useRef, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  commonConversationLanguages,
  conversationLanguageLabel,
  resolveConversationLanguage,
} from '@/lib/conversationLanguage';
import { isImeComposing } from '@/lib/ime';

const DEFAULT_OPTION = '__default';
const OTHER_OPTION = '__other';

interface Props {
  // The committed tag (null = none).
  value: string | null;
  disabled?: boolean;
  // Commit a validated tag, or null to clear.
  onChange: (tag: string | null) => void;
  id?: string;
  label?: string;
  // Appended to the preview of a chosen language.
  note?: string;
  // Whether the Other field holds a tag that failed validation, for callers
  // that save on their own action and must not save the previous value.
  onInvalidChange?: (invalid: boolean) => void;
}

export function ConversationLanguageField({
  value,
  disabled,
  onChange,
  id = 'intent-conversation-language',
  label: suppliedLabel,
  note,
  onInvalidChange,
}: Props) {
  const { t } = useTranslation();
  const label = suppliedLabel ?? t('agentLanguage.label');
  const languages = useMemo(() => commonConversationLanguages(), []);
  const listed = value !== null && languages.some((language) => language.tag === value);
  // "Other" stays open after the member picks it, even before a tag is typed.
  const [otherOpen, setOtherOpen] = useState(false);
  // While the member is in the Other field it stays mounted, whatever a peer
  // picks meanwhile; the blur then commits the edit or adopts the peer's value.
  const [focused, setFocused] = useState(false);
  const showOther = otherOpen || focused || (value !== null && !listed);
  const [text, setText] = useState(value ?? '');
  const [error, setError] = useState<string | null>(null);
  const focusedRef = useRef(false);
  // The shared value when the member entered the field, to tell on blur
  // whether the shared value changed meanwhile.
  const focusValueRef = useRef<string | null>(null);
  // Whether this member typed since the last commit. A blur without an edit
  // must not write back the value the field showed when it was focused: a
  // peer may have changed the shared language meanwhile.
  const editedRef = useRef(false);

  // Follow peer edits while the member is not typing here. A peer's change
  // also closes an Other field this member opened but left empty.
  useEffect(() => {
    if (!focusedRef.current) {
      setText(value ?? '');
      setError(null);
      setOtherOpen(false);
    }
  }, [value]);

  // A field disabled while focused may get no blur: leave the editing state
  // so the field follows the shared value again.
  useEffect(() => {
    if (disabled && focusedRef.current) {
      focusedRef.current = false;
      editedRef.current = false;
      setFocused(false);
      setText(value ?? '');
      setError(null);
    }
  }, [disabled, value]);

  useEffect(() => {
    onInvalidChange?.(error !== null);
  }, [error, onInvalidChange]);

  const commit = () => {
    const resolved = resolveConversationLanguage(text);
    if ('error' in resolved) {
      setError(resolved.error);
      // Keep the field, the text and the error in view even if the shared
      // value moved to a listed language or Default meanwhile.
      setOtherOpen(true);
      return;
    }
    setError(null);
    editedRef.current = false;
    setText(resolved.value?.tag ?? '');
    onChange(resolved.value?.tag ?? null);
  };

  const selectValue = showOther ? OTHER_OPTION : (value ?? DEFAULT_OPTION);
  const previewSource = showOther ? text : (value ?? '');
  const resolved = resolveConversationLanguage(previewSource);
  const preview = 'error' in resolved ? null : conversationLanguageLabel(resolved.value);
  const otherId = `${id}-other`;

  return (
    <div className="space-y-1.5" data-testid="conversation-language-field">
      <Label htmlFor={id} className="text-sm font-medium">
        {label}
      </Label>
      <Select
        value={selectValue}
        disabled={disabled}
        onValueChange={(next) => {
          setError(null);
          if (next === OTHER_OPTION) {
            setOtherOpen(true);
            return;
          }
          setOtherOpen(false);
          editedRef.current = false;
          const tag = next === DEFAULT_OPTION ? null : next;
          setText(tag ?? '');
          onChange(tag);
        }}
      >
        <SelectTrigger id={id}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={DEFAULT_OPTION}>{t('agentLanguage.defaultOption')}</SelectItem>
          {languages.map((language) => (
            <SelectItem key={language.tag} value={language.tag}>
              {language.label}
            </SelectItem>
          ))}
          <SelectItem value={OTHER_OPTION}>{t('agentLanguage.otherOption')}</SelectItem>
        </SelectContent>
      </Select>
      {showOther && (
        <Input
          id={otherId}
          aria-label={uiI18n.t('conversationLanguageField.labelTag', { label })}
          placeholder={t('conversationLanguageField.bcp47TagEGCaOr')}
          value={text}
          disabled={disabled}
          onChange={(e) => {
            editedRef.current = true;
            setText(e.target.value);
            setError(null);
          }}
          onFocus={() => {
            focusedRef.current = true;
            focusValueRef.current = value;
            setFocused(true);
          }}
          onBlur={() => {
            focusedRef.current = false;
            setFocused(false);
            if (editedRef.current) {
              commit();
              return;
            }
            // Untouched: adopt whatever the shared value holds now, and close
            // an Other field a peer's change made stale (as the effect does
            // when the member is not in the field).
            setText(value ?? '');
            setError(null);
            if (value !== focusValueRef.current) setOtherOpen(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !isImeComposing(e)) commit();
          }}
        />
      )}
      {error ? (
        <p className="text-xs text-destructive">{error}</p>
      ) : (
        <p className="text-xs text-muted-foreground">
          {preview
            ? t('conversationLanguageField.agentsWriteArtifactsQuestionsAndSummariesIn', {
                preview,
                value: note ? ` ${note}` : '',
              })
            : t('agentLanguage.defaultHint')}
        </p>
      )}
    </div>
  );
}
