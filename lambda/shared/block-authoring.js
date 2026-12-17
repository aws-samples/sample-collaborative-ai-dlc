const RESERVED_FIELDS = new Set([
  'pk',
  'sk',
  'GSI1PK',
  'GSI1SK',
  'tenantId',
  'blockType',
  'blockId',
  'version',
  'bodyRef',
  'scriptRef',
  'sourceRef',
  'createdAt',
  'updatedAt',
]);

export const sanitizeBlockInput = (input) =>
  Object.fromEntries(
    Object.entries(input).filter(
      ([key]) => key !== 'body' && key !== 'script' && !RESERVED_FIELDS.has(key),
    ),
  );
