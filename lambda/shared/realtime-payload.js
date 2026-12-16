const MAX_FRAME_BYTES = 32 * 1024;

// Large discussion messages retain their full REST representation. Their
// event names the exact message so out-of-order delivery can hydrate it safely.
export const serializeRealtimePayload = (payload) => {
  const encoded = JSON.stringify(payload);
  if (
    payload?.action === 'discussion.message' &&
    payload.message?.id &&
    Buffer.byteLength(encoded, 'utf8') > MAX_FRAME_BYTES
  ) {
    const { message, ...header } = payload;
    return JSON.stringify({ ...header, messageId: message.id, refresh: true });
  }
  return encoded;
};
