// In-memory stand-ins for the environment registry table and the SSM secret
// store, limited to the commands and condition expressions the package
// registry store sends.

const keyOf = (key) => `${key.pk}|${key.sk}`;
const named = (name, message = name) => Object.assign(new Error(message), { name });

const conditionHolds = (expression, item, values = {}) => {
  switch (expression) {
    case undefined:
      return true;
    case 'attribute_not_exists(pk)':
      return item === undefined;
    case 'attribute_exists(pk)':
      return item !== undefined;
    case 'attribute_exists(pk) AND #status <> :retired':
      return item !== undefined && item.status !== values[':retired'];
    case '#revision = :expected':
      return item !== undefined && item.revision === values[':expected'];
    case 'attribute_not_exists(#count) OR #count < :max':
      return item?.count === undefined || item.count < values[':max'];
    default:
      throw new Error(`Unsupported condition: ${expression}`);
  }
};

const applyUpdate = (current = {}, input) => {
  const names = input.ExpressionAttributeNames ?? {};
  const values = input.ExpressionAttributeValues ?? {};
  const next = { ...input.Key, ...current };
  const [, sets = '', adds = ''] =
    /^(?:SET\s+(.*?))?(?:\s*ADD\s+(.*))?$/.exec(input.UpdateExpression) ?? [];
  for (const assignment of sets.split(',').filter((part) => part.trim())) {
    const [name, token] = assignment.split('=').map((part) => part.trim());
    next[names[name] ?? name] = values[token];
  }
  for (const addition of adds.split(',').filter((part) => part.trim())) {
    const [name, token] = addition.trim().split(/\s+/);
    const attribute = names[name] ?? name;
    next[attribute] = (next[attribute] ?? 0) + values[token];
  }
  return next;
};

export const createFakeRegistryTable = (initial = []) => {
  const items = new Map(initial.map((item) => [keyOf(item), structuredClone(item)]));
  const sent = [];
  const handlers = {
    GetCommand: ({ Key }) => ({ Item: structuredClone(items.get(keyOf(Key))) }),
    QueryCommand: ({ IndexName, ExpressionAttributeValues }) => {
      if (IndexName !== 'GSI1') throw new Error('Only GSI1 queries are supported');
      return {
        Items: [...items.values()]
          .filter((item) => item.GSI1PK === ExpressionAttributeValues[':pk'])
          .toSorted((a, b) => (a.GSI1SK < b.GSI1SK ? -1 : 1))
          .map((item) => structuredClone(item)),
      };
    },
    UpdateCommand: (input) => {
      const current = items.get(keyOf(input.Key));
      if (!conditionHolds(input.ConditionExpression, current, input.ExpressionAttributeValues)) {
        throw named('ConditionalCheckFailedException');
      }
      const next = applyUpdate(current, input);
      items.set(keyOf(input.Key), next);
      return { Attributes: structuredClone(next) };
    },
    TransactWriteCommand: ({ TransactItems }) => {
      const reasons = TransactItems.map((operation) => {
        const action =
          operation.Put ?? operation.Delete ?? operation.Update ?? operation.ConditionCheck;
        const current = items.get(keyOf(operation.Put ? action.Item : action.Key));
        return conditionHolds(action.ConditionExpression, current, action.ExpressionAttributeValues)
          ? { Code: 'None' }
          : { Code: 'ConditionalCheckFailed' };
      });
      if (reasons.some((reason) => reason.Code !== 'None')) {
        throw Object.assign(named('TransactionCanceledException'), {
          CancellationReasons: reasons,
        });
      }
      for (const operation of TransactItems) {
        if (operation.Put)
          items.set(keyOf(operation.Put.Item), structuredClone(operation.Put.Item));
        if (operation.Delete) items.delete(keyOf(operation.Delete.Key));
        if (operation.Update) {
          const key = keyOf(operation.Update.Key);
          items.set(key, applyUpdate(items.get(key), operation.Update));
        }
      }
      return {};
    },
  };
  return {
    items,
    sent,
    put: (item) => items.set(keyOf(item), structuredClone(item)),
    get: (pk, sk = 'META') => items.get(`${pk}|${sk}`),
    send: async (command) => {
      const handler = handlers[command.constructor.name];
      if (!handler) throw new Error(`Unsupported command ${command.constructor.name}`);
      sent.push(command);
      return handler(command.input);
    },
  };
};

export const createFakeSecretStore = () => {
  const parameters = new Map();
  let failure = null;
  return {
    parameters,
    failWith: (error) => {
      failure = error;
    },
    send: async (command) => {
      if (failure) throw failure;
      const { Name, Value, Type, WithDecryption } = command.input;
      switch (command.constructor.name) {
        case 'PutParameterCommand':
          if (Type !== 'SecureString') throw new Error('Secrets must be SecureString parameters');
          parameters.set(Name, Value);
          return {};
        case 'GetParameterCommand':
          if (!parameters.has(Name)) throw named('ParameterNotFound');
          return { Parameter: { Name, Value: WithDecryption ? parameters.get(Name) : '***' } };
        case 'DeleteParameterCommand':
          if (!parameters.delete(Name)) throw named('ParameterNotFound');
          return {};
        default:
          throw new Error(`Unsupported command ${command.constructor.name}`);
      }
    },
  };
};

/** A definition as createRegistry accepts it (already validated). */
export const registryValue = (overrides = {}) => ({
  name: 'Corp npm',
  family: 'npm',
  url: 'https://nexus.example.com/repository/npm-group',
  mode: 'replace',
  scopes: [],
  auth: { kind: 'token', username: null },
  caPem: null,
  caCertificates: [],
  ...overrides,
});
