// One-time use of an OAuth state.
//
// The signed state of an authorize URL names the account it was issued for and
// carries a random nonce. Issuing the state stores a record for that nonce;
// the callback removes it with a conditional delete, so exactly one
// presentation of a state gets through, whoever makes it and whatever the
// callback then answers. A second authorization code can therefore not be
// redeemed with the same state, by the account that started the authorization
// either. That is all it does: a provider's code is not tied to the state it
// came back with, and which account a code is stored for is decided by the
// callback's comparison of the signed-in caller with the account in the state.
//
// The records live in the git-provider-connections table, which every
// function with an OAuth callback (the Git providers and the Jira tracker) can
// already write: under a partition of their own, `oauth-state#<nonce hash>`,
// so no read of a person's connections sees them. A record that is never
// presented is removed by the table's TTL on `expiresAt`.

import { createHash, randomBytes } from 'node:crypto';
import { DeleteCommand, PutCommand } from '@aws-sdk/lib-dynamodb';

// The lifetime of the signed state. The callback checks the signed timestamp
// itself; this only decides when DynamoDB may remove an unused record.
const RECORD_TTL_SECONDS = 10 * 60;

const table = () => process.env.GIT_PROVIDER_CONNECTIONS_TABLE;

// Keyed by the hash, so the table never holds a value that is part of a state.
const recordKey = (nonce) => ({
  userId: `oauth-state#${createHash('sha256').update(nonce).digest('hex')}`,
  providerInstance: 'attempt',
});

/**
 * Create the nonce of a new state and its record.
 * @param {import('@aws-sdk/lib-dynamodb').DynamoDBDocumentClient} ddb
 * @param {number} [now] - milliseconds since the epoch
 * @returns {Promise<string>}
 */
const issueOAuthStateNonce = async (ddb, now = Date.now()) => {
  const nonce = randomBytes(32).toString('hex');
  await ddb.send(
    new PutCommand({
      TableName: table(),
      Item: {
        ...recordKey(nonce),
        createdAt: new Date(now).toISOString(),
        expiresAt: Math.floor(now / 1000) + RECORD_TTL_SECONDS,
      },
      ConditionExpression: 'attribute_not_exists(userId)',
    }),
  );
  return nonce;
};

/**
 * Use up the nonce of a presented state.
 * @param {import('@aws-sdk/lib-dynamodb').DynamoDBDocumentClient} ddb
 * @param {unknown} nonce - from the verified state; a state without one was not issued for one use
 * @returns {Promise<boolean>} false when the state has no nonce, or its record is gone
 */
const consumeOAuthStateNonce = async (ddb, nonce) => {
  if (typeof nonce !== 'string' || !nonce) return false;
  try {
    await ddb.send(
      new DeleteCommand({
        TableName: table(),
        Key: recordKey(nonce),
        ConditionExpression: 'attribute_exists(userId)',
      }),
    );
    return true;
  } catch (error) {
    if (error?.name === 'ConditionalCheckFailedException') return false;
    throw error;
  }
};

export { issueOAuthStateNonce, consumeOAuthStateNonce };
