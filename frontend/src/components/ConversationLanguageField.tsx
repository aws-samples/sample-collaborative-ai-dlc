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
  label = 'Output language',
  note,
  onInvalidChange,
}: Props) {
  const languages = useMemo(() => commonConversationLanguages(), []);
  const listed = value !== null && languages.some((language) => language.tag === value);
  // "Other" stays open after the member picks it, even before a tag is typed.
  const [otherOpen, setOtherOpen] = useState(false);
  const showOther = otherOpen || (value !== null && !listed);
  const [text, setText] = useState(value ?? '');
  const [error, setError] = useState<string | null>(null);
  const focusedRef = useRef(false);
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

  useEffect(() => {
    onInvalidChange?.(error !== null);
  }, [error, onInvalidChange]);

  const commit = () => {
    const resolved = resolveConversationLanguage(text);
    if ('error' in resolved) {
      setError(resolved.error);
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
          <SelectItem value={DEFAULT_OPTION}>Default (not set)</SelectItem>
          {languages.map((language) => (
            <SelectItem key={language.tag} value={language.tag}>
              {language.label}
            </SelectItem>
          ))}
          <SelectItem value={OTHER_OPTION}>Other (BCP 47 tag)…</SelectItem>
        </SelectContent>
      </Select>
      {showOther && (
        <Input
          id={otherId}
          aria-label={`${label} tag`}
          placeholder='BCP 47 tag, e.g. "ca" or "pt-AO"'
          value={text}
          disabled={disabled}
          onChange={(e) => {
            editedRef.current = true;
            setText(e.target.value);
            setError(null);
          }}
          onFocus={() => {
            focusedRef.current = true;
          }}
          onBlur={() => {
            focusedRef.current = false;
            if (editedRef.current) {
              commit();
              return;
            }
            // Untouched: adopt whatever the shared value holds now.
            setText(value ?? '');
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
          }}
        />
      )}
      {error ? (
        <p className="text-xs text-destructive">{error}</p>
      ) : (
        <p className="text-xs text-muted-foreground">
          {preview
            ? `Agents write artifacts, questions and summaries in ${preview}; code and commit messages stay in English.${note ? ` ${note}` : ''}`
            : 'Not set — agents keep the default behaviour.'}
        </p>
      )}
    </div>
  );
}
