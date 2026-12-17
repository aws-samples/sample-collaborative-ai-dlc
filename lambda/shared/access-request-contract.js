export const MAX_REQUEST_MESSAGE = 500;

export const normalizeRequestMessage = (value) => {
  if (value !== undefined && typeof value !== 'string')
    return { valid: false, error: 'message must be a string' };
  if (value?.includes('\0'))
    return { valid: false, error: 'message must not contain null characters' };
  const message = (value ?? '').trim();
  return message.length > MAX_REQUEST_MESSAGE
    ? { valid: false, error: `message must be at most ${MAX_REQUEST_MESSAGE} characters` }
    : { valid: true, value: message };
};

export const publicAccessRequest = (request) => ({
  userId: request.requesterId,
  email: request.email || '',
  message: request.message || '',
  createdAt: request.createdAt,
});
