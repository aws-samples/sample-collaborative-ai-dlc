// A stand-in for the DynamoDBDocumentClient the notification store receives: a
// plain object with `send`, so a test needs neither DynamoDB Local nor a mock
// library. It keeps items in memory on the table key (`userId`, `timestamp`)
// and can make a chosen request fail, which DynamoDB Local cannot do on demand.
//
// Only what the notification store sends is understood:
// - Get by key and an unconditional Put;
// - a TransactWrite of Puts that honours `attribute_not_exists` per item, as
//   DynamoDB reports it (all or none, with one cancellation reason per item
//   position);
// - a descending Query on one partition, with an optional upper bound on the
//   sort key, `Limit` and `ExclusiveStartKey`;
// - an Update that sets one attribute or one entry of a map, under a condition
//   made of `attribute = value` and `attribute_not_exists(attribute)` clauses.
// Expressions must name attributes through `ExpressionAttributeNames`.

export const transactionCanceled = (...codes) =>
  Object.assign(new Error('Transaction cancelled, please refer cancellation reasons'), {
    name: 'TransactionCanceledException',
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

export const transactionConflict = () =>
  Object.assign(new Error('Transaction is ongoing for the item'), {
    name: 'TransactionConflictException',
  });

export const conditionalCheckFailed = () =>
  Object.assign(new Error('The conditional request failed'), {
    name: 'ConditionalCheckFailedException',
  });

const invalidDocumentPath = () =>
  Object.assign(
    new Error('The document path provided in the update expression is invalid for update'),
    { name: 'ValidationException' },
  );

const KEY_CONDITION = /^(#\w+) = (:\w+)(?: AND (#\w+) < (:\w+))?$/;
const CONDITION_EQUALS = /^(#\w+) = (:\w+)$/;
const CONDITION_ABSENT = /^attribute_not_exists\((#\w+)\)$/;
const UPDATE_SET = /^SET (#\w+)(?:\.(#\w+))? = (:\w+)$/;

// `queryPageSize` caps the items of one Query response whatever its `Limit`,
// as DynamoDB does when a response reaches its size limit.
export const createNotificationStubDdb = ({ queryPageSize = Number.POSITIVE_INFINITY } = {}) => {
  const items = new Map();
  const sends = [];
  const failures = [];
  const keyOf = ({ userId, timestamp }) => `${timestamp}|${userId}`;

  const put = (item) => {
    items.set(keyOf(item), structuredClone(item));
  };
  const get = (key) => structuredClone(items.get(keyOf(key)));
  const remove = (key) => items.delete(keyOf(key));

  const nameIn = (names, placeholder) => {
    if (typeof names?.[placeholder] !== 'string') {
      throw new Error(`The notification stub found no attribute name for ${placeholder}`);
    }
    return names[placeholder];
  };
  const valueIn = (values, placeholder) => {
    if (values?.[placeholder] === undefined) {
      throw new Error(`The notification stub found no value for ${placeholder}`);
    }
    return values[placeholder];
  };

  const conditionHolds = (item, expression, names, values) =>
    expression.split(' AND ').every((clause) => {
      const absent = CONDITION_ABSENT.exec(clause);
      if (absent) return item?.[nameIn(names, absent[1])] === undefined;
      const equals = CONDITION_EQUALS.exec(clause);
      if (!equals) throw new Error(`The notification stub does not understand "${clause}"`);
      return item !== undefined && item[nameIn(names, equals[1])] === valueIn(values, equals[2]);
    });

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
    QueryCommand: (input) => {
      const { ExpressionAttributeNames: names, ExpressionAttributeValues: values } = input;
      const condition = KEY_CONDITION.exec(input.KeyConditionExpression ?? '');
      if (
        !condition ||
        nameIn(names, condition[1]) !== 'userId' ||
        (condition[3] && nameIn(names, condition[3]) !== 'timestamp') ||
        input.ScanIndexForward !== false ||
        input.FilterExpression !== undefined
      ) {
        throw new Error('The notification stub does not understand this Query');
      }
      const userId = valueIn(values, condition[2]);
      const below = Math.min(
        condition[4] ? valueIn(values, condition[4]) : Number.POSITIVE_INFINITY,
        input.ExclusiveStartKey?.timestamp ?? Number.POSITIVE_INFINITY,
      );
      const matching = [...items.values()]
        .filter((item) => item.userId === userId && item.timestamp < below)
        .toSorted((a, b) => b.timestamp - a.timestamp);
      const size = Math.min(input.Limit ?? Number.POSITIVE_INFINITY, queryPageSize);
      const page = matching.slice(0, size);
      // DynamoDB reports where it stopped whenever it stopped before the end of
      // the partition, and also when the limit was reached on the last item.
      const stopped = page.length > 0 && page.length === size;
      const last = page.at(-1);
      return {
        Items: structuredClone(page),
        ...(stopped && { LastEvaluatedKey: { userId: last.userId, timestamp: last.timestamp } }),
      };
    },
    UpdateCommand: (input) => {
      const { ExpressionAttributeNames: names, ExpressionAttributeValues: values } = input;
      const stored = get(input.Key);
      if (
        input.ConditionExpression !== undefined &&
        !conditionHolds(stored, input.ConditionExpression, names, values)
      ) {
        throw conditionalCheckFailed();
      }
      const set = UPDATE_SET.exec(input.UpdateExpression ?? '');
      if (!set) throw new Error('The notification stub does not understand this Update');
      // Without a condition that refuses it, an Update creates a missing item.
      const item = stored ?? { ...input.Key };
      const attribute = nameIn(names, set[1]);
      const value = structuredClone(valueIn(values, set[3]));
      if (set[2]) {
        const map = item[attribute];
        if (typeof map !== 'object' || map === null || Array.isArray(map)) {
          throw invalidDocumentPath();
        }
        map[nameIn(names, set[2])] = value;
      } else {
        item[attribute] = value;
      }
      put(item);
      return input.ReturnValues === 'ALL_NEW' ? { Attributes: structuredClone(item) } : {};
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
    remove,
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
