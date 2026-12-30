// lambda/notification-delivery — delivers a new notification on the channels
// of its recipient. It runs on the stream of the notification store, so it
// sees the records the writer of the store has written
// (lambda/shared/notification-ingest.js), whatever produced it. The event
// source mapping drops the updates that are not a new notification (its own
// delivery entries, a read, a redaction) before they reach the function
// (terraform/modules/api/lambda/notification-delivery-stream-filters.json).
// It has no route. The event bus of the platform also hands it the notice that a
// gate ended, for the Slack messages about it (slack-settled.js).
//
// For each new notification it asks the notification settings for the
// channels of the recipient (lambda/shared/notification-settings.js): the
// channels the person chose for that type, among the ones that are
// configured. A type the person switched off has no record, so nothing
// arrives here for it.
//
// A record of the stream shows a notification as it was written. Before the
// function sends it, it reads the record as the store holds it at that time,
// and sends that: a notification that was deleted in the meantime, or that a
// newer occurrence replaced, is not sent, nor is one the person read in the
// meantime, and text that was taken out of it (a redacted message) is not in
// what is sent. A record that is handled again
// after a failure is read again as well.
//
// Four channels are delivered today:
//   in-app    the notification is sent to the personal channel of the person
//             on the WebSocket of the platform (lambda/shared/ws-fanout.js).
//             The open applications of that person show it. A person who has
//             no application open gets nothing on this channel: the
//             notification is in the inbox.
//   web-push  the notification is sent as a Web Push message to every device
//             the person registered (web-push.js). The browser shows it, also
//             while the application is closed.
//
//   slack     a summary and link to a verified personal account or the space's
//             configured Slack channel (slack.js). Space records use only
//             their space settings, independently of personal recipients.
//   teams     a summary and link to the Microsoft account a person linked,
//             or to the space's configured Microsoft Teams channel
//             (teams.js). Space records use only their space settings, as
//             for Slack.
//
// A batch of the stream is answered record by record: a record that failed is
// handled again, a limited number of times, and so are the records after it in
// the stream, which may have been delivered already. So a channel a
// notification was sent on is recorded on the notification
// (recordNotificationDelivery of the notification store), and a record that is
// handled again is sent only on the channels that are not recorded as sent.
// Slack and Teams claim and record their own attempts (slack.js, teams.js);
// in-app and browser push are recorded here. A browser shows a push
// notification again that the person dismissed or opened, so browser push
// also keeps what a push service answers to itself (web-push.js): a record
// fails only when something of the platform could not be read.
//
// No log line holds the text of a notification, an excerpt or a name.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SSMClient } from '@aws-sdk/client-ssm';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import { notificationEntryOf } from '../shared/notification-entry.js';
import { createNotificationPushDevices } from '../shared/notification-push-devices.js';
import {
  IN_APP_CHANNEL,
  TEAMS_CHANNEL,
  WEB_PUSH_CHANNEL,
} from '../shared/notification-registry.js';
import { createNotificationSettings } from '../shared/notification-settings.js';
import { createNotificationStore } from '../shared/notification-store.js';
import {
  isExpired,
  toNotificationRecord,
  userIdOfPersonalKey,
  spaceIdOfRecipientKey,
} from '../shared/notification-store-record.js';
import { createVapidPrivateKeyStore } from '../shared/notification-vapid.js';
import { sendToPersonalChannel } from '../shared/ws-fanout.js';
import { createWebPushSender } from './web-push.js';
import { createSlackSender } from './slack.js';
import { createSlackSettler } from './slack-settled.js';
import { gateOfSettledNotice, isGateSettledNotice } from '../shared/gate-settled-notice.js';
import { createSlackMessages } from '../shared/slack/messages.js';
import { createSlackStore } from '../shared/slack/store.js';
import { createSlackClient } from '../shared/slack/client.js';
import { createDeliveryTeamsClient, createTeamsSender } from './teams.js';
import { createTeamsStore } from '../shared/teams/store.js';
import { membershipStore } from '../shared/space-membership.js';

