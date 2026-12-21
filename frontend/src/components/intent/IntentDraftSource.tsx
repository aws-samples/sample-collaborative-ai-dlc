import { useTranslation } from 'react-i18next';
import type { ComponentProps } from 'react';
import type { Intent } from '@/services/intents';
import { IntentSourcePicker } from '@/components/IntentSourcePicker';
import {
  TrackerSourceLabel,
  type SelectedSourceIssue,
} from '@/components/intent/TrackerSourceLabel';
import { Disclosure } from '@/components/ui/disclosure';
import { Button } from '@/components/ui/button';
import { Pencil, Ticket, Undo2 } from 'lucide-react';

interface Props {
  projectId: string;
  intentId: string;
  project: ComponentProps<typeof IntentSourcePicker>['project'];
  source: NonNullable<Intent['source']>;
  selectedIssue?: SelectedSourceIssue;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  disabled: boolean;
  draftReady: boolean;
  onSelect: ComponentProps<typeof IntentSourcePicker>['onSelect'];
}
export function IntentDraftSource({
  projectId,
  intentId,
  project,
  source,
  selectedIssue,
  open,
  onOpenChange,
  editing,
  onEditingChange,
  disabled,
  draftReady,
  onSelect,
}: Props) {
  const { t } = useTranslation();
  return (
    <Disclosure
      variant="card"
      icon={<Ticket aria-hidden="true" />}
      title={t('intent.startFromIssue')}
      summary={
        <TrackerSourceLabel projectId={projectId} source={source} selectedIssue={selectedIssue} />
      }
      description={t('intent.issueSeedHint')}
      headingLevel={2}
      open={open}
      onOpenChange={onOpenChange}
      contentClassName="flex max-h-[min(50vh,28rem)] min-h-0 flex-col"
    >
      <div className="flex shrink-0 items-center justify-between gap-3">
        {source.resourceUrl ? (
          <a
            className="text-sm underline"
            href={source.resourceUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            <TrackerSourceLabel
              projectId={projectId}
              source={source}
              selectedIssue={selectedIssue}
              includeTitle
            />
          </a>
        ) : (
          <span className="text-sm">
            <TrackerSourceLabel
              projectId={projectId}
              source={source}
              selectedIssue={selectedIssue}
              includeTitle
            />
          </span>
        )}
        {!!project.trackers.length && (
          <Button
            variant="ghost"
            size="icon"
            aria-label={
              editing
                ? t('intentDraftSource.closeIssueSelection')
                : t('intentDraftSource.changeSourceIssue')
            }
            disabled={disabled || !draftReady}
            onClick={() => onEditingChange(!editing)}
          >
            {editing ? <Undo2 aria-hidden="true" /> : <Pencil aria-hidden="true" />}
          </Button>
        )}
      </div>
      {editing && (
        <IntentSourcePicker
          project={project}
          currentIntentId={intentId}
          selected={source}
          disabled={disabled}
          onSelect={onSelect}
        />
      )}
    </Disclosure>
  );
}
