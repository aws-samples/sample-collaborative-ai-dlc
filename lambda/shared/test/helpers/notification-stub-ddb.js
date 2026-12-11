// A stand-in for the DynamoDBDocumentClient the notification store receives: a
// plain object with `send`, so a test needs neither DynamoDB Local nor a mock
// library. It keeps items in memory on the table key (`userId`, `timestamp`)
// and can make a chosen request fail, which DynamoDB Local cannot do on demand.
//
// Only what the notification store sends is understood: Get by key, an
// unconditional Put, and a TransactWrite of Puts that honours
// `attribute_not_exists` per item, as DynamoDB reports it (all or none, with
// one cancellation reason per item position).

export const transactionCanceled = (...codes) =>
  Object.assign(new Error('Transaction cancelled, please refer cancellation reasons'), {
    name: 'TransactionCanceledException',
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

export const transactionConflict = () =>
  Object.assign(new Error('Transaction is ongoing for the item'), {
    name: 'TransactionConflictException',
  });

export const createNotificationStubDdb = () => {
  const items = new Map();
  const sends = [];
  const failures = [];
  const keyOf = ({ userId, timestamp }) => `${timestamp}|${userId}`;

  const put = (item) => {
    items.set(keyOf(item), structuredClone(item));
  };
  const get = (key) => structuredClone(items.get(keyOf(key)));

  const handlers = {
    GetCommand: ({ Key }) => ({ Item: get(Key) }),
    PutCommand: ({ Item }) => {
      put(Item);
      return {};
    },
    TransactWriteCommand: ({ TransactItems }) => {
      const codes = TransactItems.map(({ Put }) => {
        if (!Put) throw new Error('The notification stub understands Put actions only');
        const guarded = Put.ConditionExpression?.startsWith('attribute_not_exists(');
        return guarded && items.has(keyOf(Put.Item)) ? 'ConditionalCheckFailed' : 'None';
      });
      if (codes.includes('ConditionalCheckFailed')) throw transactionCanceled(...codes);
      for (const { Put } of TransactItems) put(Put.Item);
      return {};
    },
  };

  const nameOf = (command) => command.constructor.name;

  const send = async (command) => {
    sends.push(command);
    const failure = failures.find((entry) => entry.left > 0 && entry.matches(command));
    if (failure) {
      failure.left -= 1;
      throw failure.error;
    }
    const handler = handlers[nameOf(command)];
    if (!handler) throw new Error(`The notification stub does not understand ${nameOf(command)}`);
    return handler(command.input);
  };

  return {
    send,
    sends,
    put,
    get,
    all: () => [...items.values()].map((item) => structuredClone(item)),
    sent: (name) => sends.filter((command) => nameOf(command) === name),
    // `match` is a command name or a predicate on the command. The next `times`
    // matching requests fail with `error` and change nothing.
    fail: (match, error, times = Number.POSITIVE_INFINITY) => {
      const matches = typeof match === 'string' ? (command) => nameOf(command) === match : match;
      failures.push({ matches, error, left: times });
    },
  };
};
