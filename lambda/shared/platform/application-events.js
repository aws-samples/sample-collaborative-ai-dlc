import { PlatformError } from './contracts.js';

// Events are persisted refresh hints. A lost publication acknowledgment may
// repeat the same event ID; it must never repeat a business mutation.
export async function publishApplicationEvents({ outbox, realtime, log = console, projectId }) {
  if (!realtime)
    throw new PlatformError(
      'REALTIME_UNAVAILABLE',
      'Application event transport is not configured',
      501,
    );
  const records = await outbox.claim(projectId ? { projectId } : {});
  let delivered = 0;
  for (const record of records) {
    try {
      await realtime.publish(record.scope, record.payload);
      await outbox.acknowledge(record);
      delivered++;
    } catch (error) {
      log.error('Application event remains pending', {
        eventId: record.id,
        code: error.code ?? error.name,
      });
    }
  }
  if (delivered !== records.length)
    throw new PlatformError(
      'APPLICATION_EVENTS_PENDING',
      `${records.length - delivered} application events await retry`,
      503,
    );
  return { delivered };
}
