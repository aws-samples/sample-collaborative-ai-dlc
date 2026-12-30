// The notification settings of the signed-in person and of the platform.
// Backed by the notification-settings Lambda:
//   GET /users/me/notification-settings  — what is in force for the caller
//   PUT /users/me/notification-settings  — replaces what the caller chose
//   GET /admin/notification-settings     — platform administrators
//   PUT /admin/notification-settings     — platform administrators
//   POST /admin/notification-settings/web-push/keys — generates the key pair
//        of browser push; platform administrators
//   PUT /admin/notification-settings/web-push — sets the contact of browser
//        push; platform administrators
//   /admin/notification-settings/teams — the Microsoft Teams bot: GET reads
//        it, PUT /app saves its credentials, POST /check checks them, DELETE
//        disconnects it; platform administrators
//   /users/me/notification-settings/teams — the Microsoft account of the
//        caller: GET reads it, POST /authorize and /callback link it with a
//        Microsoft sign-in, DELETE unlinks it
//   GET /projects/:id/notification-settings — space members
//   PUT /projects/:id/notification-settings — space owners
// The person is the authenticated identity: no request names one. The reads
// are the query factories in lib/settingsQueries.ts.
//
// Settings choose which kinds of notification a person gets, and the channels
// a kind is delivered on besides the bell. A kind that is switched off is not
// written for the person at all.

import { afterWrite, refreshAfterWrite } from '@/lib/afterWrite';
import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import { api } from './api';

export type NotificationChannelState = 'configured' | 'error' | 'not_configured';

/** A registered delivery channel and whether the platform has set it up. */
export interface NotificationChannel {
  id: string;
  label: string;
  description: string;
  state: NotificationChannelState;
  /** What the platform stored for the channel. Platform administrators only. */
  settings?: Record<string, unknown>;
}

/** The channel of browser push (`WEB_PUSH_CHANNEL` of the notification registry). */
export const WEB_PUSH_CHANNEL = 'web-push';

/** The settings of browser push, once a key pair was generated. */
export interface WebPushSettings {
  /** The public key of the platform. The private key is never returned. */
  publicKey: string;
  /** A `mailto:` or `https:` address the push services are given. */
  contact: string;
  /** Epoch milliseconds. */
  generatedAt: number;
}

export const webPushSettingsOf = (channel: NotificationChannel): WebPushSettings | undefined =>
  typeof channel.settings?.publicKey === 'string'
    ? (channel.settings as unknown as WebPushSettings)
    : undefined;

/** What the platform accepts as the contact of browser push. */
export const isWebPushContact = (contact: string): boolean =>
  /^mailto:[^\s@:]+@[^\s@]+\.[^\s@]+$/.test(contact) || /^https:\/\/[^\s/]+\.[^\s]+$/.test(contact);

/** A registered notification type with the person's or space's choices. */
export interface NotificationTypeSetting {
  id: string;
  label: string;
  description: string;
  enabled: boolean;
  /** Selected delivery channels. Delivery also requires a configured provider. */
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
  /** A signing secret is stored, so people can reply from Slack. */
  repliesEnabled: boolean;
  /** The app may read what people write to it, so they can type a reply. */
  typedReplies: boolean;
  workspace: { id: string; name: string } | null;
  checkedAt: number | null;
  issue: { code: string; message: string } | null;
  redirectUri: string;
}

// Space choices depend on the admin connection of a channel too. Include
// reads that started during the write, and restart any still returning the
// old state.
const spaceNotificationSettingsKeys = () =>
  queryClient
    .getQueryCache()
    .findAll({
      predicate: ({ queryKey }) =>
        queryKey[0] === 'project' && queryKey[2] === 'notification-settings',
    })
    .map(({ queryKey }) => queryKey);

const slackPath = '/admin/notification-settings/slack';
const refreshSlack = <T>(write: Promise<T>) =>
  write.finally(() =>
    refreshAfterWrite(
      qk.platformNotificationSettings(),
      qk.personalNotificationSettings(),
      qk.personalSlackAccount(),
      ...spaceNotificationSettingsKeys(),
    ),
  );

export const slackNotificationSettingsService = {
  saveApp: (
    revision: number,
    credentials: { clientId: string; clientSecret: string; signingSecret?: string },
  ) =>
    refreshSlack(
      api.put<SlackNotificationSettings>(`${slackPath}/app`, { revision, ...credentials }),
    ),
  authorize: (revision: number, typedReplies: boolean) =>
    api.post<{ url: string }>(`${slackPath}/authorize`, { revision, typedReplies }),
  callback: (code: string, state: string) =>
    refreshSlack(api.post<SlackNotificationSettings>(`${slackPath}/callback`, { code, state })),
  check: (revision: number) =>
    refreshSlack(api.post<SlackNotificationSettings>(`${slackPath}/check`, { revision })),
  disconnect: (revision: number) => refreshSlack(api.delete(slackPath, { revision })),
};

