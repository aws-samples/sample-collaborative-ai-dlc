import { api } from '@/services/api';
import { queryOptions, type QueryFunctionContext, type QueryKey } from '@tanstack/react-query';
import { qk } from './queryKeys';
import type { AgentCredentialStatus, SpaceAgentCredentialStatus } from '@/services/agents';
import type { NotificationDevices } from '@/services/notificationDevices';
import type {
  PlatformNotificationSettings,
  UserNotificationSettings,
  SlackNotificationSettings,
  SpaceNotificationSettings,
  SlackAccountSettings,
  TeamsAccountSettings,
  TeamsNotificationSettings,
} from '@/services/notificationSettings';

const SETTINGS_STALE_MS = 30_000;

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

export const personalTeamsAccountQuery = () =>
  summary<TeamsAccountSettings>(qk.personalTeamsAccount(), '/users/me/notification-settings/teams');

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

export const teamsNotificationSettingsQuery = () =>
  summary<TeamsNotificationSettings>(
    qk.teamsNotificationSettings(),
    '/admin/notification-settings/teams',
  );
