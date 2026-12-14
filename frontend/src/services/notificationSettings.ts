// The notification settings of the signed-in person and of the platform.
// Backed by the notification-settings Lambda:
//   GET /users/me/notification-settings  — what is in force for the caller
//   PUT /users/me/notification-settings  — replaces what the caller chose
//   GET /admin/notification-settings     — platform administrators
//   PUT /admin/notification-settings     — platform administrators
// The person is the authenticated identity: no request names one. The reads
// are the query factories in lib/settingsQueries.ts.
//
// Settings choose the channels a notification is delivered on. Every
// notification is in the inbox, whatever is chosen here.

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
