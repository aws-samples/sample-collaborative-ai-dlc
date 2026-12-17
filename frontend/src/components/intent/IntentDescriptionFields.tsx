import type { ReactNode } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

export function IntentDescriptionFields({
  title,
  prompt,
  onTitleChange,
  onPromptChange,
  disabled,
  promptStatus,
  titleMaxLength,
  promptMaxLength,
}: {
  title: string;
  prompt: string;
  onTitleChange: (value: string) => void;
  onPromptChange: (value: string) => void;
  disabled?: boolean;
  promptStatus?: ReactNode;
  titleMaxLength?: number;
  promptMaxLength?: number;
}) {
  return (
    <>
      <div className="space-y-1.5">
        <div className="flex items-center gap-1">
          <Label htmlFor="intent-title">Title</Label>
          <span className="text-destructive" title="Required" aria-hidden="true">
            *
          </span>
        </div>
        <Input
          id="intent-title"
          className="bg-card"
          value={title}
          disabled={disabled}
          maxLength={titleMaxLength}
          placeholder="e.g. Add user authentication"
          onChange={(event) => onTitleChange(event.target.value)}
        />
      </div>
      <div className="space-y-1.5">
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1">
            <Label htmlFor="intent-prompt">Description</Label>
            <span className="text-destructive" title="Required" aria-hidden="true">
              *
            </span>
          </div>
          {promptStatus}
        </div>
        <Textarea
          id="intent-prompt"
          rows={10}
          className="min-h-24 resize-y bg-card"
          value={prompt}
          disabled={disabled}
          maxLength={promptMaxLength}
          placeholder="Describe what to build — e.g. Implement authentication with SSO…"
          onChange={(event) => onPromptChange(event.target.value)}
        />
      </div>
    </>
  );
}