const logger = new Logger({ persistentKeys: { component: 'notification-delivery' } });

// The number of notifications of one batch that are delivered at one time.
const DELIVERY_CONCURRENCY = 10;

// The message the application receives for a notification: the entry the
// inbox shows for the same record.
export const NOTIFICATION_ACTION = 'notification';

// How a notification is delivered on each channel. A channel the settings
// name and this function does not deliver is left out.
const channelSenders = {
  [IN_APP_CHANNEL]: ({ userId, record }) =>
    sendToPersonalChannel(userId, {
      action: NOTIFICATION_ACTION,
      notification: notificationEntryOf(record),
    }),
  [WEB_PUSH_CHANNEL]: (notification) => sendWebPush(notification),
  slack: (notification) => sendSlack(notification),
  [TEAMS_CHANNEL]: (notification) => sendTeams(notification),
};

// The notification settings, the notification store and the sender of browser
// push, each on the table or the parameter the environment names and created
// when it is first used.
let sharedDdb;
const ddb = () => (sharedDdb ??= DynamoDBDocumentClient.from(new DynamoDBClient({})));
let sharedSettings;
const settings = () => (sharedSettings ??= createNotificationSettings({ ddb: ddb() }));
const defaultChannelsOf = (recipient) => settings().getDeliveryChannels(recipient);
const defaultSpaceChannelsOf = async (recipient) =>
  (await settings().getSpaceDeliveryDestinations(recipient)).map(({ channel }) => channel);
let sharedStore;
const notifications = () => (sharedStore ??= createNotificationStore({ ddb: ddb() }));
const defaultStoredOf = (key) => notifications().getNotification(key);
// Records that a notification was sent on a channel. The occurrence is named,
// so that the entry never lands on a newer occurrence that replaced the record
// in the meantime: that one was not sent yet.
const defaultRecordSent = ({ record, channel }) =>
  notifications().recordNotificationDelivery({
    recipientKey: record.recipientKey,
    notificationId: record.notificationId,
    channel,
    outcome: { status: 'sent' },
    expectedOccurrence: record,
  });
// The channels whose delivery this function records. Slack and Teams claim a
// channel before they post and record the outcome themselves (slack.js,
// teams.js).
const RECORDED_HERE = new Set([IN_APP_CHANNEL, WEB_PUSH_CHANNEL]);
let sharedWebPush;
const sendWebPush = (notification) => {
  sharedWebPush ??= createWebPushSender({
    devices: createNotificationPushDevices({ ddb: ddb() }),
    channelSettings: (options) => settings().getChannelSettings(WEB_PUSH_CHANNEL, options),
    privateKey: createVapidPrivateKeyStore({ ssm: new SSMClient({}) }).get,
    logger,
  });
  return sharedWebPush(notification);
};
const slackDeps = () => ({
  store: createSlackStore({
    ddb: ddb(),
    secrets: new SecretsManagerClient({}),
    tableName: process.env.NOTIFICATION_SETTINGS_TABLE,
    appSecretId: process.env.SLACK_APP_SECRET_ARN,
    tokenSecretId: process.env.SLACK_TOKEN_SECRET_ARN,
  }),
  client: createSlackClient(),
  messages: createSlackMessages({
    ddb: ddb(),
    tableName: process.env.NOTIFICATION_SETTINGS_TABLE,
  }),
  notifications: notifications(),
  platformUrl: process.env.PLATFORM_URL,
  logger,
});
let sharedSlack;
const sendSlack = (notification) => {
  sharedSlack ??= createSlackSender({
    ...slackDeps(),
    ddb: ddb(),
    settingsTableName: process.env.NOTIFICATION_SETTINGS_TABLE,
    settings: settings(),
    memberships: membershipStore,
  });
  return sharedSlack(notification);
};
let sharedSettler;
const settleGate = (gate) => {
  sharedSettler ??= createSlackSettler(slackDeps());
  return sharedSettler(gate);
};
let sharedTeams;
const sendTeams = (notification) => {
  sharedTeams ??= createTeamsSender({
    ddb: ddb(),
    settingsTableName: process.env.NOTIFICATION_SETTINGS_TABLE,
    settings: settings(),
    memberships: membershipStore,
    store: createTeamsStore({
      ddb: ddb(),
      secrets: new SecretsManagerClient({}),
      tableName: process.env.NOTIFICATION_SETTINGS_TABLE,
      appSecretId: process.env.TEAMS_APP_SECRET_ARN,
    }),
    client: createDeliveryTeamsClient(),
    notifications: notifications(),
    platformUrl: process.env.PLATFORM_URL,
    logger,
  });
  return sharedTeams(notification);
};

