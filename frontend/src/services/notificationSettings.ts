// The notification settings of the signed-in person and of the platform.
// Backed by the notification-settings Lambda:
//   GET /users/me/notification-settings  — what is in force for the caller
//   PUT /users/me/notification-settings  — replaces what the caller chose
//   GET /admin/notification-settings     — platform administrators
//   PUT /admin/notification-settings     — platform administrators
// The person is the authenticated identity: no request names one. The reads
// are the query factories in lib/settingsQueries.ts.
//
// Settings choose which kinds of notification a person gets, and the channels
// a kind is delivered on besides the bell. A kind that is switched off is not
// written for the person at all.

import { afterWrite } from '@/lib/afterWrite';
import { qk } from '@/lib/queryKeys';
import { api } from './api';

export type NotificationChannelState = 'configured' | 'error' | 'not_configured';

/** A registered delivery channel and whether the platform has set it up. */
export interface NotificationChannel {
  id: string;
  label: string;
  description: string;
  state: NotificationChannelState;
}

/** A registered notification type with what is in force for the person. */
export interface NotificationTypeSetting {
  id: string;
  label: string;
  description: string;
  enabled: boolean;
  /** IDs of the configured channels the person is reached on while enabled. */
  channels: string[];
}

export interface UserNotificationSettings {
  types: NotificationTypeSetting[];
  channels: NotificationChannel[];
}

export interface PlatformNotificationSettings {
  /** How long a new notification is kept, in days. */
  retentionDays: number;
  retentionLimits: { minDays: number; maxDays: number; defaultDays: number };
  channels: NotificationChannel[];
}

export interface SlackNotificationSettings {
  revision: number;
  state: NotificationChannelState;
  appConfigured: boolean;
  clientId: string | null;
  workspace: { id: string; name: string } | null;
  checkedAt: number | null;
  issue: { code: string; message: string } | null;
  redirectUri: string;
}

const slackPath = '/admin/notification-settings/slack';
const refreshSlack = <T>(write: Promise<T>) =>
  afterWrite(write, qk.platformNotificationSettings(), qk.personalNotificationSettings());

export const slackNotificationSettingsService = {
  saveApp: (revision: number, clientId: string, clientSecret: string) =>
    refreshSlack(
      api.put<SlackNotificationSettings>(`${slackPath}/app`, { revision, clientId, clientSecret }),
    ),
  authorize: (revision: number) =>
    api.post<{ url: string }>(`${slackPath}/authorize`, { revision }),
  callback: (code: string, state: string) =>
    refreshSlack(api.post<SlackNotificationSettings>(`${slackPath}/callback`, { code, state })),
  check: (revision: number) =>
    refreshSlack(api.post<SlackNotificationSettings>(`${slackPath}/check`, { revision })),
  disconnect: (revision: number) => refreshSlack(api.delete(slackPath, { revision })),
};

/** What a person chose. `channels` is left out to keep the default channels. */
export type NotificationTypeChoices = Record<string, { enabled: boolean; channels?: string[] }>;

export const notificationSettingsService = {
  saveMine: (types: NotificationTypeChoices) =>
    afterWrite(
      api.put<UserNotificationSettings>('/users/me/notification-settings', { types }),
      qk.personalNotificationSettings(),
    ),

  savePlatform: (retentionDays: number) =>
    afterWrite(
      api.put<PlatformNotificationSettings>('/admin/notification-settings', { retentionDays }),
      qk.platformNotificationSettings(),
    ),
};
