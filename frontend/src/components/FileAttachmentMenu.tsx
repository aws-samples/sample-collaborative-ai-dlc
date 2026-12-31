import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useRef, type ReactNode } from 'react';
import { Paperclip } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ATTACHMENT_TYPES } from '@/lib/attachment-policy';
import { DiscussionAttachmentIcon } from '@/components/discussion/DiscussionAttachmentIcon';

/** The file choices shared by discussion and human-answer composers. */
export function FileAttachmentMenu({
  onPick,
  disabled = false,
  label = uiI18n.t('fileAttachmentMenu.addAttachment'),
  inputLabel = uiI18n.t('fileAttachmentMenu.chooseAttachment'),
  align = 'start',
  children,
}: {
  onPick: (files: File[]) => void | Promise<void>;
  disabled?: boolean;
  label?: string;
  inputLabel?: string;
  align?: 'start' | 'end';
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const documentInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const choices = [
    { type: 'document' as const, name: t('fileAttachmentMenu.documents'), input: documentInput },
    { type: 'image' as const, name: t('fileAttachmentMenu.images'), input: imageInput },
  ];
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8 text-muted-foreground hover:text-foreground"
            disabled={disabled}
            aria-label={label}
            title={label}
          >
            <Paperclip className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align={align} sideOffset={8}>
          {choices.map(({ type, name, input }) => (
            <DropdownMenuItem key={type} onSelect={() => input.current?.click()}>
              <DiscussionAttachmentIcon type={type} /> {name}
            </DropdownMenuItem>
          ))}
          {children}
        </DropdownMenuContent>
      </DropdownMenu>
      {choices.map(({ type, name, input }) => (
        <input
          key={type}
          ref={input}
          type="file"
          multiple
          hidden
          disabled={disabled}
          aria-label={`${inputLabel} ${name.toLowerCase()}`}
          accept={Object.entries(ATTACHMENT_TYPES)
            .filter(([, mimeType]) => mimeType.startsWith('image/') === (type === 'image'))
            .map(([extension]) => `.${extension}`)
            .join(',')}
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            event.target.value = '';
            if (!disabled && files.length) void onPick(files);
          }}
        />
      ))}
    </>
  );
}