// The value of an attribute of a stream image. A record of the notification
// store holds text, numbers and maps of them
// (lambda/shared/notification-store-record.js), so these are the kinds that
// are read; an attribute of another kind is left out.
const valueOf = (attribute) => {
  if (typeof attribute?.S === 'string') return attribute.S;
  if (typeof attribute?.N === 'string') return Number(attribute.N);
  if (attribute?.M) return itemOf(attribute.M);
  return undefined;
};
const itemOf = (image) =>
  Object.fromEntries(
    Object.entries(image)
      .map(([name, attribute]) => [name, valueOf(attribute)])
      .filter(([, value]) => value !== undefined),
  );

// The new notification a record of the stream shows, or `undefined`.
//   INSERT  a notification that was created
//   MODIFY  a notification that a newer occurrence replaced: its new image is
//           unread and has no delivery outcome. A read update and a delivery
//           update change a notification that was delivered before. So does a
//           display replacement (the text of a redacted message is taken
//           out): its new image has `displayReplacedAt`, which the record of
//           a newer occurrence never has.
//   REMOVE  a notification that expired
// The filter of the event source mapping
// (terraform/modules/api/lambda/notification-delivery-stream-filters.json)
// drops most of the records left out here before they reach the function;
// test/stream-filter.test.js keeps the two in agreement. This check stays:
// the filter names the channels of the store one by one.
const newNotificationOf = ({ eventName, dynamodb }) => {
  if (!dynamodb?.NewImage || (eventName !== 'INSERT' && eventName !== 'MODIFY')) return undefined;
  const record = toNotificationRecord(itemOf(dynamodb.NewImage));
  if (eventName === 'MODIFY') {
    const delivered = Object.keys(record.delivery ?? {}).length > 0;
    const displayReplaced = record.displayReplacedAt !== undefined;
    if (record.readAt !== undefined || delivered || displayReplaced) return undefined;
  }
  return record;
};

// Whether the stored record still shows the notification that was written:
// the same occurrence of its source event. A newer occurrence takes another
// time or, at the same time, another ID
// (lambda/shared/notification-store.js), and has a record of the stream of
// its own.
const showsSameOccurrence = (stored, written) =>
  stored.createdAt === written.createdAt && stored.occurrenceId === written.occurrenceId;

// Whether the stored record shows that the notification was sent on a channel.
const wasSentOn = (record, channel) => record.delivery?.[channel]?.status === 'sent';

// The error of a library names a field and a reason, or an operation; its
// cause may hold values of the notification, so only its name is logged.
const failureFields = (error) => ({
  errorName: error?.name,
  ...(error?.code ? { errorCode: error.code } : {}),
  ...(error?.operation ? { operation: error.operation } : {}),
  ...(error?.cause?.name ? { causeName: error.cause.name } : {}),
});

