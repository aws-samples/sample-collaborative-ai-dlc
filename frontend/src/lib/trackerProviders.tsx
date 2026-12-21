import { uiI18n } from '@/lib/i18n';
import type { ReactNode } from 'react';
import {
  GitHubIcon,
  GitLabIcon,
  AzureReposIcon,
  BitbucketIcon,
} from '@/components/icons/git-providers';

// Single source of truth for tracker-provider metadata on the frontend.
// Replaces hardcoded `'github-issues'` / `'jira-cloud:cloud'` / callback-path
// literals scattered across pages, components, and the OAuth admin guide.
//
// Anything that varies between providers — display strings, OAuth registration
// instructions, callback paths, icon — lives here. UI code looks up by id.

const JiraIcon = ({ className }: { className?: string }) => (
  <svg
    role="img"
    viewBox="0 0 24 24"
    xmlns="http://www.w3.org/2000/svg"
    aria-label="Jira"
    className={className}
    fill="currentColor"
  >
    <path d="M11.571 11.513H0a5.218 5.218 0 0 0 5.232 5.215h2.13v2.057A5.215 5.215 0 0 0 12.575 24V12.518a1.005 1.005 0 0 0-1.005-1.005zm5.723-5.756H5.736a5.215 5.215 0 0 0 5.215 5.214h2.129v2.058a5.218 5.218 0 0 0 5.215 5.214V6.762a1.005 1.005 0 0 0-1.001-1.005zM23.013 0H11.455a5.215 5.215 0 0 0 5.215 5.215h2.129v2.057A5.215 5.215 0 0 0 24 12.483V1.005A1.005 1.005 0 0 0 23.013 0z" />
  </svg>
);

export interface TrackerProviderMeta {
  id: string;
  // The single supported instance for now. Multi-instance providers (e.g.
  // multiple Jira sites) would extend this; today every provider has one.
  instance: string;
  displayName: string;
  // Short label for the project page's binding tab strip (e.g. "GitHub").
  tabLabel: string;
  // Panel title used on the issue picker (e.g. "Start a sprint from a GitHub issue").
  panelTitle: string;
  // Per-issue noun in copy (e.g. "GitHub issue", "Jira issue").
  resourceLabel: string;
  hierarchy?: 'issue-type' | 'parent';
  // Frontend route the OAuth provider redirects to after the user grants
  // consent. Used by App.tsx's <Route> and any UI that surfaces the URL.
  callbackPath: string;
  // Method used by the callback page to exchange the code with the Collab API.
  callbackMethod?: 'GET' | 'POST';
  icon: (props: { className?: string }) => ReactNode;
  // OAuth-app registration help shown in the Admin panel.
  registration?: {
    url: string;
    label: string;
    steps: string[];
    scopeNote?: string;
  };
}

