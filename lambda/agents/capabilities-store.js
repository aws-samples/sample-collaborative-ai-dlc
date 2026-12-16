// Stored capability discoveries.
//
// A discovery (the runtime's `capabilities` answer plus the Claude model list
// this Lambda reads itself with API keys) is the same for every request until
// one of its inputs changes. It costs a fresh runtime session, a credential
// lease and the CLIs' own lookups, so it is stored once per set of inputs and
// read back from the process table.
//
// THE KEY IS THE INVALIDATION. Every input this platform controls is part of
// the key by its revision: the runtime and the revision it serves, each
// effective credential, the sandbox policy and the inference region. A change
// to any of them yields a different key, so a discovery made before the change
// is never read after it. Writers of those inputs may fill the new key ahead of
// the first reader; nothing depends on that for correctness.
//
// What no revision covers changes outside the platform: the model catalogues
// of Kiro, bedrock-mantle and Bedrock, and a credential revoked at its
// provider. For those a discovery older than CAPABILITIES_MAX_AGE_MS is read
// again in the background by the request that finds it. An incomplete
// discovery (a lookup failed, or the runtime could not check whether a CLI is
// installed) is read again after CAPABILITIES_FAILED_MAX_AGE_MS, so a
// transient failure is not kept for an hour.
//
// A background read does not take away what is stored (index.js
// storeDiscovery): an incomplete one keeps what the stored discovery had for
// the part that failed (the list of the lookup, the entry of the CLI), and one
// the runtime did not answer is not stored. The last known answer is returned
// meanwhile and the read is tried again after CAPABILITIES_FAILED_MAX_AGE_MS;
// a discovery that no read replaces is removed when its retention ends.
//
// An input without a known revision makes the discovery unstorable (the key is
// null) and the caller probes as it did before this store existed.

import { createHash } from 'node:crypto';
import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { bindingIdentity } from '../shared/agent-auth-contracts.js';

export const CAPABILITIES_MAX_AGE_MS = 60 * 60 * 1000;
export const CAPABILITIES_FAILED_MAX_AGE_MS = 5 * 60 * 1000;
// How long a started background read is reported as running. Also the least
// time between two background reads of one key: a read that never finishes is
// not started again by every request.
export const CAPABILITIES_REFRESH_WINDOW_MS = 60 * 1000;
// A discovery nobody reads any more (its key was left behind by a change) is
// removed by the table's TTL.
export const CAPABILITIES_RETENTION_SECONDS = 7 * 24 * 60 * 60;
// Bump when the stored shape changes, so older records are not read.
const RECORD_VERSION = 1;
const SORT_KEY = 'DISCOVERY';

const partitionKey = (key) => `CAPABILITIES#${key}`;

// One credential's part of the key, or null when its revision is unknown.
//   - no credential: the provider has none, which is itself the input;
//   - a connection binding names its connection and policy revisions;
//   - a key binding names only its source, so the stored key's revision (from
//     the metadata broker) and, for a space key, the space are added.
const bindingKey = (binding, revision, projectId) => {
  if (!binding) return 'none';
  if (binding.version === 2) return bindingIdentity(binding);
  if (!revision) return null;
  return JSON.stringify([
    bindingIdentity(binding),
    revision,
    binding.source === 'space' ? (projectId ?? null) : null,
  ]);
};

// The key of a discovery, or `{ reason }` when it cannot be stored.
//   runtime            — { agentRuntimeArn, qualifier?, revision } (revision: what
//                        the runtime serves: an environment revision or the core
//                        runtime's version)
//   credentialBindings — provider -> binding | null, as sent to the runtime
//   revisions          — provider -> revision of the stored key (legacy bindings)
//   sandbox            — the captured sandbox policy the probe runs under
//   region             — the inference region the lists are read for
export const capabilitiesKey = ({
  runtime,
  credentialBindings,
  revisions = {},
  sandbox,
  region,
  projectId = null,
}) => {
  if (!runtime?.agentRuntimeArn) return { reason: 'no-runtime' };
  if (!runtime.revision) return { reason: 'runtime-revision-unknown' };
  if (!sandbox) return { reason: 'sandbox-policy-unknown' };
  const credentials = [];
  for (const provider of Object.keys(credentialBindings ?? {}).toSorted()) {
    const part = bindingKey(credentialBindings[provider], revisions[provider], projectId);
    if (part === null) return { reason: 'credential-revision-unknown' };
    credentials.push([provider, part]);
  }
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        RECORD_VERSION,
        runtime.agentRuntimeArn,
        runtime.qualifier ?? null,
        runtime.revision,
        credentials,
        sandbox,
        region ?? null,
      ]),
    )
    .digest('hex');
  return { key };
};

export const createCapabilitiesStore = ({
  ddb,
  tableName = () => process.env.V2_PROCESS_TABLE || '',
  now = () => Date.now(),
}) => {
  const itemKey = (key) => ({ pk: partitionKey(key), sk: SORT_KEY });

  // The stored discovery, or null when there is none:
  //   { discovery, storedAt, retryAt, refreshing }
  // `retryAt` is when a reader may start the next background read; `refreshing`
  // is true while one that was started is still expected to finish.
  const read = async (key) => {
    const { Item } = await ddb.send(new GetCommand({ TableName: tableName(), Key: itemKey(key) }));
    if (!Item?.payload) return null;
    return {
      discovery: JSON.parse(Item.payload),
      storedAt: Item.storedAt,
      retryAt: Item.retryAt,
      refreshing: (Item.refreshingUntil ?? 0) > now(),
    };
  };

  // `complete` is false for a discovery with a failed lookup or CLI check; it
  // is read again sooner. The payload is one string: it is nested model lists that nothing
  // queries, and a string costs far less to write and read than a map.
  const save = async (key, discovery, { complete }) => {
    const storedAt = now();
    await ddb.send(
      new PutCommand({
        TableName: tableName(),
        Item: {
          ...itemKey(key),
          payload: JSON.stringify(discovery),
          storedAt,
          retryAt: storedAt + (complete ? CAPABILITIES_MAX_AGE_MS : CAPABILITIES_FAILED_MAX_AGE_MS),
          // The table's TTL attribute (terraform: v2_executions).
          agentAuthTtl: Math.floor(storedAt / 1000) + CAPABILITIES_RETENTION_SECONDS,
        },
      }),
    );
  };

  // Take the one background read that is due for `record`. True for the reader
  // that got it; every other reader of the same record gets false. Until that
  // read stores its result, the next one is due after the failed-lookup age, so
  // a read that keeps failing is retried at that pace and not by every request.
  const claimRefresh = async (key, record) => {
    const at = now();
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: tableName(),
          Key: itemKey(key),
          UpdateExpression: 'SET retryAt = :next, refreshingUntil = :until',
          ConditionExpression: 'retryAt = :seen',
          ExpressionAttributeValues: {
            ':seen': record.retryAt,
            ':next': at + CAPABILITIES_FAILED_MAX_AGE_MS,
            ':until': at + CAPABILITIES_REFRESH_WINDOW_MS,
          },
        }),
      );
      return true;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  };

  // The claimed read could not be started: stop reporting it as running.
  const releaseRefresh = async (key) => {
    await ddb.send(
      new UpdateCommand({
        TableName: tableName(),
        Key: itemKey(key),
        UpdateExpression: 'REMOVE refreshingUntil',
        ConditionExpression: 'attribute_exists(pk)',
      }),
    );
  };

  return { read, save, claimRefresh, releaseRefresh, due: (record) => now() >= record.retryAt };
};

export default { capabilitiesKey, createCapabilitiesStore };
