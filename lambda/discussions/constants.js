// lambda/discussions — shared constants and the load-time concurrency invariant.
// Split out of index.js so handlers / services / data-access can share them.

export const ENTITY_TYPES = [
  'sprint',
  'inception',
  'question',
  'requirement',
  'userstory',
  'task',
  'review',
  'generalinfo',
];

// entityType → anchor vertex label. `sprint` and `inception` both anchor at
// the Sprint vertex (distinguished by the entity_type property).
export const ANCHOR_LABELS = {
  sprint: 'Sprint',
  inception: 'Sprint',
  question: 'Question',
  requirement: 'Requirement',
  userstory: 'UserStory',
  task: 'Task',
  review: 'Review',
  generalinfo: 'GeneralInfo',
};

export const MESSAGE_ID_RE = /^dm-[a-z0-9-]{8,64}$/;
export const MAX_CONTENT_LENGTH = 10_000;
export const DEFAULT_PAGE_SIZE = 100;
export const MAX_PAGE_SIZE = 200;
export const UNREAD_CAP = 99;
export const SEARCH_MIN_QUERY = 3;
export const SEARCH_MAX_LIMIT = 25;
export const REDACTION_PLACEHOLDER = (name) => `[redacted by ${name}]`;
export const MENTION_EXCERPT_LENGTH = 140;

export const CREATION_GUARD_SECONDS = 30;
export const MESSAGE_GUARD_PENDING_SECONDS = 120;
export const MESSAGE_GUARD_COMPLETE_SECONDS = 3600;
export const POLL_ATTEMPTS = 3;
export const POLL_INTERVAL_MS = 300;

// Notifications (notifications.js). A message whose notification requests
// are not published yet has a marker in the locks table; the index below
// lists the markers that are due. The index is defined on `aws_dynamodb_table.discussion_locks`
// in terraform/modules/data/dynamodb, and
// scripts/test/terraform-hardening.test.mjs compares both sides.
export const PENDING_NOTIFICATIONS_INDEX = 'pending-notifications';
export const PENDING_NOTIFICATION_ATTRIBUTE = 'pendingNotification';
export const PENDING_NOTIFICATION_DUE_ATTRIBUTE = 'dueAt';
// A marker is due after the pending window of the message guard. That window
// exceeds the Lambda timeout (the invariant below), so the request that wrote
// a marker has ended before the recovery pass reads it: the pass never judges
// a message that is still being written.
export const NOTIFICATION_MARKER_DELAY_SECONDS = MESSAGE_GUARD_PENDING_SECONDS;
// A marker that could not be settled (an answer that is still running, a
// message that could not be read, the requests of a redaction the bus did not
// take) is due again after 30 s, 60 s, 120 s … up to 15 minutes. The requests
// of a new notification are not tried again: what the bus did not take is
// given up, and the marker is cleared (notifications.js).
export const NOTIFICATION_RETRY_BASE_SECONDS = 30;
export const NOTIFICATION_RETRY_MAX_SECONDS = 900;
// The requests of a redaction are published once more this long after the
// message was redacted. It exceeds the time a request can be on its way to
// the writer while the writer fails (5 minutes of delivery attempts of the
// bus, then 10 minutes with the function:
// terraform/modules/api/lambda/notification-ingest.tf), and the time the
// writer stores a request with its excerpt
// (NOTIFICATION_MESSAGE_FRESH_SECONDS of lambda/shared/notification-ingest.js).
// So a request that was published before the redaction is not written with
// the text after the last of them: not on its way, and not when it was given
// up and is handled again from the dead-letter queue.
export const NOTIFICATION_REDACTION_REPEAT_SECONDS = 1200;
// A Quorum answer that is still running this long after it was requested
// never completes (its grant lasts 10 minutes): the marker is cleared.
export const NOTIFICATION_ASSIST_WAIT_SECONDS = 3600;
export const NOTIFICATION_AUTHOR_NAME_LENGTH = 256;
// The titles of the intent and of what the thread is about.
export const NOTIFICATION_TITLE_LENGTH = 120;

// Takeover-safety invariant: the pending window
// MUST exceed this lambda's timeout, so an expired `pending` guard PROVES the
// original winner is no longer executing — a takeover can never race a
// slow-but-alive winner into a duplicate Neptune write. Terraform sets
// LAMBDA_TIMEOUT_SECONDS alongside the function timeout; both must change
// together. Asserted here (fail fast on misconfiguration) and pinned by a test.
export const LAMBDA_TIMEOUT_SECONDS = Number(process.env.LAMBDA_TIMEOUT_SECONDS ?? 30);
if (!(MESSAGE_GUARD_PENDING_SECONDS > LAMBDA_TIMEOUT_SECONDS)) {
  throw new Error(
    `Takeover-safety invariant violated: message-guard pending window (${MESSAGE_GUARD_PENDING_SECONDS}s) ` +
      `must exceed the lambda timeout (${LAMBDA_TIMEOUT_SECONDS}s)`,
  );
}
