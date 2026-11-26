import { api } from '@/services/api';
import { queryOptions, type QueryFunctionContext, type QueryKey } from '@tanstack/react-query';
import { qk } from './queryKeys';
import type { AdminUser } from '@/services/adminUsers';
import type {
  AgentCredentialStatus,
  AgentSettings,
  SpaceAgentCredentialStatus,
} from '@/services/agents';
import type { AidlcRelease, RegistrableProfile, ReleaseChannels } from '@/services/aidlcReleases';
import type { CodeCommitAdminConfig } from '@/services/codecommit';
import type {
  DefaultEnvironment,
  EnvironmentCapabilities,
  EnvironmentDetail,
  ManagedEnvironment,
  ManagedTool,
} from '@/services/environments';
import type { GitHubAdminConfig } from '@/services/gitProvider';
import type { NotificationDevices } from '@/services/notificationDevices';
import type {
  PlatformNotificationSettings,
  UserNotificationSettings,
  SlackNotificationSettings,
  SpaceNotificationSettings,
  SlackAccountSettings,
} from '@/services/notificationSettings';
import type { TrackerMigrationStatus } from '@/services/projects';
import type { ProjectSourceControlStatus } from '@/services/sourceControl';
import type { TrackerProviderStatus } from '@/services/trackers';

export const SETTINGS_STALE_MS = 30_000;
const PROVIDER_CONFIG_STALE_MS = 60_000;
// Slow to compute (seconds) and changes only on deploy or registration.
const AIDLC_PROFILES_STALE_MS = 10 * 60_000;

const get =
  <T>(path: string) =>
  ({ signal }: QueryFunctionContext) =>
    api.get<T>(path, { signal });

const summary = <T>(queryKey: QueryKey, path: string, staleTime = SETTINGS_STALE_MS) =>
  queryOptions({ queryKey, gcTime: 5 * 60_000, staleTime, queryFn: get<T>(path) });

// ── Space ──

export const spaceNotificationSettingsQuery = (projectId: string) =>
  summary<SpaceNotificationSettings>(
    qk.spaceNotificationSettings(projectId),
    `/projects/${encodeURIComponent(projectId)}/notification-settings`,
  );

export const projectCredentialsQuery = (projectId: string) =>
  summary<SpaceAgentCredentialStatus>(
    qk.projectCredentials(projectId),
    `/projects/${projectId}/agent-credentials`,
  );

// The answer depends on the viewer's role in the space: every read asks again,
// concurrent reads share one request.
export const sourceControlStatusQuery = (projectId: string) =>
  summary<ProjectSourceControlStatus>(
    qk.sourceControlStatus(projectId),
    `/projects/${projectId}/source-control`,
    0,
  );

// ── Account ──

export const personalCredentialsQuery = () =>
  summary<AgentCredentialStatus>(qk.personalCredentials(), '/users/me/agent-credentials');

export const personalNotificationSettingsQuery = () =>
  summary<UserNotificationSettings>(
    qk.personalNotificationSettings(),
    '/users/me/notification-settings',
  );

export const notificationDevicesQuery = () =>
  summary<NotificationDevices>(qk.notificationDevices(), '/users/me/notification-devices');

export const personalSlackAccountQuery = () =>
  summary<SlackAccountSettings>(qk.personalSlackAccount(), '/users/me/notification-settings/slack');

// ── Platform ──

export const platformNotificationSettingsQuery = () =>
  summary<PlatformNotificationSettings>(
    qk.platformNotificationSettings(),
    '/admin/notification-settings',
  );

export const slackNotificationSettingsQuery = () =>
  summary<SlackNotificationSettings>(
    qk.slackNotificationSettings(),
    '/admin/notification-settings/slack',
  );

export const adminUsersQuery = () => summary<AdminUser[]>(qk.adminUsers(), '/admin/users');

export const agentsSettingsQuery = () =>
  summary<AgentSettings>(qk.agentsSettings(), '/agents/settings');

export const trackerProvidersQuery = () =>
  summary<TrackerProviderStatus[]>(
    qk.trackerProviders(),
    '/trackers/providers',
    PROVIDER_CONFIG_STALE_MS,
  );

export const trackerMigrationQuery = () =>
  summary<TrackerMigrationStatus>(
    qk.trackerMigration(),
    '/admin/tracker-migration/status',
    PROVIDER_CONFIG_STALE_MS,
  );

export const githubAdminConfigQuery = () =>
  summary<GitHubAdminConfig>(
    qk.gitAdminConfig('github'),
    '/github/admin/config',
    PROVIDER_CONFIG_STALE_MS,
  );

export const codecommitAdminConfigQuery = () =>
  summary<CodeCommitAdminConfig>(
    qk.gitAdminConfig('codecommit'),
    '/codecommit/admin/config',
    PROVIDER_CONFIG_STALE_MS,
  );

export const environmentListQuery = (publishedOnly = false) =>
  summary<ManagedEnvironment[]>(
    qk.environmentList(publishedOnly),
    `/environments${publishedOnly ? '?published=true' : ''}`,
  );

export const environmentDefaultQuery = () =>
  summary<DefaultEnvironment>(qk.environmentDefault(), '/environments/settings/default');

// Starts a runtime probe server-side: read on mount only, never prefetch.
export const environmentCapabilitiesQuery = () =>
  summary<EnvironmentCapabilities>(qk.environmentCapabilities(), '/environments/capabilities');

// Builds move a revision on their own: the registry polls the selected detail
// while it builds, and writes invalidate every environment read.
export const environmentDetailQuery = (environmentId: string) =>
  summary<EnvironmentDetail>(
    qk.environmentDetail(environmentId),
    `/environments/${encodeURIComponent(environmentId)}`,
  );

export const toolsQuery = (publishedOnly = false) =>
  summary<ManagedTool[]>(
    qk.tools(publishedOnly),
    `/tools${publishedOnly ? '?published=true' : ''}`,
  );

export interface AidlcReleaseList {
  releases: AidlcRelease[];
  currentImporterRevision?: number;
}

export const aidlcReleasesQuery = () =>
  summary<AidlcReleaseList>(qk.aidlcReleases(), '/aidlc-releases');

export const aidlcChannelsQuery = () =>
  summary<ReleaseChannels>(qk.aidlcChannels(), '/aidlc-release-channels');

export const aidlcProfilesQuery = () =>
  queryOptions({
    ...summary<{ profiles: RegistrableProfile[] }>(
      qk.aidlcProfiles(),
      '/aidlc-release-profiles',
      AIDLC_PROFILES_STALE_MS,
    ),
    gcTime: AIDLC_PROFILES_STALE_MS,
  });
