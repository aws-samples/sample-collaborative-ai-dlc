import { useTranslation } from 'react-i18next';
import {
  JiraProjectPickerDialog,
  type JiraProjectSelection,
} from '@/components/JiraProjectPickerDialog';
import { gitProviderTerminology, type GitProvider } from '@/services/gitProvider';

interface Props {
  provider: GitProvider | '';
  hasRepositories: boolean;
  repoCount: number;
  canEnableBoards: boolean;
  jiraConfigured: boolean;
  enableAzureBoards: boolean;
  issueIntegrationEnabled: boolean;
  jiraEnabled: boolean;
  jiraSelection: JiraProjectSelection;
  autoAuthorizeJira: boolean;
  disabled: boolean;
  onAzureBoardsChange: (enabled: boolean) => void;
  onIssueIntegrationChange: (enabled: boolean) => void;
  onJiraEnabledChange: (enabled: boolean) => void;
  onJiraSelectionChange: (selection: JiraProjectSelection) => void;
  onAuthorizeJira: (signal: AbortSignal) => Promise<void>;
}

export function SpaceTrackersStep({
  provider,
  hasRepositories,
  repoCount,
  canEnableBoards,
  jiraConfigured,
  enableAzureBoards,
  issueIntegrationEnabled,
  jiraEnabled,
  jiraSelection,
  autoAuthorizeJira,
  disabled,
  onAzureBoardsChange,
  onIssueIntegrationChange,
  onJiraEnabledChange,
  onJiraSelectionChange,
  onAuthorizeJira,
}: Props) {
  const { t } = useTranslation();
  const providerLabel = provider ? gitProviderTerminology(provider).label : 'Git';
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">{t('wizard.trackersHint')}</p>
      {(provider === 'github' || provider === 'gitlab' || canEnableBoards) && (
        <section
          aria-labelledby="issue-tracker-heading"
          className="space-y-3 rounded-md border bg-card p-4"
        >
          <h3 id="issue-tracker-heading" className="text-sm font-medium">
            {provider === 'azure-devops'
              ? 'Azure Boards'
              : t('wizard.providerIssues', { provider: providerLabel })}{' '}
            <span className="font-normal text-muted-foreground">{t('common.optional')}</span>
          </h3>
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              checked={canEnableBoards ? enableAzureBoards : issueIntegrationEnabled}
              onChange={(e) => {
                if (canEnableBoards) onAzureBoardsChange(e.target.checked);
                else onIssueIntegrationChange(e.target.checked);
              }}
              className="mt-0.5 accent-primary"
              disabled={disabled || !hasRepositories}
            />
            <span className="text-sm">
              <span className="font-medium">
                {canEnableBoards
                  ? t('wizard.boards')
                  : t('wizard.issues', { provider: provider === 'gitlab' ? 'GitLab' : 'GitHub' })}
              </span>
              <span className="block text-xs text-muted-foreground">
                {canEnableBoards ? t('wizard.boardsHint') : t('wizard.issuesHint')}
                {!canEnableBoards && repoCount > 1 ? t('wizard.primaryOnly') : ''}
              </span>
            </span>
          </label>
        </section>
      )}
      {jiraConfigured && (
        <section
          aria-labelledby="jira-tracker-heading"
          className="space-y-3 rounded-md border bg-card p-4"
        >
          <h3 id="jira-tracker-heading" className="text-sm font-medium">
            {t('wizard.jira')}{' '}
            <span className="font-normal text-muted-foreground">{t('common.optional')}</span>
          </h3>
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              checked={jiraEnabled}
              onChange={(event) => onJiraEnabledChange(event.target.checked)}
              className="mt-0.5 accent-primary"
              disabled={disabled || !hasRepositories}
            />
            <span className="text-sm">
              <span className="font-medium">{t('wizard.enableJira')}</span>
              <span className="block text-xs text-muted-foreground">{t('wizard.issuesHint')}</span>
            </span>
          </label>
          {jiraEnabled && (
            <JiraProjectPickerDialog
              inline
              open
              selection={jiraSelection}
              onSelectionChange={onJiraSelectionChange}
              onAuthorize={onAuthorizeJira}
              autoAuthorize={autoAuthorizeJira}
            />
          )}
        </section>
      )}
    </div>
  );
}
