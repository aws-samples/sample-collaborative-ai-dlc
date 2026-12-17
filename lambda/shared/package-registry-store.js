// Persistence of package registry definitions.
//
//   definition  environment registry table   pk PKGREG#{id}        sk META
//   name lookup environment registry table   pk PKGREG_NAME#{name} sk LOOKUP
//   counter     environment registry table   pk PKGREG_COUNT       sk COUNTER
//   secret      SSM SecureString             {base}/package-registries/{id}/v{secretVersion}-{secretKey}
//                                            {base}/package-registries/{id}/v{secretVersion}
//
// The secret parameter name carries the definition's `secretVersion`, so a
// definition always points at the secret that belongs to its other connection
// values: a new secret is written first, the definition is switched to it, and
// only then is the old parameter removed.
//
// Every update that brings a new secret writes it under a `secretKey` of its
// own, which the definition stores. Two updates of one revision therefore never
// share a parameter: the one that is rejected removes its own secret and leaves
// the secret of the other alone. A definition without `secretKey` (the secret it
// was created with) uses the second form.

import { randomUUID } from 'node:crypto';
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  DeleteParameterCommand,
  GetParameterCommand,
  PutParameterCommand,
} from '@aws-sdk/client-ssm';
import {
  MAX_REGISTRIES,
  compareRegistries,
  registryError,
  registryNameKey,
  registryReference,
} from './package-registries.js';

export const PACKAGE_REGISTRY_GSI1PK = 'PACKAGE_REGISTRIES';
const SSM_BASE_PATTERN = /^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/;
const REGISTRY_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

export const packageRegistryKey = (registryId) => ({ pk: `PKGREG#${registryId}`, sk: 'META' });
const nameLookupKey = (name) => ({ pk: `PKGREG_NAME#${registryNameKey(name)}`, sk: 'LOOKUP' });
const counterKey = { pk: 'PKGREG_COUNT', sk: 'COUNTER' };
const environmentKey = (environmentId) => ({ pk: `ENV#${environmentId}`, sk: 'META' });

// SINGLE SOURCE OF TRUTH for the SSM layout of registry secrets. The Terraform
// IAM policies of the environments control Lambda and of the credential broker
// are scoped to `{base}/package-registries/*`.
export const packageRegistrySecretName = ({
  base,
  registryId,
  secretVersion,
  secretKey = null,
}) => {
  const root = String(base || '').replace(/\/+$/, '');
  if (
    !SSM_BASE_PATTERN.test(root) ||
    !REGISTRY_ID_PATTERN.test(String(registryId)) ||
    (secretKey != null && !REGISTRY_ID_PATTERN.test(String(secretKey)))
  ) {
    throw new Error('Package registry secret store is not configured');
  }
  const version = `v${Number(secretVersion) || 0}`;
  return `${root}/package-registries/${registryId}/${secretKey == null ? version : `${version}-${secretKey}`}`;
};

const cancellationCodes = (error) =>
  error?.name === 'TransactionCanceledException'
    ? (error.CancellationReasons ?? []).map((reason) => reason?.Code ?? 'None')
    : null;

const isConditionFailure = (error) => error?.name === 'ConditionalCheckFailedException';

const changedError = () =>
  registryError(
    409,
    'PACKAGE_REGISTRY_CHANGED',
    'The definition changed since you opened it. Reload it and apply your change again.',
  );

