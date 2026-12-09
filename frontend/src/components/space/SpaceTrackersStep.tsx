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
  const providerLabel = provider ? gitProviderTerminology(provider).label : 'Git';
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Issue trackers are optional. Connect one to start intents from issues, or continue without
        one.
      </p>
      {(provider === 'github' || provider === 'gitlab' || canEnableBoards) && (
        <section
          aria-labelledby="issue-tracker-heading"
          className="space-y-3 rounded-md border bg-card p-4"
        >
          <h3 id="issue-tracker-heading" className="text-sm font-medium">
            {provider === 'azure-devops' ? 'Azure Boards' : `${providerLabel} Issues`}{' '}
            <span className="font-normal text-muted-foreground">(optional)</span>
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
                  ? 'Enable Azure Boards issues'
                  : `Enable ${provider === 'gitlab' ? 'GitLab' : 'GitHub'} issue integration`}
              </span>
              <span className="block text-xs text-muted-foreground">
                {canEnableBoards
                  ? 'Start intents from work items in the selected repositories’ Azure Boards projects.'
                  : 'Browse issues on the space page and start intents from them.'}
                {!canEnableBoards && repoCount > 1
                  ? ' Applies to the primary repository only.'
                  : ''}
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
            Connect to Jira project{' '}
            <span className="font-normal text-muted-foreground">(optional)</span>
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
              <span className="font-medium">Enable Jira issue integration</span>
              <span className="block text-xs text-muted-foreground">
                Browse issues on the space page and start intents from them.
              </span>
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