export const TRACKER_PROVIDERS: Record<string, TrackerProviderMeta> = {
  'github-issues': {
    id: 'github-issues',
    instance: 'public',
    displayName: 'GitHub Issues',
    tabLabel: 'GitHub',
    get panelTitle() {
      return uiI18n.t('trackerProviders.startASprintFromAGitHubIssue');
    },
    get resourceLabel() {
      return uiI18n.t('trackerProviders.githubIssue');
    },
    callbackPath: '/github/callback',
    icon: GitHubIcon,
    registration: {
      url: 'https://github.com/settings/developers',
      label: 'GitHub Developer Settings',
      get steps() {
        return [
          uiI18n.t('trackerProviders.openGitHubDeveloperSettingsOAuthAppsNew'),
          uiI18n.t('trackerProviders.chooseAnOAuthAppNotAGitHub'),
          uiI18n.t('trackerProviders.setHomepageURLToThisDeploymentS'),
          uiI18n.t('trackerProviders.setAuthorizationCallbackURLToTheValue'),
          uiI18n.t('trackerProviders.copyTheClientIDAndGenerateA'),
        ];
      },
    },
  },
  'jira-cloud': {
    id: 'jira-cloud',
    instance: 'cloud',
    displayName: 'Jira Cloud',
    tabLabel: 'Jira',
    get panelTitle() {
      return uiI18n.t('trackerProviders.startASprintFromAJiraIssue');
    },
    get resourceLabel() {
      return uiI18n.t('trackerProviders.jiraIssue');
    },
    hierarchy: 'issue-type',
    callbackPath: '/trackers/callback/jira-cloud',
    icon: JiraIcon,
    registration: {
      url: 'https://developer.atlassian.com/console/myapps',
      label: 'Atlassian Developer Console',
      get steps() {
        return [
          uiI18n.t('trackerProviders.openTheAtlassianDeveloperConsoleCreateOAuth'),
          uiI18n.t('trackerProviders.underPermissionsAddTheJiraAPIAnd'),
          uiI18n.t('trackerProviders.underAuthorizationSetTheCallbackURLTo'),
          uiI18n.t('trackerProviders.openTheSettingsTabAndCopyThe'),
        ];
      },
      get scopeNote() {
        return uiI18n.t('trackerProviders.offlineAccessIsRequiredToIssueRefresh');
      },
    },
  },
  'gitlab-issues': {
    id: 'gitlab-issues',
    instance: 'public',
    displayName: 'GitLab Issues',
    tabLabel: 'GitLab',
    get panelTitle() {
      return uiI18n.t('trackerProviders.startASprintFromAGitLabIssue');
    },
    get resourceLabel() {
      return uiI18n.t('trackerProviders.gitlabIssue');
    },
    callbackPath: '/gitlab/callback',
    icon: GitLabIcon,
    registration: {
      url: 'https://gitlab.com/-/profile/applications',
      label: 'GitLab User Settings → Applications',
      get steps() {
        return [
          uiI18n.t('trackerProviders.openGitLabUserSettingsApplicationsAddNew'),
          uiI18n.t('trackerProviders.setTheRedirectURIToTheValue'),
          uiI18n.t('trackerProviders.grantTheApiAndReadUserScopes'),
          uiI18n.t('trackerProviders.saveThenCopyTheApplicationIDClient'),
        ];
      },
      get scopeNote() {
        return uiI18n.t('trackerProviders.gitlabIssuesReuseYourGitLabConnectionConnecting');
      },
    },
  },
  'azure-boards': {
    id: 'azure-boards',
    instance: 'public',
    displayName: 'Azure Boards',
    tabLabel: 'Azure Boards',
    get panelTitle() {
      return uiI18n.t('trackerProviders.startAnIntentFromAnAzureBoards');
    },
    get resourceLabel() {
      return uiI18n.t('trackerProviders.workItem');
    },
    hierarchy: 'parent',
    callbackPath: '/azure-devops/callback',
    icon: AzureReposIcon,
  },
  'azure-devops': {
    id: 'azure-devops',
    instance: 'public',
    displayName: 'Azure Repos',
    tabLabel: 'Azure Repos',
    panelTitle: 'Azure Repos',
    get resourceLabel() {
      return uiI18n.t('trackerProviders.azureRepository');
    },
    callbackPath: '/azure-devops/callback',
    callbackMethod: 'POST',
    icon: AzureReposIcon,
    registration: {
      url: 'https://entra.microsoft.com/',
      label: 'Microsoft Entra admin center',
      get steps() {
        return [
          uiI18n.t('trackerProviders.openTheMicrosoftEntraAdminCenterAnd'),
          uiI18n.t('trackerProviders.goToEntraIDAppRegistrationsOpen'),
          uiI18n.t('trackerProviders.addTheCallbackURLBelowAsA'),
          uiI18n.t('trackerProviders.addDelegatedAzureDevOpsPermissionsForVso'),
          uiI18n.t('trackerProviders.createAClientSecretEnterItsValue'),
        ];
      },
    },
  },
  'bitbucket-issues': {
    id: 'bitbucket-issues',
    instance: 'public',
    // NOTE: this registry entry is the Bitbucket OAuth-app config carrier (its
    // callbackPath backs the git Connect flow, shared like GitHub/GitLab's
    // OAuth app). Bitbucket Issues as a tracker is not implemented, so the
    // display strings describe repository access, not an issue tracker.
    displayName: 'Bitbucket',
    tabLabel: 'Bitbucket',
    panelTitle: 'Bitbucket',
    get resourceLabel() {
      return uiI18n.t('trackerProviders.bitbucketRepository');
    },
    callbackPath: '/bitbucket/callback',
    icon: BitbucketIcon,
    registration: {
      url: 'https://bitbucket.org',
      label: 'Workspace settings → OAuth consumers',
      get steps() {
        return [
          uiI18n.t('trackerProviders.openBitbucketWorkspaceSettingsOAuthConsumersAdd'),
          uiI18n.t('trackerProviders.setTheCallbackURLToTheValue'),
          uiI18n.t('trackerProviders.grantTheAccountRepositoryRepositoryWritePullrequest'),
          uiI18n.t('trackerProviders.saveThenCopyTheKeyClientID'),
        ];
      },
      get scopeNote() {
        return uiI18n.t('trackerProviders.bitbucketIssuesReuseYourBitbucketConnectionConnecting');
      },
    },
  },
};

const FALLBACK_META: TrackerProviderMeta = {
  id: 'unknown',
  instance: '',
  get displayName() {
    return uiI18n.t('trackerProviders.tracker');
  },
  get tabLabel() {
    return uiI18n.t('trackerProviders.tracker');
  },
  get panelTitle() {
    return uiI18n.t('trackerProviders.startASprintFromATrackerIssue');
  },
  get resourceLabel() {
    return uiI18n.t('trackerProviders.issue');
  },
  callbackPath: '',
  icon: () => null,
};

export const getTrackerProvider = (id: string): TrackerProviderMeta =>
  TRACKER_PROVIDERS[id] ?? { ...FALLBACK_META, id, displayName: id, tabLabel: id };
