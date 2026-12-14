# Discussions

A chat-like discussion thread can be attached to any intent- or sprint-scoped
entity — an agent question, an intent artifact, a requirement, a user story, a
task, the review, a general-info item, the inception prompt, or the intent or
sprint itself. Team members chat in real time, and every message is durably
stored as a vertex in the scope's graph.

Sprint-scoped (v1) threads are now **read-only**: existing discussions stay
viewable, but posting, resolving, and redaction are available only on
intent-scoped (v2) threads.

## Opening a thread

Look for the speech-bubble icon:

- on agent question cards (pending and answered),
- on intent work products (artifacts) on the workbench,
- in the **Discuss** tab of the activity panel, which lists every thread of
  the intent with unread counts and a search box,
- on read-only v1 surfaces (requirement / user story / task cards, the
  inception description, the review card), where existing threads stay
  viewable.

Threads are created lazily — one thread per entity. The first person to open
the discussion creates it; everyone after that joins the same thread.

When an agent asks several questions together, use the bubble beside the
question you want to discuss. Each question has its own messages, unread
count, and resolution. Submit the answers together as usual. To reopen a
thread after answering, expand the set in **Past questions & corrections**.

If a gate asked just one question, its bubble reopens the earlier conversation
with its unread count. If someone already started a separate thread on that
question, the bubble opens that thread and both histories are available in **Discuss**.

Earlier discussions that covered a whole set appear in **Discuss** under the
stage that asked the questions, for example **Requirement's questions**. If
the stage is unavailable, the title is **Stage questions**. You can continue
those conversations there or open them from their existing links.

Threads open in the activity panel's Discuss tab on the right. On large
screens the panel is docked beside the page, so the rest of the app stays fully
usable while a discussion is open. On narrow screens the panel is a
[drawer](intent-observability.md#the-activity-panel) over the page: close the
drawer to get back to the page, and the thread is still open when you bring the
drawer back. The back arrow in the thread header returns to the thread list. An
open thread stays open while you move between the pages of its intent and
closes when you leave that intent.

## Messages

- Markdown is supported (no raw HTML).
- Start a message with `@quorum` to ask Quorum a question. Your message is saved
  to the thread before Quorum replies, so teammates and later asks can read it.
  If saving the message or submitting the ask fails, use **retry** to finish
  the request. Reopening the thread offers a retry for your saved unconfirmed
  asks; retries reuse the original message and assist request IDs. With
  OpenCode, Quorum answers the asks of one thread one at a time. When engine
  data is enabled, an ask that waits too long to leave time for a response
  is marked failed as busy and can be retried.
- `@` opens a mention picker over the space members. Mentioned users who are
  **currently online** get an in-app notification with a **Jump to thread**
  link. Offline users see the unread badge on their next visit — there is no
  email or push delivery yet.
- **Jump to thread** works from any page. It takes you to the intent the
  thread belongs to (the Back button returns to where you were), opens the
  thread in the activity panel and briefly outlines the message that mentioned
  you. If you are already on that intent, including its compose, graph,
  observability, audit and review pages, the thread opens in place. A mention
  that is not among the newest 100 messages opens the thread at its usual
  position without an outline.
- The notification stays until the thread is shown. If the thread cannot be
  opened — for example you no longer have access to the space, or the
  thread is gone — you stay on the current page and the notification shows
  **Could not open the thread**; click **Jump to thread** again to retry, or
  dismiss it. Dismissing a notification while it is still opening its thread
  cancels the jump. Entering or leaving a space removes the notifications on
  screen, and cancels a jump that is still opening its thread. A notification
  you do not act on disappears after 8 seconds, and at most three are shown at
  once.
- A mention in a read-only sprint (v1) thread can be opened from that
  sprint's own page only; from any other page its notification reports that
  the thread could not be opened.
- Messages are persisted first, then delivered: even if your tab crashes right
  after sending, the message reaches everyone.
- Quorum gives the conversation, its anchor, and the intent overview priority
  within its bounded context. It includes up to 20 shared artifact versions from
  recent messages as read-only Markdown files.
  File paths and pinned versions stay in its prompt even in long threads, so
  document bodies do not crowd out the conversation. Each artifact file contains
  up to 12,288 characters; Quorum is told when this is an excerpt or a version is
  unavailable. To bring an older artifact version back into context, share that
  version again before asking Quorum.
- Artifact cards check version status when they appear and when you open the
  shared version.
- Unread badges only clear when you have actually **seen** the newest message
  (the thread is scrolled to the bottom in a visible tab) — merely opening the
  thread does not mark anything read. The thread opens at a "New" divider
  marking your first unread message.

## Resolving a thread

Any space Owner or Member can resolve a thread (the action is fully audited — the
resolver's name is shown in the thread header). When resolving you can record
a **resolution summary** — the durable "what did we decide" — and optionally
mark one message as the accepted outcome.

Resolved threads can be reopened by any Owner or Member. Viewers can read
threads but not post, resolve, or reopen them.

## Moderation (redaction)

Space **Owners** can redact any message from the message context
menu. Redaction **replaces** the content with `[redacted by {name}]` — the
original text is purged from the database while the audit trail (who redacted,
when) is preserved.

Known limitation: copies of the original text may persist in the memory of
clients that already rendered it.

## Roles at a glance

| Action                          | Viewer | Member | Owner |
| ------------------------------- | ------ | ------ | ----- |
| View threads & messages, search | ✓      | ✓      | ✓     |
| Post messages, mention, typing  | ✗      | ✓      | ✓     |
| Presence (shown while viewing)  | ✓      | ✓      | ✓     |
| Resolve / reopen (audited)      | ✗      | ✓      | ✓     |
| Redact a message                | ✗      | ✗      | ✓     |

Non-members get a 403 on everything, including realtime access.

## Design notes

- **One thread per entity**: busy entities may mix decision and
  implementation topics in one thread. The data model is ready for multiple
  titled threads without migration when the need materializes.
- **Checkpoint questions are discussable**: the summary-confirmation and
  plan-approval gates are `Question` vertices too. If a gate has no vertex
  (its mirror write never landed), Discuss rebuilds it from the gate row,
  keeping the recorded answer and who answered it. Discussing a checkpoint
  never answers it or resumes execution.
- Messages live in the scope's graph (`Discussion` / `DiscussionMessage`
  vertices), so discussions are queryable collaboration context for both
  humans and agents — not throwaway chat history. Deleting an intent (or a
  v1 sprint) deletes its discussions.
- Search is scoped substring search within the intent or sprint (minimum 3
  characters); full-text search is a named follow-up.