export const createPackageRegistryStore = ({
  ddb,
  ssm,
  tableName,
  ssmBase,
  clock = () => new Date(),
  ids = randomUUID,
} = {}) => {
  const table = () => {
    const name = tableName ?? process.env.ENVIRONMENT_REGISTRY_TABLE;
    if (!name) throw new Error('Package registries require the environment registry table');
    return name;
  };
  const base = () => ssmBase ?? process.env.AGENT_SETTINGS_SSM_PREFIX;
  const now = () => clock().toISOString();
  // `location` is a definition, or the three values of one that name its secret.
  const secretName = ({ registryId, secretVersion, secretKey }) =>
    packageRegistrySecretName({ base: base(), registryId, secretVersion, secretKey });

  const getRegistry = async (registryId) => {
    if (!REGISTRY_ID_PATTERN.test(String(registryId ?? ''))) return null;
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: table(),
        Key: packageRegistryKey(registryId),
        ConsistentRead: true,
      }),
    );
    return Item ?? null;
  };

  const listRegistries = async () => {
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await ddb.send(
        new QueryCommand({
          TableName: table(),
          IndexName: 'GSI1',
          KeyConditionExpression: 'GSI1PK = :pk',
          ExpressionAttributeValues: { ':pk': PACKAGE_REGISTRY_GSI1PK },
          ExclusiveStartKey,
        }),
      );
      items.push(...(page.Items ?? []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items.toSorted(compareRegistries);
  };

  // One consistent read per definition; callers pass at most the
  // per-environment limit, and need no batch permission on the table.
  const getRegistries = async (registryIds) => {
    const wanted = [...new Set(registryIds ?? [])];
    const found = await Promise.all(wanted.map((id) => getRegistry(id)));
    return found.filter(Boolean);
  };

  const writeSecret = async (location, value) => {
    await ssm.send(
      new PutParameterCommand({
        Name: secretName(location),
        Value: value,
        Type: 'SecureString',
        Overwrite: true,
      }),
    );
  };

  const removeSecret = async (location) => {
    try {
      await ssm.send(new DeleteParameterCommand({ Name: secretName(location) }));
    } catch (error) {
      if (error?.name !== 'ParameterNotFound') throw error;
    }
  };

  /** The stored secret of a definition, or null when it has none. */
  const readSecret = async (definition) => {
    if (definition?.secretSet !== true) return null;
    const result = await ssm.send(
      new GetParameterCommand({
        Name: secretName(definition),
        WithDecryption: true,
      }),
    );
    const value = result.Parameter?.Value;
    if (typeof value !== 'string' || value === '') {
      throw Object.assign(new Error('Package registry secret is empty'), {
        name: 'ParameterNotFound',
      });
    }
    return value;
  };

  const duplicateName = async (name) => {
    const { Item } = await ddb.send(
      new GetCommand({ TableName: table(), Key: nameLookupKey(name), ConsistentRead: true }),
    );
    const existing = Item?.registryId ? await getRegistry(Item.registryId) : null;
    return registryError(
      409,
      'PACKAGE_REGISTRY_NAME_TAKEN',
      `A registry named "${existing?.name ?? name}" already exists. Names are unique without regard to upper and lower case.`,
      { issues: [{ field: 'name', message: 'This name is already used by another registry' }] },
    );
  };

  const createRegistry = async ({ value, secret = null, verification = null, actor }) => {
    const registryId = ids();
    const createdAt = now();
    const secretSet = secret !== null && value.auth.kind !== 'none';
    const item = {
      ...packageRegistryKey(registryId),
      GSI1PK: PACKAGE_REGISTRY_GSI1PK,
      GSI1SK: `${registryNameKey(value.name)}#${createdAt}#${registryId}`,
      type: 'PackageRegistry',
      registryId,
      ...value,
      secretSet,
      secretVersion: secretSet ? 1 : 0,
      verification,
      revision: 1,
      createdAt,
      createdBy: actor,
      updatedAt: createdAt,
      updatedBy: actor,
    };
    if (secretSet) await writeSecret(item, secret);
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: table(),
                Item: item,
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            {
              Put: {
                TableName: table(),
                Item: {
                  ...nameLookupKey(value.name),
                  type: 'PackageRegistryNameLookup',
                  registryId,
                },
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            {
              Update: {
                TableName: table(),
                Key: counterKey,
                UpdateExpression: 'SET #type = :type ADD #count :one',
                ConditionExpression: 'attribute_not_exists(#count) OR #count < :max',
                ExpressionAttributeNames: { '#count': 'count', '#type': 'type' },
                ExpressionAttributeValues: {
                  ':one': 1,
                  ':max': MAX_REGISTRIES,
                  ':type': 'PackageRegistryCounter',
                },
              },
            },
          ],
        }),
      );
    } catch (error) {
      if (secretSet) await removeSecret(item).catch(() => {});
      const codes = cancellationCodes(error);
      if (codes?.[1] === 'ConditionalCheckFailed') throw await duplicateName(value.name);
      if (codes?.[2] === 'ConditionalCheckFailed') {
        throw registryError(
          409,
          'PACKAGE_REGISTRY_LIMIT_REACHED',
          `The platform can hold at most ${MAX_REGISTRIES} registries. Delete one that is no longer used.`,
        );
      }
      throw error;
    }
    return item;
  };

  /**
   * Replace the editable values of `existing`. Rejected with
   * PACKAGE_REGISTRY_CHANGED when the definition changed since it was read.
   * `secret` null keeps the stored secret when the authentication kind allows one.
   */
  const updateRegistry = async (existing, { value, secret = null, verification, actor }) => {
    const updatedAt = now();
    const usesSecret = value.auth.kind !== 'none';
    const keepsSecret = usesSecret && secret === null && existing.secretSet === true;
    const secretSet = usesSecret && (secret !== null || keepsSecret);
    const newSecret = secret !== null && usesSecret;
    const secretVersion = newSecret ? existing.secretVersion + 1 : existing.secretVersion;
    // Where this update keeps its secret: a place no other update writes to.
    const written = newSecret
      ? { registryId: existing.registryId, secretVersion, secretKey: ids() }
      : null;
    const renamed = registryNameKey(value.name) !== registryNameKey(existing.name);
    const changes = {
      ...value,
      GSI1SK: `${registryNameKey(value.name)}#${existing.createdAt}#${existing.registryId}`,
      secretSet,
      secretVersion,
      ...(written ? { secretKey: written.secretKey } : {}),
      // An omitted verification keeps the stored one, including a test result
      // recorded after `existing` was read.
      ...(verification === undefined ? {} : { verification }),
      revision: existing.revision + 1,
      updatedAt,
      updatedBy: actor,
    };
    const names = Object.fromEntries(Object.keys(changes).map((key) => [`#${key}`, key]));
    const values = Object.fromEntries(Object.entries(changes).map(([key, v]) => [`:${key}`, v]));
    if (written) await writeSecret(written, secret);
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: table(),
                Key: packageRegistryKey(existing.registryId),
                UpdateExpression: `SET ${Object.keys(changes)
                  .map((key) => `#${key} = :${key}`)
                  .join(', ')}`,
                ConditionExpression: '#revision = :expected',
                ExpressionAttributeNames: names,
                ExpressionAttributeValues: { ...values, ':expected': existing.revision },
              },
            },
            ...(renamed
              ? [
                  {
                    Put: {
                      TableName: table(),
                      Item: {
                        ...nameLookupKey(value.name),
                        type: 'PackageRegistryNameLookup',
                        registryId: existing.registryId,
                      },
                      ConditionExpression: 'attribute_not_exists(pk)',
                    },
                  },
                  { Delete: { TableName: table(), Key: nameLookupKey(existing.name) } },
                ]
              : []),
          ],
        }),
      );
    } catch (error) {
      // Only the secret of this update: the definition may by now name the
      // secret of the update that was accepted instead.
      if (written) await removeSecret(written).catch(() => {});
      const codes = cancellationCodes(error);
      if (codes?.[0] === 'ConditionalCheckFailed') throw changedError();
      if (codes?.[1] === 'ConditionalCheckFailed') throw await duplicateName(value.name);
      throw error;
    }
    // The old secret is unused once the definition points at the new one, or
    // at none (a changed authentication kind removes the unused secret).
    if (existing.secretSet === true && (written || !secretSet)) {
      await removeSecret(existing).catch(() => {});
    }
    return { ...existing, ...changes };
  };

  const deleteRegistry = async (existing) => {
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Delete: {
                TableName: table(),
                Key: packageRegistryKey(existing.registryId),
                ConditionExpression: '#revision = :expected',
                ExpressionAttributeNames: { '#revision': 'revision' },
                ExpressionAttributeValues: { ':expected': existing.revision },
              },
            },
            { Delete: { TableName: table(), Key: nameLookupKey(existing.name) } },
            {
              Update: {
                TableName: table(),
                Key: counterKey,
                UpdateExpression: 'ADD #count :minus',
                ExpressionAttributeNames: { '#count': 'count' },
                ExpressionAttributeValues: { ':minus': -1 },
              },
            },
          ],
        }),
      );
    } catch (error) {
      if (cancellationCodes(error)?.[0] === 'ConditionalCheckFailed') throw changedError();
      throw error;
    }
    if (existing.secretSet === true) await removeSecret(existing);
  };

  /**
   * Store the outcome of a test of `definition`. Applies only while the
   * definition is still the revision that was tested; returns the stored
   * definition, or null when it changed or was deleted meanwhile.
   */
  const recordVerification = async (definition, verification) => {
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: packageRegistryKey(definition.registryId),
          UpdateExpression: 'SET #verification = :verification',
          ConditionExpression: '#revision = :expected',
          ExpressionAttributeNames: { '#verification': 'verification', '#revision': 'revision' },
          ExpressionAttributeValues: {
            ':verification': verification,
            ':expected': definition.revision,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes ?? null;
    } catch (error) {
      if (isConditionFailure(error)) return null;
      throw error;
    }
  };

  /** The ids an environment selects, in stored order. */
  const readEnvironmentSelection = async (environmentId) => {
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: table(),
        Key: environmentKey(environmentId),
        ConsistentRead: true,
      }),
    );
    return Array.isArray(Item?.registryIds) ? Item.registryIds : [];
  };

  /**
   * Store the registries an environment selects. `definitions` are the selected
   * definitions as they were read and tested. The selection is written only
   * while every one of them is still that revision, in one transaction: a
   * definition that was deleted or edited meanwhile is not selected untested.
   */
  const saveEnvironmentSelection = async (environmentId, registryIds, definitions) => {
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: table(),
                Key: environmentKey(environmentId),
                UpdateExpression: 'SET #registryIds = :registryIds, #updatedAt = :updatedAt',
                ConditionExpression: 'attribute_exists(pk) AND #status <> :retired',
                ExpressionAttributeNames: {
                  '#registryIds': 'registryIds',
                  '#updatedAt': 'updatedAt',
                  '#status': 'status',
                },
                ExpressionAttributeValues: {
                  ':registryIds': registryIds,
                  ':updatedAt': now(),
                  ':retired': 'RETIRED',
                },
              },
            },
            ...definitions.map((definition) => ({
              ConditionCheck: {
                TableName: table(),
                Key: packageRegistryKey(definition.registryId),
                ConditionExpression: '#revision = :expected',
                ExpressionAttributeNames: { '#revision': 'revision' },
                ExpressionAttributeValues: { ':expected': definition.revision },
              },
            })),
          ],
        }),
      );
    } catch (error) {
      const codes = cancellationCodes(error);
      if (codes?.[0] === 'ConditionalCheckFailed') {
        throw Object.assign(new Error('Retired environments cannot be changed'), {
          statusCode: 409,
        });
      }
      if (codes?.includes('ConditionalCheckFailed')) {
        throw registryError(
          409,
          'PACKAGE_REGISTRY_CHANGED',
          'A selected registry was changed or deleted while the selection was tested. The selection was not saved. Reload the page and save the selection again.',
        );
      }
      throw error;
    }
  };

  /**
   * The list an intent captures at start: one reference per definition the
   * environment selects. A selected definition that no longer exists is an
   * error, never silently dropped.
   */
  const captureEnvironmentRegistries = async (environmentId) => {
    const registryIds = await readEnvironmentSelection(environmentId);
    if (registryIds.length === 0) return [];
    const definitions = await getRegistries(registryIds);
    if (definitions.length !== new Set(registryIds).size) {
      throw registryError(
        409,
        'PACKAGE_REGISTRY_SELECTION_STALE',
        'The environment selects a package registry that no longer exists. A platform administrator must save the registry selection of the environment again.',
      );
    }
    return definitions.toSorted(compareRegistries).map(registryReference);
  };

  /**
   * One definition with its secret, read together for a stage. Throws
   * PACKAGE_REGISTRY_NOT_FOUND or PACKAGE_REGISTRY_SECRET_UNREADABLE with the
   * captured name; there is no fallback to anonymous access.
   */
  const resolveRegistry = async (reference) => {
    const fail = (code) =>
      Object.assign(new Error(code), { code, registry: String(reference?.name ?? '') });
    // A definition edited between the two reads points at a new secret version.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const definition = await getRegistry(reference?.registryId);
      if (!definition) throw fail('PACKAGE_REGISTRY_NOT_FOUND');
      let secret = null;
      if (definition.auth?.kind && definition.auth.kind !== 'none') {
        if (definition.secretSet !== true) throw fail('PACKAGE_REGISTRY_SECRET_UNREADABLE');
        try {
          secret = await readSecret(definition);
        } catch (error) {
          if (error?.name === 'ParameterNotFound' && attempt === 0) continue;
          throw fail('PACKAGE_REGISTRY_SECRET_UNREADABLE');
        }
      }
      return {
        registryId: definition.registryId,
        name: definition.name,
        family: definition.family,
        url: definition.url,
        mode: definition.mode,
        scopes: definition.scopes ?? [],
        auth: {
          kind: definition.auth?.kind ?? 'none',
          username: definition.auth?.username ?? null,
        },
        secret,
        caPem: definition.caPem ?? null,
      };
    }
    throw fail('PACKAGE_REGISTRY_SECRET_UNREADABLE');
  };

  return {
    getRegistry,
    getRegistries,
    listRegistries,
    createRegistry,
    updateRegistry,
    deleteRegistry,
    recordVerification,
    readSecret,
    readEnvironmentSelection,
    saveEnvironmentSelection,
    captureEnvironmentRegistries,
    resolveRegistry,
  };
};
