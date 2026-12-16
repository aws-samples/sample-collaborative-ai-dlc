import { useUiLanguage } from '@/lib/uiLanguage';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { SpaceWorkflowSettings } from './SpaceWorkflowSettings';

interface Props {
  name: string;
  description?: string;
  workflowId: string;
  environmentId: string;
  disabled: boolean;
  onNameChange: (name: string) => void;
  onDescriptionChange: (description: string) => void;
  onWorkflowChange: (workflowId: string) => void;
  onEnvironmentChange: (environmentId: string) => void;
  onSubmit: (event: React.FormEvent) => void;
}

export function SpaceDetailsStep({
  name,
  description,
  workflowId,
  environmentId,
  disabled,
  onNameChange,
  onDescriptionChange,
  onWorkflowChange,
  onEnvironmentChange,
  onSubmit,
}: Props) {
  const { t } = useUiLanguage();
  return (
    <form id="create-space-form" onSubmit={onSubmit} className="space-y-5">
      <h3 className="text-sm font-medium">{t('Space details')}</h3>
      <div className="space-y-1.5">
        <div className="flex items-center gap-1">
          <Label htmlFor="space-name">{t('Space name')}</Label>
          <span className="text-destructive" title={t('Required')} aria-hidden="true">
            *
          </span>
        </div>
        <Input
          id="space-name"
          className="bg-card"
          type="text"
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          required
          disabled={disabled}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="create-space-description">
          {t('Description')}{' '}
          <span className="font-normal text-muted-foreground">{t('(optional)')}</span>
        </Label>
        <Textarea
          id="create-space-description"
          className="resize-y bg-card"
          value={description ?? ''}
          onChange={(e) => onDescriptionChange(e.target.value)}
          maxLength={500}
          rows={2}
          placeholder={t('What this space is for.')}
          disabled={disabled}
        />
      </div>
      <SpaceWorkflowSettings
        workflowId={workflowId}
        onWorkflowChange={onWorkflowChange}
        environmentId={environmentId}
        onEnvironmentChange={onEnvironmentChange}
        disabled={disabled}
      />
    </form>
  );
}
