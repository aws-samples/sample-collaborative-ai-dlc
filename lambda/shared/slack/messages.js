// Which Slack message was posted for what, so that a later event can change
// it or post below it. The items live in the notification settings table, whose
// time to live removes them. They hold IDs only, never the text of a message.
//
//   slack-message#<source event>  <conversation>#<time>  a message about a gate
//   slack-message#<source event>  settled                how that gate ended
//   slack-message#<recipient>     <discussion>           the first message about a
//                                                        discussion: its Slack thread
//   slack-message#thread#<conversation>  <time>          the discussion of that thread
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  NOTIFICATION_SETTINGS_PARTITION_KEY as PK,
  NOTIFICATION_SETTINGS_SORT_KEY as SK,
} from '../notification-settings.js';

export const SLACK_MESSAGE_PREFIX = 'slack-message#';
const SETTLED = 'settled';
const DAY_SECONDS = 86_400;
// A discussion that goes on longer gets a new message in the conversation, so
// that it does not stay hidden below an old one.
export const SLACK_THREAD_DAYS = 7;
// How long a reply can be typed in the thread.
const TYPED_REPLY_DAYS = 30;
// Longer than a notification of the gate can still be on its way.
const SETTLED_DAYS = 2;

export const createSlackMessages = ({ ddb, tableName, clock = Date.now }) => {
  const nowSeconds = () => Math.floor(clock() / 1000);
  const put = (partition, sort, fields) =>
    ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: { [PK]: `${SLACK_MESSAGE_PREFIX}${partition}`, [SK]: sort, ...fields },
      }),
    );
  // Time to live removes an item some time after it expired.
  const get = async (partition, sort) => {
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: tableName,
        Key: { [PK]: `${SLACK_MESSAGE_PREFIX}${partition}`, [SK]: sort },
        ConsistentRead: true,
      }),
    );
    return Item && Item.expiresAt > nowSeconds() ? Item : undefined;
  };

  return {
    // A gate ends once. Its end is stored before the messages are listed, and
    // delivery stores a message before it reads the end: whichever comes last
    // sees the other, so no message keeps asking for an answer.
    settleGate: (sourceEventId, settled) =>
      put(sourceEventId, SETTLED, {
        ...settled,
        expiresAt: nowSeconds() + SETTLED_DAYS * DAY_SECONDS,
      }),
    settledGate: (sourceEventId) => get(sourceEventId, SETTLED),
    saveGateMessage: (sourceEventId, message, expiresAtMs) =>
      put(sourceEventId, `${message.channelId}#${message.messageTs}`, {
        ...message,
        expiresAt: Math.ceil(expiresAtMs / 1000),
      }),
    async gateMessages(sourceEventId) {
      const messages = [];
      let ExclusiveStartKey;
      do {
        const page = await ddb.send(
          new QueryCommand({
            TableName: tableName,
            KeyConditionExpression: '#pk = :pk',
            ExpressionAttributeNames: { '#pk': PK },
            ExpressionAttributeValues: { ':pk': `${SLACK_MESSAGE_PREFIX}${sourceEventId}` },
            ConsistentRead: true,
            ExclusiveStartKey,
          }),
        );
        messages.push(...page.Items.filter((item) => item[SK] !== SETTLED));
        ({ LastEvaluatedKey: ExclusiveStartKey } = page);
      } while (ExclusiveStartKey);
      return messages;
    },
    // `target` is the discussion and the person the thread belongs to.
    async saveThread(recipientKey, target, thread) {
      await put(recipientKey, target.discussionId, {
        ...thread,
        expiresAt: nowSeconds() + SLACK_THREAD_DAYS * DAY_SECONDS,
      });
      await put(`thread#${thread.channelId}`, thread.messageTs, {
        ...target,
        expiresAt: nowSeconds() + TYPED_REPLY_DAYS * DAY_SECONDS,
      });
    },
    discussionOfThread: ({ channelId, messageTs }) => get(`thread#${channelId}`, messageTs),
    thread: get,
  };
};
