import { api } from '@/services/api';
import { queryOptions, type QueryFunctionContext, type QueryKey } from '@tanstack/react-query';
import { qk } from './queryKeys';
import type { AgentCredentialStatus, SpaceAgentCredentialStatus } from '@/services/agents';
import type { CodeCommitAdminConfig } from '@/services/codecommit';
import type { GitHubAdminConfig } from '@/services/gitProvider';
import type { NotificationDevices } from '@/services/notificationDevices';
import type {
  PlatformNotificationSettings,
  UserNotificationSettings,
  SlackNotificationSettings,
  SpaceNotificationSettings,
  SlackAccountSettings,
} from '@/services/notificationSettings';
import type { TrackerProviderStatus } from '@/services/trackers';

const SETTINGS_STALE_MS = 30_000;
const PROVIDER_CONFIG_STALE_MS = 60_000;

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

export const trackerProvidersQuery = () =>
  summary<TrackerProviderStatus[]>(
    qk.trackerProviders(),
    '/trackers/providers',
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