// `channelsOf({ userId, eventType })` gives the channels a notification is
// delivered on; by default the notification settings on the table the
// environment names. `storedOf({ recipientKey, notificationId })` gives the
// record as it is stored now, or `null` when there is none; by default the
// notification store on the table the environment names. `senders` holds how
// each channel is delivered. The returned function answers one batch of the
// stream with the records that failed. `spaceChannelsOf` resolves shared
// destinations through the space settings. `recordSent({ record, channel })`
// records that the record was sent on an in-app or browser push channel; by
// default on the notification store.
export const createNotificationDeliveryHandler =
  ({
    channelsOf = defaultChannelsOf,
    spaceChannelsOf = defaultSpaceChannelsOf,
    storedOf = defaultStoredOf,
    senders = channelSenders,
    recordSent = defaultRecordSent,
    logger: log,
    clock = () => Date.now(),
  }) =>
  async (event) => {
    const records = event?.Records ?? [];
    const batchItemFailures = [];

    // Sends the record on one channel and, for in-app and browser push,
    // records that it was sent. The notification was sent even when that
    // record cannot be written: failing the record would send it again on
    // every channel. Only a repeat of this channel remains possible, should
    // the record come back for another one.
    const sendOn = async (channel, { recipient, record, sequenceNumber }) => {
      await senders[channel]({ ...recipient, record });
      if (!RECORDED_HERE.has(channel)) return;
      try {
        await recordSent({ record, channel });
      } catch (error) {
        log.warn('Notification delivery not recorded', {
          event: 'NotificationDeliveryNotRecorded',
          sequenceNumber,
          channel,
          ...failureFields(error),
        });
      }
    };

    const deliver = async (streamRecord) => {
      const written = newNotificationOf(streamRecord);
      if (!written || isExpired(written, clock())) return;
      const userId = userIdOfPersonalKey(written.recipientKey);
      const spaceId = spaceIdOfRecipientKey(written.recipientKey);
      if (!userId && (!spaceId || spaceId !== written.projectId)) return;
      const recipient = userId ? { userId } : { spaceId };
      const channels = await (userId ? channelsOf : spaceChannelsOf)({
        ...recipient,
        eventType: written.eventType,
      });
      if (!channels.some((channel) => senders[channel])) return;
      // Read last, so that what is sent is what the store holds at that time.
      const record = await storedOf(written);
      if (!record || !showsSameOccurrence(record, written)) return;
      // The person opened it already, in the inbox or from another device.
      if (record.readAt !== undefined) return;
      // A channel it was sent on before is left out. Every other channel is
      // given its turn: one that fails does not cut another short. The record
      // then counts as failed.
      const pending = channels.filter((channel) => senders[channel] && !wasSentOn(record, channel));
      const sequenceNumber = streamRecord.dynamodb?.SequenceNumber;
      const sent = await Promise.allSettled(
        pending.map((channel) => sendOn(channel, { recipient, record, sequenceNumber })),
      );
      const failed = sent.find(({ status }) => status === 'rejected');
      if (failed) throw failed.reason;
    };

    let next = 0;
    const worker = async () => {
      while (next < records.length) {
        const streamRecord = records[next];
        next += 1;
        try {
          await deliver(streamRecord);
        } catch (error) {
          const sequenceNumber = streamRecord.dynamodb?.SequenceNumber;
          log.error('Notification not delivered', {
            event: 'NotificationDeliveryFailed',
            sequenceNumber,
            ...failureFields(error),
          });
          batchItemFailures.push({ itemIdentifier: sequenceNumber });
        }
      }
    };
    await Promise.all(Array.from({ length: DELIVERY_CONCURRENCY }, worker));
    return { batchItemFailures };
  };

const deliverBatch = createNotificationDeliveryHandler({ logger });

export const handler = async (event, context) => {
  if (context) logger.addContext(context);
  if (isGateSettledNotice(event)) {
    const gate = gateOfSettledNotice(event);
    if (gate) await settleGate(gate);
    return;
  }
  return deliverBatch(event);
};
