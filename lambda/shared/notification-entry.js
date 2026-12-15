// What a client receives of a stored notification record: its type, its
// space, its times, the occurrence it shows, which a mark-read request hands
// back, and what the registered type shows for it. The inbox
// (lambda/notifications) and the delivery of a new record to the open
// application (lambda/notification-delivery) send the same entry, so a
// notification reads the same wherever it appears.
//
// The recipient key, the IDs and the stored text the type works from, the
// delivery outcomes, the record version and the expiry stay in the store.
import { notificationTypes } from './notification-registry.js';

export const notificationEntryOf = (record, types = notificationTypes) => ({
  notificationId: record.notificationId,
  eventType: record.eventType,
  projectId: record.projectId,
  occurrenceId: record.occurrenceId,
  createdAt: record.createdAt,
  readAt: record.readAt,
  ...types.describe(record),
});
