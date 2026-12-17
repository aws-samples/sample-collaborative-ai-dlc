export class PlatformError extends Error {
  constructor(code, message, statusCode = 400, options) {
    super(message, options);
    this.name = 'PlatformError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export const requireIdentifier = (value, name) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /\p{Cc}/u.test(value))
    throw new PlatformError('INVALID_IDENTIFIER', `${name} must be a nonempty identifier`);
  return value;
};

export const conditionalFailure = (message = 'The record or its owner changed') =>
  Object.assign(new PlatformError('CONDITION_FAILED', message, 409), {
    name: 'ConditionalCheckFailedException',
  });

export const requireFields = (input, fields) => {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new PlatformError('INVALID_INPUT', 'Expected an object');
  for (const name of Object.keys(input))
    if (!fields.includes(name))
      throw new PlatformError('UNSUPPORTED_FIELD', `Unsupported field: ${name}`);
};

export const requirePlatformAdminIdentity = (identity) => {
  if (!Array.isArray(identity?.groups) || !identity.groups.includes('platform-admin'))
    throw new PlatformError(
      'PLATFORM_ADMIN_REQUIRED',
      'Platform administrator access required',
      403,
    );
  return requireIdentifier(identity.userId, 'userId');
};

export const membershipAccessGeneration = (member) =>
  requireIdentifier(member?.accessGeneration ?? member?.revision, 'membership access generation');

export const normalizeIdentityProfile = (profile = {}) => {
  requireFields(profile, ['displayName', 'email']);
  const normalized = {};
  for (const [field, max] of [
    ['displayName', 512],
    ['email', 320],
  ]) {
    const value = profile[field] ?? '';
    if (typeof value !== 'string' || value.length > max || /\p{Cc}/u.test(value))
      throw new PlatformError('INVALID_IDENTITY_PROFILE', `Invalid ${field} display claim`);
    normalized[field] = value;
  }
  return normalized;
};

/**
 * Capabilities name implemented domain operations, not cloud service names.
 * An absent capability is an error, never a fallback to another provider.
 */
export const requireCapabilities = (platform, required = []) => {
  const missing = required.filter((name) => !platform.capabilities.includes(name));
  if (missing.length)
    throw new PlatformError(
      'PLATFORM_CAPABILITY_UNAVAILABLE',
      `${platform.provider} does not implement: ${missing.join(', ')}`,
      501,
    );
  return platform;
};

export const AWS_LEGACY_BINDING = Object.freeze({
  provider: 'aws',
  adapterVersion: 1,
  schemaVersion: 1,
  workflowHost: 'lambda-durable',
  workflowVersion: 'legacy',
  runtimeProfile: 'agentcore',
});
export const AWS_CURRENT_BINDING = Object.freeze({
  ...AWS_LEGACY_BINDING,
  workflowVersion: 'lambda-v1',
});

/**
 * @typedef {object} PlatformBinding
 * @property {'aws'|'azure'|'local'} provider
 * @property {number} adapterVersion
 * @property {number} schemaVersion
 * @property {string} workflowHost
 * @property {string} workflowVersion
 * @property {string} runtimeProfile
 */
export const validatePlatformBinding = (binding) => {
  requireFields(binding, [
    'provider',
    'adapterVersion',
    'schemaVersion',
    'workflowHost',
    'workflowVersion',
    'runtimeProfile',
  ]);
  if (
    !['aws', 'azure', 'local'].includes(binding.provider) ||
    binding.adapterVersion !== 1 ||
    binding.schemaVersion !== 1
  )
    throw new PlatformError('UNSUPPORTED_PLATFORM_VERSION', 'Unsupported platform binding');
  for (const field of ['workflowHost', 'workflowVersion', 'runtimeProfile'])
    requireIdentifier(binding[field], field);
  return Object.freeze({ ...binding });
};

export const executionPlatform = (execution) =>
  execution?.platform === undefined
    ? AWS_LEGACY_BINDING
    : validatePlatformBinding(execution.platform);

export const isExecutionReadOnly = (execution, expected) => {
  const binding = validatePlatformBinding(expected);
  const actual = executionPlatform(execution);
  return (
    Boolean(execution?.migration?.historical) ||
    Object.keys(binding).some((name) => actual[name] !== binding[name])
  );
};

export const assertExecutionPlatform = (execution, expected) => {
  if (execution?.migration?.historical)
    throw new PlatformError(
      'HISTORICAL_EXECUTION',
      'Imported history cannot resume or mutate execution state',
      409,
    );
  const actual = executionPlatform(execution);
  const binding = validatePlatformBinding(expected);
  if (Object.keys(binding).some((name) => actual[name] !== binding[name]))
    throw new PlatformError(
      'EXECUTION_PLATFORM_MISMATCH',
      'Execution belongs to a different platform, schema, workflow host or runtime revision',
      409,
    );
};
