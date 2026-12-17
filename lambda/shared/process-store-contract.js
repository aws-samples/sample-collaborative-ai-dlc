export const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const NATIVE_INSTALL_LIMITS = Object.freeze({
  id: /^[a-z0-9-]{1,64}$/,
  versionLength: 100,
  sources: 50,
  repositoryLength: 500,
  refLength: 255,
  controlCharacter: /\p{Cc}/u,
  whitespaceOrControlCharacter: /[\s\p{Cc}]/u,
});
export const NATIVE_CONVERSATION_LIMITS = Object.freeze({
  cli: /^[a-z][a-z0-9-]{0,31}$/,
  sessionId: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
  models: 50,
  metrics: 20,
  nameLength: 200,
  samples: 20,
});

export const isTransactionConflict = (error) =>
  error?.name === 'TransactionConflictException' ||
  (error?.name === 'TransactionCanceledException' &&
    Boolean(error.CancellationReasons?.some((reason) => reason?.Code === 'TransactionConflict')) &&
    error.CancellationReasons.every((reason) =>
      ['None', 'TransactionConflict'].includes(reason?.Code ?? 'None'),
    ));
