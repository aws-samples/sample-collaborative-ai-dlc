// Archiving a space instead of deleting it. A platform setting decides whether
// a Space Owner's delete archives; `archived_at` on the Project vertex is the
// archived state. `fetchMembershipRole` gives nobody a role in an archived
// space, so its data and memberships stay in place but out of reach until a
// platform admin restores the space or deletes it permanently.

import gremlin from 'gremlin';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { getVal } from './trackers.js';

const { cardinality } = gremlin.process;
const settingKey = { pk: 'SETTINGS#SPACE_DELETION', sk: 'CURRENT' };

// Read failures propagate: a delete must never become permanent because the
// setting could not be read.
export const readArchiveDeletedSpaces = async (ddb) => {
  const { Item } = await ddb.send(
    new GetCommand({
      TableName: process.env.ACCESS_TABLE,
      Key: settingKey,
      ConsistentRead: true,
    }),
  );
  return Item?.enabled === true;
};

export const writeArchiveDeletedSpaces = (ddb, enabled) =>
  ddb.send(
    new PutCommand({ TableName: process.env.ACCESS_TABLE, Item: { ...settingKey, enabled } }),
  );

export const isSpaceArchived = (g, spaceId) =>
  g.V().has('Project', 'id', spaceId).has('archived_at').hasNext();

export const listArchivedSpaces = async (g) => {
  const rows = await g
    .V()
    .hasLabel('Project')
    .has('archived_at')
    .valueMap('id', 'name', 'archived_at', 'archived_by')
    .toList();
  return rows
    .map((v) => ({
      id: getVal(v, 'id'),
      name: getVal(v, 'name') || '',
      archivedAt: getVal(v, 'archived_at'),
      archivedBy: getVal(v, 'archived_by') || '',
    }))
    .toSorted((a, b) => b.archivedAt.localeCompare(a.archivedAt));
};

const clearArchived = (g, spaceId) =>
  g.V().has('Project', 'id', spaceId).properties('archived_at', 'archived_by').drop().next();

const refuseLiveRuns = async (processStore, projectId) => {
  const live = await Promise.all(
    ['CREATED', 'RUNNING'].map((status) =>
      processStore.listProjectExecutions({ projectId, status, limit: 1 }),
    ),
  );
  if (live.flat().length)
    throw Object.assign(
      new Error(
        'This space has running work. Wait until it finishes or needs input, then try again.',
      ),
      { statusCode: 409 },
    );
};

export const archiveSpace = async ({ g, processStore, memberships, spaceId, actorId, actor }) => {
  await refuseLiveRuns(processStore, spaceId);
  await g
    .V()
    .has('Project', 'id', spaceId)
    .property(cardinality.single, 'archived_by', actor)
    .property(cardinality.single, 'archived_at', new Date().toISOString())
    .next();
  try {
    // A run may have started between the first check and the write.
    await refuseLiveRuns(processStore, spaceId);
    await memberships.recordSpaceEvent({ spaceId, actorId, action: 'space-archived' });
  } catch (error) {
    await clearArchived(g, spaceId);
    throw error;
  }
};

export const restoreSpace = async ({ g, memberships, spaceId, actorId }) => {
  await memberships.recordSpaceEvent({ spaceId, actorId, action: 'space-restored' });
  await clearArchived(g, spaceId);
};
