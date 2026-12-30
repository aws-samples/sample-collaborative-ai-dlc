import { randomUUID } from 'node:crypto';
import {
  normalizeExcludedRoles,
  normalizeLocalRoles,
  normalizeRoleMappings,
} from './business-roles.js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  BatchGetCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';

export const membershipKey = (spaceId, userId) => ({
  pk: `SPACE#${spaceId}`,
  sk: `MEMBER#${userId}`,
});

// A pending request to join a discoverable space. It stores `requesterId`, not
// `userId`, so it stays out of the by-user index and never counts as membership.
export const accessRequestKey = (spaceId, requesterId) => ({
  pk: `SPACE#${spaceId}`,
  sk: `REQUEST#${requesterId}`,
});

// Business-role mappings saved from the Platform admin UI: one item per
// configured SSO connection. No userId field, so the by-user GSI skips it.
export const ssoMappingKey = (providerId) => ({ pk: 'PLATFORM', sk: `SSO#${providerId}` });

// SSO claims recorded at each federated sign-in (and once by the deployment
// backfill): the provider, the configured source attribute and its raw claim
// values, never calculated roles, so mapping changes apply on the next read.
// The subject is not named `userId`, so the by-user GSI skips the item.
export const ssoClaimsKey = (subject) => ({ pk: `USER#${subject}`, sk: 'SSO' });
export const userDeletionKey = (subject) => ({ pk: `USER#${subject}`, sk: 'DELETION' });
const userCleanupCheckKey = (subject) => ({ pk: `USER#${subject}`, sk: 'CLEANUP_CHECK' });

// Stay clearly below DynamoDB's 400 KB item limit for the mapping and its audit
// record; the serialized form approximates the stored item size.
const MAX_ITEM_BYTES = 350_000;

// Accepted only at the API/migration boundary. Persisted access roles are owner, member, and viewer.
export const normalizeMembershipRole = (role) => (role === 'admin' ? 'owner' : role);
const validRole = (role) => ['owner', 'member', 'viewer'].includes(role);
// A batch read takes 100 keys, and may leave some of them for the next call.
const BATCH_READ_KEYS = 100;
const BATCH_READ_ATTEMPTS = 5;
const conflict = () =>
  Object.assign(new Error('Membership changed. Reload and try again.'), { statusCode: 409 });

const encodeToken = (key) => (key ? Buffer.from(JSON.stringify(key)).toString('base64url') : null);
const decodeToken = (token, expected) => {
  if (!token) return undefined;
  try {
    const key = JSON.parse(Buffer.from(token, 'base64url').toString());
    if (
      typeof key.pk !== 'string' ||
      typeof key.sk !== 'string' ||
      !Object.entries(expected).every(([field, value]) => key[field] === value)
    )
      throw new Error();
    return key;
  } catch {
    throw Object.assign(new Error('Invalid continuation token'), { statusCode: 400 });
  }
};