export interface TeamsNotificationSettings {
  revision: number;
  state: NotificationChannelState;
  appConfigured: boolean;
  tenantId: string | null;
  clientId: string | null;
  checkedAt: number | null;
  issue: { code: string; message: string } | null;
  /** The redirect URI people return to after the Microsoft sign-in; null while not configured. */
  accountRedirectUri: string | null;
}

export interface TeamsBotCredentials {
  tenantId: string;
  clientId: string;
  clientSecret: string;
}

const teamsPath = '/admin/notification-settings/teams';
const refreshTeams = <T>(write: Promise<T>) =>
  write.finally(() =>
    refreshAfterWrite(
      qk.platformNotificationSettings(),
      qk.teamsNotificationSettings(),
      qk.personalNotificationSettings(),
      qk.personalTeamsAccount(),
      ...spaceNotificationSettingsKeys(),
    ),
  );

export const teamsNotificationSettingsService = {
  saveApp: (revision: number, credentials: TeamsBotCredentials) =>
    refreshTeams(
      api.put<TeamsNotificationSettings>(`${teamsPath}/app`, { revision, ...credentials }),
    ),
  check: (revision: number) =>
    refreshTeams(api.post<TeamsNotificationSettings>(`${teamsPath}/check`, { revision })),
  disconnect: (revision: number) => refreshTeams(api.delete(teamsPath, { revision })),
};

export interface SlackAccountSettings {
  available: boolean;
  connected: boolean;
  workspace: { id: string; name: string } | null;
  account: { userId: string; displayName: string; workspaceId: string } | null;
}

const slackAccountPath = '/users/me/notification-settings/slack';
const refreshSlackAccount = <T>(write: Promise<T>) =>
  write.finally(() =>
    refreshAfterWrite(qk.personalSlackAccount(), qk.personalNotificationSettings()),
  );
export const slackAccountService = {
  authorize: () => api.post<{ url: string }>(`${slackAccountPath}/authorize`, {}),
  callback: (code: string, state: string) =>
    refreshSlackAccount(
      api.post<SlackAccountSettings>(`${slackAccountPath}/callback`, { code, state }),
    ),
  disconnect: () => refreshSlackAccount(api.delete(slackAccountPath, {})),
};

export interface TeamsAccountSettings {
  /** A platform administrator connected the bot. */
  available: boolean;
  /** The account is linked through the bot that is connected now. */
  connected: boolean;
  account: { displayName: string } | null;
}

const teamsAccountPath = '/users/me/notification-settings/teams';
const refreshTeamsAccount = <T>(write: Promise<T>) =>
  write.finally(() =>
    refreshAfterWrite(qk.personalTeamsAccount(), qk.personalNotificationSettings()),
  );
export const teamsAccountService = {
  authorize: () => api.post<{ url: string }>(`${teamsAccountPath}/authorize`, {}),
  callback: (code: string, state: string) =>
    refreshTeamsAccount(
      api.post<TeamsAccountSettings>(`${teamsAccountPath}/callback`, { code, state }),
    ),
  disconnect: () => refreshTeamsAccount(api.delete(teamsAccountPath, {})),
};

export interface SpaceNotificationSettings {
  types: NotificationTypeSetting[];
  channels: SpaceNotificationChannel[];
}

export interface SpaceNotificationChannel extends NotificationChannel {
  channelId: string;
  destination: {
    label: string;
    description: string;
    placeholder: string;
    pattern: string;
  };
}

export interface SpaceNotificationChoices {
  /** Replaces type choices when supplied. Omitted choices stay unchanged. */
  types?: NotificationTypeChoices;
  /** Updates only the named provider destinations. */
  channels?: Record<string, { channelId: string }>;
}

/** What a person chose. `channels` is left out to keep the default channels. */
export type NotificationTypeChoices = Record<string, { enabled: boolean; channels?: string[] }>;

export const notificationSettingsService = {
  saveSpace: (projectId: string, settings: SpaceNotificationChoices) =>
    afterWrite(
      api.put<{ saved: true }>(
        `/projects/${encodeURIComponent(projectId)}/notification-settings`,
        settings,
      ),
      qk.spaceNotificationSettings(projectId),
    ),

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

  // A key pair changes what every person can choose and which devices count,
  // so those reads are refreshed too.
  generatePushKeys: (contact: string) =>
    afterWrite(
      api.post<PlatformNotificationSettings>('/admin/notification-settings/web-push/keys', {
        contact,
      }),
      qk.platformNotificationSettings(),
      qk.personalNotificationSettings(),
      qk.notificationDevices(),
    ),

  savePushContact: (contact: string) =>
    afterWrite(
      api.put<PlatformNotificationSettings>('/admin/notification-settings/web-push', { contact }),
      qk.platformNotificationSettings(),
    ),
};