export const createMembershipStore = ({
  ddb = DynamoDBDocumentClient.from(new DynamoDBClient({})),
  accessTable = process.env.ACCESS_TABLE,
  auditTable = process.env.AUDIT_TABLE,
  now = () => new Date().toISOString(),
} = {}) => {
  const query = async (input, expected, token) => {
    const result = await ddb.send(
      new QueryCommand({
        ...input,
        Limit: 50,
        ExclusiveStartKey: decodeToken(token, expected),
      }),
    );
    return { items: result.Items || [], nextToken: encodeToken(result.LastEvaluatedKey) };
  };
  const get = async (spaceId, userId) => {
    if (!spaceId || !userId) return null;
    const result = await ddb.send(
      new GetCommand({
        TableName: accessTable,
        Key: membershipKey(spaceId, userId),
        ConsistentRead: true,
      }),
    );
    return validRole(result.Item?.membershipRole) ? result.Item : null;
  };
  // The people of `userIds` who are members of the space, in the order given:
  // one read per 100 people. The writer of the notification store asks this
  // before it writes a record (lambda/shared/notification-ingest.js).
  const membersAmong = async (spaceId, userIds) => {
    const people = [...new Set(userIds)];
    const members = new Set();
    for (let start = 0; start < people.length; start += BATCH_READ_KEYS) {
      let Keys = people
        .slice(start, start + BATCH_READ_KEYS)
        .map((userId) => membershipKey(spaceId, userId));
      for (let attempt = 0; Keys.length > 0; attempt += 1) {
        if (attempt === BATCH_READ_ATTEMPTS) {
          throw new Error('The access table did not answer every key');
        }
        const { Responses, UnprocessedKeys } = await ddb.send(
          new BatchGetCommand({
            RequestItems: { [accessTable]: { Keys, ConsistentRead: true } },
          }),
        );
        for (const item of Responses?.[accessTable] ?? []) {
          if (validRole(item.membershipRole)) members.add(item.userId);
        }
        Keys = UnprocessedKeys?.[accessTable]?.Keys ?? [];
      }
    }
    return people.filter((userId) => members.has(userId));
  };
  const listMembers = (spaceId, token) =>
    query(
      {
        TableName: accessTable,
        ConsistentRead: true,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        ExpressionAttributeValues: { ':pk': `SPACE#${spaceId}`, ':prefix': 'MEMBER#' },
      },
      { pk: `SPACE#${spaceId}` },
      token,
    );
  const listOwners = (spaceId, token) =>
    query(
      {
        TableName: accessTable,
        ConsistentRead: true,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        FilterExpression: 'membershipRole = :owner',
        ExpressionAttributeValues: {
          ':pk': `SPACE#${spaceId}`,
          ':prefix': 'MEMBER#',
          ':owner': 'owner',
        },
      },
      { pk: `SPACE#${spaceId}` },
      token,
    );
  const listUserSpaces = (userId, token) =>
    query(
      {
        TableName: accessTable,
        IndexName: 'by-user',
        KeyConditionExpression: 'userId = :userId',
        ExpressionAttributeValues: { ':userId': userId },
      },
      { userId },
      token,
    );
  const listHistory = (spaceId, { from, to, token } = {}) => {
    for (const time of [from, to]) {
      if (time && (!Number.isFinite(Date.parse(time)) || new Date(time).toISOString() !== time)) {
        throw Object.assign(new Error('History dates must be ISO timestamps'), { statusCode: 400 });
      }
    }
    if (from && to && from > to) {
      throw Object.assign(new Error('History range is reversed'), { statusCode: 400 });
    }
    return query(
      {
        TableName: auditTable,
        ConsistentRead: true,
        ScanIndexForward: false,
        KeyConditionExpression: 'pk = :pk AND sk BETWEEN :from AND :to',
        ExpressionAttributeValues: {
          ':pk': `SPACE#${spaceId}`,
          ':from': `AUDIT#${from || ''}`,
          ':to': `AUDIT#${to || '\uffff'}#\uffff`,
        },
      },
      { pk: `SPACE#${spaceId}` },
      token,
    );
  };
  const getUserDeletion = async (userId) => {
    const result = await ddb.send(
      new GetCommand({
        TableName: accessTable,
        Key: userDeletionKey(userId),
        ConsistentRead: true,
      }),
    );
    return result.Item || null;
  };
  const userNotDeleting = (userId) => ({
    ConditionCheck: {
      TableName: accessTable,
      Key: userDeletionKey(userId),
      ConditionExpression: 'attribute_not_exists(pk)',
    },
  });
  const findOtherOwner = async (spaceId, userId, { includeDeleting = false } = {}) => {
    let nextToken;
    do {
      const page = await listMembers(spaceId, nextToken);
      for (const owner of page.items) {
        if (
          owner.userId !== userId &&
          owner.membershipRole === 'owner' &&
          (includeDeleting || !(await getUserDeletion(owner.userId)))
        )
          return owner;
      }
      nextToken = page.nextToken;
    } while (nextToken);
    return null;
  };
  const hasOtherOwner = async (spaceId, userId) =>
    Boolean(await findOtherOwner(spaceId, userId, { includeDeleting: true }));
  const change = async (
    {
      spaceId,
      userId,
      actorId,
      role,
      before = null,
      action,
      changeId = randomUUID(),
      migration = false,
      localRoles,
      excludedRoles,
      remainingOwner,
      // 'clear' drops any pending access request with the change; 'approve'
      // also requires one, so a withdrawn request can't be approved.
      accessRequest,
    },
    userDeletion = false,
    finalWrites = [],
  ) => {
    if (role !== null && !validRole(role)) throw new Error('Invalid membership role');
    // Role-list updates change exactly one field and leave membership intact.
    const roleField =
      localRoles !== undefined
        ? { name: 'localRoles', roles: normalizeLocalRoles(localRoles) }
        : excludedRoles !== undefined
          ? { name: 'excludedRoles', roles: normalizeExcludedRoles(excludedRoles) }
          : null;
    const timestamp = now();
    const key = membershipKey(spaceId, userId);
    const after =
      role === null
        ? null
        : {
            ...before,
            ...key,
            userId,
            membershipRole: role,
            createdAt: before?.createdAt || timestamp,
            updatedAt: timestamp,
            revision: changeId,
            ...(roleField ? { [roleField.name]: roleField.roles } : {}),
          };
    const condition =
      before && !migration
        ? {
            ConditionExpression: 'revision = :revision',
            ExpressionAttributeValues: { ':revision': before.revision },
          }
        : { ConditionExpression: 'attribute_not_exists(pk)' };
    if (!migration && !userDeletion && action !== 'space-created' && actorId === userId) {
      condition.ConditionExpression += ' AND membershipRole = :owner';
      condition.ExpressionAttributeValues = {
        ...condition.ExpressionAttributeValues,
        ':owner': 'owner',
      };
    }
    const writes = [
      roleField
        ? {
            Update: {
              TableName: accessTable,
              Key: key,
              ...condition,
              UpdateExpression: `SET ${roleField.name} = :roles, updatedAt = :timestamp, revision = :next`,
              ExpressionAttributeValues: {
                ...condition.ExpressionAttributeValues,
                ':roles': roleField.roles,
                ':timestamp': timestamp,
                ':next': changeId,
              },
            },
          }
        : after
          ? { Put: { TableName: accessTable, Item: after, ...condition } }
          : { Delete: { TableName: accessTable, Key: key, ...condition } },
      {
        Put: {
          TableName: auditTable,
          Item: {
            pk: key.pk,
            sk: `AUDIT#${timestamp}#${changeId}`,
            spaceId,
            actorId,
            action,
            targetUserId: userId,
            before: roleField ? before[roleField.name] || [] : before,
            after: roleField ? roleField.roles : after,
            timestamp,
            changeId,
          },
          ConditionExpression: 'attribute_not_exists(pk)',
        },
      },
    ];
    // A stable subject being deleted cannot acquire new memberships, including
    // by creating a space, while Cognito deletion is being retried.
    if (after) writes.push(userNotDeleting(userId));
    if (accessRequest) {
      writes.push({
        Delete: {
          TableName: accessTable,
          Key: accessRequestKey(spaceId, userId),
          ...(accessRequest === 'approve' ? { ConditionExpression: 'attribute_exists(pk)' } : {}),
        },
      });
    }
    // Fence the actor's authority with the mutation, except for self-demotion/removal
    // where the membership write checks Owner access and revision on that record.
    if (!migration && !userDeletion && action !== 'space-created' && actorId !== userId) {
      writes.push({
        ConditionCheck: {
          TableName: accessTable,
          Key: membershipKey(spaceId, actorId),
          ConditionExpression: 'membershipRole = :owner',
          ExpressionAttributeValues: { ':owner': 'owner' },
        },
      });
    }
    // A read alone cannot protect the last Owner from concurrent removals.
    // Reuse the actor check if the remaining Owner is already fenced above.
    if (remainingOwner && (userDeletion || remainingOwner.userId !== actorId)) {
      writes.push({
        ConditionCheck: {
          TableName: accessTable,
          Key: membershipKey(spaceId, remainingOwner.userId),
          ConditionExpression: 'membershipRole = :owner',
          ExpressionAttributeValues: { ':owner': 'owner' },
        },
      });
    }
    if (remainingOwner) writes.push(userNotDeleting(remainingOwner.userId));
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: [...writes, ...finalWrites] }));
    } catch (error) {
      if (
        error.name === 'TransactionCanceledException' &&
        error.CancellationReasons?.some((r) => r.Code === 'ConditionalCheckFailed')
      )
        throw conflict();
      throw error;
    }
    return after;
  };
  // Only account deletion and directory cleanup use this entry point. Their
  // authority is checked at the admin API / scheduled Lambda boundary; the
  // ordinary change entry point continues to fence Space Owner authority.
  const removeUserMembership = async ({ spaceId, userId, actorId, before, remainingOwner }) => {
    if (!before) return;
    await change(
      {
        spaceId,
        userId,
        actorId,
        before,
        remainingOwner,
        role: null,
        action: 'member-removed',
      },
      true,
    );
  };
  // Use the base table: the eventually consistent by-user index can omit a
  // newly added membership. Finish every page before any deletion begins.
  // With includeRequests, pending access requests (REQUEST#, keyed by
  // requesterId rather than userId) are returned too, so deletion and cleanup
  // can remove them.
  const scanUserAccess = async (
    userId,
    { includeCleanupChecks = false, includeRequests = false } = {},
  ) => {
    const items = [];
    let ExclusiveStartKey;
    const seen = new Set();
    const userRows = includeCleanupChecks ? 'sk IN (:sso, :cleanup)' : 'sk = :sso';
    const spaceRows = userId
      ? includeRequests
        ? '(userId = :userId OR (begins_with(sk, :request) AND requesterId = :userId))'
        : 'userId = :userId'
      : includeRequests
        ? '(begins_with(sk, :member) OR begins_with(sk, :request))'
        : 'begins_with(sk, :member)';
    do {
      const page = await ddb.send(
        new ScanCommand({
          TableName: accessTable,
          ConsistentRead: true,
          ProjectionExpression: `pk, sk, userId, membershipRole${includeRequests ? ', requesterId' : ''}`,
          FilterExpression: `(begins_with(pk, :space) AND ${spaceRows}) OR (${userId ? 'pk = :user' : 'begins_with(pk, :user)'} AND ${userRows})`,
          ExpressionAttributeValues: {
            ':space': 'SPACE#',
            ':user': userId ? `USER#${userId}` : 'USER#',
            ':sso': 'SSO',
            ...(includeCleanupChecks ? { ':cleanup': 'CLEANUP_CHECK' } : {}),
            ...(includeRequests ? { ':request': 'REQUEST#' } : {}),
            ...(userId ? { ':userId': userId } : { ':member': 'MEMBER#' }),
          },
          ExclusiveStartKey,
        }),
      );
      if (!Array.isArray(page.Items)) throw new Error('Incomplete access table read');
      items.push(...page.Items);
      ExclusiveStartKey = page.LastEvaluatedKey;
      if (ExclusiveStartKey) {
        const key = JSON.stringify(ExclusiveStartKey);
        if (seen.has(key)) throw new Error('Access table pagination did not advance');
        seen.add(key);
      }
    } while (ExclusiveStartKey);
    return items;
  };
  // Scheduler retries carry the original scheduled time. Only absence at the
  // next hourly slot confirms cleanup; duplicates and older deliveries cannot.
  const recordUserCleanupCheck = async ({ userId, scheduledAt, missing }) => {
    const key = userCleanupCheckKey(userId);
    const { Item: previous } = await ddb.send(
      new GetCommand({ TableName: accessTable, Key: key, ConsistentRead: true }),
    );
    if (previous?.scheduledAt > scheduledAt) return false;
    if (previous?.scheduledAt === scheduledAt && missing) return previous.confirmed;
    const confirmed =
      missing && previous?.missing === true && previous.scheduledAt === scheduledAt - 3_600_000;
    await ddb.send(
      new PutCommand({
        TableName: accessTable,
        Item: { ...key, scheduledAt, missing, confirmed },
        ConditionExpression: previous ? 'scheduledAt = :previous' : 'attribute_not_exists(pk)',
        ...(previous ? { ExpressionAttributeValues: { ':previous': previous.scheduledAt } } : {}),
      }),
    );
    return confirmed;
  };
  const clearUserCleanupCheck = async (userId) => {
    await ddb.send(new DeleteCommand({ TableName: accessTable, Key: userCleanupCheckKey(userId) }));
  };
  const recordUserDeletion = async ({ userId, actorId, action, removeClaims = false }) => {
    const timestamp = now();
    const changeId = randomUUID();
    const writes = [
      {
        Put: {
          TableName: auditTable,
          Item: {
            pk: 'PLATFORM',
            sk: `AUDIT#${timestamp}#${changeId}`,
            actorId,
            targetUserId: userId,
            action,
            timestamp,
            changeId,
          },
          ConditionExpression: 'attribute_not_exists(pk)',
        },
      },
    ];
    if (removeClaims)
      writes.push(
        { Delete: { TableName: accessTable, Key: ssoClaimsKey(userId) } },
        { Delete: { TableName: accessTable, Key: userCleanupCheckKey(userId) } },
      );
    await ddb.send(new TransactWriteCommand({ TransactItems: writes }));
  };
  const beginUserDeletion = async ({ userId, actorId }) => {
    const marker = {
      ...userDeletionKey(userId),
      actorId,
      startedAt: now(),
      operationId: randomUUID(),
      state: 'checking',
    };
    try {
      await ddb.send(
        new PutCommand({
          TableName: accessTable,
          Item: marker,
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
      return marker;
    } catch (error) {
      if (error.name === 'ConditionalCheckFailedException') {
        const existing = await getUserDeletion(userId);
        if (!existing) throw conflict();
        return existing;
      }
      throw error;
    }
  };
  const activateUserDeletion = async (marker) => {
    try {
      await ddb.send(
        new PutCommand({
          TableName: accessTable,
          Item: { ...marker, state: 'removing' },
          ConditionExpression: 'operationId = :id',
          ExpressionAttributeValues: { ':id': marker.operationId },
        }),
      );
    } catch (error) {
      if (error.name === 'ConditionalCheckFailedException') throw conflict();
      throw error;
    }
  };
  // A rejected preflight may release its fence only while no overlapping
  // request has started removal. Activation and cancellation race atomically.
  const cancelUserDeletion = async (marker) => {
    try {
      await ddb.send(
        new DeleteCommand({
          TableName: accessTable,
          Key: { pk: marker.pk, sk: marker.sk },
          ConditionExpression: 'operationId = :id AND #state = :checking',
          ExpressionAttributeNames: { '#state': 'state' },
          ExpressionAttributeValues: { ':id': marker.operationId, ':checking': 'checking' },
        }),
      );
    } catch (error) {
      if (error.name !== 'ConditionalCheckFailedException') throw error;
    }
  };
  const changeLocalRoles = async ({ spaceId, userId, actorId, localRoles, changeId }) => {
    const roles = normalizeLocalRoles(localRoles);
    const before = await get(spaceId, userId);
    if (!before) throw Object.assign(new Error('Member not found'), { statusCode: 404 });
    return change({
      spaceId,
      userId,
      actorId,
      before,
      role: before.membershipRole,
      localRoles: roles,
      action: 'local-roles-changed',
      changeId,
    });
  };
  // Exclusions apply to roles inherited through SSO. A new exclusion must target
  // a role the member currently inherits; existing exclusions may always be kept
  // or restored, so a company-group change never locks an exclusion in place.
  const changeExcludedRoles = async ({
    spaceId,
    userId,
    actorId,
    excludedRoles,
    inheritedSsoRoles = [],
    changeId,
  }) => {
    const roles = normalizeExcludedRoles(excludedRoles);
    const before = await get(spaceId, userId);
    if (!before) throw Object.assign(new Error('Member not found'), { statusCode: 404 });
    const existing = new Set(before.excludedRoles || []);
    const inherited = new Set(inheritedSsoRoles);
    const invalid = roles.filter((role) => !existing.has(role) && !inherited.has(role));
    if (invalid.length > 0) {
      throw Object.assign(
        new Error(`Only roles inherited through SSO can be excluded: ${invalid.join(', ')}`),
        { statusCode: 400 },
      );
    }
    return change({
      spaceId,
      userId,
      actorId,
      before,
      role: before.membershipRole,
      excludedRoles: roles,
      action: 'excluded-roles-changed',
      changeId,
    });
  };
  // UI business-role additions for one SSO connection. A missing item means
  // no additions; read errors propagate so callers never treat a failed read as
  // an empty role list.
  const readRoleMappingItem = async (providerId) => {
    if (!providerId) throw Object.assign(new Error('providerId is required'), { statusCode: 400 });
    const result = await ddb.send(
      new GetCommand({
        TableName: accessTable,
        Key: ssoMappingKey(providerId),
        ConsistentRead: true,
      }),
    );
    return result.Item || null;
  };
  const getRoleMappings = async (providerId) =>
    (await readRoleMappingItem(providerId))?.roleMappings || {};
  // The editable record: the revision fences UI saves against lost updates.
  const getRoleMappingRecord = async (providerId) => {
    const item = await readRoleMappingItem(providerId);
    return { roleMappings: item?.roleMappings || {}, revision: item?.revision || null };
  };
  // `expectedRevision` is the revision the editor loaded (null for a first
  // save). Saving the whole mapping over a newer revision would silently undo
  // the other editor's change, so stale saves are rejected instead.
  const saveRoleMappings = async ({
    providerId,
    actorId,
    roleMappings,
    expectedRevision = null,
    changeId = randomUUID(),
  }) => {
    const mappings = normalizeRoleMappings(roleMappings);
    const timestamp = now();
    const existing = await readRoleMappingItem(providerId);
    if ((existing?.revision || null) !== expectedRevision) throw conflict();
    const item = {
      ...ssoMappingKey(providerId),
      providerId,
      roleMappings: mappings,
      createdAt: existing?.createdAt || timestamp,
      updatedAt: timestamp,
      revision: changeId,
    };
    const audit = {
      pk: 'PLATFORM',
      sk: `AUDIT#${timestamp}#${changeId}`,
      actorId,
      action: 'sso-role-mappings-changed',
      providerId,
      before: existing?.roleMappings || {},
      after: mappings,
      timestamp,
      changeId,
    };
    for (const record of [item, audit]) {
      if (Buffer.byteLength(JSON.stringify(record), 'utf8') > MAX_ITEM_BYTES) {
        throw Object.assign(new Error('Role mapping exceeds the storage size limit'), {
          statusCode: 400,
        });
      }
    }
    const writes = [
      {
        Put: {
          TableName: accessTable,
          Item: item,
          ...(expectedRevision
            ? {
                ConditionExpression: 'revision = :revision',
                ExpressionAttributeValues: { ':revision': expectedRevision },
              }
            : { ConditionExpression: 'attribute_not_exists(pk)' }),
        },
      },
      {
        Put: {
          TableName: auditTable,
          Item: audit,
          ConditionExpression: 'attribute_not_exists(pk)',
        },
      },
    ];
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: writes }));
    } catch (error) {
      if (
        error.name === 'TransactionCanceledException' &&
        error.CancellationReasons?.some((r) => r.Code === 'ConditionalCheckFailed')
      )
        throw conflict();
      throw error;
    }
    return { roleMappings: mappings, revision: changeId };
  };
  const ssoClaimsItem = ({ subject, providerName, sourceAttribute, claimValues, source }) => {
    if (!subject || !providerName) throw new Error('SSO claims require a subject and a provider');
    const item = {
      ...ssoClaimsKey(subject),
      subject,
      providerName,
      sourceAttribute: sourceAttribute ?? '',
      claimValues,
      source,
      recordedAt: now(),
    };
    if (Buffer.byteLength(JSON.stringify(item), 'utf8') > MAX_ITEM_BYTES)
      throw new Error('SSO claims exceed the storage size limit');
    return item;
  };
  // A sign-in always replaces the copy: it carries the provider's current claims.
  const recordSsoClaims = async (claims) => {
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            userNotDeleting(claims.subject),
            {
              Put: {
                TableName: accessTable,
                Item: ssoClaimsItem({ ...claims, source: 'sign-in' }),
              },
            },
          ],
        }),
      );
    } catch (error) {
      if (
        error.name === 'TransactionCanceledException' &&
        error.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed'
      )
        return;
      throw error;
    }
  };
  // The deployment backfill never replaces a copy, so a sign-in during the
  // backfill keeps its newer claims. Returns whether the copy was written.
  const backfillSsoClaims = async (claims) => {
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            userNotDeleting(claims.subject),
            {
              Put: {
                TableName: accessTable,
                Item: ssoClaimsItem({ ...claims, source: 'backfill' }),
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
          ],
        }),
      );
      return true;
    } catch (error) {
      if (
        error.name === 'TransactionCanceledException' &&
        error.CancellationReasons?.some((reason) => reason.Code === 'ConditionalCheckFailed')
      )
        return false;
      throw error;
    }
  };
  // Null when the user has never signed in through SSO since the backfill; read
  // errors propagate so callers never treat a failed read as no SSO roles.
  const getSsoClaims = async (subject) => {
    const result = await ddb.send(
      new GetCommand({
        TableName: accessTable,
        Key: ssoClaimsKey(subject),
        ConsistentRead: true,
      }),
    );
    return result.Item || null;
  };
  const getRequest = async (spaceId, requesterId) => {
    if (!spaceId || !requesterId) return null;
    const result = await ddb.send(
      new GetCommand({
        TableName: accessTable,
        Key: accessRequestKey(spaceId, requesterId),
        ConsistentRead: true,
      }),
    );
    return result.Item || null;
  };
  const listRequests = (spaceId, token) =>
    query(
      {
        TableName: accessTable,
        ConsistentRead: true,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        ExpressionAttributeValues: { ':pk': `SPACE#${spaceId}`, ':prefix': 'REQUEST#' },
      },
      { pk: `SPACE#${spaceId}` },
      token,
    );
  // How many requests are pending, without reading them: the space list
  // reports the number for each space it returns.
  const countRequests = async (spaceId) => {
    let count = 0;
    let ExclusiveStartKey;
    do {
      const page = await ddb.send(
        new QueryCommand({
          TableName: accessTable,
          ConsistentRead: true,
          Select: 'COUNT',
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: { ':pk': `SPACE#${spaceId}`, ':prefix': 'REQUEST#' },
          ExclusiveStartKey,
        }),
      );
      count += page.Count ?? 0;
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return count;
  };
  // One open request per person per space: a second one is a 409. Fenced on
  // the requester's account not being deleted, so deletion's scan, which
  // starts after its marker is written, sees every request it must remove.
  const createRequest = async ({ spaceId, requesterId, email = '', message = '' }) => {
    const item = {
      ...accessRequestKey(spaceId, requesterId),
      spaceId,
      requesterId,
      email,
      message,
      createdAt: now(),
    };
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: accessTable,
                Item: item,
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            userNotDeleting(requesterId),
          ],
        }),
      );
    } catch (error) {
      const [request, account] = error.CancellationReasons || [];
      if (
        error.name === 'TransactionCanceledException' &&
        account?.Code === 'ConditionalCheckFailed'
      )
        throw Object.assign(new Error('This account is being deleted'), { statusCode: 409 });
      if (
        error.name === 'TransactionCanceledException' &&
        request?.Code === 'ConditionalCheckFailed'
      )
        throw Object.assign(new Error('You already have a pending request for this space'), {
          statusCode: 409,
        });
      throw error;
    }
    return item;
  };
  // Returns false when there was no request to remove.
  const withdrawRequest = async (spaceId, requesterId) => {
    try {
      await ddb.send(
        new DeleteCommand({
          TableName: accessTable,
          Key: accessRequestKey(spaceId, requesterId),
          ConditionExpression: 'attribute_exists(pk)',
        }),
      );
      return true;
    } catch (error) {
      if (error.name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  };
  // Removes the request and records the decision in the space's history, fenced
  // on the deciding Owner still being an Owner.
  const declineRequest = async ({
    spaceId,
    requesterId,
    actorId,
    request,
    changeId = randomUUID(),
  }) => {
    const timestamp = now();
    const key = accessRequestKey(spaceId, requesterId);
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Delete: {
                TableName: accessTable,
                Key: key,
                ConditionExpression: 'attribute_exists(pk)',
              },
            },
            {
              Put: {
                TableName: auditTable,
                Item: {
                  pk: key.pk,
                  sk: `AUDIT#${timestamp}#${changeId}`,
                  spaceId,
                  actorId,
                  action: 'access-request-declined',
                  targetUserId: requesterId,
                  // History is readable by every Member: not the email or message.
                  before: { requesterId, createdAt: request?.createdAt ?? null },
                  after: null,
                  timestamp,
                  changeId,
                },
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            {
              ConditionCheck: {
                TableName: accessTable,
                Key: membershipKey(spaceId, actorId),
                ConditionExpression: 'membershipRole = :owner',
                ExpressionAttributeValues: { ':owner': 'owner' },
              },
            },
          ],
        }),
      );
    } catch (error) {
      if (
        error.name === 'TransactionCanceledException' &&
        error.CancellationReasons?.some((r) => r.Code === 'ConditionalCheckFailed')
      )
        throw conflict();
      throw error;
    }
  };
  const deleteSpaceRequests = async (spaceId) => {
    let nextToken;
    do {
      const page = await listRequests(spaceId, nextToken);
      for (const request of page.items) {
        await ddb.send(
          new DeleteCommand({
            TableName: accessTable,
            Key: accessRequestKey(spaceId, request.requesterId),
          }),
        );
      }
      nextToken = page.nextToken;
    } while (nextToken);
  };
  // Archiving, restoring and permanently deleting a space change no membership
  // of their own, so they are recorded in the space's history separately.
  const recordSpaceEvent = async ({ spaceId, actorId, action }) => {
    const timestamp = now();
    const changeId = randomUUID();
    await ddb.send(
      new PutCommand({
        TableName: auditTable,
        Item: {
          pk: `SPACE#${spaceId}`,
          sk: `AUDIT#${timestamp}#${changeId}`,
          spaceId,
          actorId,
          action,
          timestamp,
          changeId,
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
  };
  // Keep the deleting owner until every other page has drained. A failed batch
  // leaves that owner's permission intact so the existing delete can be retried.
  // `asAdmin`: a platform admin, checked at the API boundary, deletes an
  // archived space and needs no membership of it.
  const deleteSpaceMembers = async (
    spaceId,
    actorId,
    { keepActor = false, asAdmin = false, beforeRemove = async () => {}, finalWrites = [] } = {},
  ) => {
    await deleteSpaceRequests(spaceId);
    let nextToken;
    do {
      const page = await listMembers(spaceId, nextToken);
      for (const member of page.items) {
        if (member.userId === actorId) continue;
        await beforeRemove(member.userId);
        await change(
          {
            spaceId,
            userId: member.userId,
            actorId,
            role: null,
            before: member,
            action: 'space-deleted',
          },
          asAdmin,
        );
      }
      nextToken = page.nextToken;
    } while (nextToken);
    if (!keepActor) {
      const before = await get(spaceId, actorId);
      if (before) {
        await beforeRemove(actorId);
        // Remove space settings atomically with the final Owner's membership:
        // saves check that membership, and a failed cleanup remains retryable.
        await change(
          {
            spaceId,
            userId: actorId,
            actorId,
            role: null,
            before,
            action: 'space-deleted',
          },
          asAdmin,
          finalWrites,
        );
      } else if (asAdmin && finalWrites.length) {
        await ddb.send(new TransactWriteCommand({ TransactItems: finalWrites }));
      }
    }
  };
  return {
    get,
    membersAmong,
    listMembers,
    listOwners,
    listUserSpaces,
    listHistory,
    hasOtherOwner,
    findOtherOwner,
    change: (input) => change(input),
    removeUserMembership,
    scanUserAccess,
    recordUserCleanupCheck,
    clearUserCleanupCheck,
    recordUserDeletion,
    getUserDeletion,
    beginUserDeletion,
    activateUserDeletion,
    cancelUserDeletion,
    changeLocalRoles,
    changeExcludedRoles,
    getRoleMappings,
    getRoleMappingRecord,
    saveRoleMappings,
    recordSsoClaims,
    backfillSsoClaims,
    getSsoClaims,
    recordSpaceEvent,
    deleteSpaceMembers,
    getRequest,
    listRequests,
    countRequests,
    createRequest,
    withdrawRequest,
    declineRequest,
    deleteSpaceRequests,
  };
};

export const membershipStore = createMembershipStore();

// The graph still owns resource lifecycle. A dangling access record never makes
// a missing Project accessible, and a database error never falls back to graph edges.
// An archived space (space-archive.js) gives nobody a role until it is restored.
export const fetchMembershipRole = async (g, spaceId, userId, store = membershipStore) => {
  if (!userId || !(await g.V().has('Project', 'id', spaceId).hasNot('archived_at').hasNext()))
    return null;
  return (await store.get(spaceId, userId))?.membershipRole || null;
};

// A space's Owners with the email on their User vertex ('' when unknown).
export const listOwnerContacts = async (g, spaceId, store) => {
  const ownerIds = [];
  let nextToken;
  do {
    const page = await store.listOwners(spaceId, nextToken);
    ownerIds.push(...page.items.map((m) => m.userId));
    nextToken = page.nextToken;
  } while (nextToken);
  return Promise.all(
    ownerIds.map(async (userId) => {
      const email = await g.V().has('User', 'id', userId).values('email').next();
      return { userId, email: email.value || '' };
    }),
  );
};
